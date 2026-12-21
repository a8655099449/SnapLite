import type { RGBColor } from './color';

/**
 * 预缓存的屏幕帧像素快照：
 * 在覆盖层打开或底图变化时一次性读取一次 RGBA 内存缓冲，
 * 将鼠标实时取色与马赛克绘制从每次同步 GPU->CPU getImageData() 阻塞（10~60ms）
 * 降为纯内存数组 O(1) 访问（< 0.05ms），彻底消除拖拽卡顿。
 */
export interface PixelBufferSnapshot {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const snapshotCache = new WeakMap<HTMLCanvasElement, { w: number; h: number; snap: PixelBufferSnapshot }>();

export function getOrCreatePixelSnapshot(canvas: HTMLCanvasElement | null): PixelBufferSnapshot | null {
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
