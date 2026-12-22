/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Eye,
  EyeOff,
  Film,
  Layers,
  MonitorUp,
  Moon,
  Pin,
  Settings,
  Sun,
  Video,
} from 'lucide-react';
import { CaptureOverlay } from './components/CaptureOverlay';
import { PinLayer } from './components/PinLayer';
import { ScrollCaptureOverlay } from './components/ScrollCaptureOverlay';
import {
  MINI_RECORDING_PILL_HEIGHT,
  MINI_RECORDING_PILL_WIDTH,
  RecordingOverlay,
  computeInitialRecordingPillPosition,
  type RecordingLifecyclePhase,
} from './components/RecordingOverlay';
import {
  RECORDING_RESULT_TOAST_HEIGHT,
  RECORDING_RESULT_TOAST_WIDTH,
  RecordingResultModal,
} from './components/RecordingResultModal';
import {
  SettingsModal,
  isShortcutCaptureGuardActive,
} from './components/SettingsModal';
import { UpdateNotificationCard } from './components/UpdateNotificationCard';
import {
  HISTORY_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  clearPersistedHistory,
  loadPersistedHistory,
  loadPersistedSettings,
  removePersistedHistoryByFilePath,
  removePersistedHistoryEntry,
  savePersistedSettings,
  upsertPersistedHistoryEntry,
} from './constants/defaults';
import { APP_NAME, APP_VERSION } from './constants/version';
import type {
  AppSettings,
  CaptureRect,
  HistoryEntry,
  PinItem,
  RecordingFormat,
  RecordingResult,
  SettingsTabId,
  WindowRectInfo,
} from './types/snaplite';
import {
  captureBridge,
  dataUrlToUint8Array,
  isTauriDesktopRuntime,
  isTauriOverlayWindow,
  listenTauriEvent,
  registerWebDesktopCanvasSource,
  tryCaptureDisplayMediaFrame,
} from './utils/captureBridge';
import {
  getSimulatedDesktopWindows,
  renderSimulatedDesktopToCanvas,
} from './utils/desktopSceneRenderer';
import {
  logicalToPhysicalRect,
  normalizeWindowsToLogical,
} from './utils/geometry';
import { formatFileNameFromTemplate } from './utils/naming';
import { shouldAutoTriggerSilentDownload } from './utils/offlineModelManager';
import {
  createPixelSnapshotFromRgba,
  invalidatePixelSnapshot,
  setCachedPixelSnapshot,
  type PixelBufferSnapshot,
} from './utils/pixelBuffer';
import { matchesShortcut } from './utils/shortcuts';
import {
  checkForUpdates,
  getSkippedVersion,
  pickPreferredInstallerAsset,
  scheduleStartupUpdateCheck,
  setSkippedVersion,
  type UpdateCheckResult,
  type UpdateInstallPhase,
  type UpdateInstallProgress,
} from './utils/updater';

interface ActiveRecordingState {
  mode: RecordingFormat;
  rect: CaptureRect;
  phase: RecordingLifecyclePhase;
  countdownLeft: number;
  sessionId: string | null;
  elapsedMs: number;
  fps: number;
  gifScale: 1 | 0.75 | 0.5;
  showCursor: boolean;
  recordAudio: boolean;
  silentHidden: boolean;
}

export default function App() {
  const isDesktopRuntime = isTauriDesktopRuntime();
  const isOverlayWindow = isDesktopRuntime && isTauriOverlayWindow();
  const isDesktopMainWindow = isDesktopRuntime && !isOverlayWindow;

  const [settings, setSettings] = useState<AppSettings>(() => loadPersistedSettings());
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadPersistedHistory());
  const [isDarkResolved, setIsDarkResolved] = useState<boolean>(true);

  // 核心工作流状态
  const [captureOverlayState, setCaptureOverlayState] = useState<{
    open: boolean;
    intent: 'capture' | 'record';
  }>({ open: false, intent: 'capture' });

  const [capturableWindows, setCapturableWindows] = useState<WindowRectInfo[]>(() =>
    isDesktopRuntime ? [] : getSimulatedDesktopWindows(window.innerWidth, window.innerHeight)
  );
  const [customScreenFrame, setCustomScreenFrame] = useState<HTMLImageElement | null>(null);
  const [preparedPixelSnapshot, setPreparedPixelSnapshot] =
    useState<PixelBufferSnapshot | null>(null);

  const [pins, setPins] = useState<PinItem[]>([]);
  const [pinsHidden, setPinsHidden] = useState(false);

  const [recordingState, setRecordingState] = useState<ActiveRecordingState | null>(null);
  const [recordingResult, setRecordingResult] = useState<RecordingResult | null>(null);
  const [scrollCaptureRect, setScrollCaptureRect] = useState<CaptureRect | null>(null);

  const [settingsModal, setSettingsModal] = useState<{
    open: boolean;
    tab: SettingsTabId;
  }>({ open: isDesktopMainWindow, tab: 'general' });

  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updatePhase, setUpdatePhase] = useState<UpdateInstallPhase>('idle');
  const [updateProgress, setUpdateProgress] = useState<UpdateInstallProgress | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateCardVisible, setUpdateCardVisible] = useState(false);
  const [skippedUpdateVer, setSkippedUpdateVer] = useState<string | null>(() =>
    getSkippedVersion()
  );
  const updateInstallInFlightRef = useRef<boolean>(false);
  const updatePhaseRef = useRef<UpdateInstallPhase>('idle');
  updatePhaseRef.current = updatePhase;
  const toastTimerRef = useRef<number | null>(null);
  const desktopCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const paintedSnapshotRef = useRef<PixelBufferSnapshot | null>(null);
  const seqCounterRef = useRef<number>(1);
  const overlayLoadEpochRef = useRef<number>(0);
  const overlayActiveRef = useRef<boolean>(false);
  const overlayPresentTimerRef = useRef<number | null>(null);
  const overlayDisplayMetaRef = useRef<{
    originX: number;
    originY: number;
    scaleFactor: number;
  }>({
    originX: 0,
    originY: 0,
    scaleFactor: 1,
  });

  const cancelPendingOverlayPresent = useCallback(() => {
    overlayLoadEpochRef.current += 1;
    overlayActiveRef.current = false;
    if (overlayPresentTimerRef.current !== null) {
      window.clearTimeout(overlayPresentTimerRef.current);
      overlayPresentTimerRef.current = null;
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
    }, 2600);
  }, []);

  // 同步明暗主题到 <html>，且仅在主控窗 / Web 预览中持久化用户配置（避免覆盖层窗口反向写回旧配置）
  useEffect(() => {
    if (!isOverlayWindow) {
      savePersistedSettings(settings);
    }

    const resolveDark = () => {
      if (settings.theme === 'dark') return true;
      if (settings.theme === 'light') return false;
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
    };

    const applyTheme = () => {
      const dark = resolveDark();
      setIsDarkResolved(dark);
      const root = document.documentElement;
      if (dark) {
        root.classList.add('dark');
        root.style.backgroundColor = isOverlayWindow ? 'transparent' : '#0b0e14';
        root.style.colorScheme = 'dark';
      } else {
        root.classList.remove('dark');
        root.style.backgroundColor = isOverlayWindow ? 'transparent' : '#f4f6f9';
        root.style.colorScheme = 'light';
      }
    };

    applyTheme();
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    mq?.addEventListener?.('change', applyTheme);
    return () => mq?.removeEventListener?.('change', applyTheme);
  }, [settings, isOverlayWindow]);

  // 跨窗口实时同步历史记录与偏好设置（监听 Tauri 广播事件、storage 变更与窗口唤醒焦点）
  useEffect(() => {
    const syncFromStorage = () => {
      setHistory(loadPersistedHistory());
      if (isOverlayWindow) {
        setSettings(loadPersistedSettings());
      }
    };

    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key === HISTORY_STORAGE_KEY) {
        setHistory(loadPersistedHistory());
      }
      if (!e.key || e.key === SETTINGS_STORAGE_KEY) {
        setSettings(loadPersistedSettings());
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        syncFromStorage();
      }
    };

    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', syncFromStorage);
    document.addEventListener('visibilitychange', onVisibility);

    let unlistenHistory: (() => void) | null = null;
    if (isDesktopRuntime) {
      void listenTauriEvent('snaplite://history-updated', () => {
        setHistory(loadPersistedHistory());
      }).then((fn) => {
        unlistenHistory = fn;
      });
    }

    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', syncFromStorage);
      document.removeEventListener('visibilitychange', onVisibility);
      unlistenHistory?.();
    };
  }, [isDesktopRuntime, isOverlayWindow]);

  // 仅主窗口同步全局快捷键与托盘行为（彻底消除 capture-overlay 双窗竞态）
  useEffect(() => {
    if (!isDesktopRuntime) {
      registerWebDesktopCanvasSource(() => desktopCanvasRef.current);
    }
    if (isOverlayWindow) return;
    void captureBridge.registerGlobalShortcuts(settings.shortcuts);
    void captureBridge.setCloseToTray(settings.closeToTray);
  }, [isDesktopRuntime, isOverlayWindow, settings.shortcuts, settings.closeToTray]);

  const handleApplyUpdateResult = useCallback(
    (res: UpdateCheckResult, notifyIfUpToDate: boolean) => {
      setUpdateResult(res);
      if (res.status === 'update-available') {
        if (!updateInstallInFlightRef.current && updatePhaseRef.current !== 'ready-to-restart') {
          setUpdatePhase('available');
          setUpdateError(null);
          setUpdateCardVisible(true);
        }
        if (notifyIfUpToDate) {
          showToast(`发现新版本 v${res.latestVersion}`);
        }
      } else if (res.status === 'up-to-date') {
        if (!updateInstallInFlightRef.current && updatePhaseRef.current !== 'ready-to-restart') {
          setUpdatePhase('idle');
        }
        if (notifyIfUpToDate) {
          showToast(`当前 v${APP_VERSION} 已是最新版本`);
        }
      }
    },
    [showToast]
  );

  const handleCheckUpdates = useCallback(
    async (force: boolean) => {
      setCheckingUpdate(true);
      try {
        const res = await checkForUpdates({
          repo: settings.githubRepo,
          force,
        });
        handleApplyUpdateResult(res, force);
      } finally {
        setCheckingUpdate(false);
      }
    },
    [handleApplyUpdateResult, settings.githubRepo]
  );

  const handleSkipUpdateVersion = useCallback(
    (version: string | null) => {
      setSkippedVersion(version);
      setSkippedUpdateVer(version);
      if (version) {
        setUpdateResult((prev) =>
          prev ? { ...prev, status: 'skipped' } : prev
        );
        setUpdatePhase('idle');
        setUpdateCardVisible(false);
        showToast(`已跳过版本 v${version}`);
      }
    },
    [showToast]
  );

  const handleStartUpdateInstall = useCallback(async () => {
    if (!updateResult || updateInstallInFlightRef.current) return;
    const asset = pickPreferredInstallerAsset(updateResult.assets);
    if (!asset) {
      const msg = '未在当前版本中找到受信任的 Windows 安装包资源';
      setUpdatePhase('error');
      setUpdateError(msg);
      setUpdateCardVisible(true);
      showToast(msg);
      return;
    }

    updateInstallInFlightRef.current = true;
    setUpdateError(null);
    setUpdatePhase('downloading');
    setUpdateProgress({
      phase: 'downloading',
      version: updateResult.latestVersion,
      downloadedBytes: 0,
      totalBytes: asset.size || 0,
      percent: 1,
    });
    setUpdateCardVisible(true);

    try {
      const installRes = await captureBridge.downloadAndInstallUpdate({
        url: asset.browserDownloadUrl,
        assetName: asset.name,
        version: updateResult.latestVersion,
        expectedSha256: asset.sha256,
        totalBytes: asset.size,
        onProgress: (p) => {
          setUpdatePhase(p.phase);
          setUpdateProgress(p);
        },
      });
      if (installRes.ok) {
        setUpdatePhase('ready-to-restart');
        setUpdateProgress({
          phase: 'ready-to-restart',
          version: installRes.version || updateResult.latestVersion,
          downloadedBytes: asset.size || 0,
          totalBytes: asset.size || 0,
          percent: 100,
        });
        setUpdateCardVisible(true);
        showToast(`新版本 v${installRes.version || updateResult.latestVersion} 已在后台安装完成，点击「更新并重启」即可使用`);
      } else {
        const errMsg = installRes.error || '后台下载或安装失败，请稍后重试';
        setUpdatePhase('error');
        setUpdateError(errMsg);
        setUpdateCardVisible(true);
        showToast(errMsg);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '后台更新出现异常，请稍后重试';
      setUpdatePhase('error');
      setUpdateError(errMsg);
      setUpdateCardVisible(true);
      showToast(errMsg);
    } finally {
      updateInstallInFlightRef.current = false;
    }
  }, [showToast, updateResult]);

  const handleRestartToApplyUpdate = useCallback(async () => {
    try {
      const res = await captureBridge.restartToApplyUpdate();
      if (res.simulated) {
        const ver = updateProgress?.version || updateResult?.latestVersion || '';
        setUpdateCardVisible(false);
        showToast(`预览模式：桌面端将自动退出并启动新版本 v${ver}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '重启切换新版本失败';
      setUpdatePhase('error');
      setUpdateError(msg);
      setUpdateCardVisible(true);
      showToast(msg);
    }
  }, [showToast, updateProgress, updateResult]);

  // 桌面端启动时检查是否已有后台安装完毕待重启的新版本
  useEffect(() => {
    if (!isDesktopMainWindow) return;
    void captureBridge
      .getPendingUpdateRestart()
      .then((pending) => {
        if (!pending?.targetVersion) return;
        setUpdateResult((prev) =>
          prev ?? {
            status: 'update-available',
            currentVersion: APP_VERSION,
            latestVersion: pending.targetVersion,
            assets: [],
            checkedAt: Date.now(),
            fromCache: true,
          }
        );
        setUpdatePhase('ready-to-restart');
        setUpdateProgress({
          phase: 'ready-to-restart',
          version: pending.targetVersion,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 100,
        });
        setUpdateCardVisible(true);
      })
      .catch(() => {});
  }, [isDesktopMainWindow]);

  // 启动延迟 3s 单次更新检查（仅主窗口/Web 执行，默认关闭，且受 24h 冷却保护）
  useEffect(() => {
    if (isOverlayWindow) return;
    return scheduleStartupUpdateCheck(
      settings.autoCheckUpdates,
      settings.githubRepo,
      (res) => {
        handleApplyUpdateResult(res, false);
      }
    );
  }, [isOverlayWindow, settings.autoCheckUpdates, settings.githubRepo, handleApplyUpdateResult]);

  // 桌面端启动后延迟 5s 在后台静默下载轻量离线翻译包（不弹窗、不阻塞首次 F1 截图、支持断点续传）
  useEffect(() => {
    if (!isDesktopMainWindow || !settings.autoDownloadTranslationPack) return;
    const timer = window.setTimeout(() => {
      void captureBridge
        .getOfflineTranslationPackStatus()
        .then((status) => {
          if (shouldAutoTriggerSilentDownload(settings.autoDownloadTranslationPack, status)) {
            return captureBridge.startDownloadOfflineTranslationPack(
              settings.translationPackMirrorUrl
            );
          }
          return undefined;
        })
        .catch(() => {});
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [
    isDesktopMainWindow,
    settings.autoDownloadTranslationPack,
    settings.translationPackMirrorUrl,
  ]);

  // Web 预览模式首次启动展示轻量托盘就绪提示（桌面端由原生 Win32 右下角非抢焦点卡片承接）
  const startupNoticeShownRef = useRef(false);
  useEffect(() => {
    if (isDesktopRuntime || startupNoticeShownRef.current) return;
    startupNoticeShownRef.current = true;
    const pauseHint = settings.shortcuts.pauseRecording || 'F8';
    showToast(
      `SnapLite 已在托盘就绪 · 按 ${settings.shortcuts.startCapture} 截图 · 录制中 ${pauseHint} 暂停`
    );
  }, [
    isDesktopRuntime,
    settings.shortcuts.startCapture,
    settings.shortcuts.pauseRecording,
    showToast,
  ]);

  // 绘制桌面底图画布：
  // - 桌面端 main 设置窗：完全跳过挂载与绘制循环（0 CPU / 低内存常驻托盘）
  // - 桌面端 capture-overlay 覆盖层：原始 RGBA 帧由 loadPrepared 零解码 putImageData 直刷，尺寸变化时按需重绘，绝不跑定时器
  // - Web / AI Studio 沙箱预览模式：保持 10fps 轻量模拟桌面刷新以支持动态 GIF/MP4 录制演示
  useEffect(() => {
    if (isDesktopMainWindow) return;

    const drawFrame = () => {
      const canvas = desktopCanvasRef.current;
      if (!canvas) return;

      // 桌面端零拷贝 RGBA 帧已在 loadPrepared 中经 putImageData 直刷完成：避免重复拷贝或清空画布
      if (preparedPixelSnapshot) {
        if (
          paintedSnapshotRef.current !== preparedPixelSnapshot ||
          canvas.width !== preparedPixelSnapshot.width ||
          canvas.height !== preparedPixelSnapshot.height
        ) {
          canvas.width = preparedPixelSnapshot.width;
          canvas.height = preparedPixelSnapshot.height;
          const rawCtx = canvas.getContext('2d', { willReadFrequently: true });
          if (rawCtx) {
            const imgData = new ImageData(
              new Uint8ClampedArray(
                preparedPixelSnapshot.data.buffer as ArrayBuffer,
                preparedPixelSnapshot.data.byteOffset,
                preparedPixelSnapshot.data.byteLength
              ),
              preparedPixelSnapshot.width,
              preparedPixelSnapshot.height
            );
            rawCtx.putImageData(imgData, 0, 0);
            setCachedPixelSnapshot(canvas, preparedPixelSnapshot);
            paintedSnapshotRef.current = preparedPixelSnapshot;
          }
        }
        return;
      }

      const dpr = window.devicePixelRatio || 1;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const targetW = Math.round(vw * dpr);
      const targetH = Math.round(vh * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      if (customScreenFrame) {
        ctx.drawImage(customScreenFrame, 0, 0, vw, vh);
      } else if (!isDesktopRuntime) {
        renderSimulatedDesktopToCanvas(ctx, {
          width: vw,
          height: vh,
          dark: isDarkResolved,
          tickMs: performance.now(),
        });
      } else {
        ctx.clearRect(0, 0, vw, vh);
      }
      ctx.restore();
    };

    drawFrame();
    const timer = !isDesktopRuntime ? window.setInterval(drawFrame, 100) : null;
    const onResize = () => {
      if (!isDesktopRuntime) {
        setCapturableWindows(getSimulatedDesktopWindows(window.innerWidth, window.innerHeight));
      }
      drawFrame();
    };
    window.addEventListener('resize', onResize);
    return () => {
      if (timer !== null) {
        window.clearInterval(timer);
      }
      window.removeEventListener('resize', onResize);
    };
  }, [
    isDesktopMainWindow,
    isDesktopRuntime,
    isDarkResolved,
    customScreenFrame,
    preparedPixelSnapshot,
  ]);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const appendHistory = useCallback((entry: HistoryEntry) => {
    const merged = upsertPersistedHistoryEntry(entry);
    setHistory(merged);
    void captureBridge.notifyHistoryUpdated();
  }, []);

  const openCaptureOverlay = useCallback(
    async (intent: 'capture' | 'record' = 'capture') => {
      if (recordingState) return;
      // 桌面端主窗口点击截图/录制时，直接唤醒全屏预热透明覆盖层窗口
      if (isDesktopRuntime && !isOverlayWindow) {
        await captureBridge.triggerNativeCaptureOverlay(intent);
        return;
      }
      const wins = customScreenFrame
        ? []
        : await captureBridge.listCapturableWindows();
      setCapturableWindows(wins);
      setRecordingResult(null);
      setSettingsModal((prev) => ({ ...prev, open: false }));
      setCaptureOverlayState({ open: true, intent });
    },
    [recordingState, isDesktopRuntime, isOverlayWindow, customScreenFrame]
  );

  // Tauri 桌面端暖覆盖层窗口 (?overlay=1 / label=capture-overlay) 接收预抓取的全屏快照与高分屏窗口列表
  useEffect(() => {
    if (!isDesktopRuntime || !isOverlayWindow) return;
    let loading = false;

    const loadPrepared = async (fallbackIntent: 'capture' | 'record' = 'capture') => {
      if (loading) return;
      loading = true;
      try {
        setSettings(loadPersistedSettings());
        const prepared = await captureBridge.consumePreparedOverlay();
        if (!prepared) return;

        // 为本次快照分配独立代际，立即作废任何上一次未完成的绘制/显形回调
        cancelPendingOverlayPresent();
        const myEpoch = overlayLoadEpochRef.current;
        overlayActiveRef.current = true;
        const preparedSeq = prepared.seq;

        // 通过 Tauri v2 原生二进制 IPC 直取 32-bit RGBA ArrayBuffer（零 PNG 解码、零 Base64）
        const rawBuf = await captureBridge.consumePreparedFrameBytes(preparedSeq);
        if (!rawBuf || overlayLoadEpochRef.current !== myEpoch || !overlayActiveRef.current) {
          return;
        }

        const rgba = new Uint8ClampedArray(rawBuf);
        const snapshot = createPixelSnapshotFromRgba(rgba, prepared.width, prepared.height);
        if (!snapshot) return;

        // 清理上一次录制遗留的结果卡片状态，确保连续录制/截图不串态
        setRecordingResult(null);
        setRecordingState(null);

        const originX = prepared.originX ?? 0;
        const originY = prepared.originY ?? 0;
        const dpr = window.devicePixelRatio || 1;
        const viewportMatchesFrame =
          prepared.width > 0 &&
          window.innerWidth > 0 &&
          Math.abs(window.innerWidth * dpr - prepared.width) <= 64;
        const effectiveScale = viewportMatchesFrame
          ? prepared.width / window.innerWidth
          : prepared.scaleFactor || dpr || 1;

        overlayDisplayMetaRef.current = {
          originX,
          originY,
          scaleFactor: effectiveScale,
        };

        const logicalWindows = normalizeWindowsToLogical(
          prepared.windows,
          originX,
          originY,
          effectiveScale
        );

        const canvas = desktopCanvasRef.current;
        if (canvas) {
          if (canvas.width !== prepared.width || canvas.height !== prepared.height) {
            canvas.width = prepared.width;
            canvas.height = prepared.height;
          }
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            const imageData = new ImageData(rgba, prepared.width, prepared.height);
            ctx.putImageData(imageData, 0, 0);
            setCachedPixelSnapshot(canvas, snapshot);
            paintedSnapshotRef.current = snapshot;
          }
        }

        const canvasPaintedMs = Date.now();
        if (import.meta.env.DEV) {
          const f1Ms = prepared.perfF1PressedMs || canvasPaintedMs;
          const capMs = prepared.perfCaptureDoneMs || canvasPaintedMs;
          console.info(
            `[SnapLite Perf][seq=${preparedSeq}] F1_PRESSED->CAPTURE_DONE=${Math.max(0, capMs - f1Ms)}ms | CAPTURE_DONE->CANVAS_PAINTED=${Math.max(0, canvasPaintedMs - capMs)}ms | TOTAL_TO_PAINT=${Math.max(0, canvasPaintedMs - f1Ms)}ms (${prepared.width}x${prepared.height})`
          );
        }

        setCustomScreenFrame(null);
        setPreparedPixelSnapshot(snapshot);
        setCapturableWindows(logicalWindows);
        setCaptureOverlayState({
          open: true,
          intent: prepared.intent === 'record' ? 'record' : fallbackIntent,
        });

        // 使用不受隐藏窗口节流阻塞的极短定时器（4ms）完成 React 首帧提交后立即携带 seq 显形
        if (overlayPresentTimerRef.current !== null) {
          window.clearTimeout(overlayPresentTimerRef.current);
        }
        overlayPresentTimerRef.current = window.setTimeout(() => {
          overlayPresentTimerRef.current = null;
          if (overlayLoadEpochRef.current !== myEpoch || !overlayActiveRef.current) {
            return;
          }
          void captureBridge.presentPreparedOverlay(preparedSeq).then(() => {
            if (import.meta.env.DEV) {
              const shownMs = Date.now();
              const f1Ms = prepared.perfF1PressedMs || shownMs;
              console.info(
                `[SnapLite Perf][seq=${preparedSeq}] CANVAS_PAINTED->WINDOW_SHOWN=${Math.max(0, shownMs - canvasPaintedMs)}ms | F1_PRESSED->WINDOW_SHOWN=${Math.max(0, shownMs - f1Ms)}ms`
              );
            }
          });
        }, 4);
      } finally {
        loading = false;
      }
    };

    const onDomActivate = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      void loadPrepared(detail === 'record' ? 'record' : 'capture');
    };

    const onWakeFocus = () => {
      void loadPrepared('capture');
    };

    const onWakeVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadPrepared('capture');
      }
    };

    void loadPrepared('capture');
    window.addEventListener('snaplite:overlay-activate', onDomActivate);
    window.addEventListener('focus', onWakeFocus);
    document.addEventListener('visibilitychange', onWakeVisibility);

    let unlisten: (() => void) | null = null;
    void listenTauriEvent<string>('snaplite://overlay-activate', (intent) => {
      void loadPrepared(intent === 'record' ? 'record' : 'capture');
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      cancelPendingOverlayPresent();
      window.removeEventListener('snaplite:overlay-activate', onDomActivate);
      window.removeEventListener('focus', onWakeFocus);
      document.removeEventListener('visibilitychange', onWakeVisibility);
      unlisten?.();
    };
  }, [isDesktopRuntime, isOverlayWindow, cancelPendingOverlayPresent]);

  // 平滑无抖动退出选区：立即作废任何待显形定时器并隐藏原生窗口，再卸载 React 覆盖层 DOM 并释放大帧缓冲
  const closeCaptureOverlayCleanly = useCallback(async () => {
    cancelPendingOverlayPresent();
    if (isOverlayWindow) {
      void captureBridge.setOverlayScrollCaptureMode({ active: false });
      await captureBridge.hideCaptureOverlay();
      paintedSnapshotRef.current = null;
      invalidatePixelSnapshot(desktopCanvasRef.current);
      setPreparedPixelSnapshot(null);
    }
    setScrollCaptureRect(null);
    setCaptureOverlayState({ open: false, intent: 'capture' });
  }, [isOverlayWindow, cancelPendingOverlayPresent]);

  // 创建屏幕贴图（Pin）
  const createPinFromDataUrl = useCallback(
    async (dataUrl: string, rect: CaptureRect, addToHistory = true) => {
      const seq = seqCounterRef.current++;
      const meta = overlayDisplayMetaRef.current;
      const nativePinRect = isOverlayWindow
        ? logicalToPhysicalRect(rect, meta.originX, meta.originY, meta.scaleFactor)
        : rect;
      const title = formatFileNameFromTemplate(settings.namingTemplate, {
        type: 'Pin',
        width: nativePinRect.width,
        height: nativePinRect.height,
        seq,
      });

      cancelPendingOverlayPresent();
      if (isOverlayWindow) {
        void captureBridge.setOverlayScrollCaptureMode({ active: false });
        await captureBridge.hideCaptureOverlay();
      }
      setScrollCaptureRect(null);
      setCaptureOverlayState({ open: false, intent: 'capture' });

      const { pinId } = await captureBridge.pinImage({
        dataUrl,
        rect: nativePinRect,
        opacity: 1,
        scale: 1,
      });

      const newPin: PinItem = {
        pinId,
        dataUrl,
        rect: {
          // 严格贴在截图原始位置，零偏移
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: rect.width,
          height: rect.height,
        },
        naturalWidth: rect.width,
        naturalHeight: rect.height,
        scale: 1,
        opacity: 1,
        clickThrough: false,
        createdAt: Date.now(),
        title,
      };

      // 桌面端已由 Rust 创建真正的 Win32 Layered 位图置顶窗（支持四边四角拖拽缩放），无需再渲染 WebView 内 DOM 贴图
      if (!isDesktopRuntime) {
        setPins((prev) => [...prev, newPin]);
      }
      setPinsHidden(false);

      if (addToHistory) {
        const bytes = dataUrlToUint8Array(dataUrl);
        appendHistory({
          id: `hist_${Date.now()}_${seq}`,
          kind: 'screenshot',
          title,
          ext: 'png',
          width: rect.width,
          height: rect.height,
          sizeBytes: bytes.byteLength,
          createdAt: Date.now(),
          thumbnailUrl: dataUrl,
          previewUrl: dataUrl,
        });
      }
      showToast('已贴到屏幕（拖拽四周边缘缩放 · 滚轮微调 · 右键菜单）');
    },
    [settings.namingTemplate, isDesktopRuntime, isOverlayWindow, appendHistory, showToast, cancelPendingOverlayPresent]
  );

  // 复制截图并关闭选区
  const handleCopyAndClose = useCallback(
    async (dataUrl: string, rect: CaptureRect) => {
      const bytes = dataUrlToUint8Array(dataUrl);
      const copied = await captureBridge.copyImageToClipboard(bytes);
      const seq = seqCounterRef.current++;
      const title = formatFileNameFromTemplate(settings.namingTemplate, {
        type: 'Capture',
        width: rect.width,
        height: rect.height,
        seq,
      });

      appendHistory({
        id: `hist_${Date.now()}_${seq}`,
        kind: 'screenshot',
        title,
        ext: 'png',
        width: rect.width,
        height: rect.height,
        sizeBytes: bytes.byteLength,
        createdAt: Date.now(),
        thumbnailUrl: dataUrl,
        previewUrl: dataUrl,
      });

      await closeCaptureOverlayCleanly();
      showToast(
        copied
          ? `截图已复制到剪贴板 (${rect.width} × ${rect.height})`
          : `截图已归档至历史记录 (${rect.width} × ${rect.height})`
      );
    },
    [settings.namingTemplate, appendHistory, closeCaptureOverlayCleanly, showToast]
  );

  // 保存截图文件
  const handleSaveCaptureImage = useCallback(
    async (dataUrl: string, rect: CaptureRect) => {
      const bytes = dataUrlToUint8Array(dataUrl);
      const seq = seqCounterRef.current++;
      const defaultName = formatFileNameFromTemplate(settings.namingTemplate, {
        type: 'Capture',
        width: rect.width,
        height: rect.height,
        seq,
      });

      const res = await captureBridge.saveMediaFile({
        bytes,
        defaultName,
        ext: settings.imageFormat,
      });

      if (res.saved) {
        appendHistory({
          id: `hist_${Date.now()}_${seq}`,
          kind: 'screenshot',
          title: defaultName,
          ext: settings.imageFormat,
          width: rect.width,
          height: rect.height,
          sizeBytes: bytes.byteLength,
          createdAt: Date.now(),
          thumbnailUrl: dataUrl,
          previewUrl: dataUrl,
          filePath: res.path,
        });
        await closeCaptureOverlayCleanly();
        showToast(`已保存图片 ${res.path ?? defaultName}`);
      }
    },
    [
      settings.namingTemplate,
      settings.imageFormat,
      appendHistory,
      closeCaptureOverlayCleanly,
      showToast,
    ]
  );

  // 进入选框录制准备态（极简静默录制条，支持零 UI 纯静默录制或选区外可点击迷你停止胶囊）
  const handleEnterRegionRecording = useCallback(
    (mode: RecordingFormat, rect: CaptureRect) => {
      cancelPendingOverlayPresent();
      setCaptureOverlayState({ open: false, intent: 'capture' });
      setRecordingState({
        mode,
        rect,
        phase: 'ready',
        countdownLeft: settings.countdownSeconds,
        sessionId: null,
        elapsedMs: 0,
        fps: mode === 'gif' ? settings.gifDefaultFps : settings.mp4Fps,
        gifScale: settings.gifDefaultScale,
        showCursor: settings.recordShowCursor,
        recordAudio: mode === 'mp4' ? settings.recordSystemAudio : false,
        silentHidden: false,
      });
    },
    [settings, cancelPendingOverlayPresent]
  );

  const computePhysicalRecordingPillRect = useCallback((targetRect: CaptureRect) => {
    const meta = overlayDisplayMetaRef.current;
    const logicalPillPos = computeInitialRecordingPillPosition(
      targetRect,
      MINI_RECORDING_PILL_WIDTH,
      MINI_RECORDING_PILL_HEIGHT,
      window.innerWidth,
      window.innerHeight
    );
    return logicalToPhysicalRect(
      {
        x: logicalPillPos.x,
        y: logicalPillPos.y,
        width: MINI_RECORDING_PILL_WIDTH,
        height: MINI_RECORDING_PILL_HEIGHT,
      },
      meta.originX,
      meta.originY,
      meta.scaleFactor
    );
  }, []);

  const launchRecordingSession = useCallback(
    async (stateSnapshot: ActiveRecordingState) => {
      const meta = overlayDisplayMetaRef.current;
      const nativeRecordRect = isOverlayWindow
        ? logicalToPhysicalRect(
            stateSnapshot.rect,
            meta.originX,
            meta.originY,
            meta.scaleFactor
          )
        : stateSnapshot.rect;

      if (isOverlayWindow) {
        // 录制开始前先将覆盖层收缩为选区外 244x40 可点击停止小胶囊（或纯静默隐藏），
        // 既保证停止按钮 100% 可点击，又让录制区域完全无遮挡、不被 BitBlt 录进画面
        const physicalPillRect = computePhysicalRecordingPillRect(stateSnapshot.rect);
        await captureBridge.setOverlayRecordingPillMode({
          active: true,
          pillRect: physicalPillRect,
          silentHidden: stateSnapshot.silentHidden,
          recordRect: nativeRecordRect,
          paused: false,
        });
      }

      try {
        const { sessionId } = await captureBridge.startRecording({
          mode: stateSnapshot.mode,
          rect: nativeRecordRect,
          fps: stateSnapshot.fps,
          showCursor: stateSnapshot.showCursor,
          recordAudio: stateSnapshot.mode === 'mp4' ? stateSnapshot.recordAudio : false,
          outputDir: settings.videoSaveDir.trim() || settings.defaultSaveDir,
          gifScale: stateSnapshot.gifScale,
          mp4BitratePreset: settings.mp4BitratePreset,
        });
        setRecordingState((prev) =>
          prev
            ? {
                ...prev,
                phase: 'recording',
                sessionId,
                elapsedMs: 0,
              }
            : null
        );
        const pauseKey = settings.shortcuts.pauseRecording || 'F8';
        if (stateSnapshot.silentHidden) {
          if (isDesktopRuntime) {
            void captureBridge.notifyRecordingStatus({
              title: '已开始静默录制',
              subtitle: `托盘已切红点 · ${pauseKey} 暂停/继续 · 右键托盘停止`,
              durationMs: 2800,
              accentKind: 'recording',
            });
          } else {
            showToast(`已开始静默录制，按 ${pauseKey} 暂停/继续，或点击右下角停止`);
          }
        } else if (!isDesktopRuntime) {
          showToast(
            `正在录制 ${stateSnapshot.mode.toUpperCase()}${stateSnapshot.recordAudio ? '（含声音）' : ''} · 按 ${pauseKey} 暂停/继续`
          );
        }
      } catch (err) {
        setRecordingState(null);
        if (isOverlayWindow) {
          cancelPendingOverlayPresent();
          await captureBridge.hideCaptureOverlay();
        }
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`启动录制失败：${msg}`);
      }
    },
    [
      isOverlayWindow,
      isDesktopRuntime,
      computePhysicalRecordingPillRect,
      settings.videoSaveDir,
      settings.defaultSaveDir,
      settings.mp4BitratePreset,
      settings.shortcuts.pauseRecording,
      showToast,
      cancelPendingOverlayPresent,
    ]
  );

  const handleToggleSilentHidden = useCallback(() => {
    if (!recordingState) return;
    const nextSilent = !recordingState.silentHidden;
    setRecordingState((prev) => (prev ? { ...prev, silentHidden: nextSilent } : null));
    if (
      isOverlayWindow &&
      (recordingState.phase === 'recording' || recordingState.phase === 'paused')
    ) {
      const meta = overlayDisplayMetaRef.current;
      const nativeRecordRect = logicalToPhysicalRect(
        recordingState.rect,
        meta.originX,
        meta.originY,
        meta.scaleFactor
      );
      const physicalPillRect = computePhysicalRecordingPillRect(recordingState.rect);
      void captureBridge.setOverlayRecordingPillMode({
        active: true,
        pillRect: physicalPillRect,
        silentHidden: nextSilent,
        recordRect: nativeRecordRect,
        paused: recordingState.phase === 'paused',
      });
    }
    const pauseKey = settings.shortcuts.pauseRecording || 'F8';
    if (nextSilent) {
      if (isOverlayWindow && (recordingState.phase === 'recording' || recordingState.phase === 'paused')) {
        void captureBridge.notifyRecordingStatus({
          title: '已切换为静默录制',
          subtitle: `托盘已切红点 · ${pauseKey} 暂停/继续 · 右键托盘停止`,
          durationMs: 2600,
          accentKind: 'recording',
        });
      } else if (!isOverlayWindow) {
        showToast(
          recordingState.phase === 'recording' || recordingState.phase === 'paused'
            ? `已切换为静默录制，按 ${pauseKey} 暂停/继续，或点击右下角停止`
            : `已开启静默模式，开录后托盘将变为红点提示`
        );
      }
    }
  }, [
    recordingState,
    isOverlayWindow,
    computePhysicalRecordingPillRect,
    settings.shortcuts.pauseRecording,
    showToast,
  ]);

  const handleStartRecordingClick = useCallback(() => {
    if (!recordingState) return;
    if (settings.countdownSeconds > 0) {
      setRecordingState((prev) =>
        prev
          ? { ...prev, phase: 'countdown', countdownLeft: settings.countdownSeconds }
          : null
      );
    } else {
      void launchRecordingSession(recordingState);
    }
  }, [recordingState, settings.countdownSeconds, launchRecordingSession]);

  // 倒计时递减驱动
  useEffect(() => {
    if (!recordingState || recordingState.phase !== 'countdown') return;
    if (recordingState.countdownLeft <= 0) {
      void launchRecordingSession(recordingState);
      return;
    }
    const timer = window.setTimeout(() => {
      setRecordingState((prev) =>
        prev && prev.phase === 'countdown'
          ? { ...prev, countdownLeft: prev.countdownLeft - 1 }
          : prev
      );
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [recordingState, launchRecordingSession]);

  // 录制中轻量刷新计时器（MM:SS 展示粒度，500ms 刷新减少主线程重绘开销）
  useEffect(() => {
    if (!recordingState || recordingState.phase !== 'recording' || !recordingState.sessionId) {
      return;
    }
    const tick = window.setInterval(() => {
      setRecordingState((prev) => {
        if (!prev || prev.phase !== 'recording') return prev;
        return {
          ...prev,
          elapsedMs: prev.elapsedMs + 500,
        };
      });
    }, 500);
    return () => window.clearInterval(tick);
  }, [recordingState?.phase, recordingState?.sessionId]);

  const pausingRecordingRef = useRef(false);
  const handleTogglePauseRecording = useCallback(async () => {
    if (
      !recordingState?.sessionId ||
      (recordingState.phase !== 'recording' && recordingState.phase !== 'paused') ||
      pausingRecordingRef.current
    ) {
      return;
    }
    pausingRecordingRef.current = true;
    const willPause = recordingState.phase === 'recording';
    const pauseKey = settings.shortcuts.pauseRecording || 'F8';
    try {
      if (willPause) {
        await captureBridge.pauseRecording(recordingState.sessionId);
        setRecordingState((prev) => (prev ? { ...prev, phase: 'paused' } : null));
        if (isDesktopRuntime && recordingState.silentHidden) {
          void captureBridge.notifyRecordingStatus({
            title: '录制已暂停',
            subtitle: `按 ${pauseKey} 继续 · 右键托盘停止并保存`,
            durationMs: 2200,
            accentKind: 'info',
          });
        } else if (!isDesktopRuntime) {
          showToast(`已暂停录制，按 ${pauseKey} 继续`);
        }
      } else {
        await captureBridge.resumeRecording(recordingState.sessionId);
        setRecordingState((prev) => (prev ? { ...prev, phase: 'recording' } : null));
        if (isDesktopRuntime && recordingState.silentHidden) {
          void captureBridge.notifyRecordingStatus({
            title: '已继续录制',
            subtitle: `托盘已恢复红点 · ${pauseKey} 暂停 · 右键托盘停止`,
            durationMs: 2200,
            accentKind: 'recording',
          });
        } else if (!isDesktopRuntime) {
          showToast('已继续录制');
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`切换暂停失败：${msg}`);
    } finally {
      pausingRecordingRef.current = false;
    }
  }, [recordingState, settings.shortcuts.pauseRecording, isDesktopRuntime, showToast]);

  const stoppingRecordingRef = useRef(false);
  const handleStopRecording = useCallback(async () => {
    if (!recordingState?.sessionId || stoppingRecordingRef.current) return;
    stoppingRecordingRef.current = true;
    const current = recordingState;
    setRecordingState(null);
    try {
      const summary = await captureBridge.stopRecording(current.sessionId!);
      if (isOverlayWindow) {
        // 录制完成后将覆盖层置顶缩放到右上角轻量完成卡片（5s 自动关闭），确保连续多次录制均可看到
        await captureBridge.setOverlayResultToastMode({
          active: true,
          width: RECORDING_RESULT_TOAST_WIDTH,
          height: RECORDING_RESULT_TOAST_HEIGHT,
        });
      }
      const width = summary.width ?? current.rect.width;
      const height = summary.height ?? current.rect.height;
      const seq = seqCounterRef.current++;
      const title = formatFileNameFromTemplate(settings.namingTemplate, {
        type: summary.format === 'gif' ? 'GIF' : 'MP4',
        width,
        height,
        seq,
      });

      const fullResult: RecordingResult = {
        sessionId: current.sessionId!,
        filePath: summary.filePath,
        durationMs: summary.durationMs,
        sizeBytes: summary.sizeBytes,
        format: summary.format,
        width,
        height,
        previewUrl: summary.previewUrl,
        thumbnailUrl: summary.thumbnailUrl,
        bytes: summary.bytes,
        mimeType: summary.mimeType,
      };

      setRecordingResult(fullResult);
      if (isDesktopRuntime) {
        void captureBridge.notifyRecordingStatus({
          title: summary.format === 'gif' ? 'GIF 动图已保存' : 'MP4 视频已保存',
          subtitle: '点击此处打开文件所在位置',
          durationMs: 5000,
          openPath: summary.filePath,
          accentKind: 'success',
        });
      }
      appendHistory({
        id: `hist_${Date.now()}_${seq}`,
        kind: summary.format,
        title,
        ext: summary.format,
        width,
        height,
        sizeBytes: summary.sizeBytes,
        durationMs: summary.durationMs,
        createdAt: Date.now(),
        thumbnailUrl: summary.thumbnailUrl ?? '',
        previewUrl: summary.previewUrl ?? '',
        filePath: summary.filePath,
      });
    } catch (err) {
      if (isOverlayWindow) {
        await captureBridge.hideCaptureOverlay();
      }
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`保存录制失败：${msg}`);
    } finally {
      stoppingRecordingRef.current = false;
    }
  }, [recordingState, isOverlayWindow, isDesktopRuntime, settings.namingTemplate, appendHistory, showToast]);

  const handleCloseRecordingResult = useCallback(() => {
    cancelPendingOverlayPresent();
    setRecordingResult(null);
    if (isOverlayWindow) {
      void captureBridge.hideCaptureOverlay();
    }
  }, [isOverlayWindow, cancelPendingOverlayPresent]);

  // 监听原生托盘右键菜单与 F8 暂停键发来的暂停/停止录制信号
  const stopRecordingHandlerRef = useRef(handleStopRecording);
  useEffect(() => {
    stopRecordingHandlerRef.current = handleStopRecording;
  }, [handleStopRecording]);

  const pauseRecordingHandlerRef = useRef(handleTogglePauseRecording);
  useEffect(() => {
    pauseRecordingHandlerRef.current = handleTogglePauseRecording;
  }, [handleTogglePauseRecording]);

  useEffect(() => {
    if (!isDesktopRuntime) return;
    const onDomStop = () => {
      void stopRecordingHandlerRef.current();
    };
    const onDomPause = () => {
      void pauseRecordingHandlerRef.current();
    };
    window.addEventListener('snaplite:stop-recording', onDomStop);
    window.addEventListener('snaplite:toggle-pause-recording', onDomPause);

    let unlistenStop: (() => void) | null = null;
    let unlistenPause: (() => void) | null = null;
    void listenTauriEvent('snaplite://stop-recording', () => {
      void stopRecordingHandlerRef.current();
    }).then((fn) => {
      unlistenStop = fn;
    });
    void listenTauriEvent('snaplite://toggle-pause-recording', () => {
      void pauseRecordingHandlerRef.current();
    }).then((fn) => {
      unlistenPause = fn;
    });

    return () => {
      window.removeEventListener('snaplite:stop-recording', onDomStop);
      window.removeEventListener('snaplite:toggle-pause-recording', onDomPause);
      unlistenStop?.();
      unlistenPause?.();
    };
  }, [isDesktopRuntime]);

  const handleDiscardRecording = useCallback(async () => {
    if (recordingState?.sessionId) {
      try {
        await captureBridge.stopRecording(recordingState.sessionId);
      } catch {
        // 忽略清理异常
      }
    }
    setRecordingState(null);
    if (isOverlayWindow) {
      cancelPendingOverlayPresent();
      await captureBridge.hideCaptureOverlay();
    }
    showToast('已放弃本次选框录制');
  }, [recordingState, isOverlayWindow, showToast, cancelPendingOverlayPresent]);

  // Tauri 桌面端主窗口监听系统级全局快捷键回退事件（F3 历史贴图回退 / Shift+F3 显隐原生贴图）
  useEffect(() => {
    if (!isDesktopRuntime || isOverlayWindow) return;
    let unlisten: (() => void) | null = null;

    void listenTauriEvent<string>('snaplite://shortcut-action', (action) => {
      if (action === 'toggle-pins') {
        setPinsHidden((prev) => {
          const next = !prev;
          showToast(next ? '已临时隐藏全部屏幕贴图' : '已恢复显示屏幕贴图');
          return next;
        });
      } else if (action === 'quick-pin') {
        const latestHistory = loadPersistedHistory();
        const latestShot = latestHistory.find((h) => h.kind !== 'mp4' && h.previewUrl);
        if (latestShot) {
          void createPinFromDataUrl(
            latestShot.previewUrl,
            {
              x: 160,
              y: 120,
              width: latestShot.width,
              height: latestShot.height,
            },
            false
          );
        }
      }
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      unlisten?.();
    };
  }, [isDesktopRuntime, isOverlayWindow, createPinFromDataUrl, showToast]);

  // Web 预览模式全局键盘快捷键监听（桌面端已由 Rust 系统级热键与低级钩子接管）
  useEffect(() => {
    if (isDesktopRuntime) return;
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      // 在设置页录制新快捷键及结束后的冷却窗口内，绝对禁止触发截图或录制
      if (isShortcutCaptureGuardActive()) return;

      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (inEditable) return;

      // 正在录制中按暂停热键（默认 F8）：切换暂停 / 继续
      if (
        recordingState?.sessionId &&
        matchesShortcut(e, settings.shortcuts.pauseRecording || 'F8')
      ) {
        e.preventDefault();
        void handleTogglePauseRecording();
        return;
      }

      // 若用户额外配置了独立录制快捷键：录制进行中再次按下可直接停止并完成录制
      if (
        recordingState?.sessionId &&
        settings.shortcuts.startRegionRecord &&
        matchesShortcut(e, settings.shortcuts.startRegionRecord)
      ) {
        e.preventDefault();
        void handleStopRecording();
        return;
      }

      if (captureOverlayState.open || recordingState) return;

      if (matchesShortcut(e, settings.shortcuts.startCapture)) {
        e.preventDefault();
        void openCaptureOverlay('capture');
        return;
      }

      if (matchesShortcut(e, settings.shortcuts.startRegionRecord)) {
        e.preventDefault();
        void openCaptureOverlay('record');
        return;
      }

      if (matchesShortcut(e, settings.shortcuts.togglePinsVisibility)) {
        e.preventDefault();
        setPinsHidden((prev) => {
          const next = !prev;
          showToast(next ? '已临时隐藏全部屏幕贴图' : '已恢复显示屏幕贴图');
          return next;
        });
        return;
      }

      if (matchesShortcut(e, settings.shortcuts.quickPinClipboard)) {
        e.preventDefault();
        const latestShot = history.find((h) => h.kind !== 'mp4' && h.previewUrl);
        if (latestShot) {
          void createPinFromDataUrl(
            latestShot.previewUrl,
            {
              x: Math.round(window.innerWidth * 0.28),
              y: Math.round(window.innerHeight * 0.22),
              width: latestShot.width,
              height: latestShot.height,
            },
            false
          );
        } else {
          // 若尚无截图历史，直接截取当前代码编辑器演示窗贴图，让首次按 F3 也有即时反馈
          const demoWin = capturableWindows[0];
          if (demoWin) {
            void captureBridge.captureScreen(demoWin.rect).then((frame) => {
              void createPinFromDataUrl(frame.dataUrl, demoWin.rect, true);
            });
          }
        }
      }
    };

    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [
    isDesktopRuntime,
    captureOverlayState.open,
    recordingState,
    handleTogglePauseRecording,
    handleStopRecording,
    settings.shortcuts,
    openCaptureOverlay,
    history,
    createPinFromDataUrl,
    capturableWindows,
    showToast,
  ]);

  const handleUseBrowserDisplayMedia = async () => {
    const frame = await tryCaptureDisplayMediaFrame();
    if (!frame) {
      showToast('当前沙箱环境限制或已取消屏幕共享，继续使用高清模拟桌面源');
      return;
    }
    const img = new Image();
    img.src = frame.dataUrl;
    const applyLoadedFrame = () => {
      setPreparedPixelSnapshot(null);
      paintedSnapshotRef.current = null;
      invalidatePixelSnapshot(desktopCanvasRef.current);
      setCustomScreenFrame(img);
      showToast('已载入真实屏幕捕获帧，现在可拖框截图或录制');
    };
    if (typeof img.decode === 'function') {
      img.decode().then(applyLoadedFrame).catch(() => {
        if (img.complete) applyLoadedFrame();
        else img.onload = applyLoadedFrame;
      });
    } else {
      img.onload = applyLoadedFrame;
    }
  };

  const clickThroughPinsCount = pins.filter((p) => p.clickThrough).length;

  // 桌面端 main 窗口：仅渲染纯设置与历史中心（不挂载模拟桌面 Canvas，仅右键托盘「偏好设置...」时显示）
  if (isDesktopMainWindow) {
    return (
      <div className="relative h-screen w-screen overflow-hidden bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
        <SettingsModal
          standalone
          activeTab={settingsModal.tab}
          onSelectTab={(tab) => setSettingsModal({ open: true, tab })}
          settings={settings}
          onUpdateSettings={updateSettings}
          history={history}
          onRePinHistory={(entry) => {
            if (!entry.previewUrl && !entry.thumbnailUrl) return;
            void createPinFromDataUrl(
              entry.previewUrl || entry.thumbnailUrl,
              {
                x: 160,
                y: 120,
                width: entry.width,
                height: entry.height,
              },
              false
            );
          }}
          onCopyHistory={async (entry) => {
            const src = entry.previewUrl || entry.thumbnailUrl;
            if (!src.startsWith('data:')) {
              showToast('已复制该条目信息');
              return;
            }
            const ok = await captureBridge.copyImageToClipboard(dataUrlToUint8Array(src));
            showToast(ok ? '已从历史记录复制图像到剪贴板' : '复制图像失败，请尝试导出');
          }}
          onExportHistory={async (entry) => {
            const src = entry.previewUrl || entry.thumbnailUrl;
            if (!src) return;
            let bytes: Uint8Array;
            if (src.startsWith('data:')) {
              bytes = dataUrlToUint8Array(src);
            } else {
              const resp = await fetch(src);
              bytes = new Uint8Array(await resp.arrayBuffer());
            }
            const saved = await captureBridge.saveMediaFile({
              bytes,
              defaultName: entry.title,
              ext: entry.ext,
            });
            if (saved.saved) {
              showToast(`已导出 ${saved.path ?? entry.title}`);
            }
          }}
          onDeleteHistoryItem={(id) => {
            const next = removePersistedHistoryEntry(id);
            setHistory(next);
            void captureBridge.notifyHistoryUpdated();
          }}
          onClearHistory={() => {
            clearPersistedHistory();
            setHistory([]);
            void captureBridge.notifyHistoryUpdated();
            showToast('已清空全部历史记录');
          }}
          onTriggerCaptureFromEmpty={() => {
            void captureBridge.hideCurrentWindow();
            void openCaptureOverlay('capture');
          }}
          onHideToTray={() => {
            void captureBridge.hideCurrentWindow();
          }}
          onNotify={showToast}
          updateResult={updateResult}
          updatePhase={updatePhase}
          updateProgress={updateProgress}
          updateError={updateError}
          checkingUpdate={checkingUpdate}
          skippedVersion={skippedUpdateVer}
          onCheckUpdates={(force) => void handleCheckUpdates(force)}
          onStartUpdateInstall={() => void handleStartUpdateInstall()}
          onSkipUpdateVersion={handleSkipUpdateVersion}
          onRestartToApplyUpdate={() => void handleRestartToApplyUpdate()}
        />

        {settingsModal.tab !== 'about' && (
          <UpdateNotificationCard
            visible={updateCardVisible}
            result={updateResult}
            phase={updatePhase}
            progress={updateProgress}
            errorMessage={updateError}
            onStartDownload={() => void handleStartUpdateInstall()}
            onSkipVersion={() => {
              if (updateResult) {
                handleSkipUpdateVersion(updateResult.latestVersion);
              }
            }}
            onRestartNow={() => void handleRestartToApplyUpdate()}
            onOpenSettingsAbout={() => {
              setSettingsModal({ open: true, tab: 'about' });
              setUpdateCardVisible(false);
            }}
            onDismiss={() => setUpdateCardVisible(false)}
          />
        )}

        {toastMessage && (
          <div
            role="status"
            aria-live="polite"
            data-testid="snaplite-toast"
            className="pointer-events-none fixed bottom-5 left-5 z-50 rounded-lg border border-slate-300/80 bg-white/95 px-3.5 py-2 text-xs font-medium text-slate-800 shadow-lg backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:text-slate-100"
          >
            {toastMessage}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={`relative h-screen w-screen overflow-hidden ${
        isOverlayWindow
          ? 'bg-transparent text-slate-100'
          : 'bg-slate-100 text-slate-900 dark:bg-slate-950 dark:text-slate-100'
      }`}
    >
      {/* 1. 顶部极简三区导航栏（仅 Web 预览显示，全屏截图覆盖层窗口不渲染） */}
      {!isOverlayWindow && (
      <header className="relative z-20 flex h-12 items-center justify-between gap-8 border-b border-slate-200/90 bg-white/90 px-6 backdrop-blur-md dark:border-slate-800/90 dark:bg-slate-900/90">
        {/* Zone 1: 单一品牌词标 */}
        <a
          href="#workspace"
          onClick={(e) => {
            e.preventDefault();
            setSettingsModal((prev) => ({ ...prev, open: false }));
          }}
          className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 dark:text-white"
        >
          {APP_NAME}
        </a>

        {/* Zone 2: 4 个简洁单行文字导航链接 */}
        <nav
          aria-label="主工作区导航"
          className="hidden md:flex items-center gap-6 text-xs font-medium text-slate-600 dark:text-slate-300"
        >
          <button
            type="button"
            onClick={() => void openCaptureOverlay('capture')}
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0 dark:hover:text-white"
          >
            选区截图
          </button>
          <button
            type="button"
            onClick={() => void openCaptureOverlay('record')}
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0 dark:hover:text-white"
          >
            选框录制
          </button>
          <button
            type="button"
            onClick={() => setSettingsModal({ open: true, tab: 'history' })}
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0 dark:hover:text-white"
          >
            历史记录
          </button>
          <button
            type="button"
            onClick={() => setSettingsModal({ open: true, tab: 'general' })}
            className="hover:text-slate-900 hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0 dark:hover:text-white"
          >
            设置中心
          </button>
        </nav>

        {/* Zone 3: 单一主行动按钮 */}
        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={() => void openCaptureOverlay('capture')}
            className="rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-sky-500 whitespace-nowrap shrink-0"
          >
            开始截图 ({settings.shortcuts.startCapture})
          </button>
        </div>
      </header>
      )}

      {/* 2. 交互式桌面预览画布（覆盖层录制进行中自动隐藏静态快照以露出底层真实桌面） */}
      <main id="workspace" className={`relative w-full ${isOverlayWindow ? 'h-screen' : 'h-[calc(100vh-3rem)]'}`}>
        <canvas
          ref={desktopCanvasRef}
          data-testid="simulated-desktop-canvas"
          className={`fixed inset-0 z-0 h-screen w-screen ${
            isOverlayWindow && (recordingState || recordingResult || scrollCaptureRect)
              ? 'opacity-0 pointer-events-none'
              : ''
          }`}
        />

        {/* 右下角常驻极简托盘启动台胶囊（全屏覆盖层窗口或截图/录制过程中自动隐藏） */}
        {!isOverlayWindow && !captureOverlayState.open && !recordingState && (
          <section
            aria-label="桌面托盘快捷启动台"
            data-testid="tray-launchpad-dock"
            className="fixed bottom-5 right-5 z-20 flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-300/90 bg-white/92 p-1.5 text-xs text-slate-700 shadow-xl backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/92 dark:text-slate-200"
          >
            <button
              type="button"
              onClick={() => void openCaptureOverlay('capture')}
              className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium whitespace-nowrap hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Camera className="h-3.5 w-3.5 text-sky-500" />
              <span>截图 {settings.shortcuts.startCapture}</span>
            </button>

            <button
              type="button"
              onClick={() => void openCaptureOverlay('record')}
              className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium whitespace-nowrap hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Video className="h-3.5 w-3.5 text-emerald-500" />
              <span>
                录 MP4 / GIF
                {settings.shortcuts.startRegionRecord ? ` (${settings.shortcuts.startRegionRecord})` : ''}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                const demoWin = capturableWindows[0];
                if (demoWin) {
                  void captureBridge.captureScreen(demoWin.rect).then((frame) => {
                    void createPinFromDataUrl(frame.dataUrl, demoWin.rect, true);
                  });
                }
              }}
              className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium whitespace-nowrap hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Pin className="h-3.5 w-3.5 text-amber-500" />
              <span>
                一键贴图
                {settings.shortcuts.quickPinClipboard ? ` (${settings.shortcuts.quickPinClipboard})` : ''}
              </span>
            </button>

            {pins.length > 0 && (
              <button
                type="button"
                aria-label={pinsHidden ? '恢复显示全部贴图' : '隐藏全部贴图'}
                onClick={() => setPinsHidden((p) => !p)}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-mono text-[11px] tabular-nums whitespace-nowrap hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                {pinsHidden ? (
                  <EyeOff className="h-3.5 w-3.5 text-slate-400" />
                ) : (
                  <Eye className="h-3.5 w-3.5 text-sky-500" />
                )}
                <span>贴图 ({pins.length})</span>
              </button>
            )}

            {clickThroughPinsCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setPins((prev) =>
                    prev.map((p) => ({ ...p, clickThrough: false }))
                  );
                  pins.forEach((p) => {
                    if (p.clickThrough) {
                      void captureBridge.updatePin(p.pinId, { clickThrough: false });
                    }
                  });
                  showToast('已解除全部贴图的鼠标穿透锁定');
                }}
                className="flex items-center gap-1 rounded-lg bg-amber-500/15 px-2.5 py-1.5 font-medium text-amber-700 whitespace-nowrap hover:bg-amber-500/25 dark:text-amber-300"
              >
                <Layers className="h-3.5 w-3.5" />
                <span>解除穿透 ({clickThroughPinsCount})</span>
              </button>
            )}

            <div className="mx-0.5 h-4 w-px bg-slate-200 dark:bg-slate-700" />

            {customScreenFrame ? (
              <button
                type="button"
                onClick={() => {
                  setCustomScreenFrame(null);
                  setCapturableWindows(
                    getSimulatedDesktopWindows(window.innerWidth, window.innerHeight)
                  );
                  showToast('已切回内置多窗口模拟桌面场景');
                }}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sky-600 whitespace-nowrap hover:bg-slate-100 dark:text-sky-400 dark:hover:bg-slate-800"
              >
                <Film className="h-3.5 w-3.5" />
                <span>恢复模拟桌面</span>
              </button>
            ) : (
              <button
                type="button"
                title="调用浏览器 getDisplayMedia 捕获真实屏幕画面作为截图底图"
                onClick={() => void handleUseBrowserDisplayMedia()}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-slate-600 whitespace-nowrap hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <MonitorUp className="h-3.5 w-3.5" />
                <span>捕获真实屏幕</span>
              </button>
            )}

            <button
              type="button"
              aria-label={isDarkResolved ? '切换为浅色主题' : '切换为深色主题'}
              title={isDarkResolved ? '切换浅色主题' : '切换深色主题'}
              onClick={() =>
                updateSettings({ theme: isDarkResolved ? 'light' : 'dark' })
              }
              className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {isDarkResolved ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )}
            </button>

            <button
              type="button"
              aria-label="打开偏好设置与历史中心"
              title={`设置中心 (v${APP_VERSION})`}
              onClick={() => setSettingsModal({ open: true, tab: 'general' })}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
          </section>
        )}
      </main>

      {/* 3. 置顶屏幕贴图层（Pin Windows） */}
      <PinLayer
        pins={pins}
        pinsHidden={pinsHidden}
        settings={settings}
        onUpdatePin={(pinId, patch) => {
          setPins((prev) =>
            prev.map((p) => (p.pinId === pinId ? { ...p, ...patch } : p))
          );
          if (
            patch.opacity !== undefined ||
            patch.scale !== undefined ||
            patch.clickThrough !== undefined
          ) {
            void captureBridge.updatePin(pinId, {
              opacity: patch.opacity,
              scale: patch.scale,
              clickThrough: patch.clickThrough,
            });
          }
        }}
        onClosePin={(pinId) => {
          setPins((prev) => prev.filter((p) => p.pinId !== pinId));
          void captureBridge.closePin(pinId);
        }}
        onCloseAllPins={() => {
          pins.forEach((p) => void captureBridge.closePin(p.pinId));
          setPins([]);
          showToast('已关闭全部屏幕贴图');
        }}
        onCopyPin={async (pin) => {
          const bytes = dataUrlToUint8Array(pin.dataUrl);
          const ok = await captureBridge.copyImageToClipboard(bytes);
          showToast(ok ? '贴图已复制到剪贴板' : '已复制贴图引用');
        }}
        onSavePin={async (pin) => {
          const bytes = dataUrlToUint8Array(pin.dataUrl);
          const res = await captureBridge.saveMediaFile({
            bytes,
            defaultName: pin.title,
            ext: settings.imageFormat,
          });
          if (res.saved) {
            showToast(`贴图已另存为 ${res.path ?? pin.title}`);
          }
        }}
      />

      {/* 4. 选区截图、像素放大镜与矢量标注覆盖层 */}
      {captureOverlayState.open && (
        <CaptureOverlay
          sourceCanvas={desktopCanvasRef.current}
          initialPixelSnapshot={preparedPixelSnapshot}
          rawScreenImage={customScreenFrame}
          capturableWindows={capturableWindows}
          settings={settings}
          initialIntent={captureOverlayState.intent}
          isCustomScreenFrame={Boolean(customScreenFrame || preparedPixelSnapshot)}
          onCancel={() => {
            void closeCaptureOverlayCleanly();
          }}
          onCopyAndClose={(url, rect) => void handleCopyAndClose(url, rect)}
          onSaveImage={(url, rect) => void handleSaveCaptureImage(url, rect)}
          onPinSelection={(url, rect) => void createPinFromDataUrl(url, rect, true)}
          onStartRegionRecording={handleEnterRegionRecording}
          onStartScrollCapture={(rect) => {
            cancelPendingOverlayPresent();
            setCaptureOverlayState({ open: false, intent: 'capture' });
            setScrollCaptureRect(rect);
          }}
          onNotify={showToast}
        />
      )}

      {/* 4.5 滚动长截图与右侧实时拼接预览面板 */}
      {scrollCaptureRect && (
        <ScrollCaptureOverlay
          rect={scrollCaptureRect}
          sourceCanvas={desktopCanvasRef.current}
          isDesktopOverlay={isOverlayWindow}
          displayMeta={overlayDisplayMetaRef.current}
          onCopyAndClose={(dataUrl, size) => {
            void handleCopyAndClose(dataUrl, {
              x: scrollCaptureRect.x,
              y: scrollCaptureRect.y,
              width: size.width,
              height: size.height,
            });
          }}
          onSaveImage={(dataUrl, size) => {
            void handleSaveCaptureImage(dataUrl, {
              x: scrollCaptureRect.x,
              y: scrollCaptureRect.y,
              width: size.width,
              height: size.height,
            });
          }}
          onPinImage={(dataUrl, size) => {
            void createPinFromDataUrl(
              dataUrl,
              {
                x: scrollCaptureRect.x,
                y: scrollCaptureRect.y,
                width: Math.min(size.width, Math.round(window.innerWidth * 0.5)),
                height: Math.min(size.height, Math.round(window.innerHeight * 0.72)),
              },
              true
            );
          }}
          onCancel={() => {
            void closeCaptureOverlayCleanly();
          }}
          onNotify={showToast}
        />
      )}

      {/* 5. 选框录制（MP4 / GIF）极简控制条（支持静默隐藏、F8 暂停/继续与托盘状态联动） */}
      {recordingState && (
        <RecordingOverlay
          mode={recordingState.mode}
          rect={recordingState.rect}
          phase={recordingState.phase}
          countdownLeft={recordingState.countdownLeft}
          elapsedMs={recordingState.elapsedMs}
          fps={recordingState.fps}
          gifScale={recordingState.gifScale}
          showCursor={recordingState.showCursor}
          recordAudio={recordingState.recordAudio}
          silentHidden={recordingState.silentHidden}
          stopShortcutLabel={settings.shortcuts.startRegionRecord}
          pauseShortcutLabel={settings.shortcuts.pauseRecording || 'F8'}
          isDesktopOverlay={isOverlayWindow}
          onChangeMode={(mode) =>
            setRecordingState((prev) =>
              prev
                ? {
                    ...prev,
                    mode,
                    fps: mode === 'gif' ? settings.gifDefaultFps : settings.mp4Fps,
                    recordAudio: mode === 'mp4' ? settings.recordSystemAudio : false,
                  }
                : null
            )
          }
          onChangeFps={(fps) =>
            setRecordingState((prev) => (prev ? { ...prev, fps } : null))
          }
          onChangeGifScale={(gifScale) =>
            setRecordingState((prev) => (prev ? { ...prev, gifScale } : null))
          }
          onToggleCursor={() =>
            setRecordingState((prev) =>
              prev ? { ...prev, showCursor: !prev.showCursor } : null
            )
          }
          onToggleAudio={() =>
            setRecordingState((prev) =>
              prev ? { ...prev, recordAudio: !prev.recordAudio } : null
            )
          }
          onToggleSilentHidden={handleToggleSilentHidden}
          onTogglePause={() => void handleTogglePauseRecording()}
          onStartNow={handleStartRecordingClick}
          onStop={() => void handleStopRecording()}
          onDiscard={() => void handleDiscardRecording()}
        />
      )}

      {/* 6. 录制完成右上角轻量提示卡（5s 自动关闭，支持一键打开文件所在位置） */}
      {recordingResult && (
        <RecordingResultModal
          result={recordingResult}
          isDesktopOverlay={isOverlayWindow}
          onClose={handleCloseRecordingResult}
          onCopyPath={(filePath) => {
            void navigator.clipboard?.writeText?.(filePath).catch(() => {});
            showToast(`已复制文件路径：${filePath}`);
          }}
          onOpenFolder={(filePath) => {
            void captureBridge.openInFolder(filePath).then((opened) => {
              if (!opened) {
                const folder = filePath.replace(/[\\/][^\\/]+$/, '');
                showToast(`桌面端将定位资源管理器至：${folder}`);
              }
            });
          }}
          onPinResult={(res) => {
            if (res.previewUrl) {
              void createPinFromDataUrl(
                res.previewUrl,
                {
                  x: Math.round(window.innerWidth * 0.3),
                  y: Math.round(window.innerHeight * 0.24),
                  width: res.width,
                  height: res.height,
                },
                false
              );
              setRecordingResult(null);
            }
          }}
          onSaveAs={async (res) => {
            if (!res.bytes) {
              showToast(`文件已保存至 ${res.filePath}`);
              return;
            }
            const ext = res.format === 'gif' ? 'gif' : 'mp4';
            const saved = await captureBridge.saveMediaFile({
              bytes: res.bytes,
              defaultName: formatFileNameFromTemplate(settings.namingTemplate, {
                type: res.format === 'gif' ? 'GIF' : 'MP4',
                width: res.width,
                height: res.height,
              }),
              ext,
            });
            if (saved.saved) {
              showToast(`已导出 ${saved.path ?? `${res.format} 文件`}`);
            }
          }}
          onDiscard={(res) => {
            const next = removePersistedHistoryByFilePath(res.filePath);
            setHistory(next);
            void captureBridge.notifyHistoryUpdated();
            setRecordingResult(null);
            if (isOverlayWindow) {
              void captureBridge.hideCaptureOverlay();
            }
            showToast('已丢弃该条录制结果');
          }}
        />
      )}

      {/* 7. Web 预览设置与历史中心（关闭时模拟隐藏到系统托盘） */}
      {settingsModal.open && (
        <SettingsModal
          activeTab={settingsModal.tab}
          onSelectTab={(tab) => setSettingsModal({ open: true, tab })}
          settings={settings}
          onUpdateSettings={updateSettings}
          history={history}
          onRePinHistory={(entry) => {
            if (!entry.previewUrl && !entry.thumbnailUrl) return;
            void createPinFromDataUrl(
              entry.previewUrl || entry.thumbnailUrl,
              {
                x: Math.round(window.innerWidth * 0.25),
                y: Math.round(window.innerHeight * 0.2),
                width: Math.min(entry.width, 680),
                height: Math.min(entry.height, 480),
              },
              false
            );
            setSettingsModal((prev) => ({ ...prev, open: false }));
          }}
          onCopyHistory={async (entry) => {
            const src = entry.previewUrl || entry.thumbnailUrl;
            if (!src.startsWith('data:')) {
              showToast('已复制该条目信息');
              return;
            }
            const ok = await captureBridge.copyImageToClipboard(dataUrlToUint8Array(src));
            showToast(ok ? '已从历史记录复制图像到剪贴板' : '浏览器剪贴板受限，可使用导出功能');
          }}
          onExportHistory={async (entry) => {
            const src = entry.previewUrl || entry.thumbnailUrl;
            if (!src) return;
            let bytes: Uint8Array;
            if (src.startsWith('data:')) {
              bytes = dataUrlToUint8Array(src);
            } else {
              const resp = await fetch(src);
              bytes = new Uint8Array(await resp.arrayBuffer());
            }
            const saved = await captureBridge.saveMediaFile({
              bytes,
              defaultName: entry.title,
              ext: entry.ext,
            });
            if (saved.saved) {
              showToast(`已导出 ${saved.path ?? entry.title}`);
            }
          }}
          onDeleteHistoryItem={(id) => {
            const next = removePersistedHistoryEntry(id);
            setHistory(next);
            void captureBridge.notifyHistoryUpdated();
          }}
          onClearHistory={() => {
            clearPersistedHistory();
            setHistory([]);
            void captureBridge.notifyHistoryUpdated();
            showToast('已清空全部历史记录');
          }}
          onTriggerCaptureFromEmpty={() => void openCaptureOverlay('capture')}
          onHideToTray={() => {
            setSettingsModal((prev) => ({ ...prev, open: false }));
            if (settings.closeToTray) {
              showToast('设置窗口已最小化至托盘，随时按 F1 瞬时截图');
            }
          }}
          onNotify={showToast}
          updateResult={updateResult}
          updatePhase={updatePhase}
          updateProgress={updateProgress}
          updateError={updateError}
          checkingUpdate={checkingUpdate}
          skippedVersion={skippedUpdateVer}
          onCheckUpdates={(force) => void handleCheckUpdates(force)}
          onStartUpdateInstall={() => void handleStartUpdateInstall()}
          onSkipUpdateVersion={handleSkipUpdateVersion}
          onRestartToApplyUpdate={() => void handleRestartToApplyUpdate()}
        />
      )}

      {/* 8. 发现新版本 / 后台静默安装进度 / 一键更新并重启浮卡 */}
      {!isOverlayWindow && (!settingsModal.open || settingsModal.tab !== 'about') && (
        <UpdateNotificationCard
          visible={updateCardVisible}
          elevated={!isDesktopRuntime}
          result={updateResult}
          phase={updatePhase}
          progress={updateProgress}
          errorMessage={updateError}
          onStartDownload={() => void handleStartUpdateInstall()}
          onSkipVersion={() => {
            if (updateResult) {
              handleSkipUpdateVersion(updateResult.latestVersion);
            }
          }}
          onRestartNow={() => void handleRestartToApplyUpdate()}
          onOpenSettingsAbout={() => {
            setSettingsModal({ open: true, tab: 'about' });
            setUpdateCardVisible(false);
          }}
          onDismiss={() => setUpdateCardVisible(false)}
        />
      )}

      {/* 9. 轻量无干扰反馈通知 */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          data-testid="snaplite-toast"
          className="pointer-events-none fixed bottom-5 left-5 z-50 rounded-lg border border-slate-300/80 bg-white/95 px-3.5 py-2 text-xs font-medium text-slate-800 shadow-lg backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:text-slate-100"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}
