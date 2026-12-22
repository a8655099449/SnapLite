import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { formatColorValue, type ColorDisplayMode, type RGBColor } from '../utils/color';
import { computeMagnifierPosition, type ViewportSize } from '../utils/geometry';

export interface PixelMagnifierUpdate {
  cursorX: number;
  cursorY: number;
  viewport: ViewportSize;
  sourceCanvas: HTMLCanvasElement | null;
  pixelColor: RGBColor;
  colorMode: ColorDisplayMode;
  selectionSize?: { width: number; height: number } | null;
}

export interface PixelMagnifierHandle {
  update: (params: PixelMagnifierUpdate) => void;
}

interface PixelMagnifierProps {
  initialCursorX: number;
  initialCursorY: number;
  viewport: ViewportSize;
  sourceCanvas: HTMLCanvasElement | null;
  initialPixelColor: RGBColor;
  initialColorMode: ColorDisplayMode;
  initialSelectionSize?: { width: number; height: number } | null;
}

const GRID_CELLS = 11; // 奇数保证中心像素唯一对齐十字准星
const CELL_PX = 11;
const ZOOM_CANVAS_SIZE = GRID_CELLS * CELL_PX; // 121px

/**
 * 纯 Ref 驱动的高频像素放大镜：
 * 位置（transform: translate3d）、11×11 局部像素画布、坐标与色值文本均直接写入 DOM / Canvas，
 * 在 1000Hz 鼠标快速扫屏时触发 0 次 React 重新渲染。
 */
export const PixelMagnifier = React.memo(
  forwardRef<PixelMagnifierHandle, PixelMagnifierProps>(
    (
      {
        initialCursorX,
        initialCursorY,
        viewport,
        sourceCanvas,
        initialPixelColor,
        initialColorMode,
        initialSelectionSize = null,
      },
      ref
    ) => {
      const rootRef = useRef<HTMLDivElement | null>(null);
      const zoomCanvasRef = useRef<HTMLCanvasElement | null>(null);
      const coordRef = useRef<HTMLSpanElement | null>(null);
      const selectionSizeRef = useRef<HTMLSpanElement | null>(null);
      const swatchRef = useRef<HTMLSpanElement | null>(null);
      const colorTextRef = useRef<HTMLSpanElement | null>(null);
      const modeHintRef = useRef<HTMLDivElement | null>(null);

      const updateDomAndCanvas = useCallback((params: PixelMagnifierUpdate) => {
        const {
          cursorX,
          cursorY,
          viewport: vp,
          sourceCanvas: src,
          pixelColor,
          colorMode,
          selectionSize,
        } = params;

        const pos = computeMagnifierPosition(
          cursorX,
          cursorY,
          { width: 160, height: 192 },
          vp
        );

        if (rootRef.current) {
          rootRef.current.style.transform = `translate3d(${pos.left}px, ${pos.top}px, 0)`;
        }

        if (coordRef.current) {
          coordRef.current.textContent = `(${Math.round(cursorX)}, ${Math.round(cursorY)})`;
        }

        if (selectionSizeRef.current) {
          if (selectionSize) {
            selectionSizeRef.current.style.display = '';
            selectionSizeRef.current.textContent = `${selectionSize.width}×${selectionSize.height}`;
          } else {
            selectionSizeRef.current.style.display = 'none';
          }
        }

        if (swatchRef.current) {
          swatchRef.current.style.backgroundColor = `rgb(${pixelColor.r}, ${pixelColor.g}, ${pixelColor.b})`;
        }

        if (colorTextRef.current) {
          colorTextRef.current.textContent = formatColorValue(pixelColor, colorMode);
        }

        if (modeHintRef.current) {
          modeHintRef.current.textContent = `C 复制色值 · Shift 切 ${
            colorMode === 'HEX' ? 'RGB' : 'HEX'
          }`;
        }

        const zoomCanvas = zoomCanvasRef.current;
        if (!zoomCanvas || !src || src.width <= 0 || src.height <= 0) return;
        const ctx = zoomCanvas.getContext('2d');
        if (!ctx) return;

        const scaleX = src.width / Math.max(1, vp.width);
        const scaleY = src.height / Math.max(1, vp.height);
        const centerSrcX = Math.round(cursorX * scaleX);
        const centerSrcY = Math.round(cursorY * scaleY);
        const half = Math.floor(GRID_CELLS / 2);

        ctx.clearRect(0, 0, ZOOM_CANVAS_SIZE, ZOOM_CANVAS_SIZE);
        ctx.imageSmoothingEnabled = false;

        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, ZOOM_CANVAS_SIZE, ZOOM_CANVAS_SIZE);

        ctx.drawImage(
          src,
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
      }, []);

      useImperativeHandle(
        ref,
        () => ({
          update: updateDomAndCanvas,
        }),
        [updateDomAndCanvas]
      );

      // 首次挂载或底层画布切换时同步绘制初始帧
      useEffect(() => {
        updateDomAndCanvas({
          cursorX: initialCursorX,
          cursorY: initialCursorY,
          viewport,
          sourceCanvas,
          pixelColor: initialPixelColor,
          colorMode: initialColorMode,
          selectionSize: initialSelectionSize,
        });
      }, [
        updateDomAndCanvas,
        sourceCanvas,
        viewport,
        initialCursorX,
        initialCursorY,
        initialPixelColor,
        initialColorMode,
        initialSelectionSize,
      ]);

      const initialPos = computeMagnifierPosition(
        initialCursorX,
        initialCursorY,
        { width: 160, height: 192 },
        viewport
      );
      const initialColorText = formatColorValue(initialPixelColor, initialColorMode);

      return (
        <div
          ref={rootRef}
          data-testid="pixel-magnifier"
          style={{ transform: `translate3d(${initialPos.left}px, ${initialPos.top}px, 0)` }}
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
              <span ref={coordRef}>
                ({Math.round(initialCursorX)}, {Math.round(initialCursorY)})
              </span>
              <span
                ref={selectionSizeRef}
                style={{ display: initialSelectionSize ? '' : 'none' }}
                className="text-sky-600 dark:text-sky-400"
              >
                {initialSelectionSize
                  ? `${initialSelectionSize.width}×${initialSelectionSize.height}`
                  : ''}
              </span>
            </div>

            <div className="flex items-center gap-1.5 font-mono tabular-nums font-semibold">
              <span
                ref={swatchRef}
                className="inline-block h-3 w-3 shrink-0 rounded-xs border border-slate-400/50"
                style={{
                  backgroundColor: `rgb(${initialPixelColor.r}, ${initialPixelColor.g}, ${initialPixelColor.b})`,
                }}
              />
              <span ref={colorTextRef} className="truncate">
                {initialColorText}
              </span>
            </div>

            <div
              ref={modeHintRef}
              className="whitespace-nowrap text-[10px] text-slate-500 dark:text-slate-400"
            >
              C 复制色值 · Shift 切 {initialColorMode === 'HEX' ? 'RGB' : 'HEX'}
            </div>
          </div>
        </div>
      );
    }
  )
);
