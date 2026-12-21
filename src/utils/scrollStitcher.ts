/**
 * 滚动长截图（Scrolling Capture）垂直拼接纯算法引擎：
 * - 通过行灰度特征向量 + 忽略右侧滚动条区域的 SAD 块匹配定位相邻两帧的垂直重叠高度；
 * - 自动跳过静止重复帧（用户未滚动或已滚到页面底部）；
 * - 增量把新增的底部切片拼到长图画布上，兼顾速度、内存与接缝准确度。
 */

export interface GrayFrame {
  width: number;
  height: number;
  /** 长度 = width * height 的灰度亮度数组 (0..255) */
  luma: Uint8Array;
}

export interface OverlapMatchResult {
  /** 新帧相对上一帧向下滚动的像素位移（> 0 表示有新内容需要拼接） */
  shiftPx: number;
  /** 上一帧与新帧的重叠行数 */
  overlapPx: number;
  /** 匹配误差（0 为完全一致，越小越可信） */
  meanAbsError: number;
  /** 是否判定为完全静止 / 重复帧 */
  isDuplicate: boolean;
  /** 是否匹配置信度足够 */
  matched: boolean;
}

/**
 * 将 RGBA 图像数据压缩采样为轻量灰度帧（忽略最右侧 14px 滚动条防干扰）
 */
export function rgbaToCompactGrayFrame(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  scrollbarIgnorePx = 14
): GrayFrame {
  const usableW = Math.max(8, width - Math.min(scrollbarIgnorePx, Math.floor(width * 0.08)));
  const strideX = Math.max(1, Math.floor(usableW / 96));
  const outW = Math.max(8, Math.floor(usableW / strideX));
  const luma = new Uint8Array(outW * height);

  for (let y = 0; y < height; y += 1) {
    const srcRow = y * width;
    const dstRow = y * outW;
    for (let ox = 0; ox < outW; ox += 1) {
      const sx = ox * strideX;
      const p = (srcRow + sx) * 4;
      // 近似 BT.601 亮度，纯整数运算极快
      luma[dstRow + ox] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
    }
  }
  return { width: outW, height, luma };
}

/**
 * 计算两帧间某垂直位移 shift 的平均绝对亮度差 (MAE)
 * 假设用户向下滚动：prev 的 [shift .. h-1] 与 next 的 [0 .. h-shift-1] 重叠
 */
function computeOverlapMae(
  prev: GrayFrame,
  next: GrayFrame,
  shift: number,
  compareTopPad = 0,
  compareBottomPad = 0
): number {
  const h = Math.min(prev.height, next.height);
  const overlapStart = Math.max(compareTopPad, 0);
  const overlapEnd = Math.min(h - shift - compareBottomPad, prev.height - shift);
  const overlapRows = overlapEnd - overlapStart;
  if (overlapRows < 16) return 255;

  const w = Math.min(prev.width, next.width);
  const rowStep = overlapRows > 96 ? Math.max(1, Math.floor(overlapRows / 64)) : 1;
  let totalDiff = 0;
  let samples = 0;

  for (let r = overlapStart; r < overlapEnd; r += rowStep) {
    const pRow = (r + shift) * prev.width;
    const nRow = r * next.width;
    for (let c = 0; c < w; c += 1) {
      const d = prev.luma[pRow + c] - next.luma[nRow + c];
      totalDiff += d < 0 ? -d : d;
      samples += 1;
    }
  }

  return samples > 0 ? totalDiff / samples : 255;
}

/**
 * 寻找相邻滚动帧之间的最佳垂直位移 shiftPx
 */
export function findVerticalScrollShift(
  prev: GrayFrame,
  next: GrayFrame,
  options?: {
    /** 顶部固定粘性导航栏忽略高度（像素） */
    stickyHeaderPx?: number;
    /** 底部固定栏忽略高度（像素） */
    stickyFooterPx?: number;
    /** 最小有效滚动像素 */
    minShiftPx?: number;
    /** 允许的最大单步误差阈值 */
    maxMae?: number;
  }
): OverlapMatchResult {
  const h = Math.min(prev.height, next.height);
  const stickyHeaderPx = options?.stickyHeaderPx ?? 0;
  const stickyFooterPx = options?.stickyFooterPx ?? 0;
  const minShiftPx = options?.minShiftPx ?? 4;
  const maxMae = options?.maxMae ?? 14;

  // 1. 先检查是否完全静止（重复帧）
  const zeroMae = computeOverlapMae(prev, next, 0, stickyHeaderPx, stickyFooterPx);
  if (zeroMae < 1.2) {
    return {
      shiftPx: 0,
      overlapPx: h,
      meanAbsError: zeroMae,
      isDuplicate: true,
      matched: true,
    };
  }

  // 2. 先用稀疏采样对每个 1px 位移做超快粗筛（避免 4px 步长跨过细横线/1px 文字行导致漏检），
  //    再对误差较低的候选做完整精度精算；当重复列表行误差相近时优先最小位移（最大重叠）。
  const maxShift = Math.max(minShiftPx + 4, Math.floor((h - stickyHeaderPx - stickyFooterPx) * 0.78));
  const w = Math.min(prev.width, next.width);
  const colStep = Math.max(1, Math.floor(w / 24));
  const coarseScores: Array<{ shift: number; mae: number }> = [];
  let coarseBestMae = 255;

  for (let shift = minShiftPx; shift <= maxShift; shift += 1) {
    const overlapStart = Math.max(stickyHeaderPx, 0);
    const overlapEnd = Math.min(h - shift - stickyFooterPx, prev.height - shift);
    const overlapRows = overlapEnd - overlapStart;
    if (overlapRows < 16) break;

    const rowStep = Math.max(1, Math.floor(overlapRows / 18));
    let totalDiff = 0;
    let samples = 0;
    for (let r = overlapStart; r < overlapEnd; r += rowStep) {
      const pRow = (r + shift) * prev.width;
      const nRow = r * next.width;
      for (let c = 0; c < w; c += colStep) {
        const d = prev.luma[pRow + c] - next.luma[nRow + c];
        totalDiff += d < 0 ? -d : d;
        samples += 1;
      }
    }
    const mae = samples > 0 ? totalDiff / samples : 255;
    coarseScores.push({ shift, mae });
    if (mae < coarseBestMae) coarseBestMae = mae;
  }

  let bestShift = 0;
  let refinedBestMae = 255;
  const nearThreshold = Math.min(maxMae + 10, coarseBestMae + 8);
  const candidates = coarseScores.filter((item) => item.mae <= nearThreshold);

  for (const cand of candidates) {
    const fullMae = computeOverlapMae(prev, next, cand.shift, stickyHeaderPx, stickyFooterPx);
    if (fullMae <= maxMae) {
      if (bestShift === 0 || fullMae < refinedBestMae - 1.2) {
        bestShift = cand.shift;
        refinedBestMae = fullMae;
        if (refinedBestMae <= 1.2) break;
      }
    }
  }

  const matched = bestShift >= minShiftPx && refinedBestMae <= maxMae;
  return {
    shiftPx: matched ? bestShift : 0,
    overlapPx: matched ? h - bestShift : 0,
    meanAbsError: refinedBestMae,
    isDuplicate: false,
    matched,
  };
}

export interface StitchStepStats {
  appended: boolean;
  frameCount: number;
  totalHeight: number;
  lastShiftPx: number;
  isDuplicate: boolean;
  reachedLimit: boolean;
  meanAbsError: number;
}

/**
 * 浏览器 / 桌面端共享的增量长截图拼接器
 */
export class ScrollStitcher {
  private stitchedCanvas: HTMLCanvasElement;
  private stitchedCtx: CanvasRenderingContext2D;
  private lastFrame: GrayFrame | null = null;
  private frameCount = 0;
  private totalHeight = 0;
  private readonly maxHeight: number;
  private readonly stickyFooterPx: number;

  constructor(maxHeight = 14000, stickyFooterPx = 0) {
    this.maxHeight = maxHeight;
    this.stickyFooterPx = stickyFooterPx;
    this.stitchedCanvas = document.createElement('canvas');
    this.stitchedCanvas.width = 1;
    this.stitchedCanvas.height = 1;
    const ctx = this.stitchedCanvas.getContext('2d');
    if (!ctx) throw new Error('Unable to initialize ScrollStitcher 2D context');
    this.stitchedCtx = ctx;
  }

  public getCanvas(): HTMLCanvasElement {
    return this.stitchedCanvas;
  }

  public getStats(): { frameCount: number; width: number; height: number } {
    return {
      frameCount: this.frameCount,
      width: this.stitchedCanvas.width,
      height: this.totalHeight,
    };
  }

  public appendFrame(frameCanvas: HTMLCanvasElement): StitchStepStats {
    const fw = frameCanvas.width;
    const fh = frameCanvas.height;
    const fCtx = frameCanvas.getContext('2d', { willReadFrequently: true });
    if (!fCtx || fw < 8 || fh < 8) {
      return {
        appended: false,
        frameCount: this.frameCount,
        totalHeight: this.totalHeight,
        lastShiftPx: 0,
        isDuplicate: true,
        reachedLimit: false,
        meanAbsError: 0,
      };
    }

    const rgba = fCtx.getImageData(0, 0, fw, fh).data;
    const gray = rgbaToCompactGrayFrame(rgba, fw, fh);

    // 首帧初始化
    if (!this.lastFrame || this.frameCount === 0) {
      this.stitchedCanvas.width = fw;
      this.stitchedCanvas.height = fh;
      this.stitchedCtx.drawImage(frameCanvas, 0, 0);
      this.lastFrame = gray;
      this.frameCount = 1;
      this.totalHeight = fh;
      return {
        appended: true,
        frameCount: 1,
        totalHeight: fh,
        lastShiftPx: 0,
        isDuplicate: false,
        reachedLimit: false,
        meanAbsError: 0,
      };
    }

    if (this.totalHeight >= this.maxHeight) {
      return {
        appended: false,
        frameCount: this.frameCount,
        totalHeight: this.totalHeight,
        lastShiftPx: 0,
        isDuplicate: false,
        reachedLimit: true,
        meanAbsError: 0,
      };
    }

    const match = findVerticalScrollShift(this.lastFrame, gray, {
      stickyFooterPx: this.stickyFooterPx,
    });

    if (match.isDuplicate || !match.matched || match.shiftPx <= 0) {
      return {
        appended: false,
        frameCount: this.frameCount,
        totalHeight: this.totalHeight,
        lastShiftPx: 0,
        isDuplicate: match.isDuplicate,
        reachedLimit: false,
        meanAbsError: match.meanAbsError,
      };
    }

    const addH = Math.min(match.shiftPx, this.maxHeight - this.totalHeight);
    if (addH <= 0) {
      return {
        appended: false,
        frameCount: this.frameCount,
        totalHeight: this.totalHeight,
        lastShiftPx: 0,
        isDuplicate: false,
        reachedLimit: true,
        meanAbsError: match.meanAbsError,
      };
    }

    // 扩容画布并拷贝旧图 + 新增长条切片
    const prevHeight = this.totalHeight;
    const prevCopy = document.createElement('canvas');
    prevCopy.width = this.stitchedCanvas.width;
    prevCopy.height = prevHeight;
    prevCopy.getContext('2d')?.drawImage(this.stitchedCanvas, 0, 0);

    const nextHeight = prevHeight + addH;
    this.stitchedCanvas.height = nextHeight;
    this.stitchedCtx.drawImage(prevCopy, 0, 0);

    const srcStartY = Math.max(0, fh - match.shiftPx - this.stickyFooterPx);
    this.stitchedCtx.drawImage(
      frameCanvas,
      0,
      srcStartY,
      fw,
      addH,
      0,
      prevHeight - this.stickyFooterPx,
      fw,
      addH
    );

    this.lastFrame = gray;
    this.frameCount += 1;
    this.totalHeight = nextHeight;

    return {
      appended: true,
      frameCount: this.frameCount,
      totalHeight: nextHeight,
      lastShiftPx: addH,
      isDuplicate: false,
      reachedLimit: nextHeight >= this.maxHeight,
      meanAbsError: match.meanAbsError,
    };
  }

  public toDataUrl(format: 'png' | 'jpg' | 'webp' = 'png', quality = 0.92): string {
    const mime =
      format === 'jpg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
    return this.stitchedCanvas.toDataURL(mime, quality);
  }
}
