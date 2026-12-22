import type {
  CaptureFrame,
  CaptureRect,
  MediaExt,
  PermissionState,
  PermissionStatusValue,
  PreparedOverlayMeta,
  RecordingFormat,
  ShortcutConfig,
  ShortcutRegistrationStatus,
  StartRecordingOptions,
  WindowRectInfo,
} from '../types/snaplite';
import { getSimulatedDesktopWindows } from './desktopSceneRenderer';
import { StreamingGifEncoder } from './gifEncoder';
import {
  LIGHTWEIGHT_TRANSLATION_PACK,
  createDefaultOfflinePackStatus,
  type OfflineModelPackStatus,
} from './offlineModelManager';
import type { UpdateInstallProgress } from './updater';

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type TauriListenFn = <T = unknown>(
  event: string,
  handler: (event: { event: string; payload: T }) => void
) => Promise<() => void>;

declare global {
  interface Window {
    __TAURI__?: {
      core?: {
        invoke?: TauriInvokeFn;
      };
      event?: {
        listen?: TauriListenFn;
      };
      window?: {
        getCurrentWindow?: () => {
          label?: string;
          hide?: () => Promise<void>;
        };
      };
      webviewWindow?: {
        getCurrentWebviewWindow?: () => {
          label?: string;
          hide?: () => Promise<void>;
        };
      };
    };
    __TAURI_INTERNALS__?: {
      invoke?: TauriInvokeFn;
      metadata?: {
        currentWindow?: {
          label?: string;
        };
      };
    };
    showSaveFilePicker?: (options?: {
      suggestedName?: string;
      types?: Array<{
        description: string;
        accept: Record<string, string[]>;
      }>;
    }) => Promise<{
      name?: string;
      createWritable: () => Promise<{
        write: (data: Uint8Array) => Promise<void>;
        close: () => Promise<void>;
      }>;
    }>;
  }
}

/**
 * 动态探测 Tauri v2 全局桥接（tauri.conf.json 开启 withGlobalTauri: true）
 * 零 @tauri-apps/api npm 依赖，确保浏览器 / AI Studio 沙箱下 100% 免编译报错运行。
 */
export function getTauriInvoke(): TauriInvokeFn | null {
  if (typeof window === 'undefined') return null;
  const fn = window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke;
  return typeof fn === 'function' ? fn : null;
}

export function isTauriDesktopRuntime(): boolean {
  return getTauriInvoke() !== null;
}

export function isTauriOverlayWindow(): boolean {
  if (typeof window === 'undefined') return false;
  const label =
    window.__TAURI__?.window?.getCurrentWindow?.()?.label ??
    window.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.()?.label ??
    window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label;
  if (label === 'capture-overlay') {
    return true;
  }
  return new URLSearchParams(window.location.search).get('overlay') === '1';
}

export async function listenTauriEvent<T = unknown>(
  eventName: string,
  onPayload: (payload: T) => void
): Promise<() => void> {
  const listen = typeof window !== 'undefined' ? window.__TAURI__?.event?.listen : undefined;
  if (typeof listen !== 'function') {
    return () => {};
  }
  return listen<T>(eventName, (ev) => onPayload(ev.payload));
}

// Web 预览模式注册的实时桌面画布数据源
let webDesktopCanvasGetter: (() => HTMLCanvasElement | null) | null = null;

export function registerWebDesktopCanvasSource(getter: () => HTMLCanvasElement | null): void {
  webDesktopCanvasGetter = getter;
}

interface WebRecordingSession {
  sessionId: string;
  options: StartRecordingOptions;
  startedAt: number;
  pausedAt: number | null;
  accumulatedPauseMs: number;
  gifEncoder?: StreamingGifEncoder;
  gifTimer?: number;
  mediaRecorder?: MediaRecorder;
  mediaChunks: Blob[];
  streamTimer?: number;
  cropCanvas: HTMLCanvasElement;
  cropCtx: CanvasRenderingContext2D;
  targetWidth: number;
  targetHeight: number;
  thumbnailUrl: string;
  liveBytesEstimate: number;
  cursorPos: { x: number; y: number };
  mouseTracker: (e: MouseEvent) => void;
}

const webRecordingSessions = new Map<string, WebRecordingSession>();
const webMockPins = new Map<
  string,
  { rect: CaptureRect; opacity: number; scale: number; clickThrough: boolean }
>();
let webMockLaunchAtLogin = false;

const MIME_MAP: Record<MediaExt, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  gif: 'image/gif',
};

export function dataUrlToUint8Array(dataUrl: string): Uint8Array {
  const commaIdx = dataUrl.indexOf(',');
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

/**
 * 可选：在用户主动点击“捕获真实屏幕标签页 (getDisplayMedia)”时尝试调用浏览器原生共享流抓取单帧底图；
 * 若在受限沙箱或用户拒绝时返回 null，前端无缝保留内置演示桌面画布。
 */
export async function tryCaptureDisplayMediaFrame(): Promise<CaptureFrame | null> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
    return null;
  }
  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30 },
      audio: false,
    });
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    const width = video.videoWidth || window.innerWidth;
    const height = video.videoHeight || window.innerHeight;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, width, height);
    return {
      dataUrl: canvas.toDataURL('image/png'),
      width,
      height,
      scaleFactor: 1,
      capturedAt: Date.now(),
    };
  } catch {
    return null;
  } finally {
    stream?.getTracks().forEach((t) => t.stop());
  }
}

function drawSimulatedCursor(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 15);
  ctx.lineTo(4.2, 11.5);
  ctx.lineTo(7.4, 18);
  ctx.lineTo(9.8, 16.8);
  ctx.lineTo(6.6, 10.5);
  ctx.lineTo(11.5, 10.5);
  ctx.closePath();
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = '#0f172a';
  ctx.stroke();
  ctx.restore();
}

export function getWebSessionEstimatedBytes(sessionId: string): number {
  const s = webRecordingSessions.get(sessionId);
  if (!s) return 0;
  if (s.gifEncoder) {
    return s.gifEncoder.getEstimatedBytes();
  }
  return s.liveBytesEstimate;
}

export const captureBridge = {
  async checkPermissions(): Promise<PermissionState> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<PermissionState>('check_permissions');
    }
    return {
      screenRecording: 'granted',
      accessibility: 'granted',
    };
  },

  async requestPermission(kind: 'screenRecording' | 'accessibility'): Promise<boolean> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<boolean>('request_permission', { kind });
    }
    const state: PermissionStatusValue = 'granted';
    return state === 'granted';
  },

  async captureScreen(rect?: CaptureRect): Promise<CaptureFrame> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<CaptureFrame>('capture_screen', { rect });
    }

    const sourceCanvas = webDesktopCanvasGetter?.();
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 900;

    const targetRect: CaptureRect = rect ?? { x: 0, y: 0, width: vw, height: vh };
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(targetRect.width * dpr));
    out.height = Math.max(1, Math.round(targetRect.height * dpr));
    const ctx = out.getContext('2d');

    if (ctx && sourceCanvas) {
      ctx.drawImage(
        sourceCanvas,
        Math.round(targetRect.x * dpr),
        Math.round(targetRect.y * dpr),
        Math.round(targetRect.width * dpr),
        Math.round(targetRect.height * dpr),
        0,
        0,
        out.width,
        out.height
      );
    }

    return {
      dataUrl: out.toDataURL('image/png'),
      width: targetRect.width,
      height: targetRect.height,
      scaleFactor: dpr,
      capturedAt: Date.now(),
    };
  },

  async listCapturableWindows(): Promise<WindowRectInfo[]> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<WindowRectInfo[]>('list_capturable_windows');
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
    return getSimulatedDesktopWindows(vw, vh);
  },

  async pinImage(payload: {
    dataUrl?: string;
    filePath?: string;
    rect: CaptureRect;
    opacity?: number;
    scale?: number;
  }): Promise<{ pinId: string }> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<{ pinId: string }>('pin_image', { payload });
    }
    const pinId = `pin_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    webMockPins.set(pinId, {
      rect: payload.rect,
      opacity: payload.opacity ?? 1,
      scale: payload.scale ?? 1,
      clickThrough: false,
    });
    return { pinId };
  },

  async updatePin(
    pinId: string,
    patch: { opacity?: number; scale?: number; clickThrough?: boolean }
  ): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('update_pin', { pinId, patch });
      return;
    }
    const current = webMockPins.get(pinId);
    if (current) {
      webMockPins.set(pinId, { ...current, ...patch });
    }
  },

  async closePin(pinId: string): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('close_pin', { pinId });
      return;
    }
    webMockPins.delete(pinId);
  },

  async startRecording(options: StartRecordingOptions): Promise<{ sessionId: string }> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<{ sessionId: string }>('start_recording', { options });
    }

    const sessionId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const scale = options.mode === 'gif' ? options.gifScale ?? 1 : 1;
    // H.264 / GIF 均对齐偶数像素宽高
    const targetWidth = Math.max(16, Math.round((options.rect.width * scale) / 2) * 2);
    const targetHeight = Math.max(16, Math.round((options.rect.height * scale) / 2) * 2);

    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = targetWidth;
    cropCanvas.height = targetHeight;
    const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: options.mode === 'gif' });
    if (!cropCtx) {
      throw new Error('Unable to initialize recording canvas context');
    }

    const session: WebRecordingSession = {
      sessionId,
      options,
      startedAt: Date.now(),
      pausedAt: null,
      accumulatedPauseMs: 0,
      mediaChunks: [],
      cropCanvas,
      cropCtx,
      targetWidth,
      targetHeight,
      thumbnailUrl: '',
      liveBytesEstimate: 0,
      cursorPos: {
        x: options.rect.x + options.rect.width / 2,
        y: options.rect.y + options.rect.height / 2,
      },
      mouseTracker: (e: MouseEvent) => {
        session.cursorPos = { x: e.clientX, y: e.clientY };
      },
    };

    window.addEventListener('mousemove', session.mouseTracker, { passive: true });

    const pumpSelectionFrame = () => {
      const src = webDesktopCanvasGetter?.();
      const dpr = window.devicePixelRatio || 1;
      if (src) {
        cropCtx.drawImage(
          src,
          Math.round(options.rect.x * dpr),
          Math.round(options.rect.y * dpr),
          Math.round(options.rect.width * dpr),
          Math.round(options.rect.height * dpr),
          0,
          0,
          targetWidth,
          targetHeight
        );
      } else {
        cropCtx.fillStyle = '#0f172a';
        cropCtx.fillRect(0, 0, targetWidth, targetHeight);
      }

      if (options.showCursor) {
        const localX = (session.cursorPos.x - options.rect.x) * scale;
        const localY = (session.cursorPos.y - options.rect.y) * scale;
        if (localX >= 0 && localX <= targetWidth && localY >= 0 && localY <= targetHeight) {
          drawSimulatedCursor(cropCtx, localX, localY);
        }
      }

      if (!session.thumbnailUrl) {
        session.thumbnailUrl = cropCanvas.toDataURL('image/png');
      }
    };

    pumpSelectionFrame();
    const intervalMs = Math.max(16, Math.round(1000 / Math.max(1, options.fps)));

    if (options.mode === 'gif') {
      const gifEncoder = new StreamingGifEncoder(targetWidth, targetHeight);
      session.gifEncoder = gifEncoder;

      const captureGifTick = () => {
        if (session.pausedAt !== null) return;
        pumpSelectionFrame();
        const imgData = cropCtx.getImageData(0, 0, targetWidth, targetHeight);
        gifEncoder.addRgbaFrame(imgData.data, intervalMs);
      };

      captureGifTick();
      session.gifTimer = window.setInterval(captureGifTick, intervalMs);
    } else {
      // 视频模式：使用 Canvas captureStream + MediaRecorder 录制真实可回放视频流
      session.streamTimer = window.setInterval(() => {
        if (session.pausedAt === null) {
          pumpSelectionFrame();
        }
      }, intervalMs);

      if (typeof cropCanvas.captureStream === 'function' && typeof MediaRecorder !== 'undefined') {
        const stream = cropCanvas.captureStream(options.fps);
        const candidates = [
          'video/mp4;codecs=avc1',
          'video/mp4',
          'video/webm;codecs=vp9',
          'video/webm;codecs=vp8',
          'video/webm',
        ];
        const mimeType =
          candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
        const recorder = mimeType
          ? new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 })
          : new MediaRecorder(stream);

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            session.mediaChunks.push(ev.data);
            session.liveBytesEstimate += ev.data.size;
          }
        };
        recorder.start(250);
        session.mediaRecorder = recorder;
      }
    }

    webRecordingSessions.set(sessionId, session);
    return { sessionId };
  },

  async pauseRecording(sessionId: string): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('pause_recording', { sessionId });
      return;
    }
    const s = webRecordingSessions.get(sessionId);
    if (!s || s.pausedAt !== null) return;
    s.pausedAt = Date.now();
    if (s.mediaRecorder && s.mediaRecorder.state === 'recording') {
      s.mediaRecorder.pause();
    }
  },

  async resumeRecording(sessionId: string): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('resume_recording', { sessionId });
      return;
    }
    const s = webRecordingSessions.get(sessionId);
    if (!s || s.pausedAt === null) return;
    s.accumulatedPauseMs += Date.now() - s.pausedAt;
    s.pausedAt = null;
    if (s.mediaRecorder && s.mediaRecorder.state === 'paused') {
      s.mediaRecorder.resume();
    }
  },

  async stopRecording(sessionId: string): Promise<{
    filePath: string;
    durationMs: number;
    sizeBytes: number;
    format: RecordingFormat;
    previewUrl?: string;
    thumbnailUrl?: string;
    bytes?: Uint8Array;
    mimeType?: string;
    width?: number;
    height?: number;
  }> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke('stop_recording', { sessionId });
    }

    const s = webRecordingSessions.get(sessionId);
    if (!s) {
      throw new Error(`Recording session not found: ${sessionId}`);
    }
    webRecordingSessions.delete(sessionId);
    window.removeEventListener('mousemove', s.mouseTracker);

    if (s.gifTimer !== undefined) window.clearInterval(s.gifTimer);
    if (s.streamTimer !== undefined) window.clearInterval(s.streamTimer);

    const endMs = s.pausedAt ?? Date.now();
    const durationMs = Math.max(200, endMs - s.startedAt - s.accumulatedPauseMs);
    const baseDir = (s.options.outputDir || 'C:\\Users\\Public\\Pictures\\SnapLite').replace(
      /[\\/]+$/,
      ''
    );
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

    if (s.options.mode === 'gif' && s.gifEncoder) {
      const gifBytes = s.gifEncoder.finish();
      const copyBuf = new Uint8Array(gifBytes.byteLength);
      copyBuf.set(gifBytes);
      const blob = new Blob([copyBuf.buffer], { type: 'image/gif' });
      const previewUrl = URL.createObjectURL(blob);
      return {
        filePath: `${baseDir}\\SnapLite_${stamp}.gif`,
        durationMs,
        sizeBytes: gifBytes.byteLength,
        format: 'gif',
        previewUrl,
        thumbnailUrl: previewUrl,
        bytes: gifBytes,
        mimeType: 'image/gif',
        width: s.targetWidth,
        height: s.targetHeight,
      };
    }

    // 视频模式收尾
    if (s.mediaRecorder && s.mediaRecorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        const rec = s.mediaRecorder!;
        rec.onstop = () => resolve();
        rec.stop();
      });
    }

    const mimeType = s.mediaRecorder?.mimeType || 'video/webm';
    const blob = new Blob(s.mediaChunks, { type: mimeType });
    const arrayBuf = await blob.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    const previewUrl = URL.createObjectURL(blob);

    return {
      filePath: `${baseDir}\\SnapLite_${stamp}.mp4`,
      durationMs,
      sizeBytes: bytes.byteLength,
      format: 'mp4',
      previewUrl,
      thumbnailUrl: s.thumbnailUrl,
      bytes,
      mimeType,
      width: s.targetWidth,
      height: s.targetHeight,
    };
  },

  async copyImageToClipboard(pngBytes: Uint8Array): Promise<boolean> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<boolean>('copy_image_to_clipboard', {
        pngBytes: Array.from(pngBytes),
      });
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        const copy = new Uint8Array(pngBytes.byteLength);
        copy.set(pngBytes);
        const blob = new Blob([copy.buffer], { type: 'image/png' });
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  },

  async saveMediaFile(params: {
    bytes: Uint8Array;
    defaultName: string;
    ext: MediaExt;
  }): Promise<{ saved: boolean; path?: string }> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<{ saved: boolean; path?: string }>('save_media_file', {
        defaultName: params.defaultName,
        ext: params.ext,
        bytes: Array.from(params.bytes),
      });
    }

    const cleanBase = params.defaultName.replace(/\.(png|jpg|jpeg|webp|mp4|gif|webm)$/i, '');
    const suggestedName = `${cleanBase}.${params.ext}`;
    const mime = MIME_MAP[params.ext];

    // 优先尝试 File System Access API；用户取消（AbortError）绝不触发降级下载，沙箱 SecurityError 自动降级为 Blob 下载
    if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName,
          types: [
            {
              description: `${params.ext.toUpperCase()} File`,
              accept: { [mime]: [`.${params.ext}`] },
            },
          ],
        });
        const writable = await handle.createWritable();
        await writable.write(params.bytes);
        await writable.close();
        return { saved: true, path: handle.name ?? suggestedName };
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return { saved: false };
        }
        // SecurityError（跨源 iframe 沙箱）或其他受限错误，自动降级为 Blob 下载
      }
    }

    if (typeof document !== 'undefined') {
      const copy = new Uint8Array(params.bytes.byteLength);
      copy.set(params.bytes);
      const blob = new Blob([copy.buffer], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = suggestedName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      return { saved: true, path: suggestedName };
    }

    return { saved: false };
  },

  async registerGlobalShortcuts(map: ShortcutConfig): Promise<ShortcutRegistrationStatus> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<ShortcutRegistrationStatus>('register_global_shortcuts', { map });
    }
    return { ok: true, errors: {} };
  },

  async setShortcutRecording(paused: boolean): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('set_shortcut_recording', { paused });
    }
  },

  async getShortcutRegistrationStatus(): Promise<ShortcutRegistrationStatus> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<ShortcutRegistrationStatus>('get_shortcut_registration_status');
    }
    return { ok: true, errors: {} };
  },

  async getLaunchAtLogin(): Promise<boolean> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<boolean>('get_launch_at_login');
    }
    return webMockLaunchAtLogin;
  },

  async setLaunchAtLogin(enabled: boolean): Promise<boolean> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<boolean>('set_launch_at_login', { enabled });
    }
    webMockLaunchAtLogin = enabled;
    return enabled;
  },

  async notifyHistoryUpdated(): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('notify_history_updated');
    }
  },

  async hideCurrentWindow(): Promise<void> {
    if (typeof window === 'undefined') return;
    const win =
      window.__TAURI__?.window?.getCurrentWindow?.() ??
      window.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.();
    if (win?.hide) {
      await win.hide();
      return;
    }
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('hide_main_window');
    }
  },

  async setCloseToTray(enabled: boolean): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('set_close_to_tray', { enabled });
    }
  },

  async triggerNativeCaptureOverlay(intent: 'capture' | 'record' = 'capture'): Promise<boolean> {
    const invoke = getTauriInvoke();
    if (!invoke) return false;
    await invoke<void>('trigger_capture_overlay', { intent });
    return true;
  },

  async consumePreparedOverlay(): Promise<PreparedOverlayMeta | null> {
    const invoke = getTauriInvoke();
    if (!invoke) return null;
    return invoke<PreparedOverlayMeta | null>('consume_prepared_overlay');
  },

  /**
   * 通过 Tauri v2 原生二进制 IPC (tauri::ipc::Response) 零编码直取 32-bit RGBA 像素 ArrayBuffer
   */
  async consumePreparedFrameBytes(seq: number): Promise<ArrayBuffer | null> {
    const invoke = getTauriInvoke();
    if (!invoke) return null;
    const raw = await invoke<ArrayBuffer | Uint8Array | number[]>(
      'consume_prepared_frame_bytes',
      { seq }
    );
    if (raw instanceof ArrayBuffer) {
      return raw;
    }
    if (ArrayBuffer.isView(raw)) {
      return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
    }
    if (Array.isArray(raw)) {
      return new Uint8Array(raw).buffer;
    }
    return null;
  },

  async presentPreparedOverlay(seq?: number): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('present_prepared_overlay', { seq: seq ?? null });
    }
  },

  async hideCaptureOverlay(): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('hide_capture_overlay');
    }
  },

  async setOverlayClickThrough(ignore: boolean): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('set_overlay_click_through', { ignore });
    }
  },

  async setOverlayRecordingPillMode(params: {
    active: boolean;
    pillRect?: CaptureRect;
    silentHidden?: boolean;
    recordRect?: CaptureRect;
    paused?: boolean;
  }): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('set_overlay_recording_pill_mode', {
        active: params.active,
        pillRect: params.pillRect ?? null,
        silentHidden: Boolean(params.silentHidden),
        recordRect: params.recordRect ?? null,
        paused: params.paused ?? null,
      });
    }
  },

  async setOverlayScrollCaptureMode(params: {
    active: boolean;
    panelRect?: CaptureRect;
    captureRect?: CaptureRect;
  }): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('set_overlay_scroll_capture_mode', {
        active: params.active,
        panelRect: params.panelRect ?? null,
        captureRect: params.captureRect ?? null,
      });
    }
  },

  async setOverlayResultToastMode(params: {
    active: boolean;
    width?: number;
    height?: number;
  }): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('set_overlay_result_toast_mode', {
        active: params.active,
        width: params.width ?? null,
        height: params.height ?? null,
      });
    }
  },

  async pickFolder(defaultPath?: string): Promise<string | null> {
    const invoke = getTauriInvoke();
    if (!invoke) return null;
    return invoke<string | null>('pick_folder', {
      defaultPath: defaultPath ?? null,
    });
  },

  async openInFolder(filePath: string): Promise<boolean> {
    const invoke = getTauriInvoke();
    if (!invoke) return false;
    await invoke<void>('open_in_folder', { filePath });
    return true;
  },

  async notifyRecordingStatus(params: {
    title: string;
    subtitle: string;
    durationMs?: number;
    openPath?: string;
    accentKind?: 'recording' | 'success' | 'info';
  }): Promise<void> {
    const invoke = getTauriInvoke();
    if (!invoke) return;
    await invoke<void>('notify_recording_status', {
      title: params.title,
      subtitle: params.subtitle,
      durationMs: params.durationMs ?? 4500,
      openPath: params.openPath ?? null,
      accentKind: params.accentKind ?? 'info',
    });
  },

  async downloadAndInstallUpdate(params: {
    url: string;
    assetName: string;
    version: string;
    expectedSha256?: string;
    totalBytes?: number;
    onProgress?: (progress: UpdateInstallProgress) => void;
  }): Promise<{ ok: boolean; version: string; error?: string }> {
    const invoke = getTauriInvoke();
    if (invoke) {
      let unlisten: (() => void) | null = null;
      try {
        if (params.onProgress) {
          unlisten = await listenTauriEvent<UpdateInstallProgress>(
            'snaplite://update-progress',
            (payload) => params.onProgress?.(payload)
          );
        }
        return await invoke<{ ok: boolean; version: string; error?: string }>(
          'download_and_install_update',
          {
            url: params.url,
            assetName: params.assetName,
            version: params.version,
            expectedSha256: params.expectedSha256 ?? null,
            totalBytes: Math.max(0, Math.round(params.totalBytes ?? 0)),
          }
        );
      } finally {
        unlisten?.();
      }
    }

    // Web 预览沙箱：模拟真实的后台下载 -> SHA-256 校验 -> 后台静默安装阶段，便于无桌面环境完整体验交互流程
    const cleanVersion = params.version.trim().replace(/^v/i, '');
    const total = Math.max(2_400_000, params.totalBytes ?? 2_400_000);
    const delay = (ms: number) => new Promise<void>((r) => globalThis.setTimeout(r, ms));
    const steps = [18, 42, 68, 91, 100];
    for (const pct of steps) {
      params.onProgress?.({
        phase: 'downloading',
        version: cleanVersion,
        downloadedBytes: Math.round((total * pct) / 100),
        totalBytes: total,
        percent: pct,
      });
      await delay(140);
    }
    params.onProgress?.({
      phase: 'verifying',
      version: cleanVersion,
      downloadedBytes: total,
      totalBytes: total,
      percent: 100,
    });
    await delay(220);
    params.onProgress?.({
      phase: 'installing',
      version: cleanVersion,
      downloadedBytes: total,
      totalBytes: total,
      percent: 100,
    });
    await delay(320);
    params.onProgress?.({
      phase: 'ready-to-restart',
      version: cleanVersion,
      downloadedBytes: total,
      totalBytes: total,
      percent: 100,
    });
    return { ok: true, version: cleanVersion };
  },

  async restartToApplyUpdate(): Promise<{ ok: boolean; simulated?: boolean }> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('restart_to_apply_update');
      return { ok: true };
    }
    return { ok: true, simulated: true };
  },

  async getPendingUpdateRestart(): Promise<{ targetVersion: string } | null> {
    const invoke = getTauriInvoke();
    if (!invoke) return null;
    return invoke<{ targetVersion: string } | null>('get_pending_update_restart');
  },

  async isRunningAsAdmin(): Promise<boolean> {
    const invoke = getTauriInvoke();
    if (!invoke) return false;
    return invoke<boolean>('is_running_as_admin');
  },

  async relaunchAsAdmin(): Promise<{ ok: boolean; simulated?: boolean; error?: string }> {
    const invoke = getTauriInvoke();
    if (!invoke) {
      return { ok: true, simulated: true };
    }
    try {
      const ok = await invoke<boolean>('relaunch_as_admin');
      return { ok };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '无法以管理员身份重启',
      };
    }
  },

  async captureRegionFrame(rect: CaptureRect): Promise<CaptureFrame | null> {
    const invoke = getTauriInvoke();
    if (!invoke) return null;
    return invoke<CaptureFrame>('capture_screen', { rect });
  },

  async sendScrollWheelAt(x: number, y: number, delta: number): Promise<void> {
    const invoke = getTauriInvoke();
    if (!invoke) return;
    await invoke<void>('send_scroll_wheel_at', { x, y, delta }).catch(() => {});
  },

  async runLocalOcr(
    pngBytes: Uint8Array,
    preferredLang?: string
  ): Promise<{
    language: string;
    imageWidth: number;
    imageHeight: number;
    lines: Array<{
      text: string;
      x: number;
      y: number;
      width: number;
      height: number;
      words: Array<{ text: string; x: number; y: number; width: number; height: number }>;
    }>;
    latinLanguage?: string | null;
    latinLines?: Array<{
      text: string;
      x: number;
      y: number;
      width: number;
      height: number;
      words: Array<{ text: string; x: number; y: number; width: number; height: number }>;
    }>;
  } | null> {
    const invoke = getTauriInvoke();
    if (!invoke) return null;
    return invoke('run_local_ocr', {
      pngBytes: Array.from(pngBytes),
      preferredLang: preferredLang ?? null,
    });
  },

  async getOfflineTranslationPackStatus(): Promise<OfflineModelPackStatus> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<OfflineModelPackStatus>('get_offline_translation_pack_status');
    }
    return webPackStatus;
  },

  async startDownloadOfflineTranslationPack(
    customMirrorUrl?: string,
    onWebProgress?: (status: OfflineModelPackStatus) => void
  ): Promise<OfflineModelPackStatus> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<OfflineModelPackStatus>('start_download_offline_translation_pack', {
        customMirrorUrl: customMirrorUrl?.trim() ? customMirrorUrl.trim() : null,
      });
    }
    // Web 沙箱预览模式：仅模拟进度交互以验证设置页暂停/续传/清理流程，桌面端运行真实 curl.exe 静默下载
    if (webPackTimer !== null) {
      window.clearInterval(webPackTimer);
      webPackTimer = null;
    }
    const baseBytes =
      webPackStatus.phase === 'paused' ? webPackStatus.downloadedBytes : 0;
    const total = LIGHTWEIGHT_TRANSLATION_PACK.estimatedBytes;
    webPackStatus = {
      ...createDefaultOfflinePackStatus(),
      phase: 'downloading',
      downloadedBytes: baseBytes,
      totalBytes: total,
      percent: Math.round((baseBytes / total) * 100),
      activeMirror: customMirrorUrl?.trim() || LIGHTWEIGHT_TRANSLATION_PACK.defaultMirrors[0],
      installDir: 'C:\\Users\\Demo\\AppData\\Local\\SnapLite\\models\\opus-mt-zh-en-int8-v1',
    };
    onWebProgress?.(webPackStatus);

    webPackTimer = window.setInterval(() => {
      const nextBytes = Math.min(total, webPackStatus.downloadedBytes + Math.round(total * 0.14));
      const pct = Math.min(100, Math.round((nextBytes / total) * 100));
      if (nextBytes >= total) {
        if (webPackTimer !== null) {
          window.clearInterval(webPackTimer);
          webPackTimer = null;
        }
        webPackStatus = {
          ...webPackStatus,
          phase: 'ready',
          installed: true,
          downloadedBytes: total,
          totalBytes: total,
          diskBytes: total,
          percent: 100,
          runnerReady: true,
          activeMirror: null,
          error: null,
        };
      } else {
        webPackStatus = {
          ...webPackStatus,
          phase: 'downloading',
          downloadedBytes: nextBytes,
          totalBytes: total,
          diskBytes: nextBytes,
          percent: pct,
        };
      }
      onWebProgress?.(webPackStatus);
    }, 320);

    return webPackStatus;
  },

  async cancelOfflineTranslationPackDownload(): Promise<void> {
    const invoke = getTauriInvoke();
    if (invoke) {
      await invoke<void>('cancel_offline_translation_pack_download');
      return;
    }
    if (webPackTimer !== null) {
      window.clearInterval(webPackTimer);
      webPackTimer = null;
    }
    if (webPackStatus.phase === 'downloading') {
      webPackStatus = {
        ...webPackStatus,
        phase: 'paused',
        error: null,
      };
    }
  },

  async deleteOfflineTranslationPack(): Promise<OfflineModelPackStatus> {
    const invoke = getTauriInvoke();
    if (invoke) {
      return invoke<OfflineModelPackStatus>('delete_offline_translation_pack');
    }
    if (webPackTimer !== null) {
      window.clearInterval(webPackTimer);
      webPackTimer = null;
    }
    webPackStatus = createDefaultOfflinePackStatus();
    return webPackStatus;
  },

  async translateWithLocalPack(
    sourceLang: string,
    targetLang: string,
    texts: string[]
  ): Promise<{ sourceLang: string; targetLang: string; translations: string[] }> {
    const invoke = getTauriInvoke();
    if (!invoke) {
      throw new Error('Web 预览环境不支持本地推理可执行文件；请在 Windows 桌面端使用。');
    }
    return invoke('translate_with_local_pack', {
      sourceLang,
      targetLang,
      texts,
    });
  },

  async translateTextsFreeOnline(
    sourceLang: string,
    targetLang: string,
    texts: string[]
  ): Promise<{
    sourceLang: string;
    targetLang: string;
    translations: string[];
    provider: string;
  } | null> {
    const invoke = getTauriInvoke();
    if (!invoke) {
      return null;
    }
    return invoke('translate_texts_free_online', {
      sourceLang,
      targetLang,
      texts,
    });
  },
};

let webPackStatus: OfflineModelPackStatus = createDefaultOfflinePackStatus();
let webPackTimer: number | null = null;
