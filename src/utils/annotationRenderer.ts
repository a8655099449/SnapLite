import type { AnnotationItem, CaptureRect } from '../types/snaplite';
import { isLightColor, hexToRgb } from './color';
import {
  getOrCreatePixelSnapshot,
  samplePixelFromSnapshot,
  type PixelBufferSnapshot,
} from './pixelBuffer';
import {
  renderTranslatedBlocksToContext,
  type TranslationBlock,
} from './translationRenderer';

/**
 * 将标注项列表渲染到选区 Canvas 上（坐标均为相对于选区左上角的 CSS 像素坐标）
 */
export function renderAnnotationsToContext(
  ctx: CanvasRenderingContext2D,
  items: AnnotationItem[],
  sourceCanvas: HTMLCanvasElement | null,
  selection: CaptureRect,
  dpr: number,
  pixelSnapshot?: PixelBufferSnapshot | null
): void {
  const hasMosaic = items.some((it) => it.tool === 'mosaic');
  const cachedSnap = hasMosaic ? (pixelSnapshot ?? getOrCreatePixelSnapshot(sourceCanvas)) : null;

  for (const item of items) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const x1 = item.start.x;
    const y1 = item.start.y;
    const x2 = item.end.x;
    const y2 = item.end.y;

    if (item.tool === 'rect') {
      const rx = Math.min(x1, x2);
      const ry = Math.min(y1, y2);
      const rw = Math.abs(x2 - x1);
      const rh = Math.abs(y2 - y1);
      ctx.strokeStyle = item.color;
      ctx.lineWidth = item.strokeWidth;
      ctx.strokeRect(rx, ry, rw, rh);
    } else if (item.tool === 'ellipse') {
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const rx = Math.max(1, Math.abs(x2 - x1) / 2);
      const ry = Math.max(1, Math.abs(y2 - y1) / 2);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.strokeStyle = item.color;
      ctx.lineWidth = item.strokeWidth;
      ctx.stroke();
    } else if (item.tool === 'arrow') {
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.max(12, item.strokeWidth * 3.6);
      ctx.strokeStyle = item.color;
      ctx.fillStyle = item.color;
      ctx.lineWidth = item.strokeWidth;

      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2 - headLen * 0.55 * Math.cos(angle), y2 - headLen * 0.55 * Math.sin(angle));
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(
        x2 - headLen * Math.cos(angle - Math.PI / 6.5),
        y2 - headLen * Math.sin(angle - Math.PI / 6.5)
      );
      ctx.lineTo(
        x2 - headLen * 0.72 * Math.cos(angle),
        y2 - headLen * 0.72 * Math.sin(angle)
      );
      ctx.lineTo(
        x2 - headLen * Math.cos(angle + Math.PI / 6.5),
        y2 - headLen * Math.sin(angle + Math.PI / 6.5)
      );
      ctx.closePath();
      ctx.fill();
    } else if (item.tool === 'pen' || item.tool === 'highlighter') {
      const pts = item.points && item.points.length > 0 ? item.points : [item.start, item.end];
      ctx.strokeStyle = item.color;
      ctx.lineWidth = item.tool === 'highlighter' ? item.strokeWidth * 4.2 : item.strokeWidth;
      if (item.tool === 'highlighter') {
        ctx.globalAlpha = 0.36;
      }
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i += 1) {
        ctx.lineTo(pts[i].x, pts[i].y);
      }
      if (pts.length === 1) {
        ctx.lineTo(pts[0].x + 0.5, pts[0].y + 0.5);
      }
      ctx.stroke();
    } else if (item.tool === 'mosaic') {
      const rx = Math.max(0, Math.min(x1, x2));
      const ry = Math.max(0, Math.min(y1, y2));
      const rw = Math.min(selection.width - rx, Math.abs(x2 - x1));
      const rh = Math.min(selection.height - ry, Math.abs(y2 - y1));
      if (rw > 2 && rh > 2 && cachedSnap) {
        const blockSize = Math.max(8, item.strokeWidth * 2.5);
        for (let bx = rx; bx < rx + rw; bx += blockSize) {
          for (let by = ry; by < ry + rh; by += blockSize) {
            const bw = Math.min(blockSize, rx + rw - bx);
            const bh = Math.min(blockSize, ry + rh - by);
            const px = samplePixelFromSnapshot(
              cachedSnap,
              (selection.x + bx + bw / 2) * dpr,
              (selection.y + by + bh / 2) * dpr
            );
            ctx.fillStyle = `rgb(${px.r}, ${px.g}, ${px.b})`;
            ctx.fillRect(bx, by, bw + 0.4, bh + 0.4);
          }
        }
      }
    } else if (item.tool === 'text' && item.text) {
      const fontSize = getTextAnnotationFontSize(item.strokeWidth);
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillStyle = item.color;
      const lines = item.text.split('\n');
      lines.forEach((line, idx) => {
        const ly = y1 + idx * (fontSize * 1.32);
        ctx.fillText(line, x1, ly);
      });
    } else if (item.tool === 'step') {
      const num = item.stepNumber ?? 1;
      const radius = Math.max(12, 10 + item.strokeWidth * 1.2);
      ctx.beginPath();
      ctx.arc(x1, y1, radius, 0, Math.PI * 2);
      ctx.fillStyle = item.color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();

      const rgb = hexToRgb(item.color) ?? { r: 239, g: 68, b: 68 };
      ctx.fillStyle = isLightColor(rgb) ? '#0f172a' : '#ffffff';
      ctx.font = `700 ${Math.round(radius * 1.05)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(num), x1, y1 + 0.5);
    }

    ctx.restore();
  }
}

export function getTextAnnotationFontSize(strokeWidth: number): number {
  return Math.max(15, Math.round(12 + strokeWidth * 2.4));
}

function estimateTextLineWidth(line: string, fontSize: number): number {
  let width = 0;
  for (const ch of line) {
    width += ch.charCodeAt(0) > 0xff ? fontSize * 1.02 : fontSize * 0.62;
  }
  return Math.max(fontSize, Math.ceil(width));
}

/**
 * 计算已添加文字标注在选区局部坐标系中的包围盒，用于单击选中、拖拽移动与双击二次编辑命中检测
 */
export function getTextAnnotationBounds(
  item: AnnotationItem,
  ctx?: CanvasRenderingContext2D | null
): CaptureRect {
  const fontSize = getTextAnnotationFontSize(item.strokeWidth);
  const lines = (item.text ?? '').split('\n');
  let maxLineW = fontSize;

  if (ctx) {
    ctx.save();
    ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif`;
    for (const line of lines) {
      maxLineW = Math.max(maxLineW, Math.ceil(ctx.measureText(line).width));
    }
    ctx.restore();
  } else {
    for (const line of lines) {
      maxLineW = Math.max(maxLineW, estimateTextLineWidth(line, fontSize));
    }
  }

  const lineHeight = Math.ceil(fontSize * 1.32);
  return {
    x: Math.round(item.start.x - 4),
    y: Math.round(item.start.y - 3),
    width: Math.max(24, maxLineW + 8),
    height: Math.max(lineHeight, lines.length * lineHeight + 6),
  };
}

/**
 * 逆序查找光标点击处最上层的文字标注项
 */
export function findTextAnnotationAtPoint(
  localX: number,
  localY: number,
  items: AnnotationItem[],
  ctx?: CanvasRenderingContext2D | null
): AnnotationItem | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.tool !== 'text' || !item.text) continue;
    const box = getTextAnnotationBounds(item, ctx);
    if (
      localX >= box.x &&
      localX <= box.x + box.width &&
      localY >= box.y &&
      localY <= box.y + box.height
    ) {
      return item;
    }
  }
  return null;
}

/**
 * 合成最终裁剪底图 + 可选原位翻译层 + 全部矢量标注，输出高清 DataURL
 */
export function composeAnnotatedSelection(
  sourceCanvas: HTMLCanvasElement,
  selection: CaptureRect,
  annotations: AnnotationItem[],
  format: 'png' | 'jpg' | 'webp' = 'png',
  quality = 0.92,
  options?: {
    pixelSnapshot?: PixelBufferSnapshot | null;
    translationBlocks?: TranslationBlock[] | null;
  }
): string {
  const dpr = window.devicePixelRatio || 1;
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 0;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 0;
  const srcScaleX = vw > 0 && sourceCanvas.width > 0 ? sourceCanvas.width / vw : dpr;
  const srcScaleY = vh > 0 && sourceCanvas.height > 0 ? sourceCanvas.height / vh : dpr;

  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(selection.width * srcScaleX));
  out.height = Math.max(1, Math.round(selection.height * srcScaleY));
  const ctx = out.getContext('2d');
  if (!ctx) return '';

  ctx.drawImage(
    sourceCanvas,
    Math.round(selection.x * srcScaleX),
    Math.round(selection.y * srcScaleY),
    Math.round(selection.width * srcScaleX),
    Math.round(selection.height * srcScaleY),
    0,
    0,
    out.width,
    out.height
  );

  const needsSnapshot =
    annotations.some((it) => it.tool === 'mosaic') ||
    Boolean(options?.translationBlocks && options.translationBlocks.length > 0);
  const snap = needsSnapshot
    ? (options?.pixelSnapshot ?? getOrCreatePixelSnapshot(sourceCanvas))
    : (options?.pixelSnapshot ?? null);

  ctx.save();
  ctx.scale(srcScaleX, srcScaleY);
  if (options?.translationBlocks && options.translationBlocks.length > 0) {
    renderTranslatedBlocksToContext(ctx, options.translationBlocks, selection, snap, srcScaleX);
  }
  renderAnnotationsToContext(ctx, annotations, sourceCanvas, selection, srcScaleX, snap);
  ctx.restore();

  const mime =
    format === 'jpg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  return out.toDataURL(mime, quality);
}
