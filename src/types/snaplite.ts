export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureFrame {
  dataUrl: string;
  width: number;
  height: number;
  scaleFactor: number;
  originX?: number;
  originY?: number;
  capturedAt: number;
}

export interface PreparedOverlayMeta {
  seq: number;
  intent: string;
  width: number;
  height: number;
  scaleFactor: number;
  originX?: number;
  originY?: number;
  capturedAt: number;
  windows: WindowRectInfo[];
  perfF1PressedMs?: number;
  perfCaptureDoneMs?: number;
}

export interface WindowRectInfo {
  id: string;
  title: string;
  appName: string;
  rect: CaptureRect;
  zOrder: number;
}

export type PermissionStatusValue = 'granted' | 'denied' | 'unknown';

export interface PermissionState {
  screenRecording: PermissionStatusValue;
  accessibility: PermissionStatusValue;
}

export type RecordingFormat = 'mp4' | 'gif';

export interface StartRecordingOptions {
  mode: RecordingFormat;
  rect: CaptureRect;
  fps: number;
  showCursor: boolean;
  recordAudio: boolean;
  outputDir?: string;
  gifScale?: 1 | 0.75 | 0.5;
  mp4BitratePreset?: 'standard' | 'high' | 'lossless-like';
}

export interface RecordingResult {
  sessionId: string;
  filePath: string;
  durationMs: number;
  sizeBytes: number;
  format: RecordingFormat;
  width: number;
  height: number;
  /** Web 预览模式可直接用于回放与导出的 Blob URL / Data URL / 字节流 */
  previewUrl?: string;
  thumbnailUrl?: string;
  bytes?: Uint8Array;
  mimeType?: string;
}

export interface ShortcutConfig {
  startCapture: string;
  pauseRecording: string;
  quickPinClipboard: string;
  startRegionRecord: string;
  togglePinsVisibility: string;
}

export interface ShortcutRegistrationStatus {
  ok: boolean;
  errors: Partial<Record<keyof ShortcutConfig, string>>;
}

export type AnnotationTool =
  | 'select'
  | 'rect'
  | 'ellipse'
  | 'arrow'
  | 'pen'
  | 'highlighter'
  | 'mosaic'
  | 'text'
  | 'step';

export interface AnnotationPoint {
  x: number;
  y: number;
}

export interface AnnotationItem {
  id: string;
  tool: Exclude<AnnotationTool, 'select'>;
  color: string;
  strokeWidth: number;
  start: AnnotationPoint;
  end: AnnotationPoint;
  points?: AnnotationPoint[];
  text?: string;
  stepNumber?: number;
}

export interface PinItem {
  pinId: string;
  dataUrl: string;
  rect: CaptureRect;
  naturalWidth: number;
  naturalHeight: number;
  scale: number;
  opacity: number;
  clickThrough: boolean;
  createdAt: number;
  title: string;
}

export type MediaExt = 'png' | 'jpg' | 'webp' | 'mp4' | 'gif';

export interface HistoryEntry {
  id: string;
  kind: 'screenshot' | 'gif' | 'mp4';
  title: string;
  ext: MediaExt;
  width: number;
  height: number;
  sizeBytes: number;
  durationMs?: number;
  createdAt: number;
  thumbnailUrl: string;
  previewUrl: string;
  filePath?: string;
}

export type ThemeMode = 'dark' | 'light' | 'system';

export interface AppSettings {
  theme: ThemeMode;
  shortcuts: ShortcutConfig;
  defaultSaveDir: string;
  videoSaveDir: string;
  namingTemplate: string;
  imageFormat: 'png' | 'jpg' | 'webp';
  jpgQuality: number;
  defaultStrokeColor: string;
  defaultStrokeWidth: number;
  autoSnapWindow: boolean;
  showMagnifier: boolean;
  pinDoubleClickAction: 'close' | 'resetScale' | 'none';
  pinDefaultShadow: boolean;
  countdownSeconds: 0 | 3;
  mp4Fps: 30 | 60;
  mp4BitratePreset: 'standard' | 'high' | 'lossless-like';
  gifDefaultFps: 10 | 15 | 20;
  gifDefaultScale: 1 | 0.75 | 0.5;
  recordShowCursor: boolean;
  recordSystemAudio: boolean;
  closeToTray: boolean;
  launchAtLogin: boolean;
  autoCheckUpdates: boolean;
  githubRepo: string;
  autoDownloadTranslationPack: boolean;
  translationPackMirrorUrl: string;
}

export type SettingsTabId = 'general' | 'capture' | 'recording' | 'history' | 'about';
