import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import type { WindowRectInfo } from '../types/snaplite';
import type { ColorDisplayMode, RGBColor } from '../utils/color';
import {
  findSnapTargetsAtPoint,
  type ContentRegionIndex,
  type DetectedSnapTarget,
} from '../utils/contentRegionDetector';
import type { ViewportSize } from '../utils/geometry';
import {
  samplePixelFromSnapshot,
  sampleSinglePixelFromCanvas,
  type PixelBufferSnapshot,
} from '../utils/pixelBuffer';
import { PixelMagnifier, type PixelMagnifierHandle } from './PixelMagnifier';

export interface OverlayCursorTrackerHandle {
  /** 高频 mousemove 入口：按 rAF 合并并直接更新 DOM/Canvas Ref，绝不触发父组件 React 重渲染 */
  schedulePointer: (clientX: number, clientY: number) => void;
  /** 拖拽/按下时立即同步光标、取色、吸附与可选选区尺寸 */
  syncPointerImmediate: (
    clientX: number,
    clientY: number,
    selectionSize?: { width: number; height: number } | null
  ) => void;
  /** 异步延迟计算的内容边界索引就绪后注入并立刻刷新当前悬停吸附框 */
  setContentRegionIndex: (index: ContentRegionIndex | null) => void;
  getCurrentSnapTarget: () => DetectedSnapTarget | null;
  getCurrentCursor: () => { x: number; y: number };
  getCurrentColorInfo: () => { color: RGBColor; mode: ColorDisplayMode };
  /** Tab 切换嵌套吸附层级（直接更新 DOM，0 重渲染） */
  cycleSnapLevel: () => boolean;
  /** Shift 切换 HEX/RGB（直接更新放大镜 DOM，0 重渲染） */
  toggleColorMode: () => ColorDisplayMode;
}

interface OverlayCursorTrackerProps {
  /** 是否处于「未确认选区」的悬停探测与四分遮罩状态 */
  hoverMaskActive: boolean;
  /** 是否显示像素级放大镜 */
  showMagnifier: boolean;
  autoSnapWindow: boolean;
  viewport: ViewportSize;
  sourceCanvas: HTMLCanvasElement | null;
  pixelSnapshot: PixelBufferSnapshot | null;
  capturableWindows: WindowRectInfo[];
  initialSelectionSize?: { width: number; height: number } | null;
}

/**
 * 独立拆离的高频光标追踪与智能吸附层（Ref 驱动，0 React 状态更新）：
 * - 负责未确认选区时的四周暗化遮罩、悬停窗口/卡片吸附高亮框、像素放大镜与取色。
 * - 高回报率鼠标（1000Hz）快速扫屏时，CaptureOverlay 根组件重渲染次数严格为 0 次/秒。
 */
export const OverlayCursorTracker = React.memo(
  forwardRef<OverlayCursorTrackerHandle, OverlayCursorTrackerProps>(
    (
      {
        hoverMaskActive,
        showMagnifier,
        autoSnapWindow,
        viewport,
        sourceCanvas,
        pixelSnapshot,
        capturableWindows,
        initialSelectionSize = null,
      },
      ref
    ) => {
      const initialCursorRef = useRef({
        x: Math.round(viewport.width * 0.36),
        y: Math.round(viewport.height * 0.34),
      });
      const initialColorRef = useRef<RGBColor>({ r: 15, g: 23, b: 42 });

      const cursorRef = useRef({ ...initialCursorRef.current });
      const pixelColorRef = useRef<RGBColor>({ ...initialColorRef.current });
      const colorModeRef = useRef<ColorDisplayMode>('HEX');
      const snapLevelIndexRef = useRef(0);
      const snapTargetsRef = useRef<DetectedSnapTarget[]>([]);
      const contentRegionIndexRef = useRef<ContentRegionIndex | null>(null);
      const selectionSizeRef = useRef<{ width: number; height: number } | null>(
        initialSelectionSize
      );

      const rafRef = useRef<number | null>(null);
      const pendingPtRef = useRef<{ x: number; y: number } | null>(null);

      // 最新 props 引用，确保高频 rAF 回调始终读取最新画布与视口而无需重建闭包
      const propsRef = useRef({
        hoverMaskActive,
        showMagnifier,
        autoSnapWindow,
        viewport,
        sourceCanvas,
        pixelSnapshot,
        capturableWindows,
      });
      propsRef.current = {
        hoverMaskActive,
        showMagnifier,
        autoSnapWindow,
        viewport,
        sourceCanvas,
        pixelSnapshot,
        capturableWindows,
      };
      selectionSizeRef.current = initialSelectionSize;

      // 四分暗化遮罩与吸附高亮框 DOM Refs
      const maskFullRef = useRef<HTMLDivElement | null>(null);
      const maskTopRef = useRef<HTMLDivElement | null>(null);
      const maskBottomRef = useRef<HTMLDivElement | null>(null);
      const maskLeftRef = useRef<HTMLDivElement | null>(null);
      const maskRightRef = useRef<HTMLDivElement | null>(null);

      const snapBoxRef = useRef<HTMLDivElement | null>(null);
      const snapBadgeRef = useRef<HTMLDivElement | null>(null);
      const snapTitleRef = useRef<HTMLSpanElement | null>(null);
      const snapSizeRef = useRef<HTMLSpanElement | null>(null);
      const snapTabHintRef = useRef<HTMLSpanElement | null>(null);
      const magnifierRef = useRef<PixelMagnifierHandle | null>(null);

      const sampleColorAtPoint = useCallback((cx: number, cy: number): RGBColor => {
        const { pixelSnapshot: snap, sourceCanvas: src, viewport: vp } = propsRef.current;
        const srcW = snap ? snap.width : src?.width ?? 0;
        const srcH = snap ? snap.height : src?.height ?? 0;
        if (srcW <= 0 || srcH <= 0) return pixelColorRef.current;

        const scaleX = srcW / Math.max(1, vp.width);
        const scaleY = srcH / Math.max(1, vp.height);
        const sx = cx * scaleX;
        const sy = cy * scaleY;

        if (snap) {
          const next = samplePixelFromSnapshot(snap, sx, sy);
          pixelColorRef.current = next;
          return next;
        }
        if (src) {
          const next = sampleSinglePixelFromCanvas(src, sx, sy);
          pixelColorRef.current = next;
          return next;
        }
        return pixelColorRef.current;
      }, []);

      const applyMaskAndSnapDom = useCallback((targets: DetectedSnapTarget[]) => {
        const { hoverMaskActive: active, viewport: vp } = propsRef.current;
        if (!active) return;

        const snapped =
          targets.length > 0
            ? targets[Math.min(snapLevelIndexRef.current, targets.length - 1)]
            : null;

        const maskFull = maskFullRef.current;
        const maskTop = maskTopRef.current;
        const maskBottom = maskBottomRef.current;
        const maskLeft = maskLeftRef.current;
        const maskRight = maskRightRef.current;

        if (snapped) {
          const r = snapped.rect;
          if (maskFull) maskFull.style.display = 'none';
          if (maskTop) {
            maskTop.style.display = 'block';
            maskTop.style.width = `${vp.width}px`;
            maskTop.style.height = `${Math.max(0, r.y)}px`;
          }
          if (maskBottom) {
            maskBottom.style.display = 'block';
            maskBottom.style.top = `${r.y + r.height}px`;
            maskBottom.style.width = `${vp.width}px`;
            maskBottom.style.height = `${Math.max(0, vp.height - (r.y + r.height))}px`;
          }
          if (maskLeft) {
            maskLeft.style.display = 'block';
            maskLeft.style.top = `${r.y}px`;
            maskLeft.style.width = `${Math.max(0, r.x)}px`;
            maskLeft.style.height = `${r.height}px`;
          }
          if (maskRight) {
            maskRight.style.display = 'block';
            maskRight.style.left = `${r.x + r.width}px`;
            maskRight.style.top = `${r.y}px`;
            maskRight.style.width = `${Math.max(0, vp.width - (r.x + r.width))}px`;
            maskRight.style.height = `${r.height}px`;
          }
        } else {
          if (maskFull) maskFull.style.display = 'block';
          if (maskTop) maskTop.style.display = 'none';
          if (maskBottom) maskBottom.style.display = 'none';
          if (maskLeft) maskLeft.style.display = 'none';
          if (maskRight) maskRight.style.display = 'none';
        }

        const snapBox = snapBoxRef.current;
        if (!snapBox) return;

        if (!snapped) {
          snapBox.style.display = 'none';
          return;
        }

        const r = snapped.rect;
        snapBox.style.display = 'block';
        snapBox.style.transform = `translate3d(${r.x}px, ${r.y}px, 0)`;
        snapBox.style.width = `${r.width}px`;
        snapBox.style.height = `${r.height}px`;
        snapBox.setAttribute('data-snap-kind', snapped.kind);

        if (snapBadgeRef.current) {
          if (r.y < 28) {
            snapBadgeRef.current.style.top = '6px';
            snapBadgeRef.current.style.left = '6px';
          } else {
            snapBadgeRef.current.style.top = '-24px';
            snapBadgeRef.current.style.left = '0px';
          }
        }

        if (snapTitleRef.current) {
          snapTitleRef.current.textContent = snapped.title;
        }
        if (snapSizeRef.current) {
          snapSizeRef.current.textContent = `${r.width} × ${r.height}`;
        }
        if (snapTabHintRef.current) {
          snapTabHintRef.current.style.display = targets.length > 1 ? 'inline' : 'none';
        }
      }, []);

      const applyVisualsAt = useCallback(
        (
          cx: number,
          cy: number,
          selectionSizeOverride?: { width: number; height: number } | null
        ) => {
          const rx = Math.round(cx);
          const ry = Math.round(cy);
          cursorRef.current = { x: rx, y: ry };
          if (selectionSizeOverride !== undefined) {
            selectionSizeRef.current = selectionSizeOverride;
          }

          const {
            hoverMaskActive: active,
            showMagnifier: magVisible,
            autoSnapWindow: autoSnap,
            viewport: vp,
            sourceCanvas: src,
            capturableWindows: wins,
          } = propsRef.current;

          if (active) {
            const targets = autoSnap
              ? findSnapTargetsAtPoint(rx, ry, wins, contentRegionIndexRef.current, true)
              : [];
            snapTargetsRef.current = targets;
            applyMaskAndSnapDom(targets);
          }

          if (magVisible && magnifierRef.current) {
            const color = sampleColorAtPoint(rx, ry);
            magnifierRef.current.update({
              cursorX: rx,
              cursorY: ry,
              viewport: vp,
              sourceCanvas: src,
              pixelColor: color,
              colorMode: colorModeRef.current,
              selectionSize: selectionSizeRef.current,
            });
          }
        },
        [applyMaskAndSnapDom, sampleColorAtPoint]
      );

      useImperativeHandle(
        ref,
        () => ({
          schedulePointer(clientX: number, clientY: number) {
            pendingPtRef.current = { x: clientX, y: clientY };
            if (rafRef.current !== null) return;
            rafRef.current = window.requestAnimationFrame(() => {
              rafRef.current = null;
              const pt = pendingPtRef.current;
              if (!pt) return;
              applyVisualsAt(pt.x, pt.y);
            });
          },
          syncPointerImmediate(
            clientX: number,
            clientY: number,
            selectionSize?: { width: number; height: number } | null
          ) {
            if (rafRef.current !== null) {
              window.cancelAnimationFrame(rafRef.current);
              rafRef.current = null;
            }
            pendingPtRef.current = null;
            applyVisualsAt(clientX, clientY, selectionSize);
          },
          setContentRegionIndex(index: ContentRegionIndex | null) {
            contentRegionIndexRef.current = index;
            if (propsRef.current.hoverMaskActive) {
              applyVisualsAt(cursorRef.current.x, cursorRef.current.y);
            }
          },
          getCurrentSnapTarget(): DetectedSnapTarget | null {
            const targets = snapTargetsRef.current;
            if (targets.length === 0) return null;
            return targets[Math.min(snapLevelIndexRef.current, targets.length - 1)] ?? null;
          },
          getCurrentCursor() {
            return { ...cursorRef.current };
          },
          getCurrentColorInfo() {
            const color = sampleColorAtPoint(cursorRef.current.x, cursorRef.current.y);
            return { color, mode: colorModeRef.current };
          },
          cycleSnapLevel(): boolean {
            if (!propsRef.current.hoverMaskActive || snapTargetsRef.current.length <= 1) {
              return false;
            }
            snapLevelIndexRef.current =
              (snapLevelIndexRef.current + 1) % snapTargetsRef.current.length;
            applyMaskAndSnapDom(snapTargetsRef.current);
            return true;
          },
          toggleColorMode(): ColorDisplayMode {
            const next: ColorDisplayMode = colorModeRef.current === 'HEX' ? 'RGB' : 'HEX';
            colorModeRef.current = next;
            if (propsRef.current.showMagnifier && magnifierRef.current) {
              magnifierRef.current.update({
                cursorX: cursorRef.current.x,
                cursorY: cursorRef.current.y,
                viewport: propsRef.current.viewport,
                sourceCanvas: propsRef.current.sourceCanvas,
                pixelColor: pixelColorRef.current,
                colorMode: next,
                selectionSize: selectionSizeRef.current,
              });
            }
            return next;
          },
        }),
        [applyVisualsAt, applyMaskAndSnapDom, sampleColorAtPoint]
      );

      // 挂载或关键配置切换时立刻绘制初始遮罩/吸附框/放大镜（绝不在普通 mousemove 时触发）
      useEffect(() => {
        applyVisualsAt(cursorRef.current.x, cursorRef.current.y);
      }, [
        applyVisualsAt,
        hoverMaskActive,
        showMagnifier,
        autoSnapWindow,
        viewport,
        sourceCanvas,
        pixelSnapshot,
        capturableWindows,
      ]);

      useEffect(() => {
        return () => {
          if (rafRef.current !== null) {
            window.cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
          }
        };
      }, []);

      return (
        <>
          {/* 未确认选区前的四周暗化遮罩 + 悬停窗口/卡片自动吸附框（全 Ref 驱动） */}
          {hoverMaskActive && (
            <>
              <div
                ref={maskFullRef}
                className="pointer-events-none fixed inset-0 bg-slate-950/42"
              />
              <div
                ref={maskTopRef}
                style={{ display: 'none' }}
                className="pointer-events-none fixed left-0 top-0 bg-slate-950/52"
              />
              <div
                ref={maskBottomRef}
                style={{ display: 'none' }}
                className="pointer-events-none fixed left-0 bg-slate-950/52"
              />
              <div
                ref={maskLeftRef}
                style={{ display: 'none' }}
                className="pointer-events-none fixed left-0 bg-slate-950/52"
              />
              <div
                ref={maskRightRef}
                style={{ display: 'none' }}
                className="pointer-events-none fixed bg-slate-950/52"
              />

              <div
                ref={snapBoxRef}
                data-testid="window-snap-highlight"
                data-snap-kind="window"
                style={{ display: 'none', transform: 'translate3d(0px, 0px, 0)' }}
                className="pointer-events-none fixed left-0 top-0 will-change-transform border-2 border-sky-400 ring-1 ring-slate-950/70 transition-[transform,width,height] duration-75 ease-out shadow-[0_0_0_1px_rgba(56,189,248,0.45),0_8px_24px_rgba(2,132,199,0.22)]"
              >
                <div
                  ref={snapBadgeRef}
                  style={{ top: '-24px', left: '0px' }}
                  className="absolute flex max-w-[min(92vw,540px)] items-center gap-1.5 rounded bg-slate-900/94 px-2 py-0.5 text-[11px] font-medium text-sky-300 shadow-md"
                >
                  <span ref={snapTitleRef} className="truncate" />
                  <span aria-hidden="true" className="shrink-0 text-slate-500">
                    ·
                  </span>
                  <span
                    ref={snapSizeRef}
                    className="shrink-0 font-mono tabular-nums text-slate-200"
                  />
                  <span
                    ref={snapTabHintRef}
                    style={{ display: 'none' }}
                    className="shrink-0 rounded bg-sky-500/20 px-1 text-[10px] text-sky-200"
                  >
                    Tab 切层级
                  </span>
                </div>
              </div>
            </>
          )}

          {/* 鼠标旁像素级放大镜（全 Ref 驱动） */}
          {showMagnifier && (
            <PixelMagnifier
              ref={magnifierRef}
              initialCursorX={cursorRef.current.x}
              initialCursorY={cursorRef.current.y}
              viewport={viewport}
              sourceCanvas={sourceCanvas}
              initialPixelColor={pixelColorRef.current}
              initialColorMode={colorModeRef.current}
              initialSelectionSize={initialSelectionSize}
            />
          )}
        </>
      );
    }
  )
);
