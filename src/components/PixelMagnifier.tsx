import React, { useEffect, useRef } from 'react';
import { formatColorValue, type ColorDisplayMode, type RGBColor } from '../utils/color';
import { computeMagnifierPosition, type ViewportSize } from '../utils/geometry';

interface PixelMagnifierProps {
  cursorX: number;
  cursorY: number;
  viewport: ViewportSize;
  sourceCanvas: HTMLCanvasElement | null;
  pixelColor: RGBColor;
  colorMode: ColorDisplayMode;
  selectionSize?: { width: number; height: number } | null;
}

const GRID_CELLS = 11; // 奇数保证中心像素唯一对齐十字准星
const CELL_PX = 11;
const ZOOM_CANVAS_SIZE = GRID_CELLS * CELL_PX; // 121px

export const PixelMagnifier: React.FC<PixelMagnifierProps> = React.memo(({
  cursorX,
  cursorY,
  viewport,
  sourceCanvas,
  pixelColor,
  colorMode,
  selectionSize,
}) => {
  const zoomCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const zoomCanvas = zoomCanvasRef.current;
    if (!zoomCanvas || !sourceCanvas) return;
    const ctx = zoomCanvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const centerSrcX = Math.round(cursorX * dpr);
    const centerSrcY = Math.round(cursorY * dpr);
    const half = Math.floor(GRID_CELLS / 2);

    ctx.clearRect(0, 0, ZOOM_CANVAS_SIZE, ZOOM_CANVAS_SIZE);
    ctx.imageSmoothingEnabled = false;

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, ZOOM_CANVAS_SIZE, ZOOM_CANVAS_SIZE);

    ctx.drawImage(
      sourceCanvas,
      centerSrcX - half,
      centerSrcY - half,
      GRID_CELLS,
      GRID_CELLS,
      0,
      0,
      ZOOM_CANVAS_SIZE,
      ZOOM_CANVAS_SIZE
    );

    // 细像素网格线
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 1;
    for (let i = 1; i < GRID_CELLS; i += 1) {
      const p = i * CELL_PX + 0.5;
      ctx.beginPath();
      ctx.moveTo(p, 0);
      ctx.lineTo(p, ZOOM_CANVAS_SIZE);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(0, p);
      ctx.lineTo(ZOOM_CANVAS_SIZE, p);
      ctx.stroke();
    }

    // 十字准星高亮通道
    const centerOffset = half * CELL_PX;
    ctx.fillStyle = 'rgba(14, 165, 233, 0.16)';
    ctx.fillRect(centerOffset, 0, CELL_PX, ZOOM_CANVAS_SIZE);
    ctx.fillRect(0, centerOffset, ZOOM_CANVAS_SIZE, CELL_PX);

    // 中心取色像素高亮框
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(centerOffset + 0.5, centerOffset + 0.5, CELL_PX - 1, CELL_PX - 1);
  }, [cursorX, cursorY, sourceCanvas]);

  const pos = computeMagnifierPosition(
    cursorX,
    cursorY,
    { width: 160, height: 192 },
    viewport
  );

  const colorText = formatColorValue(pixelColor, colorMode);

  return (
    <div
      data-testid="pixel-magnifier"
      style={{ transform: `translate3d(${pos.left}px, ${pos.top}px, 0)` }}
      className="pointer-events-none fixed left-0 top-0 z-50 w-[156px] will-change-transform overflow-hidden rounded-lg border border-slate-300/80 bg-white/95 text-slate-900 shadow-xl dark:border-slate-700/90 dark:bg-slate-900/95 dark:text-slate-100"
    >
      <div className="flex items-center justify-center bg-slate-950 p-2">
        <canvas
          ref={zoomCanvasRef}
          width={ZOOM_CANVAS_SIZE}
          height={ZOOM_CANVAS_SIZE}
          className="block rounded border border-slate-700/80"
        />
      </div>

      <div className="space-y-1 px-2.5 py-2 text-[11px] leading-tight">
        <div className="flex items-center justify-between font-mono tabular-nums text-slate-600 dark:text-slate-300">
          <span>
            ({Math.round(cursorX)}, {Math.round(cursorY)})
          </span>
          {selectionSize && (
            <span className="text-sky-600 dark:text-sky-400">
              {selectionSize.width}×{selectionSize.height}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 font-mono tabular-nums font-semibold">
          <span
            className="inline-block h-3 w-3 shrink-0 rounded-xs border border-slate-400/50"
            style={{
              backgroundColor: `rgb(${pixelColor.r}, ${pixelColor.g}, ${pixelColor.b})`,
            }}
          />
          <span className="truncate">{colorText}</span>
        </div>

        <div className="whitespace-nowrap text-[10px] text-slate-500 dark:text-slate-400">
          C 复制色值 · Shift 切 {colorMode === 'HEX' ? 'RGB' : 'HEX'}
        </div>
      </div>
    </div>
  );
});
