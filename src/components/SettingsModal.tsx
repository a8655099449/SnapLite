import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Film,
  FolderOpen,
  Info,
  Keyboard,
  Languages,
  Pause,
  Pin,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sliders,
  Trash2,
  X,
} from 'lucide-react';
import { APP_NAME, APP_VERSION } from '../constants/version';
import { DEFAULT_SETTINGS } from '../constants/defaults';
import type {
  AppSettings,
  HistoryEntry,
  PermissionState,
  SettingsTabId,
  ShortcutConfig,
  ShortcutRegistrationStatus,
} from '../types/snaplite';
import {
  captureBridge,
  isTauriDesktopRuntime,
  listenTauriEvent,
} from '../utils/captureBridge';
import {
  formatBytes,
  formatDurationMs,
  formatFileNameFromTemplate,
} from '../utils/naming';
import {
  detectShortcutConflicts,
  formatKeyboardEventToShortcut,
} from '../utils/shortcuts';
import {
  LIGHTWEIGHT_TRANSLATION_PACK,
  createDefaultOfflinePackStatus,
  formatMegabytes,
  getModelPackPhaseLabel,
  validateModelMirrorUrl,
  type OfflineModelPackStatus,
} from '../utils/offlineModelManager';
import {
  pickPreferredInstallerAsset,
  type UpdateCheckResult,
  type UpdateInstallPhase,
  type UpdateInstallProgress,
} from '../utils/updater';

let shortcutCaptureLockActive = false;
let shortcutCaptureCooldownUntil = 0;

export function isShortcutCaptureGuardActive(): boolean {
  return shortcutCaptureLockActive || Date.now() < shortcutCaptureCooldownUntil;
}

interface SettingsModalProps {
  standalone?: boolean;
  activeTab: SettingsTabId;
  onSelectTab: (tab: SettingsTabId) => void;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  history: HistoryEntry[];
  onRePinHistory: (entry: HistoryEntry) => void;
  onCopyHistory: (entry: HistoryEntry) => void;
  onExportHistory: (entry: HistoryEntry) => void;
  onDeleteHistoryItem: (id: string) => void;
  onClearHistory: () => void;
  onTriggerCaptureFromEmpty: () => void;
  onHideToTray: () => void;
  onNotify: (msg: string) => void;
  updateResult: UpdateCheckResult | null;
  updatePhase: UpdateInstallPhase;
  updateProgress: UpdateInstallProgress | null;
  updateError: string | null;
  checkingUpdate: boolean;
  skippedVersion: string | null;
  onCheckUpdates: (force: boolean) => void;
  onStartUpdateInstall: () => void;
  onSkipUpdateVersion: (version: string | null) => void;
  onRestartToApplyUpdate: () => void;
}

const FALLBACK_SHORTCUT_PRESETS: Record<keyof ShortcutConfig, string> = {
  startCapture: 'Alt+A',
  pauseRecording: 'F8',
  startRegionRecord: '',
  quickPinClipboard: '',
  togglePinsVisibility: '',
};

const OPTIONAL_SHORTCUT_KEYS: ReadonlySet<keyof ShortcutConfig> = new Set([
  'startRegionRecord',
  'quickPinClipboard',
  'togglePinsVisibility',
]);

const SHORTCUT_LABELS: Record<keyof ShortcutConfig, { title: string; desc: string }> = {
  startCapture: {
    title: '启动选区截图与标注',
    desc: '唯一默认全局热键（F1），瞬时唤醒选区并可在工具栏直接切换录视频/GIF',
  },
  pauseRecording: {
    title: '暂停 / 继续录制',
    desc: '仅在录制进行中生效（默认 F8），平时绝不占用其他软件热键',
  },
  startRegionRecord: {
    title: '独立选框录制快捷键（可选）',
    desc: '默认留空避免占用系统热键；通常直接按 F1 后点击工具栏「录视频 / 录 GIF」即可',
  },
  quickPinClipboard: {
    title: '快速贴图剪贴板（可选）',
    desc: '默认留空避免占用 F3；如需全局快捷键贴图可按需绑定',
  },
  togglePinsVisibility: {
    title: '显示 / 隐藏全部贴图（可选）',
    desc: '默认留空避免占用 Shift+F3；如需一键显隐贴图可按需绑定',
  },
};

export const SettingsModal: React.FC<SettingsModalProps> = ({
  standalone = false,
  activeTab,
  onSelectTab,
  settings,
  onUpdateSettings,
  history,
  onRePinHistory,
  onCopyHistory,
  onExportHistory,
  onDeleteHistoryItem,
  onClearHistory,
  onTriggerCaptureFromEmpty,
  onHideToTray,
  onNotify,
  updateResult,
  updatePhase,
  updateProgress,
  updateError,
  checkingUpdate,
  skippedVersion,
  onCheckUpdates,
  onStartUpdateInstall,
  onSkipUpdateVersion,
  onRestartToApplyUpdate,
}) => {
  const [recordingShortcutKey, setRecordingShortcutKey] = useState<
    keyof ShortcutConfig | null
  >(null);
  const [historyFilter, setHistoryFilter] = useState<'all' | 'screenshot' | 'gif' | 'mp4'>('all');
  const [permissions, setPermissions] = useState<PermissionState>({
    screenRecording: 'granted',
    accessibility: 'granted',
  });
  const [shortcutStatus, setShortcutStatus] = useState<ShortcutRegistrationStatus>({
    ok: true,
    errors: {},
  });
  const [isAdmin, setIsAdmin] = useState(false);
  const isDesktop = isTauriDesktopRuntime();
  const [packStatus, setPackStatus] = useState<OfflineModelPackStatus>(() =>
    createDefaultOfflinePackStatus()
  );
  const [mirrorDraft, setMirrorDraft] = useState<string>(
    settings.translationPackMirrorUrl ?? ''
  );

  useEffect(() => {
    setMirrorDraft(settings.translationPackMirrorUrl ?? '');
  }, [settings.translationPackMirrorUrl]);

  useEffect(() => {
    let active = true;
    const refreshPackStatus = () => {
      if (standalone && isDesktop && document.visibilityState === 'hidden') return;
      void captureBridge
        .getOfflineTranslationPackStatus()
        .then((s) => {
          if (active) setPackStatus(s);
        })
        .catch(() => {});
    };

    refreshPackStatus();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshPackStatus();
      }
    };
    if (standalone && isDesktop) {
      document.addEventListener('visibilitychange', onVisibility);
    }

    let unlisten: (() => void) | undefined;
    void listenTauriEvent<OfflineModelPackStatus>(
      'snaplite://model-pack-progress',
      (payload) => {
        if (active && payload) setPackStatus(payload);
      }
    ).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlisten = fn;
      }
    });

    return () => {
      active = false;
      if (standalone && isDesktop) {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      unlisten?.();
    };
  }, [standalone, isDesktop]);

  const handleStartPackDownload = async () => {
    const trimmed = mirrorDraft.trim();
    if (!validateModelMirrorUrl(trimmed)) {
      onNotify('自定义镜像源仅支持合法的 https:// 链接');
      return;
    }
    if (trimmed !== (settings.translationPackMirrorUrl ?? '')) {
      onUpdateSettings({ translationPackMirrorUrl: trimmed });
    }
    try {
      const next = await captureBridge.startDownloadOfflineTranslationPack(
        trimmed,
        (progress) => setPackStatus(progress)
      );
      setPackStatus(next);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '无法启动离线翻译包下载');
    }
  };

  const handlePausePackDownload = async () => {
    await captureBridge.cancelOfflineTranslationPackDownload();
    const next = await captureBridge.getOfflineTranslationPackStatus();
    setPackStatus(next);
    onNotify('已暂停离线翻译包下载，后续可断点续传');
  };

  const handleDeletePack = async () => {
    try {
      const next = await captureBridge.deleteOfflineTranslationPack();
      setPackStatus(next);
      onNotify('已清理本地离线翻译模型包并释放磁盘空间');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '清理离线翻译模型包失败');
    }
  };

  useEffect(() => {
    let active = true;
    const syncDesktopStatus = () => {
      if (standalone && isDesktop && document.visibilityState === 'hidden') return;
      void captureBridge.checkPermissions().then((p) => {
        if (active) setPermissions(p);
      });
      void captureBridge.getShortcutRegistrationStatus().then((s) => {
        if (active) setShortcutStatus(s);
      });
      void captureBridge
        .isRunningAsAdmin()
        .then((adm) => {
          if (active) setIsAdmin(adm);
        })
        .catch(() => {});

      // 桌面端真实同步系统注册表中的开机自启动勾选态
      if (isTauriDesktopRuntime()) {
        void captureBridge
          .getLaunchAtLogin()
          .then((enabled) => {
            if (active && enabled !== settings.launchAtLogin) {
              onUpdateSettings({ launchAtLogin: enabled });
            }
          })
          .catch(() => {});
      }
    };

    syncDesktopStatus();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        syncDesktopStatus();
      }
    };
    if (standalone && isDesktop) {
      document.addEventListener('visibilitychange', onVisibility);
    }

    let unlistenAutostart: (() => void) | null = null;
    void listenTauriEvent<boolean>('snaplite://autostart-changed', (enabled) => {
      if (active) onUpdateSettings({ launchAtLogin: enabled });
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlistenAutostart = fn;
      }
    });

    return () => {
      active = false;
      if (standalone && isDesktop) {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      unlistenAutostart?.();
    };
  }, [standalone, isDesktop]);

  const applyAndRegisterShortcuts = async (nextShortcuts: ShortcutConfig) => {
    onUpdateSettings({ shortcuts: nextShortcuts });
    try {
      const status = await captureBridge.registerGlobalShortcuts(nextShortcuts);
      setShortcutStatus(status);
      if (!status.ok) {
        onNotify('部分快捷键被系统或其他软件占用，请参考黄字提示更换组合键');
      }
    } catch {
      // 忽略沙箱降级异常
    }
  };

  // 录制自定义全局快捷键输入（录入期间同步解绑系统级全局热键与低级键盘钩子，并在录入结束后保留冷却锁，绝不误触发截图）
  useEffect(() => {
    if (!recordingShortcutKey) {
      shortcutCaptureLockActive = false;
      return;
    }
    shortcutCaptureLockActive = true;
    shortcutCaptureCooldownUntil = Date.now() + 800;
    void captureBridge.setShortcutRecording(true);

    const releaseGuardWithCooldown = () => {
      shortcutCaptureLockActive = false;
      shortcutCaptureCooldownUntil = Date.now() + 650;
      window.setTimeout(() => {
        if (!shortcutCaptureLockActive) {
          void captureBridge.setShortcutRecording(false);
        }
      }, 260);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      shortcutCaptureCooldownUntil = Date.now() + 800;

      if (e.key === 'Escape') {
        setRecordingShortcutKey(null);
        releaseGuardWithCooldown();
        return;
      }
      const formatted = formatKeyboardEventToShortcut(e);
      if (formatted) {
        const nextShortcuts: ShortcutConfig = {
          ...settings.shortcuts,
          [recordingShortcutKey]: formatted,
        };
        setRecordingShortcutKey(null);
        void applyAndRegisterShortcuts(nextShortcuts).finally(() => {
          releaseGuardWithCooldown();
        });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [recordingShortcutKey, settings.shortcuts, onUpdateSettings]);

  useEffect(() => {
    return () => {
      if (shortcutCaptureLockActive) {
        shortcutCaptureLockActive = false;
        void captureBridge.setShortcutRecording(false);
      }
    };
  }, []);

  const conflicts = useMemo(
    () => detectShortcutConflicts(settings.shortcuts),
    [settings.shortcuts]
  );

  const filteredHistory = useMemo(() => {
    if (historyFilter === 'all') return history;
    return history.filter((item) => item.kind === historyFilter);
  }, [history, historyFilter]);

  const namingPreview = useMemo(
    () =>
      `${formatFileNameFromTemplate(settings.namingTemplate, {
        type: 'Capture',
        width: 1280,
        height: 720,
        seq: 1,
      })}.${settings.imageFormat}`,
    [settings.namingTemplate, settings.imageFormat]
  );

  const preferredInstaller = useMemo(
    () => (updateResult ? pickPreferredInstallerAsset(updateResult.assets) : null),
    [updateResult]
  );
  const isUpdateBusy =
    updatePhase === 'downloading' ||
    updatePhase === 'verifying' ||
    updatePhase === 'installing';

  const navItems: Array<{ id: SettingsTabId; label: string; icon: React.ReactNode }> = [
    { id: 'general', label: '常规与快捷键', icon: <Sliders className="h-4 w-4" /> },
    { id: 'capture', label: '截图与标注', icon: <Camera className="h-4 w-4" /> },
    { id: 'recording', label: '录制与 GIF', icon: <Film className="h-4 w-4" /> },
    { id: 'history', label: '历史记录', icon: <Clock className="h-4 w-4" /> },
    { id: 'about', label: '关于与更新', icon: <Info className="h-4 w-4" /> },
  ];

  return (
    <div
      role={standalone ? 'main' : 'dialog'}
      aria-label="SnapLite 设置与历史中心"
      data-testid="settings-center-modal"
      onMouseDown={(e) => {
        if (!standalone && e.target === e.currentTarget) {
          onHideToTray();
        }
      }}
      className={
        standalone
          ? 'h-screen w-screen overflow-hidden bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100'
          : 'fixed inset-0 z-40 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-xs'
      }
    >
      <div
        className={
          standalone
            ? 'flex h-full w-full overflow-hidden bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100'
            : 'flex h-[600px] max-h-[88vh] w-full max-w-4xl overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100'
        }
      >
        {/* 左侧分栏导航 */}
        <aside className="flex w-56 shrink-0 flex-col justify-between border-r border-slate-200 bg-slate-50/80 p-4 dark:border-slate-800 dark:bg-slate-950/50">
          <div>
            <div className="mb-5 px-2">
              <div className="text-base font-bold tracking-tight text-slate-900 dark:text-white">
                {APP_NAME}
              </div>
              <div className="mt-0.5 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                v{APP_VERSION} · {isTauriDesktopRuntime() ? 'Tauri Native' : 'Web 交互沙箱'}
              </div>
            </div>

            <nav aria-label="设置中心导航" className="space-y-1">
              {navItems.map((item) => {
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectTab(item.id)}
                    className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs font-medium whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-sky-500/12 text-sky-700 dark:bg-sky-500/18 dark:text-sky-300'
                        : 'text-slate-600 hover:bg-slate-200/60 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/70 dark:hover:text-slate-100'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      {item.icon}
                      <span>{item.label}</span>
                    </span>
                    {item.id === 'history' && history.length > 0 && (
                      <span className="font-mono text-[11px] tabular-nums text-slate-400">
                        {history.length}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="space-y-1.5 border-t border-slate-200 pt-3 dark:border-slate-800">
            {standalone && (
              <button
                type="button"
                onClick={onTriggerCaptureFromEmpty}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-sky-600 px-3 py-2 text-xs font-medium text-white hover:bg-sky-500"
              >
                <Camera className="h-3.5 w-3.5" />
                <span>立即截图 ({settings.shortcuts.startCapture})</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                onUpdateSettings(DEFAULT_SETTINGS);
                void applyAndRegisterShortcuts(DEFAULT_SETTINGS.shortcuts);
                onNotify('已恢复全部默认设置');
              }}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-xs text-slate-500 hover:bg-slate-200/60 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>恢复默认配置</span>
            </button>
          </div>
        </aside>

        {/* 右侧主内容区 */}
        <div className="flex flex-1 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 dark:border-slate-800">
            <h2 className="text-sm font-semibold">
              {navItems.find((n) => n.id === activeTab)?.label}
            </h2>
            <button
              type="button"
              aria-label={settings.closeToTray ? '最小化隐藏到托盘' : '关闭设置窗口'}
              title={settings.closeToTray ? '关闭窗口并最小化到托盘' : '关闭窗口'}
              onClick={onHideToTray}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-6 py-5">
            {/* 1. 常规与快捷键 */}
            {activeTab === 'general' && (
              <div className="space-y-6">
                <section className="space-y-3">
                  <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    外观与系统托盘
                  </h3>

                  <div className="flex items-center justify-between py-1">
                    <div>
                      <div className="text-sm font-medium">界面主题</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        首帧内联脚本自动同步底色，彻底避免冷启动白屏闪烁
                      </div>
                    </div>
                    <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                      {(
                        [
                          { id: 'dark', label: '深色' },
                          { id: 'light', label: '浅色' },
                          { id: 'system', label: '跟随系统' },
                        ] as const
                      ).map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => onUpdateSettings({ theme: t.id })}
                          className={`rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                            settings.theme === t.id
                              ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                          }`}
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="h-px bg-slate-100 dark:bg-slate-800/80" />

                  <label className="flex items-center justify-between py-1 cursor-pointer">
                    <div>
                      <div className="text-sm font-medium">关闭主窗口时最小化到系统托盘</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        常驻后台保持暖选区覆盖层就绪，按下快捷键 &lt; 50ms 瞬时弹出
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.closeToTray}
                      onChange={(e) => {
                        const enabled = e.target.checked;
                        onUpdateSettings({ closeToTray: enabled });
                        void captureBridge.setCloseToTray(enabled);
                      }}
                      className="h-4 w-4 rounded accent-sky-600"
                    />
                  </label>

                  <label className="flex items-center justify-between py-1 cursor-pointer">
                    <div>
                      <div className="text-sm font-medium">开机自动静默启动</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        登录 Windows 后直接静默驻留系统托盘，不自动弹出主设置界面
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.launchAtLogin}
                      onChange={async (e) => {
                        const desired = e.target.checked;
                        try {
                          const actual = await captureBridge.setLaunchAtLogin(desired);
                          onUpdateSettings({ launchAtLogin: actual });
                          onNotify(actual ? '已开启开机静默自启动' : '已关闭开机自启动');
                        } catch {
                          onUpdateSettings({ launchAtLogin: desired });
                        }
                      }}
                      className="h-4 w-4 rounded accent-sky-600"
                    />
                  </label>
                </section>

                <div className="h-px bg-slate-200 dark:bg-slate-800" />

                <section className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                      全局快捷键（点击按键即可录入新组合键）
                    </h3>
                    {Object.keys(conflicts).length > 0 && (
                      <span
                        data-testid="shortcut-conflict-banner"
                        className="flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400"
                      >
                        <AlertTriangle className="h-3.5 w-3.5" />
                        <span>检测到快捷键冲突，请调整重复项</span>
                      </span>
                    )}
                  </div>

                  {/* 游戏热键穿透（Windows 管理员权限模式） */}
                  <div
                    data-testid="game-hotkey-elevation-row"
                    className={`flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs ${
                      isAdmin
                        ? 'border-emerald-500/35 bg-emerald-500/8 text-emerald-800 dark:text-emerald-200'
                        : 'border-slate-200 bg-slate-50/70 text-slate-600 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-300'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <ShieldCheck
                        className={`h-4 w-4 shrink-0 ${isAdmin ? 'text-emerald-500' : 'text-sky-500'}`}
                      />
                      <span className="leading-snug">
                        {isAdmin
                          ? '当前已以管理员身份运行，可穿透全屏与管理员权限游戏的热键拦截。'
                          : '管理员/反作弊游戏会拦截普通权限的 F1，切换为管理员模式后可正常触发。'}
                      </span>
                    </div>
                    {!isAdmin && (
                      <button
                        type="button"
                        onClick={async () => {
                          const res = await captureBridge.relaunchAsAdmin();
                          if (res.simulated) {
                            onNotify('桌面端将弹出 UAC 授权并以管理员身份重启，以穿透游戏内 F1 热键');
                          } else if (!res.ok) {
                            onNotify(res.error || '已取消或无法以管理员身份重启');
                          }
                        }}
                        className="shrink-0 cursor-pointer rounded-md bg-sky-600 px-3 py-1.5 text-[11px] font-medium whitespace-nowrap text-white transition-colors hover:bg-sky-500"
                      >
                        以管理员重启
                      </button>
                    )}
                  </div>

                  {!shortcutStatus.ok && Object.keys(shortcutStatus.errors).length > 0 && (
                    <div
                      data-testid="shortcut-os-error-banner"
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200"
                    >
                      <div className="flex items-center gap-2">
                        <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
                        <span>
                          检测到部分热键被 Windows 系统或其他软件占用，点击下方对应键位或一键切换无冲突组合键即可立即生效。
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void applyAndRegisterShortcuts(FALLBACK_SHORTCUT_PRESETS)}
                        className="shrink-0 rounded-md bg-amber-600 px-2.5 py-1 font-medium text-white hover:bg-amber-500"
                      >
                        一键切换为 Alt+A 组合
                      </button>
                    </div>
                  )}

                  <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                    {(Object.keys(SHORTCUT_LABELS) as Array<keyof ShortcutConfig>).map((key) => {
                      const info = SHORTCUT_LABELS[key];
                      const isRecording = recordingShortcutKey === key;
                      const conflictKeys = conflicts[key];
                      const osError = shortcutStatus.errors[key];

                      return (
                        <div
                          key={key}
                          className="flex items-center justify-between gap-4 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="text-sm font-medium">{info.title}</div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">
                              {info.desc}
                            </div>
                            {conflictKeys && conflictKeys.length > 0 && (
                              <div className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                                与「{SHORTCUT_LABELS[conflictKeys[0]].title}」快捷键冲突
                              </div>
                            )}
                            {osError && (
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-amber-600 dark:text-amber-400">
                                <span>{osError}</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void applyAndRegisterShortcuts({
                                      ...settings.shortcuts,
                                      [key]: FALLBACK_SHORTCUT_PRESETS[key],
                                    })
                                  }
                                  className="font-medium text-sky-600 underline underline-offset-2 hover:text-sky-500 dark:text-sky-400"
                                >
                                  改为 {FALLBACK_SHORTCUT_PRESETS[key]}
                                </button>
                              </div>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {OPTIONAL_SHORTCUT_KEYS.has(key) && settings.shortcuts[key] && !isRecording && (
                              <button
                                type="button"
                                aria-label={`清除快捷键 ${info.title}`}
                                title="清除该可选快捷键"
                                onClick={() =>
                                  void applyAndRegisterShortcuts({
                                    ...settings.shortcuts,
                                    [key]: '',
                                  })
                                }
                                className="rounded-md px-2 py-1 text-[11px] text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                              >
                                清除
                              </button>
                            )}
                            <button
                              type="button"
                              aria-label={`修改快捷键 ${info.title}`}
                              onClick={() => {
                                if (recordingShortcutKey === key) {
                                  shortcutCaptureLockActive = false;
                                  shortcutCaptureCooldownUntil = Date.now() + 500;
                                  setRecordingShortcutKey(null);
                                  void captureBridge.setShortcutRecording(false);
                                } else {
                                  shortcutCaptureLockActive = true;
                                  shortcutCaptureCooldownUntil = Date.now() + 1200;
                                  void captureBridge.setShortcutRecording(true);
                                  setRecordingShortcutKey(key);
                                }
                              }}
                              className={`flex min-w-[116px] shrink-0 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold whitespace-nowrap transition-colors ${
                                isRecording
                                  ? 'border-sky-500 bg-sky-500/10 text-sky-600 dark:text-sky-300'
                                  : conflictKeys || osError
                                    ? 'border-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                    : !settings.shortcuts[key]
                                      ? 'border-dashed border-slate-300 bg-transparent text-slate-400 hover:border-slate-400 dark:border-slate-700 dark:text-slate-500'
                                      : 'border-slate-300 bg-slate-50 text-slate-800 hover:border-slate-400 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                              }`}
                            >
                              <Keyboard className="h-3.5 w-3.5 opacity-70" />
                              <span>
                                {isRecording
                                  ? '请按键 (Esc取消)'
                                  : settings.shortcuts[key] || '未设置（可选）'}
                              </span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </div>
            )}

            {/* 2. 截图与标注 */}
            {activeTab === 'capture' && (
              <div className="space-y-6">
                <section className="space-y-4">
                  <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    文件导出与命名规则
                  </h3>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="default-save-dir"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        默认保存目录（桌面端截图落盘路径）
                      </label>
                      <div className="flex items-center gap-1.5">
                        <input
                          id="default-save-dir"
                          type="text"
                          value={settings.defaultSaveDir}
                          onChange={(e) => onUpdateSettings({ defaultSaveDir: e.target.value })}
                          className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800 outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            const picked = await captureBridge.pickFolder(settings.defaultSaveDir);
                            if (picked) {
                              onUpdateSettings({ defaultSaveDir: picked });
                              onNotify(`已更新截图保存目录：${picked}`);
                            } else if (!isTauriDesktopRuntime()) {
                              onNotify('桌面端可弹出系统文件夹选择器更改默认保存目录');
                            }
                          }}
                          className="flex h-[34px] shrink-0 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          <span>选择</span>
                        </button>
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="image-format-select"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        默认截图格式
                      </label>
                      <select
                        id="image-format-select"
                        value={settings.imageFormat}
                        onChange={(e) =>
                          onUpdateSettings({
                            imageFormat: e.target.value as 'png' | 'jpg' | 'webp',
                          })
                        }
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        <option value="png">PNG（无损像素，推荐 UI 与代码截图）</option>
                        <option value="jpg">JPG（高压缩比照片）</option>
                        <option value="webp">WebP（兼顾体积与清晰度）</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="naming-template-input"
                      className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                    >
                      自动命名规则（支持占位符：{'{YYYY} {MM} {DD} {HH} {mm} {ss} {type} {W} {H}'}）
                    </label>
                    <input
                      id="naming-template-input"
                      type="text"
                      value={settings.namingTemplate}
                      onChange={(e) => onUpdateSettings({ namingTemplate: e.target.value })}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800 outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    />
                    <div className="mt-1.5 font-mono text-xs text-slate-500 dark:text-slate-400">
                      预览文件名：{namingPreview}
                    </div>
                  </div>
                </section>

                <div className="h-px bg-slate-200 dark:bg-slate-800" />

                <section className="space-y-3">
                  <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    选区交互与贴图（Pin）行为
                  </h3>

                  <label className="flex items-center justify-between py-1 cursor-pointer">
                    <div>
                      <div className="text-sm font-medium">启用鼠标悬停窗口自动吸附高亮</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        移动光标时自动探测顶层窗口边界，单击即可一键框选整窗
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.autoSnapWindow}
                      onChange={(e) => onUpdateSettings({ autoSnapWindow: e.target.checked })}
                      className="h-4 w-4 rounded accent-sky-600"
                    />
                  </label>

                  <label className="flex items-center justify-between py-1 cursor-pointer">
                    <div>
                      <div className="text-sm font-medium">显示鼠标旁像素级放大镜与取色器</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        实时展示 11×11 像素网格、坐标与色值（C 键复制，Shift 切换 HEX/RGB）
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.showMagnifier}
                      onChange={(e) => onUpdateSettings({ showMagnifier: e.target.checked })}
                      className="h-4 w-4 rounded accent-sky-600"
                    />
                  </label>

                  <div className="flex items-center justify-between py-1">
                    <div>
                      <div className="text-sm font-medium">默认贴图（Pin）双击行为</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        原生贴图采用 Win32 Layered 位图窗设计，单张仅占 2~5 MB 内存
                      </div>
                    </div>
                    <select
                      aria-label="默认贴图双击行为"
                      value={settings.pinDoubleClickAction}
                      onChange={(e) =>
                        onUpdateSettings({
                          pinDoubleClickAction: e.target.value as 'close' | 'resetScale' | 'none',
                        })
                      }
                      className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    >
                      <option value="close">双击关闭贴图（Snipaste 经典）</option>
                      <option value="resetScale">双击重置为 100% 原始尺寸</option>
                      <option value="none">不执行动作（防误触）</option>
                    </select>
                  </div>
                </section>

                <section
                  data-testid="offline-translation-pack-section"
                  className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                        <Languages className="h-3.5 w-3.5 text-sky-500" />
                        <span>{LIGHTWEIGHT_TRANSLATION_PACK.name}</span>
                        <span className="font-mono text-[10px] font-normal text-slate-400">
                          {LIGHTWEIGHT_TRANSLATION_PACK.sizeLabel}
                        </span>
                      </h3>
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        安装包本体保持 ~2.5 MB，模型下载完成后断网可用、终身免 API Key。
                      </p>
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-700/80 dark:bg-slate-800/40">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div
                          data-testid="offline-pack-status-label"
                          className="text-xs font-medium text-slate-800 dark:text-slate-100"
                        >
                          {getModelPackPhaseLabel(packStatus)}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                          {packStatus.phase === 'ready'
                            ? `已占用磁盘 ${formatMegabytes(packStatus.diskBytes)}`
                            : `${formatMegabytes(packStatus.downloadedBytes)} / ${formatMegabytes(packStatus.totalBytes || LIGHTWEIGHT_TRANSLATION_PACK.estimatedBytes)}`}
                          {!isDesktop ? ' · 网页预览仅演示进度交互' : ''}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {packStatus.phase === 'downloading' ? (
                          <button
                            type="button"
                            onClick={() => void handlePausePackDownload()}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                          >
                            <Pause className="h-3 w-3" />
                            <span>暂停</span>
                          </button>
                        ) : packStatus.phase === 'ready' ? (
                          <button
                            type="button"
                            onClick={() => void handleDeletePack()}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-rose-200 bg-white px-2.5 text-xs font-medium text-rose-600 hover:bg-rose-50 dark:border-rose-500/30 dark:bg-slate-800 dark:text-rose-300 dark:hover:bg-rose-500/10"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>清理模型</span>
                          </button>
                        ) : packStatus.phase === 'paused' ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleStartPackDownload()}
                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md bg-sky-600 px-2.5 text-xs font-medium text-white hover:bg-sky-500"
                            >
                              <Play className="h-3 w-3" />
                              <span>继续下载</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeletePack()}
                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-slate-300 bg-white px-2 text-xs text-slate-600 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300"
                              title="放弃并清理临时缓存"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={packStatus.phase === 'extracting'}
                            onClick={() => void handleStartPackDownload()}
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md bg-sky-600 px-2.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-60"
                          >
                            <Download className="h-3 w-3" />
                            <span>{packStatus.phase === 'error' ? '重试下载' : '立即下载'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {(packStatus.phase === 'downloading' ||
                      packStatus.phase === 'paused' ||
                      packStatus.phase === 'extracting') && (
                      <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                        <div
                          className={`h-full transition-all duration-200 ${
                            packStatus.phase === 'paused' ? 'bg-amber-400' : 'bg-sky-500'
                          }`}
                          style={{ width: `${Math.min(100, Math.max(2, packStatus.percent))}%` }}
                        />
                      </div>
                    )}

                    {packStatus.error && (
                      <div className="mt-2 text-[11px] leading-snug text-amber-600 dark:text-amber-300">
                        {packStatus.error}
                      </div>
                    )}
                  </div>

                  <label className="flex items-center justify-between py-1 cursor-pointer">
                    <div>
                      <div className="text-sm font-medium">安装启动后自动在后台静默下载</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        支持断点续传，优先使用国内镜像源，失败后自动回退 GitHub Release
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.autoDownloadTranslationPack}
                      onChange={(e) =>
                        onUpdateSettings({ autoDownloadTranslationPack: e.target.checked })
                      }
                      className="h-4 w-4 rounded accent-sky-600"
                    />
                  </label>

                  <div className="space-y-1">
                    <label
                      htmlFor="translation-pack-mirror-input"
                      className="block text-xs font-medium text-slate-600 dark:text-slate-300"
                    >
                      自定义镜像源地址（可选）
                    </label>
                    <input
                      id="translation-pack-mirror-input"
                      type="url"
                      value={mirrorDraft}
                      placeholder="留空默认使用 releases.kkjss.top + GitHub 兜底"
                      onChange={(e) => setMirrorDraft(e.target.value)}
                      onBlur={() => {
                        const trimmed = mirrorDraft.trim();
                        if (validateModelMirrorUrl(trimmed)) {
                          if (trimmed !== (settings.translationPackMirrorUrl ?? '')) {
                            onUpdateSettings({ translationPackMirrorUrl: trimmed });
                          }
                        } else {
                          onNotify('自定义镜像源仅支持合法的 https:// 链接');
                        }
                      }}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-[11px] text-slate-800 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    />
                  </div>
                </section>
              </div>
            )}

            {/* 3. 录制与 GIF */}
            {activeTab === 'recording' && (
              <div className="space-y-6">
                <section className="space-y-4">
                  <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    选框视频录制（MP4 · 零 FFmpeg 硬件编码）
                  </h3>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <div>
                      <label
                        htmlFor="countdown-select"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        开录倒计时
                      </label>
                      <select
                        id="countdown-select"
                        value={settings.countdownSeconds}
                        onChange={(e) =>
                          onUpdateSettings({
                            countdownSeconds: Number(e.target.value) as 0 | 3,
                          })
                        }
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        <option value={0}>0 秒（点击立即录制）</option>
                        <option value={3}>3 秒倒计时准备</option>
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="mp4-fps-select"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        MP4 视频帧率
                      </label>
                      <select
                        id="mp4-fps-select"
                        value={settings.mp4Fps}
                        onChange={(e) =>
                          onUpdateSettings({ mp4Fps: Number(e.target.value) as 30 | 60 })
                        }
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        <option value={30}>30 fps（均衡轻量）</option>
                        <option value={60}>60 fps（高刷丝滑演示）</option>
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="mp4-bitrate-select"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        H.264 码率档位
                      </label>
                      <select
                        id="mp4-bitrate-select"
                        value={settings.mp4BitratePreset}
                        onChange={(e) =>
                          onUpdateSettings({
                            mp4BitratePreset: e.target.value as
                              | 'standard'
                              | 'high'
                              | 'lossless-like',
                          })
                        }
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        <option value="standard">标准（约 2.5 Mbps，适合即时通讯发送）</option>
                        <option value="high">高画质（约 6 Mbps，代码文字锐利）</option>
                        <option value="lossless-like">超清演示（约 12 Mbps）</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="video-save-dir"
                      className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                    >
                      视频 / 动图默认存放位置（录制完成后自动写入此目录）
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        id="video-save-dir"
                        type="text"
                        value={settings.videoSaveDir}
                        placeholder={settings.defaultSaveDir}
                        onChange={(e) => onUpdateSettings({ videoSaveDir: e.target.value })}
                        className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800 outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          const picked = await captureBridge.pickFolder(
                            settings.videoSaveDir || settings.defaultSaveDir
                          );
                          if (picked) {
                            onUpdateSettings({ videoSaveDir: picked });
                            onNotify(`已更新视频默认存放位置：${picked}`);
                          } else if (!isTauriDesktopRuntime()) {
                            onNotify('桌面端可弹出系统文件夹选择器更改视频默认存放位置');
                          }
                        }}
                        className="flex h-[34px] shrink-0 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        <FolderOpen className="h-3.5 w-3.5 text-sky-500" />
                        <span>选择文件夹...</span>
                      </button>
                      <button
                        type="button"
                        title="在资源管理器中打开"
                        onClick={() => {
                          const dir = settings.videoSaveDir.trim() || settings.defaultSaveDir;
                          void captureBridge.openInFolder(dir).then((opened) => {
                            if (!opened) {
                              onNotify(`桌面端将打开目录：${dir}`);
                            }
                          });
                        }}
                        className="flex h-[34px] shrink-0 items-center justify-center rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      >
                        打开目录
                      </button>
                    </div>
                  </div>

                  <label className="flex items-center justify-between py-1 cursor-pointer">
                    <div>
                      <div className="text-sm font-medium">默认录制声音（系统声音 + 麦克风混音）</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        基于 Windows WASAPI 环回与麦克风采集编码为 AAC，也可在录制控制条中随时切换
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.recordSystemAudio}
                      onChange={(e) => onUpdateSettings({ recordSystemAudio: e.target.checked })}
                      className="h-4 w-4 rounded accent-sky-600"
                    />
                  </label>
                </section>

                <div className="h-px bg-slate-200 dark:bg-slate-800" />

                <section className="space-y-4">
                  <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    选框动图录制（GIF · 流式边录边写盘）
                  </h3>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="gif-fps-select"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        GIF 默认帧率
                      </label>
                      <select
                        id="gif-fps-select"
                        value={settings.gifDefaultFps}
                        onChange={(e) =>
                          onUpdateSettings({
                            gifDefaultFps: Number(e.target.value) as 10 | 15 | 20,
                          })
                        }
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        <option value={10}>10 fps（体积极小，适合文档插图）</option>
                        <option value={15}>15 fps（推荐默认）</option>
                        <option value={20}>20 fps（高流畅度交互动图）</option>
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="gif-scale-select"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        GIF 默认输出缩放
                      </label>
                      <select
                        id="gif-scale-select"
                        value={settings.gifDefaultScale}
                        onChange={(e) =>
                          onUpdateSettings({
                            gifDefaultScale: Number(e.target.value) as 1 | 0.75 | 0.5,
                          })
                        }
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      >
                        <option value={1}>100% 原始选区分辨率</option>
                        <option value={0.75}>75% 适度缩减体积</option>
                        <option value={0.5}>50% 半尺寸紧凑输出</option>
                      </select>
                    </div>
                  </div>

                  <label className="flex items-center justify-between py-1 cursor-pointer">
                    <div>
                      <div className="text-sm font-medium">默认录制鼠标光标轨迹</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        也可在每次录制的悬浮控制胶囊中随时一键开关
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.recordShowCursor}
                      onChange={(e) => onUpdateSettings({ recordShowCursor: e.target.checked })}
                      className="h-4 w-4 rounded accent-sky-600"
                    />
                  </label>
                </section>
              </div>
            )}

            {/* 4. 历史记录 */}
            {activeTab === 'history' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                    {(
                      [
                        { id: 'all', label: '全部记录' },
                        { id: 'screenshot', label: '截图' },
                        { id: 'gif', label: 'GIF' },
                        { id: 'mp4', label: 'MP4' },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setHistoryFilter(f.id)}
                        className={`rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                          historyFilter === f.id
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>

                  {history.length > 0 && (
                    <button
                      type="button"
                      onClick={onClearHistory}
                      className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>清理全部历史</span>
                    </button>
                  )}
                </div>

                {filteredHistory.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 py-16 text-center dark:border-slate-800">
                    <div className="text-sm font-medium text-slate-700 dark:text-slate-300">
                      暂无{historyFilter === 'all' ? '捕获' : historyFilter.toUpperCase()}历史记录
                    </div>
                    <p className="mt-1 max-w-sm text-xs text-slate-500 dark:text-slate-400">
                      完成的截图、屏幕贴图与 MP4/GIF 选框录制会自动归档在此，方便随时重新贴图或导出。
                    </p>
                    <button
                      type="button"
                      onClick={onTriggerCaptureFromEmpty}
                      className="mt-4 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500"
                    >
                      立即体验选区截图 ({settings.shortcuts.startCapture})
                    </button>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                    {filteredHistory.map((entry) => (
                      <div
                        key={entry.id}
                        data-testid="history-entry-row"
                        className="flex items-center justify-between gap-4 p-3 hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                      >
                        <div className="flex min-w-0 items-center gap-3.5">
                          <div className="h-14 w-22 shrink-0 overflow-hidden rounded border border-slate-200 bg-slate-950 dark:border-slate-700">
                            {entry.thumbnailUrl ? (
                              <img
                                src={entry.thumbnailUrl}
                                alt={entry.title}
                                referrerPolicy="no-referrer"
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center font-mono text-[10px] text-slate-400">
                                {entry.ext.toUpperCase()}
                              </div>
                            )}
                          </div>

                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                              {entry.title}
                            </div>
                            {/* 严格遵循无胶囊静默元数据规范：使用 · 分隔与等宽数字 */}
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                              <span>{entry.ext.toUpperCase()}</span>
                              <span aria-hidden="true">·</span>
                              <span>
                                {entry.width} × {entry.height}
                              </span>
                              {entry.durationMs !== undefined && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>{formatDurationMs(entry.durationMs)}</span>
                                </>
                              )}
                              <span aria-hidden="true">·</span>
                              <span>{formatBytes(entry.sizeBytes)}</span>
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {entry.kind !== 'mp4' && (
                            <button
                              type="button"
                              aria-label={`重新贴图 ${entry.title}`}
                              title="重新贴到屏幕"
                              onClick={() => onRePinHistory(entry)}
                              className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-700"
                            >
                              <Pin className="h-3.5 w-3.5 text-sky-500" />
                              <span>贴图</span>
                            </button>
                          )}

                          {entry.kind === 'screenshot' && (
                            <button
                              type="button"
                              aria-label={`复制 ${entry.title}`}
                              title="复制到剪贴板"
                              onClick={() => onCopyHistory(entry)}
                              className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-700"
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </button>
                          )}

                          {entry.filePath && (
                            <button
                              type="button"
                              aria-label={`打开所在文件夹 ${entry.title}`}
                              title="打开文件所在位置"
                              onClick={() => {
                                void captureBridge.openInFolder(entry.filePath!).then((opened) => {
                                  if (!opened) {
                                    onNotify(`桌面端将定位资源管理器至：${entry.filePath}`);
                                  }
                                });
                              }}
                              className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-700"
                            >
                              <FolderOpen className="h-3.5 w-3.5 text-sky-500" />
                            </button>
                          )}

                          <button
                            type="button"
                            aria-label={`导出 ${entry.title}`}
                            title="导出另存为"
                            onClick={() => onExportHistory(entry)}
                            className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-700"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </button>

                          <button
                            type="button"
                            aria-label={`删除历史记录 ${entry.title}`}
                            title="移除此记录"
                            onClick={() => onDeleteHistoryItem(entry.id)}
                            className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-rose-500/10 hover:text-rose-500"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 5. 关于与更新 */}
            {activeTab === 'about' && (
              <div className="space-y-6">
                <section className="space-y-2">
                  <div className="flex items-baseline justify-between">
                    <div>
                      <h3 className="text-base font-bold text-slate-900 dark:text-white">
                        {APP_NAME} v{APP_VERSION}
                      </h3>
                      <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                        极简超轻量截图、标注、原生位图贴图与零 FFmpeg 选框录制工具（目标安装包 &lt; 2.5 MB）
                      </p>
                    </div>
                  </div>

                  <div className="mt-3 grid gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4 text-xs dark:border-slate-800 dark:bg-slate-950/50 sm:grid-cols-2">
                    <div>
                      <div className="font-semibold text-slate-700 dark:text-slate-200">
                        跨平台原生后端契约
                      </div>
                      <div className="mt-1 text-slate-500 dark:text-slate-400">
                        Windows 首发：DXGI / Win32 Layered Pin / MediaFoundation H.264 + Rust gif 流式编码
                      </div>
                      <div className="mt-0.5 text-slate-500 dark:text-slate-400">
                        macOS 预留：ScreenCaptureKit + AVAssetWriter + NSWindow 接口已对齐
                      </div>
                    </div>

                    <div>
                      <div className="font-semibold text-slate-700 dark:text-slate-200">
                        系统权限状态探测（macOS 兼容契约）
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        屏幕录制权限：{permissions.screenRecording} · 辅助功能权限：
                        {permissions.accessibility}
                      </div>
                    </div>
                  </div>
                </section>

                <div className="h-px bg-slate-200 dark:bg-slate-800" />

                <section className="space-y-4">
                  <h3 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    GitHub Releases 检查更新（无后台轮询 · 24h 冷却保护 · SHA-256 校验）
                  </h3>

                  <label className="flex items-center justify-between py-1 cursor-pointer">
                    <div>
                      <div className="text-sm font-medium">启动延迟 3 秒自动检查一次更新</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        默认关闭后台轮询；开启后亦严格遵守 24 小时冷却期，杜绝 GitHub API 403 限流
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.autoCheckUpdates}
                      onChange={(e) => onUpdateSettings({ autoCheckUpdates: e.target.checked })}
                      className="h-4 w-4 rounded accent-sky-600"
                    />
                  </label>

                  <div className="flex items-end gap-3">
                    <div className="flex-1">
                      <label
                        htmlFor="github-repo-input"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        GitHub 仓库源（owner/repo）
                      </label>
                      <input
                        id="github-repo-input"
                        type="text"
                        value={settings.githubRepo}
                        onChange={(e) => onUpdateSettings({ githubRepo: e.target.value })}
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800 outline-none focus:border-sky-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      />
                    </div>

                    <button
                      type="button"
                      disabled={checkingUpdate || isUpdateBusy}
                      onClick={() => onCheckUpdates(true)}
                      className="flex h-[34px] items-center gap-1.5 rounded-lg bg-sky-600 px-4 text-xs font-medium whitespace-nowrap text-white hover:bg-sky-500 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${checkingUpdate ? 'animate-spin' : ''}`}
                      />
                      <span>{checkingUpdate ? '检查中...' : '立即检查更新'}</span>
                    </button>
                  </div>

                  {skippedVersion && (
                    <div className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400">
                      <span>已设置跳过版本：v{skippedVersion}</span>
                      <button
                        type="button"
                        onClick={() => {
                          onSkipUpdateVersion(null);
                          onNotify('已取消跳过版本限制');
                        }}
                        className="font-medium text-sky-600 hover:underline dark:text-sky-400"
                      >
                        恢复提醒
                      </button>
                    </div>
                  )}

                  {updateResult && (
                    <div
                      data-testid="update-check-result"
                      className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 text-xs dark:border-slate-800 dark:bg-slate-950/60"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-semibold">
                          {updatePhase === 'ready-to-restart' ? (
                            <>
                              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                              <span>
                                新版本 v{updateProgress?.version || updateResult.latestVersion} 已在后台安装完成
                              </span>
                            </>
                          ) : isUpdateBusy ? (
                            <>
                              <RefreshCw className="h-4 w-4 animate-spin text-sky-500" />
                              <span>
                                {updatePhase === 'downloading'
                                  ? `正在下载 v${updateResult.latestVersion}（${updateProgress?.percent ?? 0}%）`
                                  : updatePhase === 'verifying'
                                    ? `正在校验安装包完整性...`
                                    : `正在后台静默安装 v${updateResult.latestVersion}...`}
                              </span>
                            </>
                          ) : updatePhase === 'error' ? (
                            <>
                              <AlertTriangle className="h-4 w-4 text-amber-500" />
                              <span>{updateError || '下载或安装失败'}</span>
                            </>
                          ) : updateResult.status === 'update-available' ? (
                            <>
                              <ShieldCheck className="h-4 w-4 text-sky-500" />
                              <span>发现新版本 v{updateResult.latestVersion}</span>
                            </>
                          ) : updateResult.status === 'error' ? (
                            <>
                              <AlertTriangle className="h-4 w-4 text-amber-500" />
                              <span>{updateResult.errorMessage}</span>
                            </>
                          ) : (
                            <>
                              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                              <span>
                                当前版本 v{updateResult.currentVersion} 已是最新状态
                                {updateResult.fromCache ? '（命中缓存/冷却保护）' : ''}
                              </span>
                            </>
                          )}
                        </div>

                        {updatePhase === 'ready-to-restart' ? (
                          <button
                            type="button"
                            onClick={onRestartToApplyUpdate}
                            className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-emerald-500"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            <span>更新并重启</span>
                          </button>
                        ) : updatePhase === 'error' ? (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => onSkipUpdateVersion(updateResult.latestVersion)}
                              className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                            >
                              跳过此版本
                            </button>
                            <button
                              type="button"
                              onClick={onStartUpdateInstall}
                              className="flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-sky-500"
                            >
                              <Download className="h-3.5 w-3.5" />
                              <span>重试下载</span>
                            </button>
                          </div>
                        ) : !isUpdateBusy && updateResult.status === 'update-available' ? (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => onSkipUpdateVersion(updateResult.latestVersion)}
                              className="rounded-lg px-2.5 py-1.5 text-xs text-slate-600 transition-colors hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                            >
                              跳过此版本
                            </button>
                            <button
                              type="button"
                              onClick={onStartUpdateInstall}
                              className="flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-sky-500"
                            >
                              <Download className="h-3.5 w-3.5" />
                              <span>下载并安装</span>
                            </button>
                          </div>
                        ) : null}
                      </div>

                      {isUpdateBusy && (
                        <div className="mt-3 space-y-1.5">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                            <div
                              className="h-full rounded-full bg-sky-500 transition-all duration-200"
                              style={{
                                width: `${
                                  updatePhase === 'downloading'
                                    ? Math.max(4, updateProgress?.percent ?? 0)
                                    : 100
                                }%`,
                              }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                            <span>
                              {updatePhase === 'downloading'
                                ? '下载完成后将自动校验并静默安装，不影响当前使用'
                                : updatePhase === 'verifying'
                                  ? '正在核对 SHA-256 签名指纹'
                                  : '正在后台覆盖安装新版本，完成后提示重启'}
                            </span>
                            {updatePhase === 'downloading' &&
                              updateProgress &&
                              updateProgress.totalBytes > 0 && (
                                <span className="font-mono tabular-nums">
                                  {formatBytes(updateProgress.downloadedBytes)} /{' '}
                                  {formatBytes(updateProgress.totalBytes)}
                                </span>
                              )}
                          </div>
                        </div>
                      )}

                      {updatePhase === 'ready-to-restart' && (
                        <p className="mt-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                          安装包已静默安装就绪。点击「更新并重启」后，客户端将自动退出并启动新版本。
                        </p>
                      )}

                      {preferredInstaller &&
                        updatePhase === 'available' &&
                        updateResult.status === 'update-available' && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          <span>{preferredInstaller.name}</span>
                          {preferredInstaller.size > 0 && (
                            <span>· {formatBytes(preferredInstaller.size)}</span>
                          )}
                          {preferredInstaller.sha256 && (
                            <span className="text-emerald-600 dark:text-emerald-400">
                              · SHA-256 已就绪
                            </span>
                          )}
                        </div>
                      )}

                      {updateResult.releaseNotes && (
                        <p className="mt-2 whitespace-pre-line text-slate-600 dark:text-slate-400">
                          {updateResult.releaseNotes}
                        </p>
                      )}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
