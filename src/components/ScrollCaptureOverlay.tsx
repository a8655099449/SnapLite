import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Gauge,
  Mouse,
  Pause,
  Pin,
  Play,
  ScrollText,
  Undo2,
  X,
} from 'lucide-react';
import type { CaptureRect } from '../types/snaplite';
import { captureBridge, isTauriDesktopRuntime } from '../utils/captureBridge';
import { logicalToPhysicalRect } from '../utils/geometry';
import { ScrollStitcher } from '../utils/scrollStitcher';

interface DisplayCoordinateMeta {
  originX: number;
  originY: number;
  scaleFactor: number;
}

interface ScrollCaptureOverlayProps {
  rect: CaptureRect;
  sourceCanvas: HTMLCanvasElement | null;
  isDesktopOverlay?: boolean;
  displayMeta?: DisplayCoordinateMeta;
  onCopyAndClose: (dataUrl: string, size: { width: number; height: number }) => void;
  onSaveImage: (dataUrl: string, size: { width: number; height: number }) => void;
  onPinImage: (dataUrl: string, size: { width: number; height: number }) => void;
  onCancel: () => void;
  onNotify: (msg: string) => void;
}

export const PREVIEW_PANEL_WIDTH = 280;
const DESKTOP_PANEL_HEIGHT = 436;

const SIMULATED_SCROLL_PARAGRAPHS: Array<{
  kind: 'h' | 'p' | 'code' | 'card';
  text: string;
}> = [
  { kind: 'h', text: '01. SnapLite 极速长截图拼接引擎' },
  { kind: 'p', text: '行灰度特征指纹采样，自动屏蔽右侧滚动条干扰' },
  { kind: 'p', text: '稀疏粗筛 + 亚毫秒级精算，实时锁定垂直滚动像素位移' },
  { kind: 'code', text: 'const shift = findVerticalScrollShift(prev, next);' },
  { kind: 'p', text: '自动过滤未滚动的静止重复帧，杜绝接缝重影与断层' },
  { kind: 'card', text: '基准耗时：单帧对齐 < 2.4 ms · 内存峰值可控' },
  { kind: 'h', text: '02. 超分增强离线 OCR 与文档排版还原' },
  { kind: 'p', text: '小字号截图自动 2x/3x 高清插值放大并补充 24px 静默留白' },
  { kind: 'p', text: '暗色 IDE 与终端截图自动反相锐化为白底高对比黑字' },
  { kind: 'code', text: 'const plan = computeOcrPreprocessPlan(w, h);' },
  { kind: 'p', text: '基于词级间距智能拆分多列表格，还原 Markdown 标题与代码' },
  { kind: 'card', text: '中英混排增强：优先启用双语识别引擎，告别中文乱码' },
  { kind: 'h', text: '03. 零卡死本地原位截图翻译' },
  { kind: 'p', text: '全链路超时与取消竞态保护，拒绝无限转圈等待' },
  { kind: 'code', text: 'const res = await translateTextsLocally(lines, lang, sig);' },
  { kind: 'p', text: '自动采样原图局部背景色与高对比度字色，原位无损覆盖' },
  { kind: 'card', text: '内置毫秒级双语技术词典兜底，未装模型包也可即点即译' },
  { kind: 'h', text: '04. 桌面穿透采集与物理 DPI 精准映射' },
  { kind: 'p', text: '长截图启动即自动收缩覆盖层至预览面板，裸露底层真实窗口' },
  { kind: 'p', text: '同时支持自动滚轮注入与用户手动滚轮滚动实时拼接' },
  { kind: 'code', text: 'setOverlayScrollCaptureMode({ active: true, panelRect });' },
  { kind: 'p', text: '高分屏 (125% / 150% / 200%) 逻辑选区自动还原物理像素' },
  { kind: 'card', text: '滚轮投递后自动归位鼠标，随时可点击暂停或复制完成' },
  { kind: 'h', text: '05. 原生分层贴图与流式区域录屏' },
  { kind: 'p', text: 'Win32 Layered 位图置顶窗，单张贴图仅占纯位图内存' },
  { kind: 'p', text: '八方向等比缩放、透明度滚轮调节与一键鼠标穿透锁定' },
  { kind: 'code', text: 'UpdateLayeredWindow(hwnd, screenDc, &pt, &sz, memDc...);' },
  { kind: 'card', text: '已滚动至演示长文档底部 — 点击「复制完成」即可导出长图' },
];

const SIM_STICKY_HEADER_H = 30;
const SIM_STICKY_FOOTER_H = 24;
const SIM_ROW_HEIGHT = 38;
const SIM_TOTAL_DOC_HEIGHT = SIMULATED_SCROLL_PARAGRAPHS.length * SIM_ROW_HEIGHT + 40;

/**
 * 在 Web 预览沙箱中渲染带固定顶栏（Sticky Header）与固定状态底栏（Sticky Footer）的连续可滚动文档帧：
 * 真实检验并直观演示 ScrollStitcher 自动剔除中间帧重复顶栏/底栏的能力
 */
function renderSimulatedScrollViewport(
  target: HTMLCanvasElement,
  scrollOffsetPx: number,
  dpr: number
): void {
  const ctx = target.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  const w = target.width;
  const h = target.height;
  const lw = Math.max(160, Math.round(w / dpr));
  const lh = Math.max(100, Math.round(h / dpr));

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, lw, lh);

  const hasRoomForSticky = lh >= 160;
  const headerH = hasRoomForSticky ? SIM_STICKY_HEADER_H : 0;
  const footerH = hasRoomForSticky ? SIM_STICKY_FOOTER_H : 0;
  const bodyTop = headerH;
  const bodyBottom = lh - footerH;
  const bodyH = Math.max(40, bodyBottom - bodyTop);

  // 裁剪中间滚动正文区，防止滚动文字穿入固定顶栏与固定底栏
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, bodyTop, lw, bodyH);
  ctx.clip();

  const firstRow = Math.max(0, Math.floor((scrollOffsetPx - 10) / SIM_ROW_HEIGHT));
  const visibleRows = Math.ceil(bodyH / SIM_ROW_HEIGHT) + 3;

  for (let i = 0; i < visibleRows; i += 1) {
    const idx = firstRow + i;
    if (idx < 0 || idx >= SIMULATED_SCROLL_PARAGRAPHS.length) continue;
    const item = SIMULATED_SCROLL_PARAGRAPHS[idx];
    const y = bodyTop + idx * SIM_ROW_HEIGHT - scrollOffsetPx + 8;
    if (y + SIM_ROW_HEIGHT < bodyTop - 4 || y > bodyBottom + 4) continue;

    if (item.kind === 'h') {
      ctx.fillStyle = '#38bdf8';
      ctx.font = '700 14px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(item.text, 16, y + 18);
      ctx.fillStyle = 'rgba(56,189,248,0.26)';
      ctx.fillRect(16, y + 26, Math.min(lw - 32, 270), 1);
    } else if (item.kind === 'code') {
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(14, y + 2, Math.max(80, lw - 28), 28);
      ctx.fillStyle = '#34d399';
      ctx.font = '12px "JetBrains Mono", Consolas, monospace';
      ctx.fillText(item.text, 22, y + 20);
    } else if (item.kind === 'card') {
      ctx.fillStyle = 'rgba(14,165,233,0.12)';
      ctx.fillRect(14, y + 2, Math.max(80, lw - 28), 30);
      ctx.strokeStyle = 'rgba(56,189,248,0.36)';
      ctx.strokeRect(14, y + 2, Math.max(80, lw - 28), 30);
      ctx.fillStyle = '#e0f2fe';
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(item.text, 22, y + 21);
    } else {
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(item.text, 16, y + 20);
    }
  }
  ctx.restore();

  // 固定顶部粘性导航栏（仅在长图最顶部保留一份）
  if (headerH > 0) {
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(0, 0, lw, headerH);
    ctx.fillStyle = 'rgba(148,163,184,0.22)';
    ctx.fillRect(0, headerH - 1, lw, 1);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText('SnapLite Architecture Docs · 固定导航顶栏（自动去重）', 14, 19);
  }

  // 固定底部状态栏（仅在整张长图最底部保留一份，绝不在中间重复出现）
  if (footerH > 0) {
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, lh - footerH, lw, footerH);
    ctx.fillStyle = 'rgba(56,189,248,0.25)';
    ctx.fillRect(0, lh - footerH, lw, 1);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '11px "JetBrains Mono", Consolas, monospace';
    ctx.fillText('UTF-8 · Sticky Status Bar (仅长图最底部保留)', 14, lh - 8);
  }

  // 右侧模拟滚动条（位于 ScrollStitcher 自动忽略的右侧 16px 边缘区内）
  const maxOffset = Math.max(1, SIM_TOTAL_DOC_HEIGHT - bodyH);
  const trackH = Math.max(32, bodyH - 12);
  const thumbH = Math.max(20, Math.round((bodyH / SIM_TOTAL_DOC_HEIGHT) * trackH));
  const progress = Math.max(0, Math.min(1, scrollOffsetPx / maxOffset));
  const thumbY = bodyTop + 6 + Math.round(progress * (trackH - thumbH));
  ctx.fillStyle = 'rgba(148,163,184,0.14)';
  ctx.fillRect(lw - 7, bodyTop + 6, 4, trackH);
  ctx.fillStyle = 'rgba(56,189,248,0.55)';
  ctx.fillRect(lw - 7, thumbY, 4, thumbH);

  ctx.restore();
}

export const ScrollCaptureOverlay: React.FC<ScrollCaptureOverlayProps> = ({
  rect,
  sourceCanvas,
  isDesktopOverlay = false,
  displayMeta,
  onCopyAndClose,
  onSaveImage,
  onPinImage,
  onCancel,
  onNotify,
}) => {
  const isDesktop = isTauriDesktopRuntime();
  const [viewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  // 默认开启自动滚动（桌面端与 Web 端均即开即滚，同时支持随时切手动滚轮与滚动速率）
  const [isAutoScrolling, setIsAutoScrolling] = useState<boolean>(true);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [scrollSpeed, setScrollSpeed] = useState<'normal' | 'fast'>('normal');
  const [stats, setStats] = useState<{
    frameCount: number;
    width: number;
    height: number;
    reachedEnd: boolean;
    canUndo: boolean;
    stickyMasked: boolean;
  }>({
    frameCount: 0,
    width: rect.width,
    height: rect.height,
    reachedEnd: false,
    canUndo: false,
    stickyMasked: false,
  });

  const stitcherRef = useRef<ScrollStitcher | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveViewportCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewScrollBoxRef = useRef<HTMLDivElement | null>(null);
  const simScrollRef = useRef<number>(0);
  const simFrameRef = useRef<HTMLCanvasElement | null>(null);
  const idleDuplicateCountRef = useRef<number>(0);

  // 右侧预览面板避让：默认紧贴选区右侧，若右侧空间不足则自动放到左侧
  const panelLayout = useMemo(() => {
    const placeOnRight =
      rect.x + rect.width + 16 + PREVIEW_PANEL_WIDTH + 12 <= viewport.width;
    const left = placeOnRight
      ? rect.x + rect.width + 16
      : Math.max(12, rect.x - PREVIEW_PANEL_WIDTH - 16);
    const height = Math.min(DESKTOP_PANEL_HEIGHT, Math.max(280, viewport.height - 36));
    const top = Math.max(16, Math.min(rect.y, viewport.height - height - 16));
    return { left, top, width: PREVIEW_PANEL_WIDTH, height };
  }, [rect.x, rect.y, rect.width, viewport.width, viewport.height]);

  // 桌面端高分屏物理像素矩形（用于原生穿透边框、BitBlt 实时截帧与滚轮坐标投递）
  const physicalCaptureRect = useMemo(() => {
    if (!isDesktop || !isDesktopOverlay) return rect;
    const meta = displayMeta ?? {
      originX: 0,
      originY: 0,
      scaleFactor: window.devicePixelRatio || 1,
    };
    return logicalToPhysicalRect(rect, meta.originX, meta.originY, meta.scaleFactor);
  }, [isDesktop, isDesktopOverlay, rect, displayMeta]);

  const physicalPanelRect = useMemo((): CaptureRect => {
    const logicalPanel: CaptureRect = {
      x: panelLayout.left,
      y: panelLayout.top,
      width: panelLayout.width,
      height: panelLayout.height,
    };
    if (!isDesktop || !isDesktopOverlay) return logicalPanel;
    const meta = displayMeta ?? {
      originX: 0,
      originY: 0,
      scaleFactor: window.devicePixelRatio || 1,
    };
    return logicalToPhysicalRect(
      logicalPanel,
      meta.originX,
      meta.originY,
      meta.scaleFactor
    );
  }, [isDesktop, isDesktopOverlay, panelLayout, displayMeta]);

  // 桌面覆盖层启动长截图时：立即将全屏置顶覆盖层收缩为右侧 280px 预览面板，彻底解放选区底层真实窗口以响应滚轮与实时抓帧
  useEffect(() => {
    if (!isDesktop || !isDesktopOverlay) return;
    void captureBridge.setOverlayScrollCaptureMode({
      active: true,
      panelRect: physicalPanelRect,
      captureRect: physicalCaptureRect,
    });
    return () => {
      void captureBridge.setOverlayScrollCaptureMode({ active: false });
    };
  }, [isDesktop, isDesktopOverlay, physicalPanelRect, physicalCaptureRect]);

  const paintLiveViewport = useCallback(() => {
    const src = simFrameRef.current;
    const live = liveViewportCanvasRef.current;
    if (!src || !live) return;
    if (live.width !== src.width || live.height !== src.height) {
      live.width = src.width;
      live.height = src.height;
    }
    const ctx = live.getContext('2d');
    ctx?.drawImage(src, 0, 0);
  }, []);

  // 将已拼接好的长图缩略绘制到右侧实时预览画布（避免每帧 toDataURL 的编码开销）
  const paintLivePreview = useCallback(() => {
    const stitcher = stitcherRef.current;
    const preview = previewCanvasRef.current;
    if (!stitcher || !preview) return;
    const src = stitcher.getCanvas();
    if (src.width <= 1 || src.height <= 1) return;

    const maxPreviewW = PREVIEW_PANEL_WIDTH - 24;
    const scale = maxPreviewW / src.width;
    const targetW = Math.max(1, Math.round(src.width * scale));
    const targetH = Math.max(1, Math.round(src.height * scale));
    if (preview.width !== targetW || preview.height !== targetH) {
      preview.width = targetW;
      preview.height = targetH;
    }
    const pCtx = preview.getContext('2d');
    if (!pCtx) return;
    pCtx.drawImage(src, 0, 0, targetW, targetH);

    const box = previewScrollBoxRef.current;
    if (box) {
      box.scrollTop = box.scrollHeight;
    }
  }, []);

  const applyWebSimScrollOffset = useCallback(
    (nextOffset: number) => {
      const stitcher = stitcherRef.current;
      const fc = simFrameRef.current;
      if (!stitcher || !fc) return;
      const dpr = window.devicePixelRatio || 1;
      const effectiveBodyH =
        rect.height >= 160
          ? Math.max(60, rect.height - SIM_STICKY_HEADER_H - SIM_STICKY_FOOTER_H)
          : rect.height;
      const maxSimScroll = Math.max(96, SIM_TOTAL_DOC_HEIGHT - effectiveBodyH);
      const clamped = Math.max(0, Math.min(maxSimScroll, Math.round(nextOffset)));
      if (clamped <= simScrollRef.current) {
        if (clamped >= maxSimScroll) {
          setIsAutoScrolling(false);
          setStats((prev) => ({ ...prev, reachedEnd: true }));
        }
        return;
      }
      simScrollRef.current = clamped;
      renderSimulatedScrollViewport(fc, clamped, dpr);
      paintLiveViewport();
      const res = stitcher.appendFrame(fc);
      const st = stitcher.getStats();
      const reachedEnd = res.reachedLimit || clamped >= maxSimScroll;
      if (reachedEnd) {
        setIsAutoScrolling(false);
      }
      setStats({
        frameCount: res.frameCount,
        width: rect.width,
        height: Math.round(res.totalHeight / dpr),
        reachedEnd,
        canUndo: st.canUndo,
        stickyMasked: st.stickyHeaderPx > 0 || st.stickyFooterPx > 0,
      });
      paintLivePreview();
    },
    [rect.width, rect.height, paintLiveViewport, paintLivePreview]
  );

  // 初始化拼接器与首帧
  useEffect(() => {
    const dpr = isDesktop
      ? displayMeta?.scaleFactor || window.devicePixelRatio || 1
      : window.devicePixelRatio || 1;
    const stitcher = new ScrollStitcher(16000, 0);
    stitcherRef.current = stitcher;
    idleDuplicateCountRef.current = 0;

    const frameCanvas = document.createElement('canvas');
    frameCanvas.width = Math.max(
      8,
      isDesktop ? physicalCaptureRect.width : Math.round(rect.width * dpr)
    );
    frameCanvas.height = Math.max(
      8,
      isDesktop ? physicalCaptureRect.height : Math.round(rect.height * dpr)
    );
    simFrameRef.current = frameCanvas;
    simScrollRef.current = 0;

    if (!isDesktop) {
      renderSimulatedScrollViewport(frameCanvas, 0, dpr);
      paintLiveViewport();
      const res = stitcher.appendFrame(frameCanvas);
      setStats({
        frameCount: res.frameCount,
        width: rect.width,
        height: Math.round(res.totalHeight / dpr),
        reachedEnd: res.reachedLimit,
        canUndo: false,
        stickyMasked: false,
      });
      paintLivePreview();
    } else if (sourceCanvas) {
      const ctx = frameCanvas.getContext('2d', { willReadFrequently: true });
      const srcScaleX = sourceCanvas.width / Math.max(1, viewport.width);
      const srcScaleY = sourceCanvas.height / Math.max(1, viewport.height);
      ctx?.drawImage(
        sourceCanvas,
        Math.round(rect.x * srcScaleX),
        Math.round(rect.y * srcScaleY),
        Math.round(rect.width * srcScaleX),
        Math.round(rect.height * srcScaleY),
        0,
        0,
        frameCanvas.width,
        frameCanvas.height
      );
      const res = stitcher.appendFrame(frameCanvas);
      setStats({
        frameCount: res.frameCount,
        width: rect.width,
        height: Math.round(res.totalHeight / dpr),
        reachedEnd: res.reachedLimit,
        canUndo: false,
        stickyMasked: false,
      });
      paintLivePreview();
    }
  }, [
    rect,
    sourceCanvas,
    isDesktop,
    displayMeta?.scaleFactor,
    physicalCaptureRect.width,
    physicalCaptureRect.height,
    viewport.width,
    viewport.height,
    paintLiveViewport,
    paintLivePreview,
  ]);

  // Web 预览模式支持用户直接滑动鼠标滚轮手动滚动选区并实时拼接
  useEffect(() => {
    if (isDesktop || isPaused) return;
    const onWheel = (e: WheelEvent) => {
      if (previewScrollBoxRef.current?.contains(e.target as Node)) {
        return;
      }
      if (e.deltaY <= 0) return;
      e.preventDefault();
      const deltaStep = Math.max(28, Math.min(Math.round(rect.height * 0.45), Math.round(e.deltaY * 0.65)));
      applyWebSimScrollOffset(simScrollRef.current + deltaStep);
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, [isDesktop, isPaused, rect.height, applyWebSimScrollOffset]);

  // 定时采集并拼接新帧（桌面端同时支持自动滚轮投递与用户物理滚轮手动滚动实时捕获）
  useEffect(() => {
    if (isPaused) return;

    const dpr = isDesktop
      ? displayMeta?.scaleFactor || window.devicePixelRatio || 1
      : window.devicePixelRatio || 1;
    let cancelled = false;
    let timerId: number | null = null;

    const tick = async () => {
      if (cancelled || !stitcherRef.current || !simFrameRef.current) return;

      if (!isDesktop) {
        if (isAutoScrolling) {
          const ratio = scrollSpeed === 'fast' ? 0.36 : 0.24;
          const stepPx = Math.max(40, Math.min(130, Math.round(rect.height * ratio)));
          applyWebSimScrollOffset(simScrollRef.current + stepPx);
        }
      } else {
        try {
          if (isAutoScrolling) {
            const wheelDelta = scrollSpeed === 'fast' ? -360 : -240;
            await captureBridge.sendScrollWheelAt(
              Math.round(physicalCaptureRect.x + physicalCaptureRect.width / 2),
              Math.round(physicalCaptureRect.y + physicalCaptureRect.height / 2),
              wheelDelta
            );
            // 留出 65ms 让浏览器/编辑器平滑滚动动画稳定后再抓帧，避免运动模糊并确保充足重叠率
            await new Promise<void>((r) => window.setTimeout(r, 65));
          }
          if (cancelled) return;

          const frame = await captureBridge.captureRegionFrame(physicalCaptureRect);
          if (frame && !cancelled && stitcherRef.current) {
            const img = new Image();
            await new Promise<void>((resolve, reject) => {
              img.onload = () => resolve();
              img.onerror = () => reject(new Error('frame load error'));
              img.src = frame.dataUrl;
            });
            const fc = simFrameRef.current;
            if (fc) {
              if (
                img.naturalWidth > 0 &&
                img.naturalHeight > 0 &&
                (fc.width !== img.naturalWidth || fc.height !== img.naturalHeight)
              ) {
                fc.width = img.naturalWidth;
                fc.height = img.naturalHeight;
              }
              const fCtx = fc.getContext('2d', { willReadFrequently: true });
              fCtx?.drawImage(img, 0, 0, fc.width, fc.height);
              const res = stitcherRef.current.appendFrame(fc);
              const st = stitcherRef.current.getStats();

              if (res.appended || res.reachedLimit) {
                idleDuplicateCountRef.current = 0;
                if (res.reachedLimit) {
                  setIsAutoScrolling(false);
                }
                setStats({
                  frameCount: res.frameCount,
                  width: rect.width,
                  height: Math.round(res.totalHeight / dpr),
                  reachedEnd: res.reachedLimit,
                  canUndo: st.canUndo,
                  stickyMasked: st.stickyHeaderPx > 0 || st.stickyFooterPx > 0,
                });
                paintLivePreview();
              } else if (isAutoScrolling && res.isDuplicate) {
                idleDuplicateCountRef.current += 1;
                // 连续 8 次投递滚轮后画面仍完全静止，说明已滚到底部，自动停止滚动
                if (idleDuplicateCountRef.current >= 8 && res.frameCount >= 2) {
                  setIsAutoScrolling(false);
                  setStats((prev) => ({ ...prev, reachedEnd: true }));
                }
              }
            }
          }
        } catch {
          // 单帧捕获异常忽略，保持下一帧重试
        }
      }

      if (!cancelled) {
        const nextDelay = isDesktop
          ? isAutoScrolling
            ? scrollSpeed === 'fast'
              ? 155
              : 215
            : 170
          : scrollSpeed === 'fast'
            ? 230
            : 340;
        timerId = window.setTimeout(() => void tick(), nextDelay);
      }
    };

    timerId = window.setTimeout(() => void tick(), isDesktop ? 180 : 250);

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [
    isAutoScrolling,
    isPaused,
    scrollSpeed,
    isDesktop,
    rect.width,
    rect.height,
    displayMeta?.scaleFactor,
    physicalCaptureRect,
    applyWebSimScrollOffset,
    paintLivePreview,
  ]);

  const finishWithAction = useCallback(
    (action: 'copy' | 'save' | 'pin') => {
      const stitcher = stitcherRef.current;
      if (!stitcher) return;
      const dataUrl = stitcher.toDataUrl('png', 0.92);
      const s = stitcher.getStats();
      const dpr = isDesktop
        ? displayMeta?.scaleFactor || window.devicePixelRatio || 1
        : window.devicePixelRatio || 1;
      const logicalSize = {
        width: Math.max(1, Math.round(s.width / dpr)),
        height: Math.max(1, Math.round(s.height / dpr)),
      };
      if (action === 'copy') onCopyAndClose(dataUrl, logicalSize);
      else if (action === 'save') onSaveImage(dataUrl, logicalSize);
      else onPinImage(dataUrl, logicalSize);
    },
    [isDesktop, displayMeta?.scaleFactor, onCopyAndClose, onSaveImage, onPinImage]
  );

  const handleUndoLastFrame = useCallback(() => {
    const stitcher = stitcherRef.current;
    if (!stitcher) return;
    if (!stitcher.undoLastFrame()) return;
    const dpr = isDesktop
      ? displayMeta?.scaleFactor || window.devicePixelRatio || 1
      : window.devicePixelRatio || 1;
    const st = stitcher.getStats();
    setIsPaused(true);
    setStats((prev) => ({
      ...prev,
      frameCount: st.frameCount,
      height: Math.max(1, Math.round(st.height / dpr)),
      reachedEnd: false,
      canUndo: st.canUndo,
      stickyMasked: st.stickyHeaderPx > 0 || st.stickyFooterPx > 0,
    }));
    paintLivePreview();
    onNotify('已回退上一帧并暂停，可随时点击「继续」或手动滚轮微调');
  }, [isDesktop, displayMeta?.scaleFactor, paintLivePreview, onNotify]);

  // 键盘 Esc 退出，Enter 快速复制完成
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        finishWithAction('copy');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel, finishWithAction]);

  const renderPanelContent = () => (
    <>
      <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <ScrollText className="h-4 w-4 shrink-0 text-sky-400" />
          <div className="min-w-0">
            <div className="text-xs font-semibold">长截图实时拼接</div>
            <div className="font-mono text-[10px] tabular-nums text-slate-400">
              {stats.frameCount} 帧 · {stats.width} × {stats.height} px
            </div>
          </div>
        </div>
        <button
          type="button"
          aria-label="取消滚动截图"
          onClick={onCancel}
          className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-800 hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 状态副栏 */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-900/70 px-3 py-1.5 text-[11px] text-slate-300">
        <span className="min-w-0 flex-1 truncate">
          {stats.reachedEnd
            ? '已到达页面底部'
            : isPaused
              ? '已暂停采集'
              : isAutoScrolling
                ? '正在自动向下滚动拼接...'
                : '手动模式：在选区滑动滚轮拼接'}
        </span>
        {stats.stickyMasked && (
          <span className="shrink-0 text-[10px] text-sky-400">固定栏已去重</span>
        )}
      </div>

      {/* 长图增量预览滚动区 */}
      <div
        ref={previewScrollBoxRef}
        className="min-h-[140px] flex-1 overflow-y-auto bg-slate-900/80 p-2.5"
      >
        <canvas
          ref={previewCanvasRef}
          data-testid="scroll-capture-preview-canvas"
          className="mx-auto block w-full rounded border border-slate-700/70 bg-slate-950 shadow-sm"
        />
      </div>

      {/* 底部控制按钮 */}
      <div className="space-y-1.5 border-t border-slate-800 bg-slate-950/95 p-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              const nextPaused = !isPaused;
              setIsPaused(nextPaused);
              onNotify(nextPaused ? '已暂停滚动拼接' : '已继续滚动拼接');
            }}
            className="flex h-7 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 text-[11px] font-medium whitespace-nowrap shrink-0 text-slate-200 transition-colors hover:bg-slate-800"
          >
            {isPaused ? (
              <Play className="h-3 w-3 text-emerald-400" />
            ) : (
              <Pause className="h-3 w-3 text-amber-400" />
            )}
            <span>{isPaused ? '继续' : '暂停'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              idleDuplicateCountRef.current = 0;
              setStats((prev) => ({ ...prev, reachedEnd: false }));
              setIsAutoScrolling((prev) => !prev);
            }}
            className={`flex h-7 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border px-2 text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
              isAutoScrolling
                ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
            }`}
          >
            <Mouse className="h-3 w-3" />
            <span>{isAutoScrolling ? '自动滚动' : '手动滚轮'}</span>
          </button>

          <button
            type="button"
            aria-label="切换自动滚动速度"
            title="切换自动滚动速度（标准 / 快速）"
            onClick={() =>
              setScrollSpeed((prev) => (prev === 'normal' ? 'fast' : 'normal'))
            }
            className="flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 text-[11px] font-medium whitespace-nowrap shrink-0 text-slate-300 transition-colors hover:bg-slate-800"
          >
            <Gauge className="h-3 w-3 text-cyan-400" />
            <span>{scrollSpeed === 'fast' ? '快速' : '标准'}</span>
          </button>

          <button
            type="button"
            aria-label="撤销上一帧"
            title="回退最近拼接的一帧"
            disabled={!stats.canUndo}
            onClick={handleUndoLastFrame}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-slate-700 bg-slate-900 text-slate-300 transition-colors hover:bg-slate-800 disabled:cursor-default disabled:opacity-35"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="贴图长截图"
            onClick={() => finishWithAction('pin')}
            className="flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 text-[11px] font-medium whitespace-nowrap text-slate-200 hover:bg-slate-800"
          >
            <Pin className="h-3 w-3 text-sky-400" />
            <span>贴图</span>
          </button>
          <button
            type="button"
            aria-label="保存长截图"
            onClick={() => finishWithAction('save')}
            className="flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 text-[11px] font-medium whitespace-nowrap text-slate-200 hover:bg-slate-800"
          >
            <Download className="h-3 w-3" />
            <span>保存</span>
          </button>
          <button
            type="button"
            aria-label="完成并复制长截图"
            onClick={() => finishWithAction('copy')}
            className="flex h-7 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md bg-sky-600 px-2.5 text-[11px] font-medium whitespace-nowrap text-white transition-colors hover:bg-sky-500"
          >
            <Copy className="h-3 w-3" />
            <span>复制完成</span>
            <Check className="h-3 w-3" />
          </button>
        </div>
      </div>
    </>
  );

  // 桌面端独立覆盖层窗口已收缩为预览面板自身尺寸：选区外框由 Win32 原生穿透窗绘制，面板直接填满当前小窗
  if (isDesktop && isDesktopOverlay) {
    return (
      <aside
        data-testid="scroll-capture-preview-panel"
        className="flex h-screen w-screen select-none flex-col overflow-hidden rounded-xl border border-slate-700/90 bg-slate-950/95 text-slate-100 shadow-2xl"
      >
        {renderPanelContent()}
      </aside>
    );
  }

  return (
    <div
      data-testid="scroll-capture-overlay"
      className="pointer-events-none fixed inset-0 z-40"
    >
      {/* 选区外侧高亮边框（严格在截图区域外 2px，不污染拼接结果） */}
      <div
        style={{
          left: rect.x - 2,
          top: rect.y - 2,
          width: rect.width + 4,
          height: rect.height + 4,
        }}
        className="pointer-events-none fixed rounded-xs border-2 border-sky-400/90 shadow-[0_0_0_1px_rgba(2,132,199,0.45)]"
      >
        <div className="absolute -top-7 left-0 flex items-center gap-1.5 whitespace-nowrap rounded border border-slate-700/80 bg-slate-900/95 px-2 py-0.5 text-[11px] font-medium text-sky-300 shadow">
          <ScrollText className="h-3 w-3" />
          <span>
            {stats.reachedEnd
              ? '已到达底部'
              : isPaused
                ? '已暂停拼接'
                : isAutoScrolling
                  ? '正在自动滚动并实时拼接（也可滑动滚轮）'
                  : '请向下滑动鼠标滚轮，实时拼接长图'}
          </span>
        </div>
      </div>

      {/* Web 预览模式下，在选区内同步绘制实时滚动的文档画布，视觉所见即右侧所拼 */}
      {!isDesktop && (
        <div
          style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
          className="pointer-events-none fixed overflow-hidden bg-slate-950"
        >
          <canvas
            ref={liveViewportCanvasRef}
            data-testid="scroll-capture-live-viewport"
            className="block h-full w-full"
          />
        </div>
      )}

      {/* 右侧实时长图预览与操作面板 */}
      <aside
        data-testid="scroll-capture-preview-panel"
        style={{
          left: panelLayout.left,
          top: panelLayout.top,
          width: PREVIEW_PANEL_WIDTH,
          height: panelLayout.height,
        }}
        className="pointer-events-auto fixed z-50 flex flex-col overflow-hidden rounded-xl border border-slate-700/90 bg-slate-950/95 text-slate-100 shadow-2xl backdrop-blur-md"
      >
        {renderPanelContent()}
      </aside>
    </div>
  );
};
