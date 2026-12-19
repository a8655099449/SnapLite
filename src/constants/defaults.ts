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
    startRegionRecord: 'F2',
    quickPinClipboard: 'F3',
    togglePinsVisibility: 'Shift+F3',
  },
  defaultSaveDir: 'C:\\Users\\Public\\Pictures\\SnapLite',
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
  recordSystemAudio: false,
  closeToTray: true,
  launchAtLogin: false,
  autoCheckUpdates: false, // 默认关闭后台与启动自动轮询
  githubRepo: DEFAULT_GITHUB_REPO,
};

export function loadPersistedSettings(): AppSettings {
  const saved = safeStorage.getJSON<Partial<AppSettings>>(SETTINGS_STORAGE_KEY, {});
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    shortcuts: {
      ...DEFAULT_SETTINGS.shortcuts,
      ...(saved.shortcuts ?? {}),
    },
  };
}

export function savePersistedSettings(settings: AppSettings): void {
  safeStorage.setJSON(SETTINGS_STORAGE_KEY, settings);
}

export function loadPersistedHistory(): HistoryEntry[] {
  const items = safeStorage.getJSON<HistoryEntry[]>(HISTORY_STORAGE_KEY, []);
  return Array.isArray(items) ? items : [];
}

export function savePersistedHistory(entries: HistoryEntry[]): void {
  // 仅持久化轻量缩略图记录，避免大体积视频塞满本地存储配额
  const trimmed = entries.slice(0, MAX_HISTORY_ITEMS).map((item) => ({
    ...item,
    previewUrl: item.previewUrl.startsWith('blob:') ? item.thumbnailUrl : item.previewUrl,
  }));
  safeStorage.setJSON(HISTORY_STORAGE_KEY, trimmed);
}
