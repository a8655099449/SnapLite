import type { RGBColor } from './color';

/**
 * 预缓存的屏幕帧像素快照：
 * - 桌面端 F1 选区由 Rust 原生二进制 IPC 直传原始 RGBA ArrayBuffer，零解码直接封装为 PixelBufferSnapshot，
 *   彻底消除覆盖层挂载首帧的整屏 GPU->CPU getImageData() 回读阻塞；
 * - 鼠标实时取色、内容块边缘检测与马赛克绘制均为纯内存数组 O(1) 访问（< 0.05ms）。
 */
export interface PixelBufferSnapshot {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const snapshotCache = new WeakMap<
  HTMLCanvasElement,
  { w: number; h: number; snap: PixelBufferSnapshot }
>();

/**
 * 将原始 32-bit RGBA 字节缓冲区（如 Tauri 二进制 IPC ArrayBuffer）零拷贝包装为像素快照
 */
export function createPixelSnapshotFromRgba(
  buffer: ArrayBuffer | Uint8Array | Uint8ClampedArray,
  width: number,
  height: number
): PixelBufferSnapshot | null {
  if (width <= 0 || height <= 0) return null;
  const expectedBytes = width * height * 4;
  let data: Uint8ClampedArray;
  if (buffer instanceof Uint8ClampedArray) {
    data = buffer;
  } else if (buffer instanceof Uint8Array) {
    data = new Uint8ClampedArray(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } else {
    data = new Uint8ClampedArray(buffer);
  }
  if (data.byteLength !== expectedBytes) {
    return null;
  }
  return { width, height, data };
}

/**
 * 直接将外部已知的原始 RGBA 快照绑定到画布缓存，避免后续调用再次触发 GPU->CPU getImageData
 */
export function setCachedPixelSnapshot(
  canvas: HTMLCanvasElement | null,
  snap: PixelBufferSnapshot | null
): void {
  if (!canvas) return;
  if (!snap) {
    snapshotCache.delete(canvas);
    return;
  }
  snapshotCache.set(canvas, { w: snap.width, h: snap.height, snap });
}

export function getCachedPixelSnapshot(
  canvas: HTMLCanvasElement | null
): PixelBufferSnapshot | null {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
  const cached = snapshotCache.get(canvas);
  if (cached && cached.w === canvas.width && cached.h === canvas.height) {
    return cached.snap;
  }
  return null;
}

export function getOrCreatePixelSnapshot(
  canvas: HTMLCanvasElement | null
): PixelBufferSnapshot | null {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
  const cached = snapshotCache.get(canvas);
  if (cached && cached.w === canvas.width && cached.h === canvas.height) {
    return cached.snap;
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const snap: PixelBufferSnapshot = {
      width: img.width,
      height: img.height,
      data: img.data,
    };
    snapshotCache.set(canvas, { w: canvas.width, h: canvas.height, snap });
    return snap;
  } catch {
    return null;
  }
}

export function invalidatePixelSnapshot(canvas: HTMLCanvasElement | null): void {
  if (canvas) {
    snapshotCache.delete(canvas);
  }
}

export function samplePixelFromSnapshot(
  snap: PixelBufferSnapshot | null,
  x: number,
  y: number
): RGBColor {
  if (!snap || snap.width <= 0 || snap.height <= 0) {
    return { r: 15, g: 23, b: 42 };
  }
  const sx = Math.max(0, Math.min(snap.width - 1, Math.round(x)));
  const sy = Math.max(0, Math.min(snap.height - 1, Math.round(y)));
  const offset = (sy * snap.width + sx) * 4;
  return {
    r: snap.data[offset] ?? 15,
    g: snap.data[offset + 1] ?? 23,
    b: snap.data[offset + 2] ?? 42,
  };
}

/**
 * 在尚未持有整屏内存快照（如 Web 沙箱首次悬停）时，仅读取 1×1 单像素色值，绝不回读整屏像素
 */
export function sampleSinglePixelFromCanvas(
  canvas: HTMLCanvasElement | null,
  x: number,
  y: number
): RGBColor {
  const cached = getCachedPixelSnapshot(canvas);
  if (cached) {
    return samplePixelFromSnapshot(cached, x, y);
  }
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    return { r: 15, g: 23, b: 42 };
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { r: 15, g: 23, b: 42 };
  const sx = Math.max(0, Math.min(canvas.width - 1, Math.round(x)));
  const sy = Math.max(0, Math.min(canvas.height - 1, Math.round(y)));
  try {
    const px = ctx.getImageData(sx, sy, 1, 1).data;
    return { r: px[0] ?? 15, g: px[1] ?? 23, b: px[2] ?? 42 };
  } catch {
    return { r: 15, g: 23, b: 42 };
  }
}
