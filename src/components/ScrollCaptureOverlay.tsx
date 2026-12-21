import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Pause,
  Pin,
  Play,
  ScrollText,
  X,
} from 'lucide-react';
import type { CaptureRect } from '../types/snaplite';
import { isTauriDesktopRuntime } from '../utils/captureBridge';
import { ScrollStitcher } from '../utils/scrollStitcher';

interface ScrollCaptureOverlayProps {
  rect: CaptureRect;
  sourceCanvas: HTMLCanvasElement | null;
  onCopyAndClose: (dataUrl: string, size: { width: number; height: number }) => void;
  onSaveImage: (dataUrl: string, size: { width: number; height: number }) => void;
  onPinImage: (dataUrl: string, size: { width: number; height: number }) => void;
  onCancel: () => void;
  onNotify: (msg: string) => void;
}

const PREVIEW_PANEL_WIDTH = 280;

/**
 * 在 Web 沙箱预览模式下渲染可滚动的技术文档切片，供用户真实体验右侧长图增量拼接流程
 */
function renderSimulatedScrollViewport(
  target: HTMLCanvasElement,
  sourceCanvas: HTMLCanvasElement | null,
  rect: CaptureRect,
  scrollOffsetPx: number,
  dpr: number
): void {
  const ctx = target.getContext('2d');
  if (!ctx) return;
  const w = target.width;
  const h = target.height;

  // 第一帧优先拷贝用户实际框选的原画面内容
  if (scrollOffsetPx === 0 && sourceCanvas) {
    ctx.drawImage(
      sourceCanvas,
      Math.round(rect.x * dpr),
      Math.round(rect.y * dpr),
      Math.round(rect.width * dpr),
      Math.round(rect.height * dpr),
      0,
      0,
      w,
      h
    );
    return;
  }

  // 生成一段高度 3x 以上的连续技术文档，滚动时每帧与上一帧保持真实重叠区域供 ScrollStitcher 自动对齐
  const docScale = dpr;
  const lw = Math.max(240, Math.round(w / docScale));
  const lh = Math.max(180, Math.round(h / docScale));

  ctx.save();
  ctx.scale(docScale, docScale);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, lw, lh);

  const rowH = 38;
  const firstRow = Math.floor(scrollOffsetPx / rowH);
  const visibleRows = Math.ceil(lh / rowH) + 2;

  const sampleParagraphs = [
    { kind: 'h', text: 'SnapLite 极速长截图拼接引擎' },
    { kind: 'p', text: '01. 行灰度特征指纹采样（忽略右侧滚动条）' },
    { kind: 'p', text: '02. 1px 稀疏粗筛 + 全精度精算快速锁定垂直位移' },
    { kind: 'code', text: 'const shift = findVerticalScrollShift(prev, next);' },
    { kind: 'p', text: '03. 自动跳过未滚动的静止重复帧，避免接缝重复' },
    { kind: 'card', text: '性能指标：单帧比对耗时 < 2.4ms · 内存增量可控' },
    { kind: 'h', text: '高精度保留格式 OCR 与原位翻译' },
    { kind: 'p', text: '04. 识别标题层级、Markdown 表格与围栏代码块' },
    { kind: 'code', text: 'POST /api/vision/ocr -> { markdown, plainText }' },
    { kind: 'p', text: '05. 译文自动采样局部底色并自适应字号覆盖原图' },
    { kind: 'card', text: '语感优化：拒绝生硬直译，保留函数名与专业术语' },
    { kind: 'h', text: '内容级智能边界吸附' },
    { kind: 'p', text: '06. 降采样梯度扫描实时锁定网页卡片与面板矩形' },
    { kind: 'p', text: '07. Tab 键可在卡片 / 父面板 / 顶层窗口间平滑切换' },
    { kind: 'code', text: 'const snap = findSnapTargetsAtPoint(x, y, wins, idx);' },
    { kind: 'p', text: '08. 预缓存像素内存快照消除 GPU getImageData 阻塞' },
    { kind: 'card', text: '已到达演示长文档底部 — 可点击完成并复制长图' },
  ];

  // 如果首帧也是从文档偏移绘制，则衔接更完美；否则按连续行渲染
  for (let i = 0; i < visibleRows; i += 1) {
    const idx = firstRow + i;
    if (idx < 0 || idx >= sampleParagraphs.length) continue;
    const item = sampleParagraphs[idx];
    const y = idx * rowH - scrollOffsetPx + 14;

    if (item.kind === 'h') {
      ctx.fillStyle = '#38bdf8';
      ctx.font = '700 15px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(item.text, 18, y + 18);
      ctx.fillStyle = 'rgba(56,189,248,0.28)';
      ctx.fillRect(18, y + 26, Math.min(lw - 36, 260), 1);
    } else if (item.kind === 'code') {
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(16, y + 2, Math.max(100, lw - 32), 28);
      ctx.fillStyle = '#34d399';
      ctx.font = '12px "JetBrains Mono", Consolas, monospace';
      ctx.fillText(item.text, 24, y + 20);
    } else if (item.kind === 'card') {
      ctx.fillStyle = 'rgba(14,165,233,0.12)';
      ctx.fillRect(16, y + 2, Math.max(100, lw - 32), 30);
      ctx.strokeStyle = 'rgba(56,189,248,0.38)';
      ctx.strokeRect(16, y + 2, Math.max(100, lw - 32), 30);
      ctx.fillStyle = '#e0f2fe';
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(item.text, 26, y + 21);
    } else {
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(item.text, 18, y + 20);
    }
  }
  ctx.restore();
}

export const ScrollCaptureOverlay: React.FC<ScrollCaptureOverlayProps> = ({
  rect,
  sourceCanvas,
  onCopyAndClose,
  onSaveImage,
  onPinImage,
  onCancel,
  onNotify,
}) => {
  const isDesktop = isTauriDesktopRuntime();
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const [isAutoScrolling, setIsAutoScrolling] = useState<boolean>(!isDesktop);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [stats, setStats] = useState<{
    frameCount: number;
    width: number;
    height: number;
    reachedEnd: boolean;
  }>({
    frameCount: 0,
    width: rect.width,
    height: rect.height,
    reachedEnd: false,
  });

  const stitcherRef = useRef<ScrollStitcher | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewScrollBoxRef = useRef<HTMLDivElement | null>(null);
  const simScrollRef = useRef<number>(0);
  const simFrameRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 将已拼接好的长图缩略绘制到右侧实时预览画布（避免每帧 toDataURL 的编码开销！）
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

    // 自动滚动预览容器到底部，直观呈现新接上的内容
    const box = previewScrollBoxRef.current;
    if (box) {
      box.scrollTop = box.scrollHeight;
    }
  }, []);

  // 初始化拼接器与首帧
  useEffect(() => {
    const dpr = window.devicePixelRatio || 1;
    const stitcher = new ScrollStitcher(14000, 0);
    stitcherRef.current = stitcher;

    const frameCanvas = document.createElement('canvas');
    frameCanvas.width = Math.max(8, Math.round(rect.width * dpr));
    frameCanvas.height = Math.max(8, Math.round(rect.height * dpr));
    simFrameRef.current = frameCanvas;
    simScrollRef.current = 0;

    if (sourceCanvas) {
      const ctx = frameCanvas.getContext('2d', { willReadFrequently: true });
      ctx?.drawImage(
        sourceCanvas,
        Math.round(rect.x * dpr),
        Math.round(rect.y * dpr),
        Math.round(rect.width * dpr),
        Math.round(rect.height * dpr),
        0,
        0,
        frameCanvas.width,
        frameCanvas.height
      );
      if (!isDesktop) {
        // Web 预览从文档起点绘制首帧，确保后续自动滚动帧 100% 连续无缝
        renderSimulatedScrollViewport(frameCanvas, null, rect, 0, dpr);
      }
      const res = stitcher.appendFrame(frameCanvas);
      setStats({
        frameCount: res.frameCount,
        width: rect.width,
        height: Math.round(res.totalHeight / dpr),
        reachedEnd: res.reachedLimit,
      });
      paintLivePreview();
    }
  }, [rect, sourceCanvas, isDesktop, paintLivePreview]);

  // 定时采集并拼接新帧
  useEffect(() => {
    if (isPaused) return;

    const dpr = window.devicePixelRatio || 1;
    let cancelled = false;
    let timerId: number | null = null;

    const tick = async () => {
      if (cancelled || !stitcherRef.current || !simFrameRef.current) return;

      if (!isDesktop) {
        if (isAutoScrolling) {
          const maxSimScroll = Math.max(0, 680 - rect.height);
          const stepPx = Math.max(48, Math.round(rect.height * 0.28));
          const nextOffset = Math.min(maxSimScroll, simScrollRef.current + stepPx);
          if (nextOffset <= simScrollRef.current) {
            setIsAutoScrolling(false);
            setStats((prev) => ({ ...prev, reachedEnd: true }));
            return;
          }
          simScrollRef.current = nextOffset;
          renderSimulatedScrollViewport(simFrameRef.current, null, rect, nextOffset, dpr);
          const res = stitcherRef.current.appendFrame(simFrameRef.current);
          setStats({
            frameCount: res.frameCount,
            width: rect.width,
            height: Math.round(res.totalHeight / dpr),
            reachedEnd: res.reachedLimit || nextOffset >= maxSimScroll,
          });
          paintLivePreview();
        }
      } else {
        // 桌面端：实时通过原生 capture_screen 抓取选区新帧进行增量拼接
        try {
          const { captureBridge } = await import('../utils/captureBridge');
          if (isAutoScrolling) {
            await captureBridge.sendScrollWheelAt(
              Math.round(rect.x + rect.width / 2),
              Math.round(rect.y + rect.height / 2),
              -360
            );
          }
          const frame = await captureBridge.captureRegionFrame(rect);
          if (frame && !cancelled && stitcherRef.current) {
            const img = new Image();
            await new Promise<void>((resolve, reject) => {
              img.onload = () => resolve();
              img.onerror = () => reject(new Error('frame load error'));
              img.src = frame.dataUrl;
            });
            const fc = simFrameRef.current;
            if (fc) {
              fc.width = img.naturalWidth || fc.width;
              fc.height = img.naturalHeight || fc.height;
              const fCtx = fc.getContext('2d', { willReadFrequently: true });
              fCtx?.drawImage(img, 0, 0);
              const res = stitcherRef.current.appendFrame(fc);
              if (res.appended || res.reachedLimit) {
                setStats({
                  frameCount: res.frameCount,
                  width: rect.width,
                  height: Math.round(res.totalHeight / dpr),
                  reachedEnd: res.reachedLimit,
                });
                paintLivePreview();
              }
            }
          }
        } catch {
          // 单帧捕获异常忽略，保持下一帧重试
        }
      }

      if (!cancelled) {
        timerId = window.setTimeout(() => void tick(), isDesktop ? 320 : 420);
      }
    };

    timerId = window.setTimeout(() => void tick(), isDesktop ? 260 : 320);

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [isAutoScrolling, isPaused, isDesktop, rect, paintLivePreview]);

  // 键盘 Esc 退出
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  const finishWithAction = (action: 'copy' | 'save' | 'pin') => {
    const stitcher = stitcherRef.current;
    if (!stitcher) return;
    const dataUrl = stitcher.toDataUrl('png', 0.92);
    const s = stitcher.getStats();
    const dpr = window.devicePixelRatio || 1;
    const logicalSize = {
      width: Math.max(1, Math.round(s.width / dpr)),
      height: Math.max(1, Math.round(s.height / dpr)),
    };
    if (action === 'copy') onCopyAndClose(dataUrl, logicalSize);
    else if (action === 'save') onSaveImage(dataUrl, logicalSize);
    else onPinImage(dataUrl, logicalSize);
  };

  // 右侧预览面板避让：默认紧贴选区右侧，若右侧空间不足则自动放到左侧
  const placeOnRight = rect.x + rect.width + 16 + PREVIEW_PANEL_WIDTH + 12 <= viewport.width;
  const panelLeft = placeOnRight
    ? rect.x + rect.width + 16
    : Math.max(12, rect.x - PREVIEW_PANEL_WIDTH - 16);
  const panelTop = Math.max(16, Math.min(rect.y, viewport.height - 460));
  const panelMaxH = Math.max(240, viewport.height - panelTop - 20);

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
                  ? '正在滚动并实时拼接...'
                  : '请向下滚动滚轮，自动拼接长图'}
          </span>
        </div>
      </div>

      {/* Web 预览模式下，在选区内同步展示实时滚动的演示文档画面，让右侧预览一目了然 */}
      {!isDesktop && (
        <div
          style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
          className="pointer-events-none fixed overflow-hidden bg-slate-900"
        >
          <div className="flex h-full w-full items-center justify-center p-4 text-center text-xs text-slate-300">
            {rect.width >= 220 && rect.height >= 120 ? (
              <div className="space-y-2">
                <div className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/15 px-3 py-1 text-sky-300">
                  <ScrollText className="h-3.5 w-3.5" />
                  <span>滚动长截图实时采集中（演示源）</span>
                </div>
                <p className="text-[11px] text-slate-400">
                  右侧面板正在实时显示拼接后的长图预览 · 桌面端会真实捕获并拼接选区滚动画面
                </p>
              </div>
            ) : (
              <ScrollText className="h-5 w-5 text-sky-400/80" />
            )}
          </div>
        </div>
      )}

      {/* 右侧实时长图预览与操作面板 */}
      <aside
        data-testid="scroll-capture-preview-panel"
        style={{
          left: panelLeft,
          top: panelTop,
          width: PREVIEW_PANEL_WIDTH,
          maxHeight: panelMaxH,
        }}
        className="pointer-events-auto fixed z-50 flex flex-col overflow-hidden rounded-xl border border-slate-700/90 bg-slate-950/95 text-slate-100 shadow-2xl backdrop-blur-md"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <ScrollText className="h-4 w-4 shrink-0 text-sky-400" />
            <div className="min-w-0">
              <div className="text-xs font-semibold">长截图实时预览</div>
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

        {/* 长图增量预览滚动区 */}
        <div
          ref={previewScrollBoxRef}
          className="min-h-[140px] flex-1 overflow-y-auto bg-slate-900/80 p-3"
        >
          <canvas
            ref={previewCanvasRef}
            data-testid="scroll-capture-preview-canvas"
            className="mx-auto block w-full rounded border border-slate-700/70 bg-slate-950 shadow-sm"
          />
        </div>

        {/* 底部控制按钮 */}
        <div className="space-y-2 border-t border-slate-800 bg-slate-950/90 p-2.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setIsPaused((prev) => !prev);
                onNotify(isPaused ? '已继续滚动拼接' : '已暂停滚动拼接');
              }}
              className="flex h-7 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 text-[11px] font-medium text-slate-200 transition-colors hover:bg-slate-800"
            >
              {isPaused ? <Play className="h-3 w-3 text-emerald-400" /> : <Pause className="h-3 w-3 text-amber-400" />}
              <span>{isPaused ? '继续' : '暂停'}</span>
            </button>
            <button
              type="button"
              onClick={() => setIsAutoScrolling((prev) => !prev)}
              className={`flex h-7 flex-1 cursor-pointer items-center justify-center rounded-md border px-2 text-[11px] font-medium transition-colors ${
                isAutoScrolling
                  ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
              }`}
            >
              {isAutoScrolling ? '自动滚动中' : '自动滚动'}
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-label="贴图长截图"
              onClick={() => finishWithAction('pin')}
              className="flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
            >
              <Pin className="h-3 w-3 text-sky-400" />
              <span>贴图</span>
            </button>
            <button
              type="button"
              aria-label="保存长截图"
              onClick={() => finishWithAction('save')}
              className="flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
            >
              <Download className="h-3 w-3" />
              <span>保存</span>
            </button>
            <button
              type="button"
              aria-label="完成并复制长截图"
              onClick={() => finishWithAction('copy')}
              className="flex h-7 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md bg-sky-600 px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-sky-500"
            >
              <Copy className="h-3 w-3" />
              <span>复制完成</span>
              <Check className="h-3 w-3" />
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
};
