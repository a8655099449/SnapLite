import type { CaptureRect } from '../types/snaplite';
import { hexToRgb, isLightColor, rgbToHex } from './color';
import type { PixelBufferSnapshot } from './pixelBuffer';
import { samplePixelFromSnapshot } from './pixelBuffer';

export interface TranslationBlock {
  /** 归一化坐标 [ymin, xmin, ymax, xmax] (0..1000) */
  box: [number, number, number, number];
  original: string;
  translated: string;
  bgHex?: string;
  fgHex?: string;
  align?: 'left' | 'center' | 'right';
  weight?: 'normal' | 'semibold' | 'bold';
}

export interface TranslationBlockLayout {
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  lineHeight: number;
  lines: string[];
  bgHex: string;
  fgHex: string;
  align: 'left' | 'center' | 'right';
  weight: 'normal' | 'semibold' | 'bold';
}

function estimateCharWidth(ch: string, fontSize: number): number {
  return ch.charCodeAt(0) > 0xff ? fontSize * 1.01 : fontSize * 0.56;
}

/**
 * 中英混排自适应折行（纯函数，可在 node:test 中直接验证）
 */
export function wrapTranslationText(
  text: string,
  maxWidth: number,
  fontSize: number,
  measureFn?: (s: string) => number
): string[] {
  const safeMaxW = Math.max(fontSize * 1.2, maxWidth);
  const measure = (s: string) => {
    if (measureFn) return measureFn(s);
    let w = 0;
    for (const ch of s) w += estimateCharWidth(ch, fontSize);
    return w;
  };

  const paragraphs = text.replace(/\r/g, '').split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }

    let current = '';
    // 按单词/CJK单字拆分，避免英文单词被生硬截断
    const tokens = trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[^\s\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+|\s+/g) ?? [trimmed];
    for (const tok of tokens) {
      const candidate = current + tok;
      if (measure(candidate) <= safeMaxW || current.length === 0) {
        current = candidate;
      } else {
        lines.push(current.trimEnd());
        current = tok.trimStart();
      }
    }
    if (current.trim().length > 0) {
      lines.push(current.trimEnd());
    }
  }

  return lines.length > 0 ? lines : [text];
}

/**
 * 为单个译文块自动计算最舒适的字号、行高与安全覆盖背景色，确保译文直接覆盖在原图上不溢出且对比清晰
 */
export function computeTranslationBlockLayout(
  block: TranslationBlock,
  selectionWidth: number,
  selectionHeight: number,
  measureText?: (text: string, fontSize: number, weight: string) => number,
  sampledBgHex?: string
): TranslationBlockLayout {
  const [ymin, xmin, ymax, xmax] = block.box;
  const padX = 4;
  const padY = 3;
  const rawX = (xmin / 1000) * selectionWidth;
  const rawY = (ymin / 1000) * selectionHeight;
  const rawW = Math.max(24, ((xmax - xmin) / 1000) * selectionWidth);
  const rawH = Math.max(16, ((ymax - ymin) / 1000) * selectionHeight);

  const x = Math.max(0, Math.min(selectionWidth - 16, Math.round(rawX - padX)));
  const y = Math.max(0, Math.min(selectionHeight - 14, Math.round(rawY - padY)));
  const width = Math.min(selectionWidth - x, Math.round(rawW + padX * 2));
  const height = Math.min(selectionHeight - y, Math.round(rawH + padY * 2));

  const bgHex = sampledBgHex || block.bgHex || '#0F172A';
  const bgRgb = hexToRgb(bgHex) ?? { r: 15, g: 23, b: 42 };
  const fgRgbCandidate = block.fgHex ? hexToRgb(block.fgHex) : null;
  const bgIsLight = isLightColor(bgRgb);
  let fgHex = block.fgHex || (bgIsLight ? '#0F172A' : '#F8FAFC');
  // 若返回字色与背景明暗冲突，强制修正以保障清晰可读
  if (!fgRgbCandidate || isLightColor(fgRgbCandidate) === bgIsLight) {
    fgHex = bgIsLight ? '#0F172A' : '#F8FAFC';
  }

  const weight = block.weight ?? 'normal';
  const innerW = Math.max(18, width - 8);
  const innerH = Math.max(14, height - 4);
  const startSize = Math.max(11, Math.min(26, Math.round(rawH * 0.72)));

  let fontSize = startSize;
  let lines: string[] = [block.translated];
  let lineHeight = Math.ceil(fontSize * 1.24);

  for (let fs = startSize; fs >= 10; fs -= 1) {
    const lh = Math.ceil(fs * 1.22);
    const wrapped = wrapTranslationText(
      block.translated,
      innerW,
      fs,
      measureText ? (s) => measureText(s, fs, weight) : undefined
    );
    fontSize = fs;
    lines = wrapped;
    lineHeight = lh;
    if (wrapped.length * lh <= innerH + 6) {
      break;
    }
  }

  return {
    x,
    y,
    width,
    height: Math.max(height, lines.length * lineHeight + 4),
    fontSize,
    lineHeight,
    lines,
    bgHex,
    fgHex,
    align: block.align ?? 'left',
    weight,
  };
}

export interface NeighborBounds {
  maxWidth: number;
  maxHeight: number;
}

/**
 * 参考 Snow Shot `ScreenshotOcrTranslationFitter` 分离轴邻域避让算法：
 * 在为译文块扩展行高/宽度前，先扫描所有相邻文本块计算每个块的可用最大宽高上限，确保密集 UI 上的原位译文绝不互相重叠遮挡
 */
export function fitTranslationBlocksNonOverlapping(
  blocks: TranslationBlock[],
  selectionWidth: number,
  selectionHeight: number,
  measureText?: (text: string, fontSize: number, weight: string) => number,
  sampledBgHexList?: Array<string | undefined>
): TranslationBlockLayout[] {
  if (blocks.length === 0) return [];

  const rawRects = blocks.map((b) => {
    const [ymin, xmin, ymax, xmax] = b.box;
    const x = Math.max(0, Math.min(selectionWidth - 16, Math.round((xmin / 1000) * selectionWidth - 4)));
    const y = Math.max(0, Math.min(selectionHeight - 14, Math.round((ymin / 1000) * selectionHeight - 3)));
    const w = Math.min(
      selectionWidth - x,
      Math.max(24, Math.round(((xmax - xmin) / 1000) * selectionWidth + 8))
    );
    const h = Math.min(
      selectionHeight - y,
      Math.max(16, Math.round(((ymax - ymin) / 1000) * selectionHeight + 6))
    );
    return { x, y, w, h };
  });

  const bounds: NeighborBounds[] = rawRects.map((cur, i) => {
    let maxRight = selectionWidth;
    let maxBottom = selectionHeight;

    for (let j = 0; j < rawRects.length; j += 1) {
      if (i === j) continue;
      const other = rawRects[j];

      // 水平方向同一行右侧紧邻块：限制当前块向右扩展
      const vertOverlap =
        Math.min(cur.y + cur.h, other.y + other.h) - Math.max(cur.y, other.y);
      if (vertOverlap > Math.min(cur.h, other.h) * 0.35 && other.x >= cur.x + cur.w * 0.6) {
        maxRight = Math.min(maxRight, Math.max(cur.x + cur.w, other.x - 2));
      }

      // 垂直方向正下方相邻块：限制当前块向下扩展高度，防止盖住下一行译文
      const horizOverlap =
        Math.min(cur.x + cur.w, other.x + other.w) - Math.max(cur.x, other.x);
      if (horizOverlap > 8 && other.y >= cur.y + cur.h * 0.65) {
        maxBottom = Math.min(maxBottom, Math.max(cur.y + cur.h, other.y - 1));
      }
    }

    return {
      maxWidth: Math.max(cur.w, maxRight - cur.x),
      maxHeight: Math.max(cur.h, maxBottom - cur.y),
    };
  });

  return blocks.map((block, idx) => {
    const base = computeTranslationBlockLayout(
      block,
      selectionWidth,
      selectionHeight,
      measureText,
      sampledBgHexList?.[idx]
    );
    const limit = bounds[idx];
    if (base.height <= limit.maxHeight && base.width <= limit.maxWidth) {
      return base;
    }

    // 若多行译文超出下方邻居上边界：先尝试在允许的右侧空白内适度拓宽，再自适应缩小字号/裁剪高度，严禁侵入下方块
    const widenedW = Math.min(
      limit.maxWidth,
      Math.max(base.width, Math.round(base.width * 1.18))
    );
    const innerW = Math.max(18, widenedW - 8);
    const cappedH = limit.maxHeight;
    let chosenFs = base.fontSize;
    let chosenLh = base.lineHeight;
    let chosenLines = base.lines;

    for (let fs = base.fontSize; fs >= 9; fs -= 1) {
      const lh = Math.ceil(fs * 1.18);
      const wrapped = wrapTranslationText(
        block.translated,
        innerW,
        fs,
        measureText ? (s) => measureText(s, fs, base.weight) : undefined
      );
      chosenFs = fs;
      chosenLh = lh;
      chosenLines = wrapped;
      if (wrapped.length * lh + 2 <= cappedH) {
        break;
      }
    }

    const maxVisibleLines = Math.max(1, Math.floor((cappedH - 2) / Math.max(10, chosenLh)));
    if (chosenLines.length > maxVisibleLines) {
      const kept = chosenLines.slice(0, maxVisibleLines);
      const tail = kept[maxVisibleLines - 1];
      kept[maxVisibleLines - 1] = tail.length > 2 ? `${tail.slice(0, -1)}…` : `${tail}…`;
      chosenLines = kept;
    }

    return {
      ...base,
      width: widenedW,
      height: Math.min(cappedH, Math.max(rawRects[idx].h, chosenLines.length * chosenLh + 4)),
      fontSize: chosenFs,
      lineHeight: chosenLh,
      lines: chosenLines,
    };
  });
}

/**
 * 将原位译文块绘制到选区 Canvas / 导出画布上（支持实时切换原图/译文，自动避让相邻块防重叠）
 */
export function renderTranslatedBlocksToContext(
  ctx: CanvasRenderingContext2D,
  blocks: TranslationBlock[],
  selection: CaptureRect,
  pixelSnapshot: PixelBufferSnapshot | null,
  dpr: number
): void {
  const fontFamily =
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';

  const sampledBgHexList = blocks.map((block) => {
    if (!pixelSnapshot) return undefined;
    const [ymin, xmin, ymax, xmax] = block.box;
    const samplePts = [
      {
        x: selection.x + (xmin / 1000) * selection.width,
        y: Math.max(selection.y, selection.y + (ymin / 1000) * selection.height - 2),
      },
      {
        x: selection.x + (xmax / 1000) * selection.width,
        y: Math.min(
          selection.y + selection.height - 1,
          selection.y + (ymax / 1000) * selection.height + 2
        ),
      },
    ];
    const p0 = samplePixelFromSnapshot(pixelSnapshot, samplePts[0].x * dpr, samplePts[0].y * dpr);
    const p1 = samplePixelFromSnapshot(pixelSnapshot, samplePts[1].x * dpr, samplePts[1].y * dpr);
    const diff = Math.abs(p0.r - p1.r) + Math.abs(p0.g - p1.g) + Math.abs(p0.b - p1.b);
    if (diff < 42) {
      return rgbToHex(
        Math.round((p0.r + p1.r) / 2),
        Math.round((p0.g + p1.g) / 2),
        Math.round((p0.b + p1.b) / 2)
      );
    }
    return undefined;
  });

  const layouts = fitTranslationBlocksNonOverlapping(
    blocks,
    selection.width,
    selection.height,
    (text, fs, weight) => {
      ctx.font = `${weight === 'bold' ? 700 : weight === 'semibold' ? 600 : 500} ${fs}px ${fontFamily}`;
      return ctx.measureText(text).width;
    },
    sampledBgHexList
  );

  for (const layout of layouts) {
    ctx.save();
    const r = Math.min(4, layout.height * 0.2);
    ctx.beginPath();
    ctx.moveTo(layout.x + r, layout.y);
    ctx.arcTo(layout.x + layout.width, layout.y, layout.x + layout.width, layout.y + layout.height, r);
    ctx.arcTo(layout.x + layout.width, layout.y + layout.height, layout.x, layout.y + layout.height, r);
    ctx.arcTo(layout.x, layout.y + layout.height, layout.x, layout.y, r);
    ctx.arcTo(layout.x, layout.y, layout.x + layout.width, layout.y, r);
    ctx.closePath();

    ctx.fillStyle = layout.bgHex;
    ctx.globalAlpha = 1;
    ctx.fill();

    const fw = layout.weight === 'bold' ? 700 : layout.weight === 'semibold' ? 600 : 500;
    ctx.font = `${fw} ${layout.fontSize}px ${fontFamily}`;
    ctx.fillStyle = layout.fgHex;
    ctx.textBaseline = 'top';
    ctx.textAlign = layout.align;

    const textX =
      layout.align === 'center'
        ? layout.x + layout.width / 2
        : layout.align === 'right'
          ? layout.x + layout.width - 4
          : layout.x + 4;

    const totalTextH = layout.lines.length * layout.lineHeight;
    const startY = layout.y + Math.max(1, (layout.height - totalTextH) / 2);

    layout.lines.forEach((line, idx) => {
      ctx.fillText(line, textX, startY + idx * layout.lineHeight, Math.max(12, layout.width - 6));
    });

    ctx.restore();
  }
}
