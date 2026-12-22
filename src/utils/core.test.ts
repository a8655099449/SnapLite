import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_AUDIO_MIGRATION_KEY,
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  clearPersistedHistory,
  loadPersistedHistory,
  loadPersistedSettings,
  mergeHistoryEntries,
  removePersistedHistoryEntry,
  upsertPersistedHistoryEntry,
} from '../constants/defaults';
import { APP_VERSION, bumpBase10Version, compareVersions } from '../constants/version';
import {
  MINI_RECORDING_PILL_HEIGHT,
  MINI_RECORDING_PILL_WIDTH,
  computeInitialRecordingPillPosition,
} from '../components/RecordingOverlay';
import {
  findTextAnnotationAtPoint,
  getTextAnnotationBounds,
  getTextAnnotationFontSize,
} from './annotationRenderer';
import { formatColorValue, hexToRgb, isLightColor, rgbToHex } from './color';
import {
  buildContentRegionIndex,
  findSnapTargetsAtPoint,
} from './contentRegionDetector';
import { getAnnotationToolCursor } from './cursors';
import {
  createPixelSnapshotFromRgba,
  samplePixelFromSnapshot,
} from './pixelBuffer';
import {
  detectStaticTopBottomBands,
  findVerticalScrollShift,
  rgbaToCompactGrayFrame,
} from './scrollStitcher';
import {
  deduplicateTranslationUnits,
  isValidNeuralTranslationText,
  parseGtxBatchResponse,
} from './smartTranslator';
import {
  computeTranslationBlockLayout,
  fitTranslationBlocksNonOverlapping,
  wrapTranslationText,
} from './translationRenderer';
import { computeVisionCompanionPosition } from '../components/VisionCompanionPanel';
import {
  formatOcrLinesToDocument,
  normalizeOcrLineText,
  splitWideGapLines,
} from './ocrLayoutFormatter';
import {
  computeOcrPreprocessPlan,
  enhanceRgbaForOcr,
  mapOcrLinesToOriginalSpace,
} from './ocrPreprocessor';
import {
  fuseDualEngineOcrLines,
  repairLatinOcrText,
  repairOcrLinesAccuracy,
  scoreOcrLinesQuality,
} from './ocrPostProcessor';
import { extractSimulatedSceneOcrLines } from './desktopSceneRenderer';
import {
  detectTextLanguageLocal,
  raceWithTimeoutAndAbort,
  resolveTargetLanguage,
  translateTextsLocally,
  translateTextsWithBuiltinLexicon,
} from './localTranslator';
import {
  LIGHTWEIGHT_TRANSLATION_PACK,
  buildModelPackMirrors,
  createDefaultOfflinePackStatus,
  formatMegabytes,
  getModelPackPhaseLabel,
  shouldAutoTriggerSilentDownload,
  validateModelMirrorUrl,
} from './offlineModelManager';
import {
  clampRectToViewport,
  computeFloatingToolbarPosition,
  computePinResizeByHandle,
  findTopmostWindowAtPoint,
  logicalToPhysicalRect,
  normalizeRect,
  normalizeWindowsToLogical,
  nudgeRect,
  physicalToLogicalRect,
  resizeRectByHandle,
} from './geometry';
import { StreamingGifEncoder } from './gifEncoder';
import {
  formatBytes,
  formatDurationMs,
  formatFileNameFromTemplate,
} from './naming';
import { SafeStorage } from './safeStorage';
import {
  detectShortcutConflicts,
  formatKeyboardEventToShortcut,
  matchesShortcut,
  normalizeShortcutString,
} from './shortcuts';
import {
  UPDATE_COOLDOWN_MS,
  checkForUpdates,
  computeSha256Hex,
  isAllowedUpdateDownloadUrl,
  pickPreferredInstallerAsset,
  resetUpdaterMemoryCache,
  sanitizeInstallerFilename,
  setSkippedVersion,
  verifyAssetSha256,
} from './updater';

test('version progression follows base-10 carry rule (0.1.9 -> 0.2.0, 0.9.9 -> 1.0.0)', () => {
  assert.equal(bumpBase10Version('0.1.0'), '0.1.1');
  assert.equal(bumpBase10Version('0.1.9'), '0.2.0');
  assert.equal(bumpBase10Version('0.9.9'), '1.0.0');
  assert.equal(bumpBase10Version('v1.9.9'), '2.0.0');
  assert.equal(compareVersions('0.2.0', '0.1.9'), 1);
  assert.equal(compareVersions('v0.1.0', '0.1.0'), 0);
});

test('selection geometry normalizes, clamps, resizes 8 handles, nudges 1px, and snaps windows', () => {
  const viewport = { width: 1440, height: 900 };
  const norm = normalizeRect(400, 300, 120, 100);
  assert.deepEqual(norm, { x: 120, y: 100, width: 280, height: 200 });

  const clamped = clampRectToViewport(
    { x: -30, y: 820, width: 500, height: 200 },
    viewport
  );
  assert.deepEqual(clamped, { x: 0, y: 700, width: 500, height: 200 });

  const resizedSe = resizeRectByHandle(
    { x: 100, y: 100, width: 200, height: 150 },
    'se',
    40,
    -30,
    viewport
  );
  assert.deepEqual(resizedSe, { x: 100, y: 100, width: 240, height: 120 });

  const nudged = nudgeRect({ x: 50, y: 60, width: 200, height: 100 }, -1, 1, viewport);
  assert.deepEqual(nudged, { x: 49, y: 61, width: 200, height: 100 });

  const hit = findTopmostWindowAtPoint(150, 150, [
    {
      id: 'back',
      title: 'Background',
      appName: 'bg',
      zOrder: 2,
      rect: { x: 100, y: 100, width: 400, height: 400 },
    },
    {
      id: 'front',
      title: 'Foreground',
      appName: 'fg',
      zOrder: 1,
      rect: { x: 120, y: 120, width: 200, height: 200 },
    },
  ]);
  assert.equal(hit?.id, 'front');
});

test('high-DPI physical <-> logical window coordinate conversion aligns cursor hit-testing at 125%/150%/200% and multi-monitor negative origins', () => {
  // 150% Windows 缩放 (2560x1440 物理像素 -> 1707x960 CSS 逻辑视口)
  const physWin150 = { x: 300, y: 150, width: 1200, height: 900 };
  const logical150 = physicalToLogicalRect(physWin150, 0, 0, 1.5);
  assert.deepEqual(logical150, { x: 200, y: 100, width: 800, height: 600 });
  assert.deepEqual(logicalToPhysicalRect(logical150, 0, 0, 1.5), physWin150);

  // 多显示器副屏负坐标原点 (originX = -1920, scale = 1.25)
  const physSecondary = { x: -1670, y: 125, width: 1000, height: 500 };
  const logicalSecondary = physicalToLogicalRect(physSecondary, -1920, 0, 1.25);
  assert.deepEqual(logicalSecondary, { x: 200, y: 100, width: 800, height: 400 });
  assert.deepEqual(
    logicalToPhysicalRect(logicalSecondary, -1920, 0, 1.25),
    physSecondary
  );

  // 200% 缩放下窗口列表归一化后与 CSS 鼠标坐标 (clientX, clientY) 精确命中
  const normalizedWins = normalizeWindowsToLogical(
    [
      {
        id: 'hwnd_editor',
        title: 'VS Code',
        appName: 'Chrome_WidgetWin_1',
        zOrder: 1,
        rect: { x: 400, y: 200, width: 1600, height: 1000 },
      },
    ],
    0,
    0,
    2.0
  );
  assert.deepEqual(normalizedWins[0]?.rect, { x: 200, y: 100, width: 800, height: 500 });
  assert.equal(findTopmostWindowAtPoint(250, 150, normalizedWins)?.id, 'hwnd_editor');
  assert.equal(findTopmostWindowAtPoint(195, 150, normalizedWins), null);
});

test('cross-window atomic history upsert merges overlay and main records without overwriting', () => {
  const sharedStorage = new SafeStorage(() => null);

  const entry1 = {
    id: 'hist_1001',
    kind: 'screenshot' as const,
    title: 'SnapLite_Capture_1',
    ext: 'png' as const,
    width: 800,
    height: 600,
    sizeBytes: 2048,
    createdAt: 1000,
    thumbnailUrl: 'data:image/png;base64,AAA',
    previewUrl: 'data:image/png;base64,AAA',
  };

  const entry2 = {
    id: 'hist_1002',
    kind: 'gif' as const,
    title: 'SnapLite_GIF_2',
    ext: 'gif' as const,
    width: 640,
    height: 360,
    sizeBytes: 8192,
    durationMs: 2400,
    createdAt: 2000,
    thumbnailUrl: 'data:image/gif;base64,BBB',
    previewUrl: 'blob:http://localhost:3000/temp-gif',
  };

  // 窗口 A (capture-overlay) 写入第一条截图记录
  const afterFirst = upsertPersistedHistoryEntry(entry1, sharedStorage);
  assert.equal(afterFirst.length, 1);

  // 窗口 B / 下一轮捕获在未持有旧内存状态时原子追加第二条 GIF 记录，绝不覆盖 entry1
  const afterSecond = upsertPersistedHistoryEntry(entry2, sharedStorage);
  assert.equal(afterSecond.length, 2);
  assert.equal(afterSecond[0]?.id, 'hist_1002');
  assert.equal(afterSecond[1]?.id, 'hist_1001');
  // blob: 临时 URL 自动降级为持久化安全的 thumbnailUrl
  assert.equal(afterSecond[0]?.previewUrl, 'data:image/gif;base64,BBB');

  // 重复写入相同 id 自动去重
  const deduped = mergeHistoryEntries(afterSecond, entry1, 30);
  assert.equal(deduped.length, 2);

  // 删除单条与清空验证
  const afterRemove = removePersistedHistoryEntry('hist_1001', sharedStorage);
  assert.equal(afterRemove.length, 1);
  assert.equal(loadPersistedHistory(sharedStorage)[0]?.id, 'hist_1002');

  clearPersistedHistory(sharedStorage);
  assert.equal(loadPersistedHistory(sharedStorage).length, 0);
});

test('floating toolbar edge-avoidance flips above or inside selection near screen boundaries', () => {
  const viewport = { width: 1440, height: 900 };
  const toolbar = { width: 680, height: 44 };

  // 常规中部选区：默认置于右下外侧
  const normal = computeFloatingToolbarPosition(
    { x: 200, y: 150, width: 800, height: 400 },
    toolbar,
    viewport
  );
  assert.equal(normal.placement, 'below');
  assert.equal(normal.top, 560);

  // 靠近底边选区：自动翻到选区上方且左边缘不越界
  const nearBottom = computeFloatingToolbarPosition(
    { x: 10, y: 480, width: 300, height: 400 },
    toolbar,
    viewport
  );
  assert.equal(nearBottom.placement, 'above');
  assert.equal(nearBottom.left, 12);
  assert.equal(nearBottom.top, 426);

  // 全屏选区上下均无空间：自动收敛到选区内部右下角
  const fullscreen = computeFloatingToolbarPosition(
    { x: 0, y: 0, width: 1440, height: 900 },
    toolbar,
    viewport
  );
  assert.equal(fullscreen.placement, 'inside-bottom');
  assert.ok(fullscreen.top + toolbar.height <= viewport.height);
});

test('color utilities convert accurately between RGB and HEX', () => {
  assert.equal(rgbToHex(14, 165, 233), '#0EA5E9');
  assert.deepEqual(hexToRgb('#0ea5e9'), { r: 14, g: 165, b: 233 });
  assert.deepEqual(hexToRgb('#fff'), { r: 255, g: 255, b: 255 });
  assert.equal(formatColorValue({ r: 16, g: 185, b: 129 }, 'RGB'), '16, 185, 129');
  assert.equal(formatColorValue({ r: 16, g: 185, b: 129 }, 'HEX'), '#10B981');
  assert.equal(isLightColor({ r: 248, g: 250, b: 252 }), true);
  assert.equal(isLightColor({ r: 15, g: 23, b: 42 }), false);
});

test('shortcut parser normalizes combinations and detects duplicate conflicts', () => {
  assert.equal(normalizeShortcutString('shift + ctrl + s'), 'Ctrl+Shift+S');
  assert.equal(normalizeShortcutString('f1'), 'F1');

  const formatted = formatKeyboardEventToShortcut({
    key: 'a',
    ctrlKey: true,
    shiftKey: true,
  });
  assert.equal(formatted, 'Ctrl+Shift+A');
  assert.equal(
    matchesShortcut({ key: 'F2', ctrlKey: false }, 'f2'),
    true
  );

  const conflicts = detectShortcutConflicts({
    startCapture: 'F1',
    pauseRecording: 'F8',
    quickPinClipboard: 'F3',
    startRegionRecord: 'f1',
    togglePinsVisibility: 'Shift+F3',
  });
  assert.deepEqual(conflicts.startCapture, ['startRegionRecord']);
  assert.deepEqual(conflicts.startRegionRecord, ['startCapture']);
});

test('naming template interpolates placeholders and strips illegal path characters', () => {
  const fixedDate = new Date(2026, 11, 19, 9, 5, 7);
  const name = formatFileNameFromTemplate(
    'SnapLite_{YYYY}{MM}{DD}_{HH}{mm}{ss}_{type}_{W}x{H}:test*?',
    {
      date: fixedDate,
      type: 'GIF',
      width: 640,
      height: 360,
      seq: 2,
    }
  );
  assert.equal(name, 'SnapLite_20261219_090507_GIF_640x360_test__');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatDurationMs(65400), '01:05');
});

test('SafeStorage automatically falls back to in-memory Map when SecurityError is thrown', () => {
  const brokenStorage = new SafeStorage(() => {
    const err = new Error('Access denied in sandboxed iframe');
    err.name = 'SecurityError';
    throw err;
  });

  assert.equal(brokenStorage.isUsingMemoryFallback(), true);
  brokenStorage.setJSON('prefs', { theme: 'light', fps: 15 });
  assert.deepEqual(brokenStorage.getJSON('prefs', { theme: 'dark', fps: 10 }), {
    theme: 'light',
    fps: 15,
  });
});

test('updater enforces 24h cooldown, 5m memory cache, force bypass, skip version, and SHA-256 check', async () => {
  resetUpdaterMemoryCache();
  const memStorage = new SafeStorage(() => null);
  let networkCalls = 0;

  const mockFetcher = (async () => {
    networkCalls += 1;
    return new Response(
      JSON.stringify({
        tag_name: 'v0.2.0',
        name: 'SnapLite v0.2.0',
        body: 'a3f5c00000000000000000000000000000000000000000000000000000000011  SnapLite_0.2.0_x64.msi',
        html_url: 'https://github.com/snaplite/snaplite/releases/tag/v0.2.0',
        assets: [
          {
            name: 'SnapLite_0.2.0_x64.msi',
            browser_download_url: 'https://example.com/SnapLite.msi',
            size: 2411724,
          },
        ],
      }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;

  const t0 = 1_700_000_000_000;

  // 首次检查：发起网络请求并解析出新版本与 SHA-256
  const r1 = await checkForUpdates({
    repo: 'snaplite/snaplite',
    currentVersion: '0.1.0',
    now: t0,
    storage: memStorage,
    fetcher: mockFetcher,
  });
  assert.equal(networkCalls, 1);
  assert.equal(r1.status, 'update-available');
  assert.equal(r1.fromCache, false);
  assert.equal(
    r1.assets[0]?.sha256,
    'a3f5c00000000000000000000000000000000000000000000000000000000011'
  );

  // 2 分钟后再次检查：命中 5 分钟内存缓存，不发网络请求
  const r2 = await checkForUpdates({
    repo: 'snaplite/snaplite',
    currentVersion: '0.1.0',
    now: t0 + 2 * 60 * 1000,
    storage: memStorage,
    fetcher: mockFetcher,
  });
  assert.equal(networkCalls, 1);
  assert.equal(r2.fromCache, true);

  // 清空内存缓存模拟进程重启，在 10 小时后（< 24h 冷却期）自动检查：受 24h 冷却拦截，不发网络请求
  resetUpdaterMemoryCache();
  const r3 = await checkForUpdates({
    repo: 'snaplite/snaplite',
    currentVersion: '0.2.0',
    now: t0 + 10 * 60 * 60 * 1000,
    storage: memStorage,
    fetcher: mockFetcher,
  });
  assert.equal(networkCalls, 1);
  assert.equal(r3.status, 'cooldown');
  assert.equal(r3.nextAllowedCheckAt, t0 + UPDATE_COOLDOWN_MS);

  // 用户手动点击“立即检查更新” (force: true)：绕过冷却与缓存
  const r4 = await checkForUpdates({
    repo: 'snaplite/snaplite',
    currentVersion: '0.1.0',
    force: true,
    now: t0 + 10 * 60 * 60 * 1000,
    storage: memStorage,
    fetcher: mockFetcher,
  });
  assert.equal(networkCalls, 2);
  assert.equal(r4.status, 'update-available');

  // 跳过 v0.2.0 版本后状态变为 skipped
  setSkippedVersion('0.2.0', memStorage);
  const r5 = await checkForUpdates({
    repo: 'snaplite/snaplite',
    currentVersion: '0.1.0',
    now: t0 + 10 * 60 * 60 * 1000 + 1000,
    storage: memStorage,
    fetcher: mockFetcher,
  });
  assert.equal(r5.status, 'skipped');

  // SHA-256 完整性校验测试
  const samplePayload = new TextEncoder().encode('SnapLite-Binary-Payload');
  const digest = await computeSha256Hex(samplePayload);
  assert.equal(await verifyAssetSha256(samplePayload, digest), true);
  assert.equal(
    await verifyAssetSha256(samplePayload, '0'.repeat(64)),
    false
  );
});

test('StreamingGifEncoder generates valid GIF89a animated binary stream', () => {
  const enc = new StreamingGifEncoder(4, 4);
  const frame1 = new Uint8Array(4 * 4 * 4).fill(255);
  const frame2 = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < frame2.length; i += 4) {
    frame2[i] = 14;
    frame2[i + 1] = 165;
    frame2[i + 2] = 233;
    frame2[i + 3] = 255;
  }
  enc.addRgbaFrame(frame1, 100);
  enc.addRgbaFrame(frame2, 100);

  assert.equal(enc.getFrameCount(), 2);
  const bytes = enc.finish();
  const magic = new TextDecoder().decode(bytes.subarray(0, 6));
  assert.equal(magic, 'GIF89a');
  assert.equal(bytes[bytes.length - 1], 0x3b);
});

test('Tauri v2 client resources, binary icons, capabilities, workflow, and version sync are complete', () => {
  const root = process.cwd();
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+$/);

  // 1. package.json 版本同步且严禁引入重型/违规依赖，也严禁残留 package-lock.json
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, APP_VERSION);
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const banned of [
    '@tauri-apps/api',
    '@tauri-apps/cli',
    'electron',
    'ffmpeg',
    '@ffmpeg/ffmpeg',
    'html2canvas',
  ]) {
    assert.equal(banned in allDeps, false, `Banned dependency present: ${banned}`);
  }

  // 2. tauri.conf.json 与 Cargo.toml 版本同步 + 纯托盘后台静默启动配置校验
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8')
  );
  assert.equal(tauriConf.version, APP_VERSION);
  assert.equal(tauriConf.app.withGlobalTauri, true);
  const windowsCfg = tauriConf.app.windows as Array<{
    label: string;
    visible: boolean;
    title: string;
  }>;
  assert.deepEqual(
    windowsCfg.map((w) => w.label),
    ['main', 'capture-overlay']
  );
  assert.equal(windowsCfg[0]?.visible, false, 'main window must start hidden in system tray');
  assert.equal(windowsCfg[0]?.title, 'SnapLite 偏好设置');
  assert.equal(windowsCfg[1]?.visible, false, 'capture-overlay must start hidden and warm');

  const cargoToml = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
  assert.ok(cargoToml.includes(`version = "${APP_VERSION}"`));

  // 3. Tauri v2 ACL capabilities/default.json 授权完整
  const cap = JSON.parse(
    fs.readFileSync(path.join(root, 'src-tauri/capabilities/default.json'), 'utf8')
  );
  assert.deepEqual(cap.windows, ['main', 'capture-overlay']);
  assert.ok(cap.permissions.includes('dialog:allow-save'));
  assert.ok(cap.permissions.includes('global-shortcut:allow-register'));

  // 4. 全套二进制应用图标文件头（PNG / Win32 3.00 DIB ICO / ICNS）合法性校验
  for (const pngName of ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png']) {
    const buf = fs.readFileSync(path.join(root, 'src-tauri/icons', pngName));
    assert.ok(buf.length > 100, `${pngName} should not be empty`);
    assert.deepEqual(
      Array.from(buf.subarray(0, 8)),
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      `${pngName} invalid PNG signature`
    );
  }

  const icoBuf = fs.readFileSync(path.join(root, 'src-tauri/icons/icon.ico'));
  assert.equal(icoBuf.readUInt16LE(0), 0);
  assert.equal(icoBuf.readUInt16LE(2), 1); // ICO type = 1
  assert.equal(icoBuf.readUInt16LE(4), 6); // 16, 24, 32, 48, 64 (DIB) + 256 (PNG)
  const firstEntryOffset = icoBuf.readUInt32LE(6 + 12);
  assert.equal(icoBuf.readUInt32LE(firstEntryOffset), 40); // BITMAPINFOHEADER biSize = 40 (Win32 3.00 DIB)

  const icnsBuf = fs.readFileSync(path.join(root, 'src-tauri/icons/icon.icns'));
  assert.equal(icnsBuf.subarray(0, 4).toString('ascii'), 'icns');

  // 5. 版本更新说明文档与 GitHub Actions 无锁文件兼容校验
  const releaseDoc = fs.readFileSync(
    path.join(root, `docs/releases/v${APP_VERSION}.md`),
    'utf8'
  );
  assert.ok(releaseDoc.includes('### 本次更新内容'));

  const workflowYml = fs.readFileSync(
    path.join(root, '.github/workflows/release-tauri.yml'),
    'utf8'
  );
  assert.equal(
    workflowYml.includes('cache: npm'),
    false,
    'Workflow must not use cache: npm because AI Studio exports omit package-lock.json'
  );
  assert.equal(
    workflowYml.includes('cargo tauri icon'),
    false,
    'Workflow must not overwrite generated multi-layer Win32 DIB icon.ico'
  );
  assert.equal(
    workflowYml.includes("'v0.1.2'"),
    false,
    'Workflow must dynamically read package.json version instead of hardcoding v0.1.2'
  );
  assert.ok(
    workflowYml.includes('npm install --no-audit --no-fund') &&
      !workflowYml.includes('npm ci'),
    'Workflow must avoid npm ci with cross-platform Linux lockfiles (npm/cli#4828)'
  );
  assert.ok(workflowYml.includes('node scripts/bump-version.mjs advance'));
  assert.equal('esbuild' in (pkg.devDependencies || {}), false);
  assert.ok(cargoToml.includes('tauri-plugin-single-instance'));

  // 6. 后台 F1 双引擎热键（主 UI 线程 RegisterHotKey + 无锁 WH_KEYBOARD_LL 钩子 + Win32 前台激活）静态完整性校验
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  assert.ok(
    libRs.includes('apply_global_shortcuts_on_main_thread') &&
      libRs.includes('app.run_on_main_thread'),
    'lib.rs must marshal RegisterHotKey onto main Win32 UI thread to avoid Error 1408'
  );
  assert.ok(
    libRs.includes('snaplite:overlay-activate') &&
      libRs.includes('activate_overlay_window'),
    'lib.rs must force Win32 foreground activation and direct WebView2 CustomEvent wakeup'
  );
  const winRs = fs.readFileSync(
    path.join(root, 'src-tauri/src/platform/windows.rs'),
    'utf8'
  );
  assert.ok(
    winRs.includes('WH_KEYBOARD_LL') &&
      winRs.includes('SetWindowsHookExW') &&
      winRs.includes('force_activate_win32_overlay'),
    'windows.rs must provide lock-free WH_KEYBOARD_LL fallback hook and foreground-lock breakthrough'
  );

  // 7. 真机实测 6 项体验加固静态契约校验（防震动 / 贴图四周缩放 / 静默可点停止 / 无描边文字 / 托盘启动提示 / 快捷键录制防误触）
  assert.ok(
    winRs.includes('DWMWA_TRANSITIONS_FORCEDISABLED') &&
      libRs.includes('present_prepared_overlay'),
    'Overlay must disable DWM transition animations and wait for first frame paint before show'
  );
  assert.ok(
    winRs.includes('compute_pin_drag_resize') &&
      winRs.includes('WM_SETCURSOR') &&
      winRs.includes('IDC_SIZENWSE_ID'),
    'Native Win32 pin window must support 8-direction edge/corner hit-test cursors and proportional drag resizing'
  );
  assert.ok(
    libRs.includes('set_overlay_recording_pill_mode') &&
      libRs.includes('snaplite://stop-recording'),
    'Desktop recording must use clickable mini-pill or silent hidden mode and support F2 hotkey stop'
  );
  assert.ok(
    winRs.includes('spawn_win32_tray_startup_toast') &&
      libRs.includes('show_tray_startup_notice'),
    'Desktop startup into system tray must display non-activating ready toast'
  );
  assert.ok(
    libRs.includes('ignore_shortcuts_until_ms') &&
      libRs.includes('set_shortcut_recording'),
    'Shortcut recording must synchronously suspend global hotkeys with post-capture cooldown guard'
  );

  const annSrc = fs.readFileSync(
    path.join(root, 'src/utils/annotationRenderer.ts'),
    'utf8'
  );
  assert.equal(
    annSrc.includes('strokeText('),
    false,
    'Text annotation renderer must not apply ugly dark strokeText halo'
  );
});

test('pin 8-direction edge/corner resize scales proportionally while anchoring opposite edge', () => {
  const startPos = { x: 200, y: 150 };
  const naturalSize = { width: 400, height: 200 };

  // 右下角拖拽放大 (+100px 宽, +50px 高) -> 等比 1.25x，左上角锚点 (200, 150) 保持不动
  const se = computePinResizeByHandle({
    startPos,
    startScale: 1,
    naturalSize,
    handle: 'se',
    dx: 100,
    dy: 50,
  });
  assert.equal(se.scale, 1.25);
  assert.deepEqual(se, { scale: 1.25, x: 200, y: 150, width: 500, height: 250 });

  // 左上角向左上方拖拽 (-80px, -40px) -> 等比放大 1.2x，右下角锚点 (600, 350) 保持不动
  const nw = computePinResizeByHandle({
    startPos,
    startScale: 1,
    naturalSize,
    handle: 'nw',
    dx: -80,
    dy: -40,
  });
  assert.equal(nw.scale, 1.2);
  assert.deepEqual(nw, { scale: 1.2, x: 120, y: 110, width: 480, height: 240 });

  // 左侧单边向右收缩 (+100px) -> 等比缩小至 0.75x，右侧边 x=600 与垂直中心 y=250 对齐
  const west = computePinResizeByHandle({
    startPos,
    startScale: 1,
    naturalSize,
    handle: 'w',
    dx: 100,
    dy: 0,
  });
  assert.equal(west.scale, 0.75);
  assert.deepEqual(west, { scale: 0.75, x: 300, y: 175, width: 300, height: 150 });

  // 上边缘向上拉伸 (-50px) -> 高度从 200 -> 250 (1.25x)，底边 y=350 与水平中心 x=400 对齐
  const north = computePinResizeByHandle({
    startPos,
    startScale: 1,
    naturalSize,
    handle: 'n',
    dx: 0,
    dy: -50,
  });
  assert.equal(north.scale, 1.25);
  assert.deepEqual(north, { scale: 1.25, x: 150, y: 100, width: 500, height: 250 });
});

test('committed text annotation bounds and hit-testing locate multi-line CJK/Latin text for re-selection and editing', () => {
  const item1 = {
    id: 'txt_1',
    tool: 'text' as const,
    color: '#EF4444',
    strokeWidth: 4,
    start: { x: 120, y: 80 },
    end: { x: 120, y: 80 },
    text: 'SnapLite 批注\n第二行测试',
  };
  const item2 = {
    id: 'txt_2',
    tool: 'text' as const,
    color: '#0EA5E9',
    strokeWidth: 2,
    start: { x: 130, y: 86 },
    end: { x: 130, y: 86 },
    text: '顶层文字',
  };

  assert.equal(getTextAnnotationFontSize(4), 22);
  const bounds1 = getTextAnnotationBounds(item1);
  assert.equal(bounds1.x, 116);
  assert.equal(bounds1.y, 77);
  assert.ok(bounds1.width > 80);
  assert.ok(bounds1.height > 40);

  // 重叠区域优先命中后绘制的顶层文字（倒序命中测试）
  const hitTop = findTextAnnotationAtPoint(140, 92, [item1, item2]);
  assert.equal(hitTop?.id, 'txt_2');

  // 第二行位置仅命中 item1
  const hitSecondLine = findTextAnnotationAtPoint(
    140,
    77 + bounds1.height - 4,
    [item1, item2]
  );
  assert.equal(hitSecondLine?.id, 'txt_1');

  // 远离文字区域返回 null
  assert.equal(findTextAnnotationAtPoint(20, 20, [item1, item2]), null);
});

test('minimal recording pill stays outside recorded region and clamps within screen bounds', () => {
  // 常规中部选区：迷你停止胶囊置于选区右下外侧，绝不侵入录制画面
  const midRect = { x: 200, y: 150, width: 500, height: 300 };
  const posBelow = computeInitialRecordingPillPosition(
    midRect,
    MINI_RECORDING_PILL_WIDTH,
    MINI_RECORDING_PILL_HEIGHT,
    1440,
    900
  );
  assert.ok(
    posBelow.y >= midRect.y + midRect.height,
    'Pill should sit below recorded region when bottom space is available'
  );

  // 贴近屏幕底部的选区：迷你停止胶囊自动翻转至选区上方外侧
  const bottomRect = { x: 200, y: 560, width: 500, height: 320 };
  const posAbove = computeInitialRecordingPillPosition(
    bottomRect,
    MINI_RECORDING_PILL_WIDTH,
    MINI_RECORDING_PILL_HEIGHT,
    1440,
    900
  );
  assert.ok(
    posAbove.y + MINI_RECORDING_PILL_HEIGHT <= bottomRect.y,
    'Pill should flip above recorded region near screen bottom'
  );
});

test('recording reliability, WASAPI audio, top-right 2s toast, save dir picker, and perf contracts hold', () => {
  const root = process.cwd();
  const winRs = fs.readFileSync(
    path.join(root, 'src-tauri/src/platform/windows.rs'),
    'utf8'
  );
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const cargoToml = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
  const toastTsx = fs.readFileSync(
    path.join(root, 'src/components/RecordingResultModal.tsx'),
    'utf8'
  );
  const settingsTsx = fs.readFileSync(
    path.join(root, 'src/components/SettingsModal.tsx'),
    'utf8'
  );

  // 1. 真实时钟时间戳、可复用 GDI 缓冲、软硬编码回退与 WASAPI 混音 AAC
  assert.ok(winRs.includes('GdiCaptureBuffer') && winRs.includes('RecordingClock'));
  assert.ok(winRs.includes('spawn_wasapi_capture_thread') && winRs.includes('MFAudioFormat_AAC'));
  assert.ok(winRs.includes('MF_SINK_WRITER_DISABLE_THROTTLING'));
  assert.ok(cargoToml.includes('Win32_Media_Audio'));
  assert.ok(cargoToml.includes('Win32_System_Com_StructuredStorage'));
  assert.ok(cargoToml.includes('Win32_System_Variant'));

  // 2. 右上角 5s 自动关闭提示卡与默认视频保存目录选择器
  assert.ok(libRs.includes('pick_folder') && libRs.includes('set_overlay_result_toast_mode'));
  assert.ok(toastTsx.includes('RECORDING_RESULT_AUTO_CLOSE_MS = 5000'));
  assert.ok(toastTsx.includes('打开文件所在位置'));
  assert.ok(settingsTsx.includes('video-save-dir') && settingsTsx.includes('pickFolder'));
});

test('first-F1 flash fix, F1/F8 shortcut defaults, dynamic tray menu, NSIS hooks, autostart init, and recording notices hold', () => {
  const root = process.cwd();
  const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const tauriConf = fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8');
  const hooksNsh = fs.readFileSync(path.join(root, 'src-tauri/windows/hooks.nsh'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const winRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/windows.rs'), 'utf8');
  const appTsx = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

  // 1. 默认快捷键极简 F1 + 录制中 F8 暂停，其余留空；默认开启开机自启动与系统声音
  assert.equal(DEFAULT_SETTINGS.shortcuts.startCapture, 'F1');
  assert.equal(DEFAULT_SETTINGS.shortcuts.pauseRecording, 'F8');
  assert.equal(DEFAULT_SETTINGS.shortcuts.startRegionRecord, '');
  assert.equal(DEFAULT_SETTINGS.shortcuts.quickPinClipboard, '');
  assert.equal(DEFAULT_SETTINGS.shortcuts.togglePinsVisibility, '');
  assert.equal(DEFAULT_SETTINGS.recordSystemAudio, true);
  assert.equal(DEFAULT_SETTINGS.launchAtLogin, true);

  // 2. 首次按 F1 防闪烁且关闭后绝不重新拉起透明全屏置顶层锁死桌面
  assert.ok(indexHtml.includes('overlay=1') && indexHtml.includes('transparent'));
  assert.ok(libRs.includes('overlay_session_active') && libRs.includes('invalidate_overlay_session'));
  assert.ok(libRs.includes('force_hide_overlay_window') && libRs.includes('set_ignore_cursor_events(true)'));
  assert.ok(libRs.includes('set_always_on_top(false)') && libRs.includes('hide_overlay_window'));
  assert.ok(libRs.includes('present_overlay_on_main_thread(&app_show, Some(seq))'));
  assert.ok(libRs.includes('Duration::from_millis(220)'));
  assert.ok(appTsx.includes('overlayLoadEpochRef') && appTsx.includes('cancelPendingOverlayPresent'));
  assert.ok(appTsx.includes('presentPreparedOverlay(preparedSeq)'));
  assert.doesNotMatch(appTsx, /requestAnimationFrame\(\(\) => \{\s*window\.requestAnimationFrame/);

  // 3. 托盘动态图标（Idle/Recording/Paused）、移除左键点击截图、右键增加暂停与停止按钮
  assert.ok(libRs.includes('TrayIconBuilder::with_id("main-tray")'));
  assert.ok(!libRs.includes('on_tray_icon_event'));
  assert.ok(libRs.includes('build_tray_icon_for_state') && libRs.includes('TrayRecordingState'));
  assert.ok(libRs.includes('"pause_resume_record"') && libRs.includes('"stop_record"'));

  // 4. 录制中才启用 F8 低级键盘钩子拦截，避免平时影响其他软件
  assert.ok(winRs.includes('HOOK_RECORDING_ACTIVE') && winRs.includes('HOOK_BINDING_PAUSE_RECORD'));
  assert.ok(libRs.includes('set_recording_hook_active'));

  // 5. NSIS 自定义图标、覆盖前结束进程、默认写入自启动注册表 & 首次启动兜底刷新
  assert.ok(tauriConf.includes('"installerIcon": "icons/icon.ico"'));
  assert.ok(tauriConf.includes('"uninstallerIcon": "icons/icon.ico"'));
  assert.ok(tauriConf.includes('"installerHooks": "windows/hooks.nsh"'));
  assert.ok(hooksNsh.includes('NSIS_HOOK_PREINSTALL') && hooksNsh.includes('NSIS_HOOK_POSTINSTALL'));
  assert.ok(hooksNsh.includes('StrCmp $UpdateMode "1" +2 0'));
  assert.ok(libRs.includes('initialize_default_autostart') && libRs.includes('autostart_init.flag'));

  // 6. 原生非抢焦点置顶与可点击录制完成通知（静默录制开始 & 保存成功打开文件夹）
  assert.ok(winRs.includes('SWP_SHOWWINDOW | SWP_NOACTIVATE'));
  assert.ok(winRs.includes('spawn_win32_native_notice_toast') && winRs.includes('open_path_in_explorer'));
  assert.ok(libRs.includes('notify_recording_status') && libRs.includes('position_overlay_no_activate'));
});

test('tool-specific cursors, default-audio migration, exact pin position, non-silent recording border, and F1 toolwindow flash fix hold', () => {
  // 1. 每种标注工具拥有独特的高对比度自定义 SVG 光标，并过滤非法颜色
  assert.equal(getAnnotationToolCursor('select', '#EF4444', { insideSelection: true }), 'move');
  assert.equal(getAnnotationToolCursor('select', '#EF4444', { insideSelection: false }), 'crosshair');

  const toolCursors = (['text', 'rect', 'ellipse', 'arrow', 'pen', 'highlighter', 'mosaic', 'step'] as const).map(
    (tool) => getAnnotationToolCursor(tool, '#0EA5E9')
  );
  for (const cursor of toolCursors) {
    assert.ok(cursor.startsWith('url("data:image/svg+xml,'), `expected SVG cursor, got: ${cursor}`);
  }
  assert.equal(new Set(toolCursors).size, toolCursors.length, 'each annotation tool must have a distinct cursor');

  const sanitized = getAnnotationToolCursor('arrow', 'javascript:alert(1)');
  assert.ok(sanitized.includes('%23EF4444'), 'unsafe color should fall back to #EF4444');
  assert.ok(!sanitized.toLowerCase().includes('javascript'));

  // 2. 一次性默认声音迁移：旧版保存过 recordSystemAudio=false 的用户升级后自动默认开启一次，之后手动关闭仍被尊重
  const memStorage = new SafeStorage();
  memStorage.setJSON(SETTINGS_STORAGE_KEY, { recordSystemAudio: false });
  const migrated = loadPersistedSettings(memStorage);
  assert.equal(migrated.recordSystemAudio, true);
  assert.equal(memStorage.getItem(DEFAULT_AUDIO_MIGRATION_KEY), '1');

  // 用户在迁移后再手动关闭录制声音，下次读取必须保持 false
  memStorage.setJSON(SETTINGS_STORAGE_KEY, { recordSystemAudio: false });
  const optedOut = loadPersistedSettings(memStorage);
  assert.equal(optedOut.recordSystemAudio, false);

  // 3. 贴图严格贴在截图原始坐标（无 +12 偏移与 16/56 强推）
  const root = process.cwd();
  const appTsx = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const winRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/windows.rs'), 'utf8');
  const ffiRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/win32_ffi.rs'), 'utf8');

  assert.ok(!appTsx.includes('rect.x + 12') && !appTsx.includes('rect.y + 12'));
  assert.ok(appTsx.includes('img.decode') || appTsx.includes('.decode()'));
  assert.ok(appTsx.includes("recordAudio: mode === 'mp4' ? settings.recordSystemAudio : false"));

  // 4. 非静默录制原生 4 边穿透边框与 F1 强制 WS_EX_TOOLWINDOW 防闪烁
  assert.ok(winRs.includes('WS_EX_TOOLWINDOW') && winRs.includes('WS_EX_APPWINDOW'));
  assert.ok(winRs.includes('update_win32_recording_border') && winRs.includes('RECORDING_BORDER_ALPHA'));
  assert.ok(ffiRs.includes('GetClientRect') && ffiRs.includes('PeekMessageW') && ffiRs.includes('SetLayeredWindowAttributes'));
  assert.ok(libRs.includes('active_recording_border_rect') && libRs.includes('update_recording_border'));
});

test('in-app background auto-updater validates URLs, picks NSIS setup exe, stages non-blocking install, and relaunches cleanly', () => {
  // 1. HTTPS 白名单校验（防恶意域名/明文 HTTP）
  assert.equal(
    isAllowedUpdateDownloadUrl('https://releases.kkjss.top/snaplite/SnapLite_0.1.10_x64-setup.exe'),
    true
  );
  assert.equal(
    isAllowedUpdateDownloadUrl(
      'https://github.com/a8655099449/SnapLite/releases/download/v0.1.10/SnapLite_0.1.10_x64-setup.exe'
    ),
    true
  );
  assert.equal(
    isAllowedUpdateDownloadUrl('https://objects.githubusercontent.com/snaplite/setup.exe'),
    true
  );
  assert.equal(isAllowedUpdateDownloadUrl('http://releases.kkjss.top/setup.exe'), false);
  assert.equal(isAllowedUpdateDownloadUrl('https://evil.example.com/setup.exe'), false);
  assert.equal(isAllowedUpdateDownloadUrl('not-a-url'), false);

  // 2. 安装包文件名清洗（防路径穿越）
  assert.equal(
    sanitizeInstallerFilename('../../evil/SnapLite_0.1.10_x64-setup.exe'),
    'SnapLite_0.1.10_x64-setup.exe'
  );
  assert.equal(sanitizeInstallerFilename('...'), 'SnapLite-Setup.exe');
  assert.equal(sanitizeInstallerFilename('installer'), 'installer.exe');

  // 3. 优先选中受信任域名的 Windows x64 NSIS setup.exe
  const picked = pickPreferredInstallerAsset([
    {
      name: 'SnapLite_0.1.10_x64_en-US.msi',
      browserDownloadUrl: 'https://releases.kkjss.top/snaplite/SnapLite_0.1.10_x64_en-US.msi',
      size: 3_100_000,
    },
    {
      name: 'SnapLite_0.1.10_x64-setup.exe',
      browserDownloadUrl: 'https://evil.example.com/SnapLite_0.1.10_x64-setup.exe',
      size: 2_300_000,
    },
    {
      name: 'SnapLite_0.1.10_x64-setup.exe',
      browserDownloadUrl: 'https://releases.kkjss.top/snaplite/SnapLite_0.1.10_x64-setup.exe',
      size: 2_400_000,
    },
  ]);
  assert.ok(picked);
  assert.equal(picked.name, 'SnapLite_0.1.10_x64-setup.exe');
  assert.equal(picked.browserDownloadUrl, 'https://releases.kkjss.top/snaplite/SnapLite_0.1.10_x64-setup.exe');

  // 4. Rust updater 模块、lib.rs 命令与 NSIS 后台无强杀更新钩子契约
  const root = process.cwd();
  const updaterRs = fs.readFileSync(path.join(root, 'src-tauri/src/updater.rs'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const hooksNsh = fs.readFileSync(path.join(root, 'src-tauri/windows/hooks.nsh'), 'utf8');
  const bridgeTs = fs.readFileSync(path.join(root, 'src/utils/captureBridge.ts'), 'utf8');
  const cardTsx = fs.readFileSync(path.join(root, 'src/components/UpdateNotificationCard.tsx'), 'utf8');
  const settingsTsx = fs.readFileSync(path.join(root, 'src/components/SettingsModal.tsx'), 'utf8');

  assert.ok(updaterRs.includes('is_allowed_download_url') && updaterRs.includes('sha256_file_hex'));
  assert.ok(updaterRs.includes('UPDATE_STAGE_FLAG_NAME') && updaterRs.includes('spawn_relaunch_after_exit'));
  assert.ok(updaterRs.includes('Wait-Process') && updaterRs.includes('CREATE_NO_WINDOW'));
  assert.ok(libRs.includes('mod updater;') && libRs.includes('download_and_install_update'));
  assert.ok(libRs.includes('restart_to_apply_update') && libRs.includes('cleanup_old_binary_on_startup'));
  assert.ok(hooksNsh.includes('snaplite-update-stage.flag') && hooksNsh.includes('.exe.old'));
  assert.ok(bridgeTs.includes('downloadAndInstallUpdate') && bridgeTs.includes('restartToApplyUpdate'));
  assert.ok(cardTsx.includes('下载并安装') && cardTsx.includes('更新并重启') && cardTsx.includes('跳过'));
  assert.ok(settingsTsx.includes('下载并安装') && settingsTsx.includes('更新并重启'));
});

test('game hotkey priority boost, stale keyup unlock, and administrator relaunch handoff contracts hold', () => {
  const root = process.cwd();
  const ffiRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/win32_ffi.rs'), 'utf8');
  const winRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/windows.rs'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const bridgeTs = fs.readFileSync(path.join(root, 'src/utils/captureBridge.ts'), 'utf8');
  const settingsTsx = fs.readFileSync(path.join(root, 'src/components/SettingsModal.tsx'), 'utf8');

  // 1. Win32 FFI 提权探测、线程优先级提升与 ShellExecuteW runas 声明
  for (const sym of [
    'THREAD_PRIORITY_HIGHEST',
    'SetThreadPriority',
    'OpenProcess',
    'WaitForSingleObject',
    'OpenProcessToken',
    'GetTokenInformation',
    'ShellExecuteW',
  ]) {
    assert.ok(ffiRs.includes(sym), `win32_ffi.rs missing ${sym}`);
  }

  // 2. 低级键盘钩子线程提升至最高优先级 + 1.2s 抬起丢失自动解锁防 F1 永久失灵
  for (const sym of [
    'THREAD_PRIORITY_HIGHEST',
    'SetThreadPriority',
    'HOOK_HELD_STALE_MS',
    'HOOK_HELD_AT_MS',
    'is_win32_process_elevated',
    'relaunch_win32_as_admin',
    'wait_for_parent_pid_exit',
    'ShellExecuteW',
  ]) {
    assert.ok(winRs.includes(sym), `windows.rs missing ${sym}`);
  }

  // 3. Tauri 命令与托盘入口 + single-instance 之前等待旧进程退出交接
  assert.ok(libRs.includes('is_running_as_admin') && libRs.includes('relaunch_as_admin'));
  assert.ok(libRs.includes('--wait-pid='));
  const waitPidIdx = libRs.indexOf('wait_for_parent_pid_exit');
  const singleInstanceIdx = libRs.indexOf('tauri_plugin_single_instance::init');
  assert.ok(
    waitPidIdx > 0 && singleInstanceIdx > waitPidIdx,
    'wait_for_parent_pid_exit must run BEFORE tauri_plugin_single_instance::init'
  );

  // 4. 前端桥接与设置页管理员一键重启入口
  assert.ok(bridgeTs.includes('isRunningAsAdmin') && bridgeTs.includes('relaunchAsAdmin'));
  assert.ok(
    settingsTsx.includes('game-hotkey-elevation-row') && settingsTsx.includes('以管理员重启')
  );
});

test('contentRegionDetector snaps tightly to embedded UI cards inside windows and keeps outer window as Tab fallback', () => {
  const width = 400;
  const height = 280;
  const data = new Uint8ClampedArray(width * height * 4);
  // 背景深色 #0F172A
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = 15;
    data[i * 4 + 1] = 23;
    data[i * 4 + 2] = 42;
    data[i * 4 + 3] = 255;
  }
  // 窗口内绘制一个亮蓝色内嵌卡片 (x: 80..260, y: 60..170)
  for (let y = 60; y < 170; y += 1) {
    for (let x = 80; x < 260; x += 1) {
      const idx = (y * width + x) * 4;
      data[idx] = 240;
      data[idx + 1] = 249;
      data[idx + 2] = 255;
      data[idx + 3] = 255;
    }
  }
  // 卡片内部绘制模拟文字横条，验证不会被文字切碎
  for (let y = 92; y < 98; y += 1) {
    for (let x = 100; x < 210; x += 1) {
      const idx = (y * width + x) * 4;
      data[idx] = 30;
      data[idx + 1] = 41;
      data[idx + 2] = 59;
    }
  }

  const snap = { width, height, data };
  const sample = samplePixelFromSnapshot(snap, 120, 120);
  assert.deepEqual(sample, { r: 240, g: 249, b: 255 });
  assert.deepEqual(samplePixelFromSnapshot(snap, -10, 9999), { r: 15, g: 23, b: 42 });

  const windows = [
    {
      id: 'win-outer',
      title: 'Browser',
      appName: 'chrome.exe',
      zOrder: 1,
      rect: { x: 20, y: 20, width: 360, height: 240 },
    },
  ];
  const index = buildContentRegionIndex(snap, width, height, windows);
  assert.ok(index);

  const targets = findSnapTargetsAtPoint(150, 120, windows, index, true);
  assert.ok(targets.length >= 2, 'should return both inner content card and outer window');
  assert.equal(targets[0]?.kind, 'content');
  assert.ok(Math.abs(targets[0]!.rect.x - 80) <= 12);
  assert.ok(Math.abs(targets[0]!.rect.y - 60) <= 12);
  assert.ok(targets[0]!.rect.width < 230 && targets[0]!.rect.width > 140);
  assert.equal(targets[1]?.kind, 'window');
  assert.equal(targets[1]?.id, 'win-outer');
});

test('scrollStitcher detects exact vertical scroll offset and skips duplicate frames', () => {
  const width = 160;
  const height = 220;
  const docHeight = 320;
  const doc = new Uint8ClampedArray(width * docHeight * 4);
  // 生成有明显纵向纹理与水平段落条纹的长文档像素
  for (let y = 0; y < docHeight; y += 1) {
    const band = Math.floor(y / 14);
    const val = (band * 53 + (y % 14 === 0 ? 120 : 0)) % 255;
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const v = (val + (x % 23 === 0 ? 60 : 0)) % 255;
      doc[idx] = v;
      doc[idx + 1] = v;
      doc[idx + 2] = v;
      doc[idx + 3] = 255;
    }
  }

  const sliceAt = (offsetY: number) =>
    doc.slice(offsetY * width * 4, (offsetY + height) * width * 4);

  const g0 = rgbaToCompactGrayFrame(sliceAt(0), width, height);
  const gDup = rgbaToCompactGrayFrame(sliceAt(0), width, height);
  const dupMatch = findVerticalScrollShift(g0, gDup);
  assert.equal(dupMatch.isDuplicate, true);
  assert.equal(dupMatch.shiftPx, 0);

  const gScrolled = rgbaToCompactGrayFrame(sliceAt(42), width, height);
  const scrollMatch = findVerticalScrollShift(g0, gScrolled);
  assert.equal(scrollMatch.isDuplicate, false);
  assert.equal(scrollMatch.matched, true);
  assert.equal(scrollMatch.shiftPx, 42);
  assert.ok(scrollMatch.meanAbsError < 1.5);
});

test('translationRenderer wraps mixed CJK/Latin cleanly and auto-fixes low-contrast foreground color', () => {
  const wrapped = wrapTranslationText('SnapLite 超轻量截图工具支持 OCR 与原位翻译', 150, 14);
  assert.ok(wrapped.length >= 2);
  assert.ok(wrapped.every((ln) => ln.length > 0));

  const layout = computeTranslationBlockLayout(
    {
      box: [100, 100, 220, 620],
      original: 'Warm Overlay Latency',
      translated: '预热覆盖层弹出延迟极低，按 F1 即刻响应',
      bgHex: '#0F172A',
      fgHex: '#111827', // 刻意传入低对比深色字，验证自动修正为浅色高对比度字
    },
    600,
    400
  );
  assert.equal(layout.fgHex, '#F8FAFC');
  assert.ok(layout.fontSize >= 10 && layout.fontSize <= 26);
  assert.ok(layout.lines.length >= 1);
});

test('offline ocrLayoutFormatter fixes Chinese spacing and reconstructs headings, tables, code blocks, and paragraphs', () => {
  assert.equal(normalizeOcrLineText('你 好 世 界 ， SnapLite v0.2.1'), '你好世界，SnapLite v0.2.1');
  assert.equal(normalizeOcrLineText('export interface PlatformBackend'), 'export interface PlatformBackend');

  const doc = formatOcrLinesToDocument(
    [
      { text: 'SnapLite 离线识别', x: 20, y: 12, width: 220, height: 28 },
      { text: '名称', x: 20, y: 60, width: 48, height: 16 },
      { text: '耗时', x: 160, y: 60, width: 48, height: 16 },
      { text: '截图', x: 20, y: 84, width: 48, height: 16 },
      { text: '18ms', x: 160, y: 84, width: 48, height: 16 },
      { text: 'const ok = true;', x: 20, y: 130, width: 160, height: 16 },
      { text: 'return ok;', x: 36, y: 152, width: 100, height: 16 },
      { text: '这是第一行没有结束句号的', x: 20, y: 200, width: 220, height: 16 },
      { text: '连续中文自然段内容。', x: 20, y: 222, width: 180, height: 16 },
    ],
    400,
    300
  );

  assert.ok(doc.markdown.includes('# SnapLite 离线识别'));
  assert.ok(doc.markdown.includes('| 名称 | 耗时 |'));
  assert.ok(doc.markdown.includes('| --- | --- |'));
  assert.ok(doc.markdown.includes('| 截图 | 18ms |'));
  assert.ok(doc.markdown.includes('```'));
  assert.ok(doc.markdown.includes('const ok = true;'));
  assert.ok(doc.markdown.includes('这是第一行没有结束句号的连续中文自然段内容。'));
  assert.ok(doc.paragraphs.length >= 4);
});

test('local offline language detection and pure zero-external-API contracts hold', () => {
  assert.equal(detectTextLanguageLocal('这是一个纯中文截图说明文字'), 'zh');
  assert.equal(detectTextLanguageLocal('Warm overlay popup latency is under 18ms'), 'en');
  assert.equal(detectTextLanguageLocal('これは日本語のスクリーンショットです'), 'ja');
  assert.equal(detectTextLanguageLocal('안녕하세요 스크린샷 테스트입니다'), 'ko');

  assert.equal(resolveTargetLanguage('en', 'auto'), 'zh-Hans');
  assert.equal(resolveTargetLanguage('zh', 'auto'), 'en');
  assert.equal(resolveTargetLanguage('en', 'ja'), 'ja');

  const root = process.cwd();
  assert.equal(fs.existsSync(path.join(root, 'server.ts')), false);
  const pkgJson = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
  const visionClientTs = fs.readFileSync(path.join(root, 'src/utils/visionClient.ts'), 'utf8');
  const overlayTsx = fs.readFileSync(path.join(root, 'src/components/CaptureOverlay.tsx'), 'utf8');
  const scrollTsx = fs.readFileSync(path.join(root, 'src/components/ScrollCaptureOverlay.tsx'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const winRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/windows.rs'), 'utf8');
  const modRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/mod.rs'), 'utf8');
  const ffiRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/win32_ffi.rs'), 'utf8');

  // 严禁依赖外部云端模型接口或 API Key
  assert.equal(pkgJson.includes('@google/genai'), false);
  assert.equal(pkgJson.includes('server.ts'), false);
  assert.equal(visionClientTs.includes('/api/vision/'), false);
  assert.equal(visionClientTs.includes('GEMINI_API_KEY'), false);

  // 桌面端原生离线 OCR + 滚轮辅助 + Mod 错误枚举修复契约
  assert.ok(libRs.includes('run_local_ocr') && libRs.includes('send_scroll_wheel_at'));
  assert.ok(winRs.includes('Windows.Media.Ocr.OcrEngine') && winRs.includes('CREATE_NO_WINDOW'));
  assert.equal(modRs.includes('PlatformError::Unsupported'), false);
  assert.equal(winRs.includes('PlatformError::Native'), false);
  const enumBlockMatch = modRs.match(/pub enum PlatformError \{([\s\S]*?)\}/);
  assert.ok(enumBlockMatch, 'PlatformError enum must exist in mod.rs');
  const validVariants = new Set(
    [...enumBlockMatch[1].matchAll(/^\s*([A-Z][A-Za-z0-9_]*)\s*\(/gm)].map((m) => m[1])
  );
  for (const rsContent of [modRs, winRs, libRs]) {
    for (const match of rsContent.matchAll(/PlatformError::([A-Z][A-Za-z0-9_]*)/g)) {
      assert.ok(
        validVariants.has(match[1]),
        `Unknown PlatformError variant: PlatformError::${match[1]}`
      );
    }
  }
  const winSuperImport = winRs.match(/use super::\{([\s\S]*?)\};/);
  assert.ok(
    winSuperImport && /\bLocalOcrResult\b/.test(winSuperImport[1]),
    'windows.rs must import LocalOcrResult from super'
  );
  assert.ok(ffiRs.includes('MOUSEEVENTF_WHEEL') && ffiRs.includes('SetCursorPos') && ffiRs.includes('mouse_event'));

  assert.ok(overlayTsx.includes('pixelSnapshot') && overlayTsx.includes('contentRegionIndex'));
  assert.ok(overlayTsx.includes('OCR') && overlayTsx.includes('翻译') && overlayTsx.includes('长截图'));
  assert.ok(scrollTsx.includes('scroll-capture-preview-panel') && scrollTsx.includes('ScrollStitcher'));
});

test('offlineModelManager validates HTTPS mirrors, builds fallback list, formats progress, and Rust background downloader contracts hold', () => {
  assert.equal(validateModelMirrorUrl(''), true);
  assert.equal(validateModelMirrorUrl('https://cdn.example.com/model.zip'), true);
  assert.equal(validateModelMirrorUrl('http://insecure.example.com/model.zip'), false);
  assert.equal(validateModelMirrorUrl('https://bad.example.com/a"b.zip'), false);

  const mirrors = buildModelPackMirrors('https://my-oss.example.cn/snaplite-pack.zip');
  assert.equal(mirrors[0], 'https://my-oss.example.cn/snaplite-pack.zip');
  assert.equal(mirrors[1], LIGHTWEIGHT_TRANSLATION_PACK.defaultMirrors[0]);
  assert.equal(mirrors[2], LIGHTWEIGHT_TRANSLATION_PACK.defaultMirrors[1]);

  const baseStatus = createDefaultOfflinePackStatus();
  assert.equal(shouldAutoTriggerSilentDownload(true, baseStatus), true);
  assert.equal(shouldAutoTriggerSilentDownload(false, baseStatus), false);
  assert.equal(
    shouldAutoTriggerSilentDownload(true, { ...baseStatus, phase: 'paused', percent: 32 }),
    true
  );
  assert.equal(
    shouldAutoTriggerSilentDownload(true, { ...baseStatus, phase: 'ready', installed: true, runnerReady: true }),
    false
  );
  assert.equal(formatMegabytes(50 * 1024 * 1024), '50.0 MB');
  assert.ok(getModelPackPhaseLabel({ ...baseStatus, phase: 'downloading', percent: 45 }).includes('45%'));
  assert.ok(
    getModelPackPhaseLabel({ ...baseStatus, phase: 'ready', installed: true, runnerReady: true }).includes('100%')
  );

  const root = process.cwd();
  const offlineRs = fs.readFileSync(path.join(root, 'src-tauri/src/offline_models.rs'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const settingsTsx = fs.readFileSync(path.join(root, 'src/components/SettingsModal.tsx'), 'utf8');
  const appTsx = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

  assert.ok(offlineRs.includes('curl.exe') && offlineRs.includes('"-C"') && offlineRs.includes('CREATE_NO_WINDOW'));
  assert.ok(offlineRs.includes('tar.exe') && offlineRs.includes('sha256_file_hex'));
  assert.ok(offlineRs.includes('snaplite://model-pack-progress'));
  assert.ok(libRs.includes('get_offline_translation_pack_status'));
  assert.ok(libRs.includes('start_download_offline_translation_pack'));
  assert.ok(libRs.includes('cancel_offline_translation_pack_download'));
  assert.ok(libRs.includes('delete_offline_translation_pack'));
  assert.ok(libRs.includes('translate_with_local_pack'));
  assert.ok(settingsTsx.includes('offline-translation-pack-section'));
  assert.ok(appTsx.includes('shouldAutoTriggerSilentDownload'));
});

test('ocrPreprocessor upscales small UI crops, inverts dark backgrounds, and maps coordinates back 1:1', () => {
  // 1. 小尺寸 UI 截图自动 3x 超分 + 24px 静默白边
  const smallPlan = computeOcrPreprocessPlan(220, 90, 24);
  assert.equal(smallPlan.scale, 3);
  assert.equal(smallPlan.targetWidth, 220 * 3 + 48);
  assert.equal(smallPlan.targetHeight, 90 * 3 + 48);

  // 中等选区自动 2x 超分
  const midPlan = computeOcrPreprocessPlan(640, 460, 24);
  assert.equal(midPlan.scale, 2);

  // 2. 深色模式背景自动反相为白底黑字（消除暗色 IDE/终端截图识别率极差问题）
  const w = 8;
  const h = 8;
  const darkRgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    const isGlyph = i === 27 || i === 28;
    // 背景深灰 #121826，文字亮青蓝 #38BDF8
    darkRgba[i * 4] = isGlyph ? 56 : 18;
    darkRgba[i * 4 + 1] = isGlyph ? 189 : 24;
    darkRgba[i * 4 + 2] = isGlyph ? 248 : 38;
    darkRgba[i * 4 + 3] = 255;
  }
  const stats = enhanceRgbaForOcr(darkRgba, w, h);
  assert.equal(stats.invertedDarkBg, true);
  // 反相拉伸后：原本深色背景像素变为纯白 (255)，原本亮蓝字形像素变为深黑 (< 60)
  assert.equal(darkRgba[0], 255);
  assert.ok(darkRgba[27 * 4] < 60, `Expected glyph luma < 60, got ${darkRgba[27 * 4]}`);

  // 3. 坐标反算严格对齐原图空间
  const unmapped = mapOcrLinesToOriginalSpace(
    [
      {
        text: 'Warm Overlay',
        x: 24 + 30 * 3,
        y: 24 + 12 * 3,
        width: 120 * 3,
        height: 16 * 3,
      },
    ],
    smallPlan
  );
  assert.equal(unmapped[0].x, 30);
  assert.equal(unmapped[0].y, 12);
  assert.equal(unmapped[0].width, 120);
  assert.equal(unmapped[0].height, 16);
});

test('splitWideGapLines splits merged multi-column OCR lines and simulated desktop spatial OCR extracts text lines', () => {
  const split = splitWideGapLines([
    {
      text: 'Binary Size   < 4.2 MB',
      x: 20,
      y: 40,
      width: 260,
      height: 18,
      words: [
        { text: 'Binary', x: 20, y: 40, width: 46, height: 18 },
        { text: 'Size', x: 72, y: 40, width: 32, height: 18 },
        { text: '< 4.2 MB', x: 210, y: 40, width: 70, height: 18 },
      ],
    },
  ]);
  assert.equal(split.length, 2);
  assert.equal(split[0].text, 'Binary Size');
  assert.equal(split[1].text, '< 4.2 MB');

  const sceneLines = extractSimulatedSceneOcrLines(1440, 900, {
    x: 40,
    y: 40,
    width: 1320,
    height: 800,
  });
  assert.ok(sceneLines.length >= 6);
  assert.ok(sceneLines.some((l) => l.text.includes('PlatformCaptureBackend')));
  assert.ok(sceneLines.some((l) => l.text.includes('Warm Overlay Latency')));

  const multiWinDoc = formatOcrLinesToDocument(sceneLines, 1320, 800);
  // 左侧代码与右侧监控标题必须分栏独立还原，绝不可串在同一行
  assert.equal(
    multiWinDoc.markdown.includes('PlatformCaptureBackend { Warm Overlay Latency'),
    false
  );
  assert.ok(multiWinDoc.paragraphs.filter((p) => !p.isCode).length >= 8);
});

test('localTranslator never hangs in loading when Translator API is unavailable, downloadable, or stalled', async () => {
  // 1. raceWithTimeoutAndAbort 必须在超时阈值内果断拒绝永久挂起的 Promise
  const neverSettled = new Promise<string>(() => {});
  await assert.rejects(
    () => raceWithTimeoutAndAbort(neverSettled, 60, undefined, '预期超时中断'),
    /预期超时中断/
  );

  // 2. 内置离线词典短语秒译
  const zhOut = translateTextsWithBuiltinLexicon(
    ['Frame Latency & Memory Telemetry', 'Save As'],
    'en',
    'zh-Hans'
  );
  assert.ok(zhOut[0].includes('延迟') && zhOut[0].includes('遥测'));
  assert.equal(zhOut[1], '另存为');

  // 3. 模拟 WebView2 中 Translator.availability 返回 'downloadable' 且 create() 永久挂起的真实故障场景
  const g = globalThis as unknown as { Translator?: unknown };
  const prevTranslator = g.Translator;
  try {
    g.Translator = {
      availability: async () => 'downloadable',
      create: () => new Promise(() => {}), // 若被错误调用将永久卡死
    };
    const t0 = Date.now();
    const res = await translateTextsLocally(['Warm Overlay Latency'], 'zh-CN');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `translateTextsLocally must not hang, took ${elapsed}ms`);
    assert.equal(res.usedFallbackLexicon, true);
    assert.equal(res.translations[0], '预热覆盖层延迟');
  } finally {
    if (prevTranslator === undefined) {
      delete g.Translator;
    } else {
      g.Translator = prevTranslator;
    }
  }
});

test('scroll capture passthrough and 2-deck grouped toolbar contracts hold', () => {
  const root = process.cwd();
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const bridgeTs = fs.readFileSync(path.join(root, 'src/utils/captureBridge.ts'), 'utf8');
  const scrollTsx = fs.readFileSync(path.join(root, 'src/components/ScrollCaptureOverlay.tsx'), 'utf8');
  const overlayTsx = fs.readFileSync(path.join(root, 'src/components/CaptureOverlay.tsx'), 'utf8');

  assert.ok(libRs.includes('fn set_overlay_scroll_capture_mode'));
  assert.ok(bridgeTs.includes('setOverlayScrollCaptureMode'));
  assert.ok(scrollTsx.includes('setOverlayScrollCaptureMode'));
  assert.ok(scrollTsx.includes('scroll-capture-live-viewport'));
  assert.ok(overlayTsx.includes('image/png'));
  assert.ok(overlayTsx.includes('annotation-deck') && overlayTsx.includes('workflow-deck'));
});

test('ocrPostProcessor repairs monospace split words, pipe misreads, and case flips while preserving valid code and camelCase', () => {
  // 1. 用户真实反馈回归用例：GitHub Release 行内代码胶囊拆字 + 竖线误识 + 大小写翻转
  assert.equal(
    repairLatinOcrText('- 1 commit tO m a | n since thiS release'),
    '- 1 commit to main since this release'
  );
  assert.equal(
    normalizeOcrLineText('- 1 commit tO m a | n since thiS release'),
    '- 1 commit to main since this release'
  );

  // 2. 复杂英文 / 版本号 / 词内竖线混淆修复
  assert.equal(
    repairLatinOcrText('2 cOmmitS tO m a s t e r sInce v 0 . 2 . 3 releaSe'),
    '2 commits to master since v0.2.3 release'
  );
  assert.equal(
    repairLatinOcrText('Merged p u | l request |ntO m a | n'),
    'Merged pull request into main'
  );
  assert.equal(repairLatinOcrText('bu|ld f|ag g | t'), 'build flag git');

  // 3. 绝不误改真实代码运算符、联合类型、驼峰变量名、专有名词与全大写缩写
  assert.equal(repairLatinOcrText('const mask = a | b;'), 'const mask = a | b;');
  assert.equal(repairLatinOcrText('const ok = a || b;'), 'const ok = a || b;');
  assert.equal(repairLatinOcrText('type Val = string|number;'), 'type Val = string|number;');
  assert.equal(
    repairLatinOcrText('useState captureBridge PlatformCaptureBackend clientX originY macOS WebGL OCR API'),
    'useState captureBridge PlatformCaptureBackend clientX originY macOS WebGL OCR API'
  );

  // 4. 词框级单字符碎片重组
  const repairedLines = repairOcrLinesAccuracy([
    {
      text: '1 commit tO m a | n',
      x: 10,
      y: 20,
      width: 200,
      height: 18,
      words: [
        { text: '1', x: 10, y: 20, width: 10, height: 18 },
        { text: 'commit', x: 26, y: 20, width: 52, height: 18 },
        { text: 'tO', x: 84, y: 20, width: 18, height: 18 },
        { text: 'm', x: 110, y: 20, width: 10, height: 18 },
        { text: 'a', x: 123, y: 20, width: 9, height: 18 },
        { text: '|', x: 135, y: 20, width: 5, height: 18 },
        { text: 'n', x: 143, y: 20, width: 9, height: 18 },
      ],
    },
  ]);
  assert.equal(repairedLines[0].text, '1 commit to main');
  assert.equal(
    repairedLines[0].words?.map((w) => w.text).join(' '),
    '1 commit to main'
  );
});

test('fuseDualEngineOcrLines fuses CJK + English OCR engines and non-destructive 2x wide preprocessing preserves code pill contrast', () => {
  // 1. 纯英文行：英文辅引擎完整替换中文引擎劣化的识别结果
  const pureEnFused = fuseDualEngineOcrLines(
    [
      {
        text: '- 1 commit tO m a | n since thiS release',
        x: 20,
        y: 30,
        width: 310,
        height: 20,
      },
    ],
    [
      {
        text: '- 1 commit to main since this release',
        x: 20,
        y: 30,
        width: 310,
        height: 20,
      },
    ]
  );
  assert.equal(pureEnFused.length, 1);
  assert.equal(pureEnFused[0].text, '- 1 commit to main since this release');

  // 2. 中英混排行：保留中文引擎识别的汉字词框，在非中文区间无缝拼接英文引擎词框
  const mixedFused = fuseDualEngineOcrLines(
    [
      {
        text: '向 m a | n 分支提交了 1 cOmmit',
        x: 10,
        y: 60,
        width: 260,
        height: 20,
        words: [
          { text: '向', x: 10, y: 60, width: 18, height: 20 },
          { text: 'm', x: 34, y: 60, width: 10, height: 20 },
          { text: 'a', x: 46, y: 60, width: 9, height: 20 },
          { text: '|', x: 57, y: 60, width: 5, height: 20 },
          { text: 'n', x: 64, y: 60, width: 10, height: 20 },
          { text: '分支提交了', x: 80, y: 60, width: 90, height: 20 },
          { text: '1', x: 176, y: 60, width: 10, height: 20 },
          { text: 'cOmmit', x: 192, y: 60, width: 62, height: 20 },
        ],
      },
    ],
    [
      {
        text: 'main 1 commit',
        x: 34,
        y: 60,
        width: 220,
        height: 20,
        words: [
          { text: 'main', x: 34, y: 60, width: 40, height: 20 },
          { text: '1', x: 176, y: 60, width: 10, height: 20 },
          { text: 'commit', x: 192, y: 60, width: 62, height: 20 },
        ],
      },
    ]
  );
  assert.equal(normalizeOcrLineText(mixedFused[0].text), '向 main 分支提交了 1 commit');
  assert.ok(scoreOcrLinesQuality(pureEnFused) > 15);

  // 3. 1080p 大宽度选区（如 1600x500）依然获得完整 2x 超分，而非退化回 1x
  const widePlan = computeOcrPreprocessPlan(1600, 500, 24);
  assert.equal(widePlan.scale, 2);

  // 4. 浅灰底行内代码胶囊 (#EFF1F3 = 241) 不被硬白场截断抹平，保留柔和灰阶边界
  const pillRgba = new Uint8ClampedArray(4 * 4);
  // 像素 0: 纯白底 #FFFFFF, 像素 1: GitHub 灰底代码胶囊 #EFF1F3, 像素 2: 文字深灰 #24292F, 像素 3: 纯白底 #FFFFFF
  pillRgba.set([
    255, 255, 255, 255,
    239, 241, 243, 255,
    36, 41, 47, 255,
    255, 255, 255, 255,
  ]);
  const pillStats = enhanceRgbaForOcr(pillRgba, 4, 1);
  assert.equal(pillStats.invertedDarkBg, false);
  assert.equal(pillRgba[0], 255);
  assert.ok(
    pillRgba[4] >= 235 && pillRgba[4] < 252,
    `Inline code pill background should retain soft gray contrast (<252), got ${pillRgba[4]}`
  );
  assert.ok(pillRgba[8] < 50);
});

test('smartTranslator deduplicates repeated UI labels, rejects quota/HTML poison responses, and offline sentence engine translates GitHub lines cleanly', () => {
  const plan = deduplicateTranslationUnits(['Save As', '  ', 'Cancel', 'Save As', 'Cancel']);
  assert.deepEqual(plan.uniqueTexts, ['Save As', 'Cancel']);
  assert.deepEqual(plan.indexMap, [0, -1, 1, 0, 1]);

  assert.equal(isValidNeuralTranslationText('已保存更改'), true);
  assert.equal(
    isValidNeuralTranslationText('MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY'),
    false
  );
  assert.equal(isValidNeuralTranslationText('<!DOCTYPE html><html>Captcha</html>'), false);

  const gtxParsed = parseGtxBatchResponse(
    [
      [
        ['自此版本发布以来提交了 1 次更改\n[[[SNAPLITE_SEG]]]\n', 'src1'],
        ['拉取请求已合并', 'src2'],
      ],
      null,
      'en',
    ],
    2
  );
  assert.ok(gtxParsed);
  assert.deepEqual(gtxParsed.translations, ['自此版本发布以来提交了 1 次更改', '拉取请求已合并']);
  assert.equal(gtxParsed.detectedLang, 'en');

  const offlineOut = translateTextsWithBuiltinLexicon(
    [
      '- 1 commit to main since this release',
      'Sign in to view all pull requests',
      'cargo build --release (x86_64-pc-windows-msvc)',
      '$ cargo build --release --target x86_64-pc-windows-msvc',
    ],
    'en',
    'zh-Hans'
  );
  assert.equal(offlineOut[0], '- 自此版本发布以来向 main 分支提交了 1 次更改');
  // 确保普通介词 in 绝不会被误译为「耗时」
  assert.equal(offlineOut[1].includes('耗时'), false);
  assert.ok(offlineOut[1].includes('登录') && offlineOut[1].includes('拉取请求'));
  // 确保 CLI 参数与平台三元组不被误拆为「--版本」或「窗口」
  assert.ok(offlineOut[2].includes('--release'));
  assert.ok(offlineOut[2].includes('x86_64-pc-windows-msvc'));
  assert.equal(offlineOut[2].includes('--版本'), false);
  assert.equal(offlineOut[2].includes('窗口'), false);
  assert.equal(offlineOut[3], '$ cargo build --release --target x86_64-pc-windows-msvc');
});

test('fitTranslationBlocksNonOverlapping clamps vertically stacked translated blocks so neighbors never collide', () => {
  const layouts = fitTranslationBlocksNonOverlapping(
    [
      {
        box: [100, 50, 160, 450], // y ≈ 20..32 (12px raw -> ~16px box)
        original: 'Short header',
        translated: '这是一段非常长且在窄框内原本会向下折成三四行从而盖住下方相邻文本行的测试译文内容',
      },
      {
        box: [190, 50, 250, 450], // y ≈ 38..50
        original: 'Second row right below',
        translated: '紧贴在正下方的第二行译文',
      },
    ],
    400,
    200
  );

  assert.equal(layouts.length, 2);
  assert.ok(
    layouts[0].y + layouts[0].height <= layouts[1].y + 1,
    `Top block bottom (${layouts[0].y + layouts[0].height}) must not overlap second block top (${layouts[1].y})`
  );
});

test('detectStaticTopBottomBands and findVerticalScrollShift accurately align scrolled frames with sticky top header and sticky bottom footer', () => {
  const w = 64;
  const h = 220;
  const headerH = 32;
  const footerH = 24;
  const trueShift = 54;

  // 构造连续虚拟文档纹理行（避免周期重复导致歧义）
  const docRowLuma = (docY: number, x: number): number =>
    ((docY * 37 + x * 13 + ((docY >> 2) * 53)) & 0xff);

  const buildStickyViewportRgba = (scrollOffset: number): Uint8ClampedArray => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let v: number;
        if (y < headerH) {
          // 固定粘性顶栏
          v = (y * 19 + x * 7) & 0xff;
        } else if (y >= h - footerH) {
          // 固定粘性底栏
          v = ((h - y) * 23 + x * 11) & 0xff;
        } else {
          // 中间真实滚动文档区
          v = docRowLuma(y - headerH + scrollOffset, x);
        }
        const p = (y * w + x) * 4;
        rgba[p] = v;
        rgba[p + 1] = v;
        rgba[p + 2] = v;
        rgba[p + 3] = 255;
      }
    }
    return rgba;
  };

  const frame0 = rgbaToCompactGrayFrame(buildStickyViewportRgba(0), w, h);
  const frame1 = rgbaToCompactGrayFrame(buildStickyViewportRgba(trueShift), w, h);

  const bands = detectStaticTopBottomBands(frame0, frame1);
  assert.ok(bands.stickyHeaderPx >= headerH, `Expected stickyHeaderPx >= ${headerH}, got ${bands.stickyHeaderPx}`);
  assert.ok(bands.stickyFooterPx >= footerH, `Expected stickyFooterPx >= ${footerH}, got ${bands.stickyFooterPx}`);

  const match = findVerticalScrollShift(frame0, frame1);
  assert.equal(match.isDuplicate, false);
  assert.equal(match.matched, true);
  assert.equal(match.shiftPx, trueShift);
});

test('VisionCompanionPanel docking and Snow Shot Win32 scroll/translation contracts hold', () => {
  // 1. 右侧空间充足时默认停靠在选区右侧
  const rightDock = computeVisionCompanionPosition(
    { x: 120, y: 100, width: 500, height: 320 },
    { width: 1440, height: 900 }
  );
  assert.equal(rightDock.left, 120 + 500 + 14);

  // 2. 选区靠近右边缘时自动翻转停靠到选区左侧
  const leftDock = computeVisionCompanionPosition(
    { x: 820, y: 100, width: 540, height: 320 },
    { width: 1440, height: 900 }
  );
  assert.ok(leftDock.left < 820);

  // 3. 架构契约检查：免密钥多源神经翻译桥 + 图上 OCR 交互文字框 + Z 序滚轮路由 + 捕获防污染
  const root = process.cwd();
  const offlineRs = fs.readFileSync(path.join(root, 'src-tauri/src/offline_models.rs'), 'utf8');
  const winRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/windows.rs'), 'utf8');
  const companionTsx = fs.readFileSync(path.join(root, 'src/components/VisionCompanionPanel.tsx'), 'utf8');
  const overlayTsx = fs.readFileSync(path.join(root, 'src/components/CaptureOverlay.tsx'), 'utf8');

  assert.ok(offlineRs.includes('translate_texts_via_free_endpoints'));
  assert.ok(winRs.includes('find_scrollable_target_window_at') && winRs.includes('WDA_EXCLUDEFROMCAPTURE'));
  assert.ok(companionTsx.includes('ocr-result-panel') && companionTsx.includes('translation-control-strip'));
  assert.ok(overlayTsx.includes('ocr-image-line-box') && overlayTsx.includes('VisionCompanionPanel'));
});

test('Phase 1 P0: createPixelSnapshotFromRgba zero-copy wraps raw RGBA bytes and validates dimensions', () => {
  const buf = new ArrayBuffer(2 * 2 * 4);
  const view = new Uint8ClampedArray(buf);
  // Pixel (0,0) = #123456, Pixel (1,0) = #abcdef, Pixel (0,1) = #ff0088, Pixel (1,1) = #00ff44
  view.set([0x12, 0x34, 0x56, 255, 0xab, 0xcd, 0xef, 255, 0xff, 0x00, 0x88, 255, 0x00, 0xff, 0x44, 255]);

  const snap = createPixelSnapshotFromRgba(buf, 2, 2);
  assert.ok(snap !== null);
  assert.equal(snap.width, 2);
  assert.equal(snap.height, 2);
  assert.equal(snap.data.buffer, buf, '应直接零拷贝包装底层 ArrayBuffer');

  assert.deepEqual(samplePixelFromSnapshot(snap, 0, 0), { r: 0x12, g: 0x34, b: 0x56 });
  assert.deepEqual(samplePixelFromSnapshot(snap, 1, 0), { r: 0xab, g: 0xcd, b: 0xef });
  assert.deepEqual(samplePixelFromSnapshot(snap, 0, 1), { r: 0xff, g: 0x00, b: 0x88 });
  assert.deepEqual(samplePixelFromSnapshot(snap, 1, 1), { r: 0x00, g: 0xff, b: 0x44 });

  // 字节数不匹配或尺寸非法时必须安全返回 null
  assert.equal(createPixelSnapshotFromRgba(buf, 3, 2), null);
  assert.equal(createPixelSnapshotFromRgba(buf, 0, 2), null);
  assert.equal(createPixelSnapshotFromRgba(buf, 2, -1), null);
});

test('Phase 1 P0: F1 binary RGBA IPC, reusable GDI buffer, Ref-driven cursor tracker & idle main window contracts', () => {
  const root = process.cwd();
  const winRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/windows.rs'), 'utf8');
  const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
  const modRs = fs.readFileSync(path.join(root, 'src-tauri/src/platform/mod.rs'), 'utf8');
  const bridgeTs = fs.readFileSync(path.join(root, 'src/utils/captureBridge.ts'), 'utf8');
  const appTsx = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const overlayTsx = fs.readFileSync(path.join(root, 'src/components/CaptureOverlay.tsx'), 'utf8');
  const trackerTsx = fs.readFileSync(path.join(root, 'src/components/OverlayCursorTracker.tsx'), 'utf8');
  const magnifierTsx = fs.readFileSync(path.join(root, 'src/components/PixelMagnifier.tsx'), 'utf8');
  const settingsTsx = fs.readFileSync(path.join(root, 'src/components/SettingsModal.tsx'), 'utf8');

  // Task 1.1: Rust reusable GDI buffer + raw RGBA capture + binary IPC + parallel window enum
  assert.ok(modRs.includes('pub struct RawCaptureFrame') && modRs.includes('fn capture_screen_raw'));
  assert.ok(
    winRs.includes('screen_capture_buf: Mutex<Option<GdiCaptureBuffer>>') &&
      winRs.includes('unsafe impl Send for GdiCaptureBuffer') &&
      winRs.includes('fn capture_screen_raw') &&
      winRs.includes('fn copy_bgra_to_rgba')
  );
  assert.ok(
    libRs.includes('struct PreparedOverlayMeta') &&
      libRs.includes('struct PreparedRawFrame') &&
      libRs.includes('fn consume_prepared_frame_bytes') &&
      libRs.includes('tauri::ipc::Response::new(frame.rgba)') &&
      libRs.includes('thread::scope') &&
      libRs.includes('capture_screen_raw(None)')
  );
  // Debug-only segmented timing logs in Rust & Frontend
  assert.ok(
    libRs.includes('#[cfg(debug_assertions)]') &&
      libRs.includes('F1_PRESSED -> CAPTURE_DONE') &&
      libRs.includes('F1_PRESSED -> WINDOW_SHOWN')
  );
  assert.ok(
    bridgeTs.includes('consume_prepared_frame_bytes') &&
      appTsx.includes('consumePreparedFrameBytes') &&
      appTsx.includes('putImageData') &&
      appTsx.includes('initialPixelSnapshot={preparedPixelSnapshot}') &&
      appTsx.includes('CANVAS_PAINTED')
  );

  // Task 1.2: CaptureOverlay zero full-screen getImageData on mount + deferred contentRegionIndex + Ref-driven cursor tracker
  assert.ok(!overlayTsx.includes('getOrCreatePixelSnapshot('), 'CaptureOverlay 首帧禁止调用整屏 getImageData');
  assert.ok(!overlayTsx.includes('setCursor('), 'CaptureOverlay 不得在 mousemove 热路径调用顶层 setCursor');
  assert.ok(
    overlayTsx.includes('OverlayCursorTracker') &&
      overlayTsx.includes('requestIdleCallback') &&
      overlayTsx.includes('buildContentRegionIndexFromCanvasDownsampled')
  );
  assert.ok(
    trackerTsx.includes('schedulePointer') &&
      trackerTsx.includes('translate3d(') &&
      magnifierTsx.includes('useImperativeHandle') &&
      magnifierTsx.includes('translate3d(')
  );

  // Task 1.3: Hidden main settings window energy-saving guard
  assert.ok(appTsx.includes('if (isDesktopMainWindow) return;'));
  assert.ok(settingsTsx.includes("document.visibilityState === 'hidden'"));
});



