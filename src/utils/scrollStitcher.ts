/**
 * 滚动长截图（Scrolling Capture）垂直拼接纯算法引擎（参考 Snow Shot 粘性顶栏/底栏剔除与梯度特征匹配）：
 * - 同时提取行灰度亮度与垂直边缘梯度特征（自动忽略右侧滚动条区域），防止纯白/纯黑大面积留白误匹配；
 * - 自动探测固定粘性顶栏（Sticky Header）与固定底栏（Sticky Footer，如浏览器导航栏、编辑器状态栏、聊天输入框），
 *   并在拼接时用新滚动内容覆盖旧帧底栏、仅在长图最底部保留一份最新底栏，彻底消除长图中间出现重复底栏条纹；
 * - 支持单步撤销上一帧（`undoLastFrame`）与静止到底自动检测。
 */

export interface GrayFrame {
  width: number;
  height: number;
  /** 长度 = width * height 的灰度亮度数组 (0..255) */
  luma: Uint8Array;
  /** 可选垂直边缘梯度特征 |L[y] - L[y-1]| (0..255)，提升留白较多文档的对齐稳定性 */
  gradY?: Uint8Array;
}

export interface StickyBands {
  stickyHeaderPx: number;
  stickyFooterPx: number;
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
  /** 自动识别并生效的顶部固定栏高度 */
  detectedStickyHeaderPx?: number;
  /** 自动识别并生效的底部固定栏高度 */
  detectedStickyFooterPx?: number;
}

/**
 * 将 RGBA 图像数据压缩采样为轻量灰度+垂直梯度帧（忽略最右侧 16px 滚动条防干扰）
 */
export function rgbaToCompactGrayFrame(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  scrollbarIgnorePx = 16
): GrayFrame {
  const usableW = Math.max(8, width - Math.min(scrollbarIgnorePx, Math.floor(width * 0.08)));
  const strideX = Math.max(1, Math.floor(usableW / 96));
  const outW = Math.max(8, Math.floor(usableW / strideX));
  const luma = new Uint8Array(outW * height);
  const gradY = new Uint8Array(outW * height);

  for (let y = 0; y < height; y += 1) {
    const srcRow = y * width;
    const dstRow = y * outW;
    const prevDstRow = (y - 1) * outW;
    for (let ox = 0; ox < outW; ox += 1) {
      const sx = ox * strideX;
      const p = (srcRow + sx) * 4;
      const lv = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
      luma[dstRow + ox] = lv;
      if (y > 0) {
        const diff = lv - luma[prevDstRow + ox];
        gradY[dstRow + ox] = diff < 0 ? -diff : diff;
      }
    }
  }
  return { width: outW, height, luma, gradY };
}

/**
 * 自动探测相邻两帧顶部与底部保持静止不动的固定粘性栏高度（Sticky Header / Sticky Footer）
 * 仅在画面中部确实发生了滚动变化时启用，避免将完全静止帧误判为全屏粘性栏
 */
export function detectStaticTopBottomBands(prev: GrayFrame, next: GrayFrame): StickyBands {
  const h = Math.min(prev.height, next.height);
  const w = Math.min(prev.width, next.width);
  if (h < 48 || w < 8) {
    return { stickyHeaderPx: 0, stickyFooterPx: 0 };
  }

  const rowMae = new Float32Array(h);
  for (let y = 0; y < h; y += 1) {
    const pOff = y * prev.width;
    const nOff = y * next.width;
    let diffSum = 0;
    for (let x = 0; x < w; x += 1) {
      const d = prev.luma[pOff + x] - next.luma[nOff + x];
      diffSum += d < 0 ? -d : d;
    }
    rowMae[y] = diffSum / w;
  }

  const midStart = Math.floor(h * 0.34);
  const midEnd = Math.max(midStart + 1, Math.ceil(h * 0.66));
  let midDiffSum = 0;
  let changedMidRows = 0;
  for (let y = midStart; y < midEnd; y += 1) {
    midDiffSum += rowMae[y];
    if (rowMae[y] > 3.2) changedMidRows += 1;
  }
  const midMeanMae = midDiffSum / (midEnd - midStart);
  if (midMeanMae < 2.4 && changedMidRows < 3) {
    return { stickyHeaderPx: 0, stickyFooterPx: 0 };
  }

  const maxHeaderScan = Math.floor(h * 0.34);
  let headerRows = 0;
  let headerGrace = 1;
  for (let y = 0; y < maxHeaderScan; y += 1) {
    if (rowMae[y] <= 2.2) {
      headerRows = y + 1;
    } else if (headerGrace > 0 && y + 1 < maxHeaderScan && rowMae[y + 1] <= 2.0) {
      headerGrace -= 1;
    } else {
      break;
    }
  }

  const minFooterY = Math.ceil(h * 0.68);
  let footerRows = 0;
  let footerGrace = 1;
  for (let y = h - 1; y >= minFooterY; y -= 1) {
    if (rowMae[y] <= 2.2) {
      footerRows = h - y;
    } else if (footerGrace > 0 && y - 1 >= minFooterY && rowMae[y - 1] <= 2.0) {
      footerGrace -= 1;
    } else {
      break;
    }
  }

  return {
    stickyHeaderPx: headerRows >= 6 ? Math.min(maxHeaderScan, headerRows + 1) : 0,
    stickyFooterPx: footerRows >= 6 ? Math.min(h - minFooterY, footerRows + 1) : 0,
  };
}

/**
 * 计算两帧间某垂直位移 shift 的加权平均绝对误差（亮度 74% + 垂直梯度 26%）
 * 假设用户向下滚动：prev 的 [r + shift] 与 next 的 [r] 重叠，其中 r 属于非粘性滚动主体区 [compareTopPad .. h - compareBottomPad - shift)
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
  const overlapEnd = Math.min(h - compareBottomPad - shift, prev.height - compareBottomPad - shift);
  const overlapRows = overlapEnd - overlapStart;
  if (overlapRows < 14) return 255;

  const w = Math.min(prev.width, next.width);
  const rowStep = overlapRows > 96 ? Math.max(1, Math.floor(overlapRows / 64)) : 1;
  const hasGrad = Boolean(prev.gradY && next.gradY);
  const pGrad = prev.gradY;
  const nGrad = next.gradY;

  let totalScore = 0;
  let samples = 0;

  for (let r = overlapStart; r < overlapEnd; r += rowStep) {
    const pRow = (r + shift) * prev.width;
    const nRow = r * next.width;
    for (let c = 0; c < w; c += 1) {
      const dl = prev.luma[pRow + c] - next.luma[nRow + c];
      const absL = dl < 0 ? -dl : dl;
      if (hasGrad && pGrad && nGrad) {
        const dg = pGrad[pRow + c] - nGrad[nRow + c];
        const absG = dg < 0 ? -dg : dg;
        totalScore += absL * 0.74 + absG * 0.26;
      } else {
        totalScore += absL;
      }
      samples += 1;
    }
  }

  return samples > 0 ? totalScore / samples : 255;
}

/**
 * 寻找相邻滚动帧之间的最佳垂直位移 shiftPx（支持自动屏蔽固定顶栏/底栏）
 */
export function findVerticalScrollShift(
  prev: GrayFrame,
  next: GrayFrame,
  options?: {
    /** 顶部固定粘性导航栏忽略高度（像素） */
    stickyHeaderPx?: number;
    /** 底部固定栏忽略高度（像素） */
    stickyFooterPx?: number;
    /** 是否启用粘性顶栏/底栏自动检测（默认开启） */
    autoDetectSticky?: boolean;
    /** 最小有效滚动像素 */
    minShiftPx?: number;
    /** 允许的最大单步误差阈值 */
    maxMae?: number;
  }
): OverlapMatchResult {
  const h = Math.min(prev.height, next.height);
  const explicitHeader = options?.stickyHeaderPx ?? 0;
  const explicitFooter = options?.stickyFooterPx ?? 0;
  const minShiftPx = options?.minShiftPx ?? 4;
  const maxMae = options?.maxMae ?? 14;

  // 1. 先检查全帧是否完全静止（重复帧）
  const zeroMae = computeOverlapMae(prev, next, 0, explicitHeader, explicitFooter);
  if (zeroMae < 1.2) {
    return {
      shiftPx: 0,
      overlapPx: h,
      meanAbsError: zeroMae,
      isDuplicate: true,
      matched: true,
      detectedStickyHeaderPx: explicitHeader,
      detectedStickyFooterPx: explicitFooter,
    };
  }

  // 2. 自动探测固定粘性顶栏与底栏高度，避免固定导航栏/状态栏把 shift 锁死在 0 或产生错位
  const autoBands =
    options?.autoDetectSticky === false
      ? { stickyHeaderPx: 0, stickyFooterPx: 0 }
      : detectStaticTopBottomBands(prev, next);
  const effectiveHeader = Math.max(explicitHeader, autoBands.stickyHeaderPx);
  const effectiveFooter = Math.max(explicitFooter, autoBands.stickyFooterPx);

  const usableBodyH = Math.max(24, h - effectiveHeader - effectiveFooter);
  const maxShift = Math.max(minShiftPx + 4, Math.floor(usableBodyH * 0.8));
  const w = Math.min(prev.width, next.width);
  const colStep = Math.max(1, Math.floor(w / 24));
  const hasGrad = Boolean(prev.gradY && next.gradY);
  const pGrad = prev.gradY;
  const nGrad = next.gradY;

  const coarseScores: Array<{ shift: number; mae: number }> = [];
  let coarseBestMae = 255;

  for (let shift = minShiftPx; shift <= maxShift; shift += 1) {
    const overlapStart = Math.max(effectiveHeader, 0);
    const overlapEnd = Math.min(
      h - effectiveFooter - shift,
      prev.height - effectiveFooter - shift
    );
    const overlapRows = overlapEnd - overlapStart;
    if (overlapRows < 14) break;

    const rowStep = Math.max(1, Math.floor(overlapRows / 20));
    let totalDiff = 0;
    let samples = 0;
    for (let r = overlapStart; r < overlapEnd; r += rowStep) {
      const pRow = (r + shift) * prev.width;
      const nRow = r * next.width;
      for (let c = 0; c < w; c += colStep) {
        const dl = prev.luma[pRow + c] - next.luma[nRow + c];
        const absL = dl < 0 ? -dl : dl;
        if (hasGrad && pGrad && nGrad) {
          const dg = pGrad[pRow + c] - nGrad[nRow + c];
          const absG = dg < 0 ? -dg : dg;
          totalDiff += absL * 0.74 + absG * 0.26;
        } else {
          totalDiff += absL;
        }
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
    const fullMae = computeOverlapMae(prev, next, cand.shift, effectiveHeader, effectiveFooter);
    if (fullMae <= maxMae) {
      if (bestShift === 0 || fullMae < refinedBestMae - 1.1) {
        bestShift = cand.shift;
        refinedBestMae = fullMae;
        if (refinedBestMae <= 1.0) break;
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
    detectedStickyHeaderPx: effectiveHeader,
    detectedStickyFooterPx: effectiveFooter,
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
  stickyHeaderPx?: number;
  stickyFooterPx?: number;
}

interface StitchHistoryEntry {
  snapshotCanvas: HTMLCanvasElement;
  lastFrame: GrayFrame;
  frameCount: number;
  totalHeight: number;
  lastAppliedFooterPx: number;
  detectedStickyHeaderPx: number;
}

/**
 * 浏览器 / 桌面端共享的增量长截图拼接器（内置固定顶栏/底栏去重与单步撤销栈）
 */
export class ScrollStitcher {
  private stitchedCanvas: HTMLCanvasElement;
  private stitchedCtx: CanvasRenderingContext2D;
  private lastFrame: GrayFrame | null = null;
  private frameCount = 0;
  private totalHeight = 0;
  private readonly maxHeight: number;
  private readonly stickyFooterPx: number;
  private lastAppliedFooterPx = 0;
  private detectedStickyHeaderPx = 0;
  private history: StitchHistoryEntry[] = [];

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

  public canUndo(): boolean {
    return this.history.length > 0;
  }

  public getStats(): {
    frameCount: number;
    width: number;
    height: number;
    stickyHeaderPx: number;
    stickyFooterPx: number;
    canUndo: boolean;
  } {
    return {
      frameCount: this.frameCount,
      width: this.stitchedCanvas.width,
      height: this.totalHeight,
      stickyHeaderPx: this.detectedStickyHeaderPx,
      stickyFooterPx: Math.max(this.stickyFooterPx, this.lastAppliedFooterPx),
      canUndo: this.history.length > 0,
    };
  }

  /**
   * 撤销最近一次拼接的滚动帧（用于滚过头或遇到弹窗遮挡时回退一帧）
   */
  public undoLastFrame(): boolean {
    const prev = this.history.pop();
    if (!prev) return false;
    this.stitchedCanvas.width = prev.snapshotCanvas.width;
    this.stitchedCanvas.height = prev.totalHeight;
    this.stitchedCtx.clearRect(0, 0, this.stitchedCanvas.width, prev.totalHeight);
    this.stitchedCtx.drawImage(prev.snapshotCanvas, 0, 0);
    this.lastFrame = prev.lastFrame;
    this.frameCount = prev.frameCount;
    this.totalHeight = prev.totalHeight;
    this.lastAppliedFooterPx = prev.lastAppliedFooterPx;
    this.detectedStickyHeaderPx = prev.detectedStickyHeaderPx;
    return true;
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
      this.lastAppliedFooterPx = this.stickyFooterPx;
      this.detectedStickyHeaderPx = 0;
      this.history = [];
      return {
        appended: true,
        frameCount: 1,
        totalHeight: fh,
        lastShiftPx: 0,
        isDuplicate: false,
        reachedLimit: false,
        meanAbsError: 0,
        stickyHeaderPx: 0,
        stickyFooterPx: this.stickyFooterPx,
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

    const effectiveFooter = Math.min(
      Math.floor(fh * 0.32),
      Math.max(this.stickyFooterPx, match.detectedStickyFooterPx ?? 0)
    );
    const effectiveHeader = Math.max(
      this.detectedStickyHeaderPx,
      match.detectedStickyHeaderPx ?? 0
    );

    const prevFooterToReplace =
      this.frameCount === 1
        ? Math.max(this.lastAppliedFooterPx, effectiveFooter)
        : this.lastAppliedFooterPx;
    const cleanContentEnd = Math.max(0, this.totalHeight - prevFooterToReplace);
    const maxAllowedAdd = Math.max(0, this.maxHeight - cleanContentEnd - effectiveFooter);
    const addH = Math.min(match.shiftPx, maxAllowedAdd);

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

    // 保存历史快照（最多保留最近 6 帧以控制内存占用）
    const prevHeight = this.totalHeight;
    const prevCopy = document.createElement('canvas');
    prevCopy.width = this.stitchedCanvas.width;
    prevCopy.height = prevHeight;
    prevCopy.getContext('2d')?.drawImage(this.stitchedCanvas, 0, 0);

    if (this.history.length >= 6) {
      this.history.shift();
    }
    this.history.push({
      snapshotCanvas: prevCopy,
      lastFrame: this.lastFrame,
      frameCount: this.frameCount,
      totalHeight: prevHeight,
      lastAppliedFooterPx: this.lastAppliedFooterPx,
      detectedStickyHeaderPx: this.detectedStickyHeaderPx,
    });

    const nextHeight = cleanContentEnd + addH + effectiveFooter;
    this.stitchedCanvas.height = nextHeight;
    // 1. 保留旧图除旧底栏外的全部干净主体 [0 .. cleanContentEnd)
    if (cleanContentEnd > 0) {
      this.stitchedCtx.drawImage(
        prevCopy,
        0,
        0,
        prevCopy.width,
        cleanContentEnd,
        0,
        0,
        prevCopy.width,
        cleanContentEnd
      );
    }

    // 2. 拼接新帧中新滚出的主体内容切片 [fh - effectiveFooter - addH .. fh - effectiveFooter)
    const srcContentStartY = Math.max(0, fh - effectiveFooter - addH);
    this.stitchedCtx.drawImage(
      frameCanvas,
      0,
      srcContentStartY,
      fw,
      addH,
      0,
      cleanContentEnd,
      fw,
      addH
    );

    // 3. 若存在固定底栏，仅在整张长图最底部绘制一次最新底栏 [fh - effectiveFooter .. fh)
    if (effectiveFooter > 0) {
      this.stitchedCtx.drawImage(
        frameCanvas,
        0,
        fh - effectiveFooter,
        fw,
        effectiveFooter,
        0,
        cleanContentEnd + addH,
        fw,
        effectiveFooter
      );
    }

    this.lastFrame = gray;
    this.frameCount += 1;
    this.totalHeight = nextHeight;
    this.lastAppliedFooterPx = effectiveFooter;
    this.detectedStickyHeaderPx = effectiveHeader;

    return {
      appended: true,
      frameCount: this.frameCount,
      totalHeight: nextHeight,
      lastShiftPx: addH,
      isDuplicate: false,
      reachedLimit: nextHeight >= this.maxHeight,
      meanAbsError: match.meanAbsError,
      stickyHeaderPx: effectiveHeader,
      stickyFooterPx: effectiveFooter,
    };
  }

  public toDataUrl(format: 'png' | 'jpg' | 'webp' = 'png', quality = 0.92): string {
    const mime =
      format === 'jpg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
    return this.stitchedCanvas.toDataURL(mime, quality);
  }
}
