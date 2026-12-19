import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { APP_VERSION, bumpBase10Version, compareVersions } from '../constants/version';
import { formatColorValue, hexToRgb, isLightColor, rgbToHex } from './color';
import {
  clampRectToViewport,
  computeFloatingToolbarPosition,
  findTopmostWindowAtPoint,
  normalizeRect,
  nudgeRect,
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
  resetUpdaterMemoryCache,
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
  assert.equal(APP_VERSION, '0.1.2');

  // 1. package.json 版本同步且严禁引入重型/违规依赖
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

  // 2. tauri.conf.json 与 Cargo.toml 版本同步 + 双窗配置校验
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8')
  );
  assert.equal(tauriConf.version, APP_VERSION);
  assert.equal(tauriConf.app.withGlobalTauri, true);
  const windowLabels = (tauriConf.app.windows as Array<{ label: string }>).map((w) => w.label);
  assert.deepEqual(windowLabels, ['main', 'capture-overlay']);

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
});
