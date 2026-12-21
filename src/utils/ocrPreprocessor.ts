/**
 * 本地离线 OCR 图像增强预处理器（纯前端/纯算法，零外部依赖、零网络请求）
 *
 * 针对屏幕截图在系统离线 OCR（如 Windows.Media.Ocr / TextDetector）中常见的三大痛点做定向增强：
 * 1. 小字号 UI 文本（11px~14px）：自适应 2x~3x 高质量插值放大，使字符像素高度达到 OCR 最佳区间（30~48px）
 * 2. 深色模式截图（深灰/纯黑底配浅色/彩色语法高亮字）：自动检测背景亮度并反相为「白底深色高对比字」，消除彩色亚像素边缘伪影
 * 3. 紧贴选区边缘裁切导致首尾字符漏识：四周自动补充 24px 纯白静默留白（Quiet Zone），并在识别后将行/词坐标精确反算回原图空间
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

export interface OcrPreprocessedImage extends OcrPreprocessPlan {
  canvas: HTMLCanvasElement;
  pngDataUrl: string;
  invertedDarkBg: boolean;
}

const MAX_PREPROCESSED_DIMENSION = 3200;
const DEFAULT_QUIET_PADDING_PX = 24;

/**
 * 计算最佳放大倍率与静默边框尺寸（纯函数，便于单元测试）
 */
export function computeOcrPreprocessPlan(
  width: number,
  height: number,
  paddingPx = DEFAULT_QUIET_PADDING_PX
): OcrPreprocessPlan {
  const origW = Math.max(1, Math.round(width));
  const origH = Math.max(1, Math.round(height));
  const pad = Math.max(8, Math.round(paddingPx));

  let desiredScale = 1;
  if (Math.min(origW, origH) < 180 || Math.max(origW, origH) < 420) {
    desiredScale = 3;
  } else if (origW < 1350 && origH < 950) {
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
 * 对 RGBA 像素缓冲执行灰度化、深色背景自适应反相、分位数对比度拉伸与轻量边缘锐化（原地修改并返回是否反相）
 */
export function enhanceRgbaForOcr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): { invertedDarkBg: boolean; medianLuma: number } {
  const pixelCount = width * height;
  if (pixelCount <= 0 || rgba.length < pixelCount * 4) {
    return { invertedDarkBg: false, medianLuma: 255 };
  }

  const lumaBuf = new Uint8Array(pixelCount);
  const hist = new Uint32Array(256);

  for (let i = 0; i < pixelCount; i += 1) {
    const idx = i * 4;
    const a = rgba[idx + 3];
    // 透明像素按白底合成
    const r = a === 255 ? rgba[idx] : Math.round((rgba[idx] * a + 255 * (255 - a)) / 255);
    const g = a === 255 ? rgba[idx + 1] : Math.round((rgba[idx + 1] * a + 255 * (255 - a)) / 255);
    const b = a === 255 ? rgba[idx + 2] : Math.round((rgba[idx + 2] * a + 255 * (255 - a)) / 255);
    // 兼顾彩色语法高亮文本（如蓝/绿/紫代码关键字在深色底上的可见度）：混合感知亮度与通道极值
    const recLuma = (r * 77 + g * 150 + b * 29) >> 8;
    lumaBuf[i] = recLuma;
    hist[recLuma] += 1;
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
  const invertedDarkBg = medianLuma < 118;

  // 若为深色底（如暗色 IDE、终端、深色网页），反相并提升彩色高亮字对比度
  if (invertedDarkBg) {
    hist.fill(0);
    for (let i = 0; i < pixelCount; i += 1) {
      const idx = i * 4;
      const maxCh = Math.max(rgba[idx], rgba[idx + 1], rgba[idx + 2]);
      // 彩色语法高亮字（如亮蓝 #38BDF8 / 亮紫 #C084FC）常规灰度偏暗，融合 maxCh 可让笔划更黑更实
      const boostedBright = Math.max(lumaBuf[i], Math.round(lumaBuf[i] * 0.55 + maxCh * 0.45));
      const inv = 255 - boostedBright;
      lumaBuf[i] = inv;
      hist[inv] += 1;
    }
  }

  // 分位数对比度拉伸：稀疏文本截图（背景常占 95%+ 像素）必须用 0.4% 极低分位并上限钳制在 88 作为黑场锚点，
  // 防止文字占比 < 4% 时黑场落入背景亮峰导致白底被误拉黑；高分位取 75% 背景主峰压净底噪
  const lowP = Math.min(88, percentile(0.004));
  const highP = Math.max(lowP + 40, percentile(0.75));
  const span = Math.max(32, highP - lowP);

  const stretched = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    let norm = ((lumaBuf[i] - lowP) * 255) / span;
    if (norm < 0) norm = 0;
    if (norm > 255) norm = 255;
    // Gamma 1.15 轻微压深中间灰阶抗锯齿字边缘，背景 (>236) 归白消除底噪
    const v = norm >= 236 ? 255 : Math.round(255 * Math.pow(norm / 255, 1.15));
    stretched[i] = v;
  }

  // 轻量 4-邻域拉普拉斯锐化（仅在大于 3x3 的图像上强化字形边缘清晰度）
  if (width >= 4 && height >= 4) {
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * width;
      for (let x = 0; x < width; x += 1) {
        const i = rowOffset + x;
        let out = stretched[i];
        if (x > 0 && x < width - 1 && y > 0 && y < height - 1) {
          const center = stretched[i];
          const neighbors =
            stretched[i - 1] +
            stretched[i + 1] +
            stretched[i - width] +
            stretched[i + width];
          // 强化系数 0.35：既让放大后的字边缘锐利，又不产生振铃噪点
          const sharp = Math.round(center + (center * 4 - neighbors) * 0.35);
          out = sharp < 0 ? 0 : sharp > 255 ? 255 : sharp;
        }
        const idx = i * 4;
        rgba[idx] = out;
        rgba[idx + 1] = out;
        rgba[idx + 2] = out;
        rgba[idx + 3] = 255;
      }
    }
  } else {
    for (let i = 0; i < pixelCount; i += 1) {
      const out = stretched[i];
      const idx = i * 4;
      rgba[idx] = out;
      rgba[idx + 1] = out;
      rgba[idx + 2] = out;
      rgba[idx + 3] = 255;
    }
  }

  return { invertedDarkBg, medianLuma };
}

/**
 * 将裁剪后的原始选区 Canvas 增强为最适合离线 OCR 引擎识别的无损 PNG 画布
 */
export function preprocessCanvasForOcr(sourceCanvas: HTMLCanvasElement): OcrPreprocessedImage {
  const plan = computeOcrPreprocessPlan(sourceCanvas.width, sourceCanvas.height);
  const scaledW = plan.targetWidth - plan.paddingPx * 2;
  const scaledH = plan.targetHeight - plan.paddingPx * 2;

  const workCanvas = document.createElement('canvas');
  workCanvas.width = scaledW;
  workCanvas.height = scaledH;
  const workCtx = workCanvas.getContext('2d', { willReadFrequently: true });

  let invertedDarkBg = false;
  if (workCtx) {
    workCtx.imageSmoothingEnabled = true;
    workCtx.imageSmoothingQuality = 'high';
    workCtx.drawImage(sourceCanvas, 0, 0, scaledW, scaledH);
    const imgData = workCtx.getImageData(0, 0, scaledW, scaledH);
    const stats = enhanceRgbaForOcr(imgData.data, scaledW, scaledH);
    invertedDarkBg = stats.invertedDarkBg;
    workCtx.putImageData(imgData, 0, 0);
  }

  const paddedCanvas = document.createElement('canvas');
  paddedCanvas.width = plan.targetWidth;
  paddedCanvas.height = plan.targetHeight;
  const padCtx = paddedCanvas.getContext('2d', { willReadFrequently: true });
  if (padCtx) {
    // 增强后背景统一为干净纯白，四周补充 24px 纯白静默留白防止贴边漏字
    padCtx.fillStyle = '#FFFFFF';
    padCtx.fillRect(0, 0, plan.targetWidth, plan.targetHeight);
    padCtx.drawImage(workCanvas, plan.paddingPx, plan.paddingPx);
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
