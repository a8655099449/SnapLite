import { DEFAULT_GITHUB_REPO } from './version';
import type { AppSettings, HistoryEntry } from '../types/snaplite';
import { DEFAULT_NAMING_TEMPLATE } from '../utils/naming';
import { safeStorage } from '../utils/safeStorage';

export const SETTINGS_STORAGE_KEY = 'snaplite.settings.v1';
export const HISTORY_STORAGE_KEY = 'snaplite.history.v1';
export const MAX_HISTORY_ITEMS = 30;

export const ANNOTATION_COLORS = [
  '#EF4444', // Red
  '#F59E0B', // Amber
  '#10B981', // Emerald
  '#0EA5E9', // Sky
  '#6366F1', // Indigo
  '#F8FAFC', // White
  '#0F172A', // Slate Dark
];

export const STROKE_WIDTH_OPTIONS = [2, 4, 6] as const;

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  shortcuts: {
    startCapture: 'F1',
    pauseRecording: 'F8',
    startRegionRecord: '',
    quickPinClipboard: '',
    togglePinsVisibility: '',
  },
  defaultSaveDir: 'C:\\Users\\Public\\Pictures\\SnapLite',
  videoSaveDir: 'C:\\Users\\Public\\Videos\\SnapLite',
  namingTemplate: DEFAULT_NAMING_TEMPLATE,
  imageFormat: 'png',
  jpgQuality: 0.92,
  defaultStrokeColor: '#EF4444',
  defaultStrokeWidth: 4,
  autoSnapWindow: true,
  showMagnifier: true,
  pinDoubleClickAction: 'close',
  pinDefaultShadow: true,
  countdownSeconds: 0,
  mp4Fps: 30,
  mp4BitratePreset: 'high',
  gifDefaultFps: 15,
  gifDefaultScale: 1,
  recordShowCursor: true,
  recordSystemAudio: true,
  closeToTray: true,
  launchAtLogin: true,
  autoCheckUpdates: false, // 默认关闭后台与启动自动轮询
  githubRepo: DEFAULT_GITHUB_REPO,
  autoDownloadTranslationPack: true, // 默认在后台静默下载轻量离线翻译包（~98 MB）
  translationPackMirrorUrl: '',
};

export const DEFAULT_AUDIO_MIGRATION_KEY = 'snaplite.migration.default_audio_v1';

export function loadPersistedSettings(storage = safeStorage): AppSettings {
  const saved = storage.getJSON<Partial<AppSettings>>(SETTINGS_STORAGE_KEY, {});
  const savedShortcuts = (saved.shortcuts ?? {}) as Partial<AppSettings['shortcuts']>;

  // 一次性迁移：早期版本默认关闭了录制声音，升级后默认强制打开一次；之后若用户手动取消则永久尊重用户选择
  const migratedAudio = storage.getItem(DEFAULT_AUDIO_MIGRATION_KEY) === '1';
  let recordSystemAudio =
    saved.recordSystemAudio === undefined ? true : saved.recordSystemAudio;
  if (!migratedAudio) {
    recordSystemAudio = true;
    storage.setItem(DEFAULT_AUDIO_MIGRATION_KEY, '1');
    storage.setJSON(SETTINGS_STORAGE_KEY, {
      ...saved,
      recordSystemAudio: true,
    });
  }

  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    videoSaveDir: saved.videoSaveDir ?? DEFAULT_SETTINGS.videoSaveDir,
    recordSystemAudio,
    launchAtLogin:
      saved.launchAtLogin === undefined ? true : saved.launchAtLogin,
    autoDownloadTranslationPack:
      saved.autoDownloadTranslationPack === undefined
        ? true
        : saved.autoDownloadTranslationPack,
    translationPackMirrorUrl:
      typeof saved.translationPackMirrorUrl === 'string'
        ? saved.translationPackMirrorUrl
        : '',
    shortcuts: {
      startCapture: savedShortcuts.startCapture ?? DEFAULT_SETTINGS.shortcuts.startCapture,
      pauseRecording: savedShortcuts.pauseRecording ?? DEFAULT_SETTINGS.shortcuts.pauseRecording,
      startRegionRecord: savedShortcuts.startRegionRecord ?? DEFAULT_SETTINGS.shortcuts.startRegionRecord,
      quickPinClipboard: savedShortcuts.quickPinClipboard ?? DEFAULT_SETTINGS.shortcuts.quickPinClipboard,
      togglePinsVisibility:
        savedShortcuts.togglePinsVisibility ?? DEFAULT_SETTINGS.shortcuts.togglePinsVisibility,
    },
  };
}

export function savePersistedSettings(settings: AppSettings): void {
  safeStorage.setJSON(SETTINGS_STORAGE_KEY, settings);
}

export function loadPersistedHistory(storage = safeStorage): HistoryEntry[] {
  const items = storage.getJSON<HistoryEntry[]>(HISTORY_STORAGE_KEY, []);
  return Array.isArray(items) ? items : [];
}

export function sanitizeHistoryEntryForStorage(item: HistoryEntry): HistoryEntry {
  return {
    ...item,
    previewUrl: item.previewUrl.startsWith('blob:') ? item.thumbnailUrl : item.previewUrl,
  };
}

export function mergeHistoryEntries(
  existing: HistoryEntry[],
  incoming: HistoryEntry | HistoryEntry[],
  maxItems = MAX_HISTORY_ITEMS
): HistoryEntry[] {
  const incomingList = Array.isArray(incoming) ? incoming : [incoming];
  const byId = new Map<string, HistoryEntry>();
  for (const entry of [...incomingList, ...existing]) {
    if (!entry || !entry.id) continue;
    if (!byId.has(entry.id)) {
      byId.set(entry.id, sanitizeHistoryEntryForStorage(entry));
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, maxItems);
}

export function savePersistedHistory(entries: HistoryEntry[], storage = safeStorage): void {
  // 仅持久化轻量缩略图记录，避免大体积视频塞满本地存储配额
  const trimmed = entries.slice(0, MAX_HISTORY_ITEMS).map(sanitizeHistoryEntryForStorage);
  storage.setJSON(HISTORY_STORAGE_KEY, trimmed);
}

/**
 * 跨窗口原子合并写入单条历史记录：
 * 每次写入前先读取最新本地存储并按 id 去重合并，彻底杜绝后台常驻的 main 设置窗用旧快照覆盖 capture-overlay 刚生成的截图记录。
 */
export function upsertPersistedHistoryEntry(
  entry: HistoryEntry,
  storage = safeStorage
): HistoryEntry[] {
  const latest = loadPersistedHistory(storage);
  const merged = mergeHistoryEntries(latest, entry, MAX_HISTORY_ITEMS);
  storage.setJSON(HISTORY_STORAGE_KEY, merged);
  return merged;
}

export function removePersistedHistoryEntry(id: string, storage = safeStorage): HistoryEntry[] {
  const latest = loadPersistedHistory(storage);
  const next = latest.filter((item) => item.id !== id);
  storage.setJSON(HISTORY_STORAGE_KEY, next);
  return next;
}

export function removePersistedHistoryByFilePath(
  filePath: string,
  storage = safeStorage
): HistoryEntry[] {
  const latest = loadPersistedHistory(storage);
  const next = latest.filter((item) => item.filePath !== filePath);
  storage.setJSON(HISTORY_STORAGE_KEY, next);
  return next;
}

export function clearPersistedHistory(storage = safeStorage): HistoryEntry[] {
  storage.setJSON(HISTORY_STORAGE_KEY, []);
  return [];
}
