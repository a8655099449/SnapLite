/**
 * 本地离线 OCR 图像超分与无损反相预处理器（纯前端/纯算法，零外部依赖、零网络请求）
 *
 * 针对 Windows.Media.Ocr (OneOCR) / TextDetector 的真实卷积特征分布做非破坏性增强：
 * 1. 全档位 2x~3x 超分放大（上限提升至 3960px，兼容 1920px 全宽选区 2x 超分，彻底解决 12px UI 小字漏识/大小写误判）
 * 2. 原生 1x 分辨率下先以 Rec.709 纯感知亮度消除 Windows ClearType 红/蓝亚像素彩边（绝不使用 maxCh 膨胀笔划边缘）
 * 3. 深色背景（暗色 GitHub / IDE / 终端）平滑线性反相，严禁硬阈值截断（保留灰底行内代码胶囊 `main`）与拉普拉斯锐化振铃（防止 i 的圆点与竖划粘连成 `|`）
 * 4. 四周补充与实际背景色一致的 24px 静默留白（Quiet Zone），识别后 1:1 精确反算回原图坐标空间
 */

import type { OcrRawLine } from './ocrLayoutFormatter';

export interface OcrPreprocessPlan {
  originalWidth: number;
  originalHeight: number;
  scale: number;
  paddingPx: number;
  targetWidth: number;
  targetHeight: number;
}

export interface OcrPreprocessOptions {
  /** 是否允许对深色背景截图执行平滑线性反相（默认 true；多路回退时可传 false 生成原色超分图） */
  allowDarkInversion?: boolean;
}

export interface OcrPreprocessedImage extends OcrPreprocessPlan {
  canvas: HTMLCanvasElement;
  pngDataUrl: string;
  invertedDarkBg: boolean;
}

// Windows.Media.Ocr.OcrEngine::MaxImageDimension 为 4096，上限设为 3960 确保 1920px 宽选区也能完整获得 2x 超分
const MAX_PREPROCESSED_DIMENSION = 3960;
const DEFAULT_QUIET_PADDING_PX = 24;

/**
 * 计算最佳超分倍率与静默留白尺寸（纯函数，便于单元测试）
 */
export function computeOcrPreprocessPlan(
  width: number,
  height: number,
  paddingPx = DEFAULT_QUIET_PADDING_PX
): OcrPreprocessPlan {
  const origW = Math.max(1, Math.round(width));
  const origH = Math.max(1, Math.round(height));
  const pad = Math.max(8, Math.round(paddingPx));

  let desiredScale = 1.5;
  if (Math.min(origW, origH) < 180 || Math.max(origW, origH) < 480) {
    desiredScale = 3;
  } else if (origW <= 1940 && origH <= 1400) {
    desiredScale = 2;
  }

  const maxAllowedByW = (MAX_PREPROCESSED_DIMENSION - pad * 2) / origW;
  const maxAllowedByH = (MAX_PREPROCESSED_DIMENSION - pad * 2) / origH;
  const maxScale = Math.max(1, Math.min(maxAllowedByW, maxAllowedByH));
  const scale = Number(Math.max(1, Math.min(desiredScale, maxScale)).toFixed(2));

  const scaledW = Math.max(1, Math.round(origW * scale));
  const scaledH = Math.max(1, Math.round(origH * scale));

  return {
    originalWidth: origW,
    originalHeight: origH,
    scale,
    paddingPx: pad,
    targetWidth: scaledW + pad * 2,
    targetHeight: scaledH + pad * 2,
  };
}

/**
 * 在原始 1x 像素缓冲上执行 ClearType 亚像素去彩、深色底平滑线性反相与低对比度线性归一化
 * - 严禁硬白场截断（保留灰底 `code` 胶囊的柔和灰阶层次）
 * - 严禁拉普拉斯锐化振铃（杜绝小字号 `i` 点划粘连为 `|`、`o`/`s` 边缘膨胀为大写 `O`/`S`）
 */
export function enhanceRgbaForOcr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: OcrPreprocessOptions = {}
): { invertedDarkBg: boolean; medianLuma: number; backgroundGray: number } {
  const allowDarkInversion = options.allowDarkInversion !== false;
  const pixelCount = width * height;
  if (pixelCount <= 0 || rgba.length < pixelCount * 4) {
    return { invertedDarkBg: false, medianLuma: 255, backgroundGray: 255 };
  }

  const lumaBuf = new Uint8Array(pixelCount);
  const hist = new Uint32Array(256);

  for (let i = 0; i < pixelCount; i += 1) {
    const idx = i * 4;
    const a = rgba[idx + 3];
    const r = a === 255 ? rgba[idx] : Math.round((rgba[idx] * a + 255 * (255 - a)) / 255);
    const g = a === 255 ? rgba[idx + 1] : Math.round((rgba[idx + 1] * a + 255 * (255 - a)) / 255);
    const b = a === 255 ? rgba[idx + 2] : Math.round((rgba[idx + 2] * a + 255 * (255 - a)) / 255);
    // 标准 Rec.709 感知亮度：精确抵消 Windows ClearType 左右红蓝亚像素彩边能量，还原真实字形抗锯齿灰阶
    const rec709 = (r * 54 + g * 183 + b * 19) >> 8;
    lumaBuf[i] = rec709;
    hist[rec709] += 1;
  }

  const percentile = (ratio: number): number => {
    const target = Math.max(0, Math.min(pixelCount - 1, Math.floor(pixelCount * ratio)));
    let acc = 0;
    for (let v = 0; v < 256; v += 1) {
      acc += hist[v];
      if (acc > target) return v;
    }
    return 255;
  };

  const medianLuma = percentile(0.5);
  const isDarkBg = medianLuma < 116;
  const invertedDarkBg = allowDarkInversion && isDarkBg;

  if (invertedDarkBg) {
    hist.fill(0);
    for (let i = 0; i < pixelCount; i += 1) {
      const inv = 255 - lumaBuf[i];
      lumaBuf[i] = inv;
      hist[inv] += 1;
    }
  }

  // 计算文字暗端与背景亮端：仅在深色反相后或原图动态范围偏低（< 175）时做纯线性拉伸，保持 Gamma 1.0 自然灰阶斜率
  const lowP = Math.min(92, percentile(0.004));
  const highP = Math.max(lowP + 40, percentile(0.82));
  const rawSpan = highP - lowP;
  const needsLinearNormalize = invertedDarkBg || rawSpan < 175;

  let bgSum = 0;
  let bgCount = 0;

  for (let i = 0; i < pixelCount; i += 1) {
    let out = lumaBuf[i];
    if (needsLinearNormalize) {
      const norm = ((out - lowP) * 255) / Math.max(36, rawSpan);
      out = norm <= 0 ? 0 : norm >= 255 ? 255 : Math.round(norm);
    }
    if (out >= 200) {
      bgSum += out;
      bgCount += 1;
    }
    const idx = i * 4;
    rgba[idx] = out;
    rgba[idx + 1] = out;
    rgba[idx + 2] = out;
    rgba[idx + 3] = 255;
  }

  const backgroundGray =
    bgCount > 0 ? Math.round(bgSum / bgCount) : invertedDarkBg || !isDarkBg ? 255 : medianLuma;

  return { invertedDarkBg, medianLuma, backgroundGray };
}

/**
 * 将裁剪后的原始选区 Canvas 增强为最契合离线 OCR 引擎特征分布的高清无损 PNG 画布：
 * 先在 1x 原始像素层消除 ClearType 彩边并平滑反相深色底，再执行高质量插值超分放大与静默留白
 */
export function preprocessCanvasForOcr(
  sourceCanvas: HTMLCanvasElement,
  options: OcrPreprocessOptions = {}
): OcrPreprocessedImage {
  const plan = computeOcrPreprocessPlan(sourceCanvas.width, sourceCanvas.height);
  const scaledW = plan.targetWidth - plan.paddingPx * 2;
  const scaledH = plan.targetHeight - plan.paddingPx * 2;

  // 第一步：在 1x 原生分辨率上完成无损去彩与平滑反相（避免先把 ClearType 彩边放大 3 倍）
  const baseCanvas = document.createElement('canvas');
  baseCanvas.width = Math.max(1, sourceCanvas.width);
  baseCanvas.height = Math.max(1, sourceCanvas.height);
  const baseCtx = baseCanvas.getContext('2d', { willReadFrequently: true });

  let invertedDarkBg = false;
  let padFillHex = '#FFFFFF';

  if (baseCtx) {
    baseCtx.imageSmoothingEnabled = false;
    baseCtx.drawImage(sourceCanvas, 0, 0);
    const imgData = baseCtx.getImageData(0, 0, baseCanvas.width, baseCanvas.height);
    const stats = enhanceRgbaForOcr(imgData.data, baseCanvas.width, baseCanvas.height, options);
    invertedDarkBg = stats.invertedDarkBg;
    const g = Math.max(0, Math.min(255, stats.backgroundGray));
    const hex = g.toString(16).padStart(2, '0');
    padFillHex = `#${hex}${hex}${hex}`;
    baseCtx.putImageData(imgData, 0, 0);
  }

  // 第二步：对干净的 1x 中性灰阶画布执行高质量平滑插值超分 + 同色静默留白（无人工台阶边框）
  const paddedCanvas = document.createElement('canvas');
  paddedCanvas.width = plan.targetWidth;
  paddedCanvas.height = plan.targetHeight;
  const padCtx = paddedCanvas.getContext('2d', { willReadFrequently: true });
  if (padCtx) {
    padCtx.fillStyle = padFillHex;
    padCtx.fillRect(0, 0, plan.targetWidth, plan.targetHeight);
    padCtx.imageSmoothingEnabled = true;
    padCtx.imageSmoothingQuality = 'high';
    padCtx.drawImage(
      baseCanvas,
      0,
      0,
      baseCanvas.width,
      baseCanvas.height,
      plan.paddingPx,
      plan.paddingPx,
      scaledW,
      scaledH
    );
  }

  return {
    ...plan,
    canvas: paddedCanvas,
    pngDataUrl: paddedCanvas.toDataURL('image/png'),
    invertedDarkBg,
  };
}

/**
 * 将预处理放大+留白空间下的 OCR 行/词坐标精确反算回原始选区像素坐标系，
 * 确保原位翻译底色采样和覆盖渲染与原图 1:1 严丝合缝
 */
export function mapOcrLinesToOriginalSpace(
  lines: OcrRawLine[],
  plan: Pick<OcrPreprocessPlan, 'scale' | 'paddingPx' | 'originalWidth' | 'originalHeight'>
): OcrRawLine[] {
  const safeScale = plan.scale > 0 ? plan.scale : 1;
  const pad = plan.paddingPx;
  const maxW = Math.max(1, plan.originalWidth);
  const maxH = Math.max(1, plan.originalHeight);

  const mapRect = (x: number, y: number, w: number, h: number) => {
    const ox = Math.max(0, Math.min(maxW - 1, (x - pad) / safeScale));
    const oy = Math.max(0, Math.min(maxH - 1, (y - pad) / safeScale));
    const ow = Math.max(1, Math.min(maxW - ox, w / safeScale));
    const oh = Math.max(1, Math.min(maxH - oy, h / safeScale));
    return {
      x: Math.round(ox * 10) / 10,
      y: Math.round(oy * 10) / 10,
      width: Math.round(ow * 10) / 10,
      height: Math.round(oh * 10) / 10,
    };
  };

  return lines.map((ln) => {
    const mappedLine = mapRect(ln.x, ln.y, ln.width, ln.height);
    const mappedWords = ln.words?.map((w) => ({
      text: w.text,
      ...mapRect(w.x, w.y, w.width, w.height),
    }));
    return {
      text: ln.text,
      ...mappedLine,
      ...(mappedWords ? { words: mappedWords } : {}),
    };
  });
}
