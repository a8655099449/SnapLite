import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Circle,
  Copy,
  Download,
  Film,
  Grid,
  Hash,
  Highlighter,
  Languages,
  Loader2,
  Pencil,
  Pin,
  Redo2,
  ScanText,
  ScrollText,
  Square,
  Type,
  Undo2,
  Video,
  X,
} from 'lucide-react';
import { ANNOTATION_COLORS, STROKE_WIDTH_OPTIONS } from '../constants/defaults';
import type {
  AnnotationItem,
  AnnotationTool,
  AppSettings,
  CaptureRect,
  RecordingFormat,
  WindowRectInfo,
} from '../types/snaplite';
import {
  composeAnnotatedSelection,
  findTextAnnotationAtPoint,
  getTextAnnotationBounds,
  getTextAnnotationFontSize,
  renderAnnotationsToContext,
} from '../utils/annotationRenderer';
import { formatColorValue, rgbToHex, type ColorDisplayMode, type RGBColor } from '../utils/color';
import {
  buildContentRegionIndex,
  findSnapTargetsAtPoint,
} from '../utils/contentRegionDetector';
import { getAnnotationToolCursor } from '../utils/cursors';
import {
  clampRectToViewport,
  computeFloatingToolbarPosition,
  normalizeRect,
  nudgeRect,
  resizeRectByHandle,
  type ResizeHandle,
} from '../utils/geometry';
import type { SupportedLocalLang } from '../utils/localTranslator';
import {
  getOrCreatePixelSnapshot,
  samplePixelFromSnapshot,
} from '../utils/pixelBuffer';
import {
  renderTranslatedBlocksToContext,
  type TranslationBlock,
} from '../utils/translationRenderer';
import {
  requestImageOcr,
  requestImageTranslate,
  type OcrResult,
} from '../utils/visionClient';
import { PixelMagnifier } from './PixelMagnifier';
import {
  VisionCompanionPanel,
  type VisionCompanionTab,
} from './VisionCompanionPanel';

interface CaptureOverlayProps {
  sourceCanvas: HTMLCanvasElement | null;
  rawScreenImage?: HTMLImageElement | null;
  capturableWindows: WindowRectInfo[];
  settings: AppSettings;
  initialIntent?: 'capture' | 'record';
  isCustomScreenFrame?: boolean;
  onCancel: () => void;
  onCopyAndClose: (dataUrl: string, rect: CaptureRect) => void;
  onSaveImage: (dataUrl: string, rect: CaptureRect) => void;
  onPinSelection: (dataUrl: string, rect: CaptureRect) => void;
  onStartRegionRecording: (mode: RecordingFormat, rect: CaptureRect) => void;
  onStartScrollCapture: (rect: CaptureRect) => void;
  onNotify: (message: string) => void;
}

const HANDLE_LIST: Array<{ id: ResizeHandle; cursor: string; className: string }> = [
  { id: 'nw', cursor: 'cursor-nwse-resize', className: '-left-1.5 -top-1.5' },
  { id: 'n', cursor: 'cursor-ns-resize', className: 'left-1/2 -top-1.5 -translate-x-1/2' },
  { id: 'ne', cursor: 'cursor-nesw-resize', className: '-right-1.5 -top-1.5' },
  { id: 'e', cursor: 'cursor-ew-resize', className: '-right-1.5 top-1/2 -translate-y-1/2' },
  { id: 'se', cursor: 'cursor-nwse-resize', className: '-bottom-1.5 -right-1.5' },
  { id: 's', cursor: 'cursor-ns-resize', className: '-bottom-1.5 left-1/2 -translate-x-1/2' },
  { id: 'sw', cursor: 'cursor-nesw-resize', className: '-bottom-1.5 -left-1.5' },
  { id: 'w', cursor: 'cursor-ew-resize', className: '-left-1.5 top-1/2 -translate-y-1/2' },
];

type InteractionState =
  | { kind: 'idle' }
  | { kind: 'creating'; startX: number; startY: number; snapTarget: CaptureRect | null }
  | { kind: 'moving'; startX: number; startY: number; initialRect: CaptureRect }
  | {
      kind: 'resizing';
      handle: ResizeHandle;
      startX: number;
      startY: number;
      initialRect: CaptureRect;
    }
  | {
      kind: 'moving-annotation';
      id: string;
      startX: number;
      startY: number;
      origStart: { x: number; y: number };
      moved: boolean;
      baseSnapshot: AnnotationItem[];
    }
  | { kind: 'annotating'; draft: AnnotationItem };

export const CaptureOverlay: React.FC<CaptureOverlayProps> = ({
  sourceCanvas,
  rawScreenImage = null,
  capturableWindows,
  settings,
  initialIntent = 'capture',
  isCustomScreenFrame = false,
  onCancel,
  onCopyAndClose,
  onSaveImage,
  onPinSelection,
  onStartRegionRecording,
  onStartScrollCapture,
  onNotify,
}) => {
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const [cursor, setCursor] = useState(() => ({
    x: Math.round(window.innerWidth * 0.36),
    y: Math.round(window.innerHeight * 0.34),
  }));
  const [selection, setSelection] = useState<CaptureRect | null>(null);
  const [interaction, setInteraction] = useState<InteractionState>({ kind: 'idle' });
  const [colorMode, setColorMode] = useState<ColorDisplayMode>('HEX');
  const [pixelColor, setPixelColor] = useState<RGBColor>({ r: 15, g: 23, b: 42 });

  // 标注工具与撤销/重做栈
  const [activeTool, setActiveTool] = useState<AnnotationTool>('select');
  const [strokeColor, setStrokeColor] = useState(settings.defaultStrokeColor);
  const [strokeWidth, setStrokeWidth] = useState<number>(settings.defaultStrokeWidth);
  const [annotations, setAnnotations] = useState<AnnotationItem[]>([]);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [redoStack, setRedoStack] = useState<AnnotationItem[][]>([]);
  const [historyStack, setHistoryStack] = useState<AnnotationItem[][]>([]);
  const [textDraft, setTextDraft] = useState<{
    x: number;
    y: number;
    value: string;
    editingId: string | null;
  } | null>(null);

  // 内容级吸附层级切换（Tab 在卡片 -> 顶层窗口之间平滑切换）
  const [snapLevelIndex, setSnapLevelIndex] = useState<number>(0);

  // 高精度 OCR、图上交互文字框与双语对照伴侣面板状态
  const [ocrLoading, setOcrLoading] = useState<boolean>(false);
  const [ocrResult, setOcrResult] = useState<OcrResult | null>(null);
  const [hoveredOcrLineIndex, setHoveredOcrLineIndex] = useState<number | null>(null);
  const [translateLoading, setTranslateLoading] = useState<boolean>(false);
  const [translationBlocks, setTranslationBlocks] = useState<TranslationBlock[] | null>(null);
  const [showTranslation, setShowTranslation] = useState<boolean>(true);
  const [targetLang, setTargetLang] = useState<SupportedLocalLang>('auto');
  const [translationEngineNote, setTranslationEngineNote] = useState<string | null>(null);
  const [visionError, setVisionError] = useState<string | null>(null);
  const [visionPanelOpen, setVisionPanelOpen] = useState<boolean>(false);
  const [visionTab, setVisionTab] = useState<VisionCompanionTab>('ocr');

  const annotationCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const cursorRafRef = useRef<number | null>(null);
  const pendingCursorRef = useRef<{ x: number; y: number } | null>(null);
  const visionAbortRef = useRef<AbortController | null>(null);
  const interactionRef = useRef<InteractionState>({ kind: 'idle' });
  const selectionRef = useRef<CaptureRect | null>(null);
  interactionRef.current = interaction;
  selectionRef.current = selection;

  // 一次性缓存屏幕帧像素快照（消除 hover 取色和马赛克绘制的 GPU getImageData 同步阻塞）
  const pixelSnapshot = useMemo(
    () => getOrCreatePixelSnapshot(sourceCanvas),
    [sourceCanvas]
  );

  // 一次性构建降采样内容边界索引（用于丝滑吸附网页/软件内部卡片与面板）
  const contentRegionIndex = useMemo(
    () =>
      buildContentRegionIndex(
        pixelSnapshot,
        viewport.width,
        viewport.height,
        capturableWindows
      ),
    [pixelSnapshot, viewport.width, viewport.height, capturableWindows]
  );

  useEffect(() => {
    return () => {
      if (cursorRafRef.current !== null) {
        window.cancelAnimationFrame(cursorRafRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onResize = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 零阻塞 O(1) 读取缓存像素缓冲中的色值，彻底消除鼠标移动时的 GPU 回读卡顿
  const sampleColorAt = useCallback(
    (cx: number, cy: number) => {
      if (!pixelSnapshot) return;
      const dpr = window.devicePixelRatio || 1;
      const next = samplePixelFromSnapshot(pixelSnapshot, cx * dpr, cy * dpr);
      setPixelColor((prev) =>
        prev.r === next.r && prev.g === next.g && prev.b === next.b ? prev : next
      );
    },
    [pixelSnapshot]
  );

  const magnifierVisible =
    settings.showMagnifier &&
    (interaction.kind === 'idle' ||
      interaction.kind === 'creating' ||
      interaction.kind === 'resizing') &&
    (!selection || interaction.kind !== 'idle');

  // 仅在放大镜显示时实时读取光标处像素色值
  useEffect(() => {
    if (!magnifierVisible) return;
    sampleColorAt(cursor.x, cursor.y);
  }, [cursor.x, cursor.y, magnifierVisible, sampleColorAt]);

  // 智能内容级 + 窗口级吸附探测（优先锁定卡片/模块/面板，Tab 可切换层级）
  const snapTargets = useMemo(() => {
    if (selection || interaction.kind !== 'idle' || !settings.autoSnapWindow) {
      return [];
    }
    return findSnapTargetsAtPoint(
      cursor.x,
      cursor.y,
      capturableWindows,
      contentRegionIndex,
      true
    );
  }, [selection, interaction.kind, settings.autoSnapWindow, cursor.x, cursor.y, capturableWindows, contentRegionIndex]);

  const snappedTarget =
    snapTargets.length > 0
      ? snapTargets[Math.min(snapLevelIndex, snapTargets.length - 1)]
      : null;

  const highlightedRect: CaptureRect | null = selection ?? snappedTarget?.rect ?? null;

  // 绘制选区内实时原位译文层 + 矢量标注（尺寸未变时跳过 canvas.width 重置）
  useEffect(() => {
    const canvas = annotationCanvasRef.current;
    if (!canvas || !selection) return;
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.round(selection.width * dpr));
    const targetH = Math.max(1, Math.round(selection.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.scale(dpr, dpr);

    if (showTranslation && translationBlocks && translationBlocks.length > 0) {
      renderTranslatedBlocksToContext(ctx, translationBlocks, selection, pixelSnapshot, dpr);
    }

    const visibleSaved = textDraft?.editingId
      ? annotations.filter((item) => item.id !== textDraft.editingId)
      : annotations;
    const itemsToDraw =
      interaction.kind === 'annotating' ? [...visibleSaved, interaction.draft] : visibleSaved;
    renderAnnotationsToContext(ctx, itemsToDraw, sourceCanvas, selection, dpr, pixelSnapshot);
    ctx.restore();
  }, [
    selection,
    annotations,
    interaction,
    sourceCanvas,
    pixelSnapshot,
    textDraft?.editingId,
    showTranslation,
    translationBlocks,
  ]);

  const pushAnnotation = useCallback(
    (item: AnnotationItem) => {
      setHistoryStack((prev) => [...prev, annotations]);
      setRedoStack([]);
      setAnnotations((prev) => [...prev, item]);
    },
    [annotations]
  );

  const handleUndo = useCallback(() => {
    if (historyStack.length === 0) return;
    const previous = historyStack[historyStack.length - 1];
    setRedoStack((prev) => [...prev, annotations]);
    setHistoryStack((prev) => prev.slice(0, -1));
    setAnnotations(previous);
    setSelectedAnnotationId(null);
  }, [historyStack, annotations]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setHistoryStack((prev) => [...prev, annotations]);
    setRedoStack((prev) => prev.slice(0, -1));
    setAnnotations(next);
    setSelectedAnnotationId(null);
  }, [redoStack, annotations]);

  const openTextEditorForItem = useCallback((item: AnnotationItem) => {
    setSelectedAnnotationId(item.id);
    setStrokeColor(item.color);
    setStrokeWidth(item.strokeWidth);
    setTextDraft({
      x: item.start.x,
      y: item.start.y,
      value: item.text ?? '',
      editingId: item.id,
    });
    window.setTimeout(() => {
      textInputRef.current?.focus();
      textInputRef.current?.select();
    }, 10);
  }, []);

  const resolveAnnotationsWithPendingDraft = useCallback((): AnnotationItem[] => {
    if (!textDraft) return annotations;
    const trimmed = textDraft.value.trim();
    if (textDraft.editingId) {
      if (!trimmed) {
        return annotations.filter((a) => a.id !== textDraft.editingId);
      }
      return annotations.map((a) =>
        a.id === textDraft.editingId
          ? {
              ...a,
              text: trimmed,
              color: strokeColor,
              strokeWidth,
              start: { x: textDraft.x, y: textDraft.y },
              end: { x: textDraft.x, y: textDraft.y },
            }
          : a
      );
    }
    if (!trimmed) return annotations;
    return [
      ...annotations,
      {
        id: `ann_${Date.now()}`,
        tool: 'text',
        color: strokeColor,
        strokeWidth,
        start: { x: textDraft.x, y: textDraft.y },
        end: { x: textDraft.x, y: textDraft.y },
        text: trimmed,
      },
    ];
  }, [textDraft, annotations, strokeColor, strokeWidth]);

  const commitTextDraft = useCallback(() => {
    if (!textDraft) return;
    const trimmed = textDraft.value.trim();
    if (textDraft.editingId) {
      const targetId = textDraft.editingId;
      const existing = annotations.find((a) => a.id === targetId);
      if (!trimmed) {
        setHistoryStack((prev) => [...prev, annotations]);
        setRedoStack([]);
        setAnnotations((prev) => prev.filter((a) => a.id !== targetId));
        setSelectedAnnotationId(null);
      } else if (
        existing &&
        (existing.text !== trimmed ||
          existing.color !== strokeColor ||
          existing.strokeWidth !== strokeWidth)
      ) {
        setHistoryStack((prev) => [...prev, annotations]);
        setRedoStack([]);
        setAnnotations((prev) =>
          prev.map((a) =>
            a.id === targetId
              ? {
                  ...a,
                  text: trimmed,
                  color: strokeColor,
                  strokeWidth,
                }
              : a
          )
        );
        setSelectedAnnotationId(targetId);
      }
    } else if (trimmed) {
      const newId = `ann_${Date.now()}`;
      pushAnnotation({
        id: newId,
        tool: 'text',
        color: strokeColor,
        strokeWidth,
        start: { x: textDraft.x, y: textDraft.y },
        end: { x: textDraft.x, y: textDraft.y },
        text: trimmed,
      });
      setSelectedAnnotationId(newId);
    }
    setTextDraft(null);
  }, [textDraft, annotations, strokeColor, strokeWidth, pushAnnotation]);

  const deleteSelectedAnnotation = useCallback(() => {
    if (!selectedAnnotationId) return;
    if (!annotations.some((a) => a.id === selectedAnnotationId)) return;
    setHistoryStack((prev) => [...prev, annotations]);
    setRedoStack([]);
    setAnnotations((prev) => prev.filter((a) => a.id !== selectedAnnotationId));
    setSelectedAnnotationId(null);
  }, [selectedAnnotationId, annotations]);

  // 以设备原始物理像素无损裁剪选区（优先直接裁剪 BitBlt 原生图像，避免混合 DPI 画布二次插值模糊与 JPG 色度抽样劣化）
  const exportCleanSelectionPayload = useCallback((): {
    dataUrl: string;
    canvas: HTMLCanvasElement;
  } | null => {
    if (!selection) return null;
    const useRawImg =
      rawScreenImage && rawScreenImage.naturalWidth > 0 && rawScreenImage.naturalHeight > 0;
    const pixelSource: CanvasImageSource | null = useRawImg ? rawScreenImage : sourceCanvas;
    if (!pixelSource) return null;

    const srcW = useRawImg ? rawScreenImage.naturalWidth : (sourceCanvas?.width ?? 0);
    const srcH = useRawImg ? rawScreenImage.naturalHeight : (sourceCanvas?.height ?? 0);
    if (srcW <= 0 || srcH <= 0) return null;

    const scaleX = srcW / Math.max(1, viewport.width);
    const scaleY = srcH / Math.max(1, viewport.height);
    const sx = Math.max(0, Math.round(selection.x * scaleX));
    const sy = Math.max(0, Math.round(selection.y * scaleY));
    const sw = Math.max(1, Math.min(srcW - sx, Math.round(selection.width * scaleX)));
    const sh = Math.max(1, Math.min(srcH - sy, Math.round(selection.height * scaleY)));

    const offscreen = document.createElement('canvas');
    offscreen.width = sw;
    offscreen.height = sh;
    const ctx = offscreen.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(pixelSource, sx, sy, sw, sh, 0, 0, sw, sh);
    return {
      dataUrl: offscreen.toDataURL('image/png'),
      canvas: offscreen,
    };
  }, [selection, rawScreenImage, sourceCanvas, viewport.width, viewport.height]);

  const handleRunOcr = useCallback(async () => {
    if (!selection) return;
    if (ocrLoading) {
      visionAbortRef.current?.abort();
      visionAbortRef.current = null;
      setOcrLoading(false);
      onNotify('已中止当前 OCR 识别');
      return;
    }

    const payload = exportCleanSelectionPayload();
    if (!payload) return;

    visionAbortRef.current?.abort();
    setTranslateLoading(false);
    const ac = new AbortController();
    visionAbortRef.current = ac;
    setVisionError(null);
    setHoveredOcrLineIndex(null);
    setVisionTab('ocr');
    setVisionPanelOpen(true);
    setOcrLoading(true);
    try {
      const res = await requestImageOcr(
        payload.dataUrl,
        'markdown',
        ac.signal,
        payload.canvas,
        {
          selectionRect: selection,
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
          isCustomScreenFrame,
        }
      );
      setOcrResult(res);
      const textToCopy = res.plainText || res.markdown;
      if (textToCopy) {
        await navigator.clipboard?.writeText?.(textToCopy).catch(() => {});
        onNotify(
          `识别完成（${res.lines?.length ?? 0} 行 · ${(res.elapsedMs / 1000).toFixed(2)}s），已复制到剪贴板，也可直接点选图上文字框`
        );
      } else {
        onNotify('未在选区内识别到清晰文字');
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      const msg = err instanceof Error ? err.message : '本地 OCR 识别失败';
      setVisionError(msg);
      onNotify(msg);
    } finally {
      if (visionAbortRef.current === ac) {
        visionAbortRef.current = null;
      }
      setOcrLoading(false);
    }
  }, [
    selection,
    ocrLoading,
    exportCleanSelectionPayload,
    viewport.width,
    viewport.height,
    isCustomScreenFrame,
    onNotify,
  ]);

  const handleRunTranslate = useCallback(
    async (langOverride?: SupportedLocalLang, forceBypassCache = false) => {
      if (!selection) return;
      if (translateLoading && !langOverride && !forceBypassCache) {
        visionAbortRef.current?.abort();
        visionAbortRef.current = null;
        setTranslateLoading(false);
        onNotify('已中止当前截图翻译');
        return;
      }

      const payload = exportCleanSelectionPayload();
      if (!payload) return;
      const lang = langOverride ?? targetLang;
      if (langOverride) setTargetLang(langOverride);

      visionAbortRef.current?.abort();
      setOcrLoading(false);
      const ac = new AbortController();
      visionAbortRef.current = ac;
      setVisionError(null);
      setVisionTab('translate');
      setVisionPanelOpen(true);
      setTranslateLoading(true);
      try {
        const res = await requestImageTranslate(
          payload.dataUrl,
          lang,
          ac.signal,
          payload.canvas,
          {
            selectionRect: selection,
            viewportWidth: viewport.width,
            viewportHeight: viewport.height,
            isCustomScreenFrame,
          },
          ocrResult,
          { bypassCache: forceBypassCache }
        );
        if (res.ocrResult && !ocrResult) {
          setOcrResult(res.ocrResult);
        }
        setTranslationBlocks(res.blocks);
        setShowTranslation(true);
        setTranslationEngineNote(
          res.engine || (res.usedFallbackLexicon ? '本地离线句式引擎' : '神经翻译引擎')
        );
        if (res.blocks.length > 0) {
          onNotify(
            `已翻译 ${res.blocks.length} 处文本（${(res.elapsedMs / 1000).toFixed(1)}s），支持右侧面板逐行编辑或直接导出`
          );
        } else {
          onNotify('未在选区内检测到需要翻译的文字');
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
        const msg = err instanceof Error ? err.message : '截图翻译失败';
        setVisionError(msg);
        onNotify(msg);
      } finally {
        if (visionAbortRef.current === ac) {
          visionAbortRef.current = null;
        }
        setTranslateLoading(false);
      }
    },
    [
      selection,
      translateLoading,
      targetLang,
      ocrResult,
      exportCleanSelectionPayload,
      viewport.width,
      viewport.height,
      isCustomScreenFrame,
      onNotify,
    ]
  );

  const handleUpdateTranslationBlock = useCallback((index: number, nextTranslated: string) => {
    setTranslationBlocks((prev) =>
      prev
        ? prev.map((blk, idx) =>
            idx === index ? { ...blk, translated: nextTranslated } : blk
          )
        : null
    );
  }, []);

  useEffect(() => {
    return () => {
      visionAbortRef.current?.abort();
    };
  }, []);

  const exportFinalDataUrl = useCallback(
    (format: 'png' | 'jpg' | 'webp' = 'png') => {
      if (!selection || !sourceCanvas) return '';
      const mergedAnnotations = resolveAnnotationsWithPendingDraft();
      return composeAnnotatedSelection(
        sourceCanvas,
        selection,
        mergedAnnotations,
        format,
        settings.jpgQuality,
        {
          pixelSnapshot,
          translationBlocks: showTranslation ? translationBlocks : null,
        }
      );
    },
    [
      selection,
      sourceCanvas,
      resolveAnnotationsWithPendingDraft,
      settings.jpgQuality,
      pixelSnapshot,
      showTranslation,
      translationBlocks,
    ]
  );

  const triggerCopyClose = useCallback(() => {
    if (!selection) return;
    const pngUrl = exportFinalDataUrl('png');
    commitTextDraft();
    if (pngUrl) {
      onCopyAndClose(pngUrl, selection);
    }
  }, [selection, commitTextDraft, exportFinalDataUrl, onCopyAndClose]);

  const triggerSave = useCallback(() => {
    if (!selection) return;
    const url = exportFinalDataUrl(settings.imageFormat);
    commitTextDraft();
    if (url) {
      onSaveImage(url, selection);
    }
  }, [selection, commitTextDraft, exportFinalDataUrl, settings.imageFormat, onSaveImage]);

  const triggerPin = useCallback(() => {
    if (!selection) return;
    const pngUrl = exportFinalDataUrl('png');
    commitTextDraft();
    if (pngUrl) {
      onPinSelection(pngUrl, selection);
    }
  }, [selection, commitTextDraft, exportFinalDataUrl, onPinSelection]);

  // 键盘快捷键：Esc 取消、Tab 切换内容/窗口吸附层级、Enter 复制关闭、方向键 1px 精调、C 复制色值、Shift 切 HEX/RGB、Ctrl+Z/Y/S
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (textDraft) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setTextDraft(null);
        }
        return;
      }

      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT' ||
          activeEl.isContentEditable)
      ) {
        if (e.key === 'Escape') {
          e.preventDefault();
          activeEl.blur();
        }
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
        return;
      }

      if (e.key === 'Tab' && !selection && snapTargets.length > 1) {
        e.preventDefault();
        setSnapLevelIndex((prev) => (prev + 1) % snapTargets.length);
        return;
      }

      if (e.key === 'Shift' && !e.repeat) {
        setColorMode((prev) => (prev === 'HEX' ? 'RGB' : 'HEX'));
        return;
      }

      if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        const text =
          colorMode === 'HEX'
            ? rgbToHex(pixelColor.r, pixelColor.g, pixelColor.b)
            : `rgb(${formatColorValue(pixelColor, 'RGB')})`;
        void navigator.clipboard?.writeText?.(text).catch(() => {});
        onNotify(`已复制像素色值 ${text}`);
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        triggerSave();
        return;
      }

      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedAnnotationId) {
        e.preventDefault();
        deleteSelectedAnnotation();
        return;
      }

      if (e.key === 'Enter' && selection) {
        e.preventDefault();
        triggerCopyClose();
        return;
      }

      if (selection && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();
        const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        const dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
        setSelection((prev) => (prev ? nudgeRect(prev, dx, dy, viewport, e.shiftKey) : null));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    textDraft,
    onCancel,
    colorMode,
    pixelColor,
    onNotify,
    handleUndo,
    handleRedo,
    triggerSave,
    triggerCopyClose,
    selectedAnnotationId,
    deleteSelectedAnnotation,
    selection,
    viewport,
    snapTargets.length,
  ]);

  const handleRootMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button === 2) {
      e.preventDefault();
      if (selection) {
        visionAbortRef.current?.abort();
        setSelection(null);
        setAnnotations([]);
        setOcrResult(null);
        setHoveredOcrLineIndex(null);
        setTranslationBlocks(null);
        setVisionError(null);
        setVisionPanelOpen(false);
        setActiveTool('select');
      } else {
        onCancel();
      }
      return;
    }
    if (e.button !== 0) return;

    // 已经存在选区且点击在选区外部时：如果尚未画标注，允许直接重新拖框
    const cx = e.clientX;
    const cy = e.clientY;
    setCursor({ x: cx, y: cy });

    if (!selection) {
      setInteraction({
        kind: 'creating',
        startX: cx,
        startY: cy,
        snapTarget: settings.autoSnapWindow ? snappedTarget?.rect ?? null : null,
      });
      return;
    }

    const inside =
      cx >= selection.x &&
      cx <= selection.x + selection.width &&
      cy >= selection.y &&
      cy <= selection.y + selection.height;

    if (!inside && annotations.length === 0 && activeTool === 'select') {
      visionAbortRef.current?.abort();
      setSelection(null);
      setOcrResult(null);
      setHoveredOcrLineIndex(null);
      setTranslationBlocks(null);
      setVisionError(null);
      setVisionPanelOpen(false);
      const nextTargets = settings.autoSnapWindow
        ? findSnapTargetsAtPoint(cx, cy, capturableWindows, contentRegionIndex, true)
        : [];
      setInteraction({
        kind: 'creating',
        startX: cx,
        startY: cy,
        snapTarget: nextTargets[0]?.rect ?? null,
      });
    }
  };

  const findHitTextAnnotation = useCallback(
    (localX: number, localY: number): AnnotationItem | null => {
      const ctx = annotationCanvasRef.current?.getContext('2d') ?? null;
      return findTextAnnotationAtPoint(localX, localY, annotations, ctx);
    },
    [annotations]
  );

  const handleSelectionMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !selection) return;
    e.stopPropagation();

    const localX = e.clientX - selection.x;
    const localY = e.clientY - selection.y;

    if (textDraft) {
      commitTextDraft();
    }

    // 无论在常规选择态还是文字工具态，点击已有文字均可直接选中、拖拽移动或二次编辑
    if (activeTool === 'select' || activeTool === 'text') {
      const hitText = findHitTextAnnotation(localX, localY);
      if (hitText) {
        setSelectedAnnotationId(hitText.id);
        setStrokeColor(hitText.color);
        setStrokeWidth(hitText.strokeWidth);
        setInteraction({
          kind: 'moving-annotation',
          id: hitText.id,
          startX: e.clientX,
          startY: e.clientY,
          origStart: { ...hitText.start },
          moved: false,
          baseSnapshot: annotations,
        });
        return;
      }
    }

    setSelectedAnnotationId(null);

    if (activeTool === 'select') {
      setInteraction({
        kind: 'moving',
        startX: e.clientX,
        startY: e.clientY,
        initialRect: selection,
      });
      return;
    }

    if (activeTool === 'text') {
      setTextDraft({ x: localX, y: localY, value: '', editingId: null });
      window.setTimeout(() => textInputRef.current?.focus(), 10);
      return;
    }

    if (activeTool === 'step') {
      const nextStep =
        annotations.filter((a) => a.tool === 'step').length + 1;
      pushAnnotation({
        id: `ann_${Date.now()}`,
        tool: 'step',
        color: strokeColor,
        strokeWidth,
        start: { x: localX, y: localY },
        end: { x: localX, y: localY },
        stepNumber: nextStep,
      });
      return;
    }

    const draft: AnnotationItem = {
      id: `ann_${Date.now()}`,
      tool: activeTool,
      color: strokeColor,
      strokeWidth,
      start: { x: localX, y: localY },
      end: { x: localX, y: localY },
      points:
        activeTool === 'pen' || activeTool === 'highlighter'
          ? [{ x: localX, y: localY }]
          : undefined,
    };
    setInteraction({ kind: 'annotating', draft });
  };

  const handleRootMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    // 使用 requestAnimationFrame 节流高频鼠标事件（避免高回报率鼠标在 1000Hz 下击穿 React 渲染）
    pendingCursorRef.current = { x: e.clientX, y: e.clientY };
    if (cursorRafRef.current !== null) return;

    cursorRafRef.current = window.requestAnimationFrame(() => {
      cursorRafRef.current = null;
      const pt = pendingCursorRef.current;
      if (!pt) return;
      const cx = pt.x;
      const cy = pt.y;
      const curInteraction = interactionRef.current;
      const curSelection = selectionRef.current;

      setCursor((prev) =>
        prev.x === Math.round(cx) && prev.y === Math.round(cy)
          ? prev
          : { x: Math.round(cx), y: Math.round(cy) }
      );

      if (curInteraction.kind === 'creating') {
        const dist = Math.hypot(cx - curInteraction.startX, cy - curInteraction.startY);
        if (dist >= 4) {
          const raw = normalizeRect(curInteraction.startX, curInteraction.startY, cx, cy);
          setSelection(clampRectToViewport(raw, viewport, 12));
        }
        return;
      }

      if (curInteraction.kind === 'moving') {
        const dx = cx - curInteraction.startX;
        const dy = cy - curInteraction.startY;
        if (Math.abs(dx) + Math.abs(dy) >= 2) {
          setOcrResult(null);
          setTranslationBlocks(null);
          setHoveredOcrLineIndex(null);
        }
        setSelection(
          clampRectToViewport(
            {
              ...curInteraction.initialRect,
              x: curInteraction.initialRect.x + dx,
              y: curInteraction.initialRect.y + dy,
            },
            viewport,
            12
          )
        );
        return;
      }

      if (curInteraction.kind === 'moving-annotation' && curSelection) {
        const dx = cx - curInteraction.startX;
        const dy = cy - curInteraction.startY;
        if (!curInteraction.moved && Math.hypot(dx, dy) < 3) {
          return;
        }
        const nextX = Math.max(
          2,
          Math.min(curSelection.width - 24, Math.round(curInteraction.origStart.x + dx))
        );
        const nextY = Math.max(
          2,
          Math.min(curSelection.height - 18, Math.round(curInteraction.origStart.y + dy))
        );
        setAnnotations((prev) =>
          prev.map((a) =>
            a.id === curInteraction.id
              ? {
                  ...a,
                  start: { x: nextX, y: nextY },
                  end: { x: nextX, y: nextY },
                }
              : a
          )
        );
        if (!curInteraction.moved) {
          setInteraction({ ...curInteraction, moved: true });
        }
        return;
      }

      if (curInteraction.kind === 'resizing') {
        const dx = cx - curInteraction.startX;
        const dy = cy - curInteraction.startY;
        if (Math.abs(dx) + Math.abs(dy) >= 2) {
          setOcrResult(null);
          setTranslationBlocks(null);
          setHoveredOcrLineIndex(null);
        }
        setSelection(
          resizeRectByHandle(
            curInteraction.initialRect,
            curInteraction.handle,
            dx,
            dy,
            viewport,
            16
          )
        );
        return;
      }

      if (curInteraction.kind === 'annotating' && curSelection) {
        const localX = Math.max(0, Math.min(curSelection.width, cx - curSelection.x));
        const localY = Math.max(0, Math.min(curSelection.height, cy - curSelection.y));
        setInteraction((prev) => {
          if (prev.kind !== 'annotating') return prev;
          const nextPoints = prev.draft.points
            ? [...prev.draft.points, { x: localX, y: localY }]
            : undefined;
          return {
            kind: 'annotating',
            draft: {
              ...prev.draft,
              end: { x: localX, y: localY },
              points: nextPoints,
            },
          };
        });
      }
    });
  };

  const handleRootMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    if (cursorRafRef.current !== null) {
      window.cancelAnimationFrame(cursorRafRef.current);
      cursorRafRef.current = null;
    }
    if (interaction.kind === 'creating') {
      const dist = Math.hypot(e.clientX - interaction.startX, e.clientY - interaction.startY);
      if (dist < 4) {
        // 单击自动选中按下瞬间已锁定的内容卡片或吸附窗口
        const chosenRect = settings.autoSnapWindow
          ? interaction.snapTarget ?? snappedTarget?.rect ?? null
          : null;
        if (chosenRect) {
          setSelection(clampRectToViewport(chosenRect, viewport, 24));
        } else {
          const w = Math.min(560, Math.round(viewport.width * 0.45));
          const h = Math.min(340, Math.round(viewport.height * 0.42));
          setSelection(
            clampRectToViewport(
              { x: e.clientX - Math.round(w / 2), y: e.clientY - Math.round(h / 2), width: w, height: h },
              viewport,
              24
            )
          );
        }
      }
      setInteraction({ kind: 'idle' });
      return;
    }

    if (interaction.kind === 'moving-annotation') {
      const targetItem = annotations.find((a) => a.id === interaction.id);
      if (interaction.moved) {
        setHistoryStack((prev) => [...prev, interaction.baseSnapshot]);
        setRedoStack([]);
      } else if (activeTool === 'text' && targetItem) {
        // 在文字工具激活时单击已有文字，直接进入二次文字修改态
        openTextEditorForItem(targetItem);
      }
      setInteraction({ kind: 'idle' });
      return;
    }

    if (interaction.kind === 'annotating') {
      pushAnnotation(interaction.draft);
      setInteraction({ kind: 'idle' });
      return;
    }

    if (interaction.kind !== 'idle') {
      setInteraction({ kind: 'idle' });
    }
  };

  const selectedTextItem = useMemo(
    () =>
      selectedAnnotationId
        ? annotations.find((a) => a.id === selectedAnnotationId && a.tool === 'text') ?? null
        : null,
    [annotations, selectedAnnotationId]
  );

  const selectedTextBounds = useMemo(() => {
    if (!selectedTextItem || textDraft?.editingId === selectedTextItem.id) return null;
    const ctx = annotationCanvasRef.current?.getContext('2d') ?? null;
    return getTextAnnotationBounds(selectedTextItem, ctx);
  }, [selectedTextItem, textDraft?.editingId]);

  const showAnnotationStyleStrip = activeTool !== 'select' || selectedTextItem !== null;
  const toolbarPos = useMemo(() => {
    if (!selection) return null;
    const estH = 84 + (showAnnotationStyleStrip ? 44 : 0);
    return computeFloatingToolbarPosition(
      selection,
      { width: 512, height: estH },
      viewport
    );
  }, [selection, showAnnotationStyleStrip, viewport]);

  const showMagnifier = magnifierVisible;

  const toolButtons: Array<{ id: Exclude<AnnotationTool, 'select'>; label: string; icon: React.ReactNode }> = [
    { id: 'rect', label: '矩形标注', icon: <Square className="h-3.5 w-3.5" /> },
    { id: 'ellipse', label: '椭圆标注', icon: <Circle className="h-3.5 w-3.5" /> },
    { id: 'arrow', label: '箭头标注', icon: <ArrowUpRight className="h-3.5 w-3.5" /> },
    { id: 'pen', label: '自由画笔', icon: <Pencil className="h-3.5 w-3.5" /> },
    { id: 'highlighter', label: '荧光笔', icon: <Highlighter className="h-3.5 w-3.5" /> },
    { id: 'mosaic', label: '马赛克像素化', icon: <Grid className="h-3.5 w-3.5" /> },
    { id: 'text', label: '文字批注', icon: <Type className="h-3.5 w-3.5" /> },
    { id: 'step', label: '数字序号', icon: <Hash className="h-3.5 w-3.5" /> },
  ];

  const activeToolCursor = useMemo(
    () =>
      getAnnotationToolCursor(activeTool, strokeColor, {
        insideSelection: true,
      }),
    [activeTool, strokeColor]
  );

  return (
    <div
      role="dialog"
      aria-label="截图选区与标注覆盖层"
      data-testid="capture-overlay"
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={handleRootMouseDown}
      onMouseMove={handleRootMouseMove}
      onMouseUp={handleRootMouseUp}
      className="fixed inset-0 z-40 select-none cursor-crosshair overflow-hidden"
    >
      {/* 四周暗化遮罩（零全屏重绘开销，保持选区内部 100% 原始像素清晰度） */}
      {highlightedRect ? (
        <>
          <div
            className="pointer-events-none fixed left-0 top-0 bg-slate-950/52"
            style={{ width: viewport.width, height: Math.max(0, highlightedRect.y) }}
          />
          <div
            className="pointer-events-none fixed left-0 bg-slate-950/52"
            style={{
              top: highlightedRect.y + highlightedRect.height,
              width: viewport.width,
              height: Math.max(0, viewport.height - (highlightedRect.y + highlightedRect.height)),
            }}
          />
          <div
            className="pointer-events-none fixed left-0 bg-slate-950/52"
            style={{
              top: highlightedRect.y,
              width: Math.max(0, highlightedRect.x),
              height: highlightedRect.height,
            }}
          />
          <div
            className="pointer-events-none fixed bg-slate-950/52"
            style={{
              left: highlightedRect.x + highlightedRect.width,
              top: highlightedRect.y,
              width: Math.max(0, viewport.width - (highlightedRect.x + highlightedRect.width)),
              height: highlightedRect.height,
            }}
          />
        </>
      ) : (
        <div className="pointer-events-none fixed inset-0 bg-slate-950/42" />
      )}

      {/* 顶部轻量操作提示胶囊（未确认选区时展示） */}
      {!selection && (
        <div className="pointer-events-none fixed left-1/2 top-4 z-50 -translate-x-1/2 rounded-lg border border-slate-700/80 bg-slate-900/90 px-3.5 py-1.5 text-xs text-slate-200 shadow-lg backdrop-blur-md">
          {initialIntent === 'record'
            ? '拖拽框选或单击智能区域以设定 MP4 / GIF 录制范围 · 右键或 Esc 取消'
            : '悬停自动识别卡片与窗口 · Tab 切换嵌套层级 · 单击锁定 · Esc 退出'}
        </div>
      )}

      {/* 悬停内容卡片 / 窗口丝滑自动吸附高亮边框 */}
      {!selection && snappedTarget && (
        <div
          data-testid="window-snap-highlight"
          data-snap-kind={snappedTarget.kind}
          style={{
            left: snappedTarget.rect.x,
            top: snappedTarget.rect.y,
            width: snappedTarget.rect.width,
            height: snappedTarget.rect.height,
          }}
          className="pointer-events-none fixed border-2 border-sky-400 ring-1 ring-slate-950/70 transition-[left,top,width,height] duration-75 ease-out shadow-[0_0_0_1px_rgba(56,189,248,0.45),0_8px_24px_rgba(2,132,199,0.22)]"
        >
          <div
            className={`absolute flex max-w-[min(92vw,540px)] items-center gap-1.5 rounded bg-slate-900/94 px-2 py-0.5 text-[11px] font-medium text-sky-300 shadow-md ${
              snappedTarget.rect.y < 28 ? 'left-1.5 top-1.5' : '-top-6 left-0'
            }`}
          >
            <span className="truncate">{snappedTarget.title}</span>
            <span aria-hidden="true" className="shrink-0 text-slate-500">
              ·
            </span>
            <span className="shrink-0 font-mono tabular-nums text-slate-200">
              {snappedTarget.rect.width} × {snappedTarget.rect.height}
            </span>
            {snapTargets.length > 1 && (
              <span className="shrink-0 rounded bg-sky-500/20 px-1 text-[10px] text-sky-200">
                Tab 切层级
              </span>
            )}
          </div>
        </div>
      )}

      {/* 已确认 / 正在拖拽的激活选区框 */}
      {selection && (
        <div
          data-testid="active-selection-box"
          onMouseDown={handleSelectionMouseDown}
          onDoubleClick={(e) => {
            e.stopPropagation();
            const localX = e.clientX - selection.x;
            const localY = e.clientY - selection.y;
            const hitText = findHitTextAnnotation(localX, localY);
            if (hitText) {
              openTextEditorForItem(hitText);
              return;
            }
            if (activeTool === 'select') {
              triggerCopyClose();
            }
          }}
          style={{
            left: selection.x,
            top: selection.y,
            width: selection.width,
            height: selection.height,
            cursor: activeToolCursor,
          }}
          data-active-tool={activeTool}
          className="fixed border border-sky-400 shadow-[0_0_0_1px_rgba(2,132,199,0.4)]"
        >
          {/* 实时尺寸角标 */}
          <div
            data-testid="selection-size-badge"
            className={`pointer-events-none absolute left-0 flex items-center gap-1.5 rounded border border-slate-700/80 bg-slate-900/95 px-2 py-0.5 font-mono text-[11px] tabular-nums text-slate-100 shadow ${
              selection.y < 32 ? 'top-1.5 left-1.5' : '-top-7'
            }`}
          >
            <span>
              {selection.width} × {selection.height}
            </span>
            <span aria-hidden="true" className="text-slate-500">
              ·
            </span>
            <span className="text-slate-400">方向键 1px 精调</span>
          </div>

          {/* 矢量标注渲染画布 */}
          <canvas
            ref={annotationCanvasRef}
            className="pointer-events-none absolute inset-0 h-full w-full"
          />

          {/* Snow Shot 风格图上可交互 OCR 文字框：悬停与右侧识别面板双向高亮，单击任意文字框直接复制该行 */}
          {visionPanelOpen &&
            visionTab === 'ocr' &&
            activeTool === 'select' &&
            interaction.kind === 'idle' &&
            ocrResult?.lines &&
            ocrResult.lines.length > 0 &&
            (() => {
              const imgW = Math.max(1, ocrResult.imageWidth || selection.width);
              const imgH = Math.max(1, ocrResult.imageHeight || selection.height);
              const scaleX = selection.width / imgW;
              const scaleY = selection.height / imgH;
              return (
                <div
                  data-testid="ocr-image-overlay-layer"
                  className="pointer-events-none absolute inset-0 z-12 overflow-hidden"
                >
                  {ocrResult.lines.map((ln, idx) => {
                    const active = hoveredOcrLineIndex === idx;
                    const left = Math.max(0, Math.round(ln.x * scaleX) - 2);
                    const top = Math.max(0, Math.round(ln.y * scaleY) - 1);
                    const width = Math.min(
                      selection.width - left,
                      Math.max(14, Math.round(ln.width * scaleX) + 4)
                    );
                    const height = Math.min(
                      selection.height - top,
                      Math.max(14, Math.round(ln.height * scaleY) + 2)
                    );
                    return (
                      <button
                        key={`${idx}_${ln.x}_${ln.y}`}
                        type="button"
                        data-testid="ocr-image-line-box"
                        aria-label={`复制图上识别文字：${ln.text}`}
                        title={`点击复制：${ln.text}`}
                        onMouseDown={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => e.stopPropagation()}
                        onMouseEnter={() => setHoveredOcrLineIndex(idx)}
                        onMouseLeave={() => setHoveredOcrLineIndex(null)}
                        onClick={(e) => {
                          e.stopPropagation();
                          void navigator.clipboard?.writeText?.(ln.text).catch(() => {});
                          onNotify(`已复制图上文字：${ln.text.slice(0, 28)}${ln.text.length > 28 ? '…' : ''}`);
                        }}
                        style={{ left, top, width, height }}
                        className={`pointer-events-auto absolute cursor-pointer rounded-xs border transition-colors ${
                          active
                            ? 'border-sky-400 bg-sky-400/24 shadow-[0_0_0_1px_rgba(56,189,248,0.5)]'
                            : 'border-sky-400/55 bg-sky-400/8 hover:border-sky-300 hover:bg-sky-400/20'
                        }`}
                      />
                    );
                  })}
                </div>
              );
            })()}

          {/* 已选中文字批注的高亮虚线选中框（支持直接拖动改位置、双击二次编辑或按 Del 删除，不写入导出图像） */}
          {selectedTextItem && selectedTextBounds && (
            <div
              data-testid="selected-text-annotation-box"
              title="拖拽移动 · 双击修改文字 · Del 删除"
              onDoubleClick={(e) => {
                e.stopPropagation();
                openTextEditorForItem(selectedTextItem);
              }}
              style={{
                left: selectedTextBounds.x,
                top: selectedTextBounds.y,
                width: selectedTextBounds.width,
                height: selectedTextBounds.height,
              }}
              className="pointer-events-none absolute z-15 rounded-xs border border-dashed border-sky-400 bg-sky-400/8"
            />
          )}

          {/* 文字标注所见即所得无描边内联输入框 */}
          {textDraft && (
            <input
              ref={textInputRef}
              type="text"
              aria-label="输入批注文字"
              value={textDraft.value}
              onChange={(e) =>
                setTextDraft((prev) => (prev ? { ...prev, value: e.target.value } : null))
              }
              onMouseDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitTextDraft();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setTextDraft(null);
                }
              }}
              onBlur={commitTextDraft}
              placeholder="输入文字，回车确认"
              style={{
                left: Math.min(textDraft.x, Math.max(0, selection.width - 150)),
                top: Math.min(textDraft.y, Math.max(0, selection.height - 32)),
                color: strokeColor,
                fontSize: `${getTextAnnotationFontSize(strokeWidth)}px`,
                lineHeight: 1.32,
              }}
              className="absolute z-20 min-w-[140px] rounded-xs border border-dashed border-sky-400 bg-slate-950/30 px-1.5 py-0.5 font-semibold outline-none backdrop-blur-[1px]"
            />
          )}

          {/* 8 个精准拖拽控制点（仅在非绘制态或常规态可拖拽调整选区） */}
          {activeTool === 'select' &&
            HANDLE_LIST.map((h) => (
              <div
                key={h.id}
                role="slider"
                aria-label={`调整选区控制点 ${h.id}`}
                aria-valuenow={selection.width}
                tabIndex={-1}
                onMouseDown={(e) => {
                  e.stopPropagation();
                  setInteraction({
                    kind: 'resizing',
                    handle: h.id,
                    startX: e.clientX,
                    startY: e.clientY,
                    initialRect: selection,
                  });
                }}
                className={`absolute z-10 h-2.5 w-2.5 rounded-xs border border-sky-600 bg-white shadow-xs ${h.cursor} ${h.className}`}
              />
            ))}
        </div>
      )}

      {/* 选区确认后的双层分区浮动工具坞（上层矢量标注坞 + 下层智能识别/采集/完成动作坞，告别单排 20 按钮视觉拥挤） */}
      {selection && interaction.kind === 'idle' && toolbarPos && (
        <div
          role="toolbar"
          aria-label="截图选区标注与动作工具栏"
          data-testid="floating-capture-toolbar"
          onMouseDown={(e) => e.stopPropagation()}
          style={{ left: toolbarPos.left, top: toolbarPos.top }}
          className="fixed z-50 flex flex-col items-end gap-1.5"
        >
          <div className="flex min-w-[492px] max-w-[95vw] flex-col rounded-xl border border-slate-200/95 bg-white/96 p-1.5 text-slate-700 shadow-xl backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/96 dark:text-slate-200">
            {(() => {
              const annotationDeck = (
                <div
                  key="annotation-deck"
                  className="flex items-center justify-between gap-2"
                >
                  {/* 左侧：凹陷式矢量标注工具槽（8 项图形/文字批注统一归组） */}
                  <div
                    role="group"
                    aria-label="图形与文字标注工具"
                    className="flex items-center gap-0.5 rounded-lg bg-slate-100/90 p-0.5 dark:bg-slate-800/85"
                  >
                    {toolButtons.map((btn) => {
                      const active = activeTool === btn.id;
                      return (
                        <button
                          key={btn.id}
                          type="button"
                          aria-label={btn.label}
                          title={btn.label}
                          onClick={() =>
                            setActiveTool((prev) => (prev === btn.id ? 'select' : btn.id))
                          }
                          className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-md transition-colors ${
                            active
                              ? 'bg-sky-500 text-white shadow-xs'
                              : 'text-slate-600 hover:bg-white hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-700/80 dark:hover:text-white'
                          }`}
                        >
                          {btn.icon}
                        </button>
                      );
                    })}
                  </div>

                  {/* 右侧：撤销 / 重做 / 快速另存文件 */}
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      aria-label="撤销标注 (Ctrl+Z)"
                      title="撤销 (Ctrl+Z)"
                      disabled={historyStack.length === 0}
                      onClick={handleUndo}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-default disabled:opacity-35 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      <Undo2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="重做标注 (Ctrl+Y)"
                      title="重做 (Ctrl+Y)"
                      disabled={redoStack.length === 0}
                      onClick={handleRedo}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-default disabled:opacity-35 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      <Redo2 className="h-3.5 w-3.5" />
                    </button>
                    <div className="mx-1 h-3.5 w-px bg-slate-200 dark:bg-slate-700" />
                    <button
                      type="button"
                      aria-label="保存截图 (Ctrl+S)"
                      title="另存为文件 (Ctrl+S)"
                      onClick={triggerSave}
                      className="flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap shrink-0 text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>保存</span>
                    </button>
                  </div>
                </div>
              );

              const workflowDeck = (
                <div
                  key="workflow-deck"
                  className="flex items-center justify-between gap-1.5"
                >
                  {/* 分区 1：智能图文（OCR / 原位翻译，运行中再次点击可立即取消） */}
                  <div
                    role="group"
                    aria-label="离线文字识别与翻译"
                    className="flex items-center gap-0.5 rounded-lg bg-slate-100/75 p-0.5 dark:bg-slate-800/70"
                  >
                    <button
                      type="button"
                      aria-label="OCR 识别文字并复制文档格式"
                      title={
                        ocrLoading
                          ? '正在离线识别，点击可立即中止'
                          : '本地超分离线 OCR（免密钥，保留表格/代码排版并复制）'
                      }
                      onClick={() => void handleRunOcr()}
                      className={`flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                        ocrLoading || ocrResult
                          ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                          : 'text-slate-700 hover:bg-white hover:text-slate-950 dark:text-slate-200 dark:hover:bg-slate-700/80'
                      }`}
                    >
                      {ocrLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-500" />
                      ) : (
                        <ScanText className="h-3.5 w-3.5 text-sky-500" />
                      )}
                      <span>{ocrLoading ? '识别中' : 'OCR'}</span>
                    </button>

                    <button
                      type="button"
                      aria-label="原位翻译截图"
                      title={
                        translateLoading
                          ? '正在本地翻译，点击可立即中止'
                          : '本地离线原位翻译（免密钥，直接覆盖在当前截图上）'
                      }
                      onClick={() => void handleRunTranslate()}
                      className={`flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                        translateLoading || (translationBlocks && showTranslation)
                          ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                          : 'text-slate-700 hover:bg-white hover:text-slate-950 dark:text-slate-200 dark:hover:bg-slate-700/80'
                      }`}
                    >
                      {translateLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
                      ) : (
                        <Languages className="h-3.5 w-3.5 text-indigo-500" />
                      )}
                      <span>{translateLoading ? '翻译中' : '翻译'}</span>
                    </button>
                  </div>

                  {/* 分区 2：扩展采集（长截图 / 录视频 / GIF） */}
                  <div
                    role="group"
                    aria-label="长截图与区域录制"
                    className="flex items-center gap-0.5 rounded-lg bg-slate-100/75 p-0.5 dark:bg-slate-800/70"
                  >
                    <button
                      type="button"
                      aria-label="开启滚动长截图"
                      title="以当前选区开启滚动长截图，右侧实时预览拼接结果"
                      onClick={() => onStartScrollCapture(selection)}
                      className="flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap shrink-0 text-slate-700 transition-colors hover:bg-white hover:text-slate-950 dark:text-slate-200 dark:hover:bg-slate-700/80"
                    >
                      <ScrollText className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" />
                      <span>长截图</span>
                    </button>

                    <button
                      type="button"
                      aria-label="选框录视频 MP4"
                      title="选框录视频 (MP4)"
                      onClick={() => onStartRegionRecording('mp4', selection)}
                      className={`flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                        initialIntent === 'record'
                          ? 'bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300'
                          : 'text-slate-700 hover:bg-white hover:text-slate-950 dark:text-slate-200 dark:hover:bg-slate-700/80'
                      }`}
                    >
                      <Video className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span>录视频</span>
                    </button>

                    <button
                      type="button"
                      aria-label="选框录 GIF"
                      title="选框录动图 (GIF)"
                      onClick={() => onStartRegionRecording('gif', selection)}
                      className={`flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                        initialIntent === 'record'
                          ? 'bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300'
                          : 'text-slate-700 hover:bg-white hover:text-slate-950 dark:text-slate-200 dark:hover:bg-slate-700/80'
                      }`}
                    >
                      <Film className="h-3.5 w-3.5 text-amber-500" />
                      <span>GIF</span>
                    </button>
                  </div>

                  {/* 分区 3：输出与确认（贴图 / 取消 / 主操作完成） */}
                  <div className="ml-auto flex items-center gap-1 pl-0.5">
                    <button
                      type="button"
                      aria-label="贴图到屏幕 (Pin)"
                      title="贴图到屏幕 (Pin)"
                      onClick={triggerPin}
                      className="flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap shrink-0 text-slate-700 transition-colors hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      <Pin className="h-3.5 w-3.5 text-sky-500" />
                      <span>贴图</span>
                    </button>

                    <button
                      type="button"
                      aria-label="取消选区 (Esc)"
                      title="取消 (Esc)"
                      onClick={onCancel}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-rose-500/10 hover:text-rose-500 dark:text-slate-400 dark:hover:text-rose-400"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>

                    <button
                      type="button"
                      aria-label="复制截图并关闭 (Enter)"
                      title="复制并完成 (Enter / 双击选区)"
                      onClick={triggerCopyClose}
                      className="flex h-7 cursor-pointer items-center gap-1 rounded-md bg-sky-600 px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 text-white shadow-xs transition-colors hover:bg-sky-500"
                    >
                      <Copy className="h-3 w-3" />
                      <span>完成</span>
                      <Check className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );

              return initialIntent === 'record' ? (
                <>
                  {workflowDeck}
                  <div className="my-1 h-px bg-slate-200/80 dark:bg-slate-800" />
                  {annotationDeck}
                </>
              ) : (
                <>
                  {annotationDeck}
                  <div className="my-1 h-px bg-slate-200/80 dark:bg-slate-800" />
                  {workflowDeck}
                </>
              );
            })()}
          </div>

          {/* 颜色与粗细二级属性条（仅在激活标注工具或选中已有文字批注时展开，不在 OCR/翻译时无故弹出干扰视线） */}
          {showAnnotationStyleStrip && (
            <div className="flex items-center gap-2 rounded-lg border border-slate-200/95 bg-white/95 px-2.5 py-1.5 shadow-lg backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95">
              <div className="flex items-center gap-1.5" role="group" aria-label="画笔粗细与字号">
                {STROKE_WIDTH_OPTIONS.map((w) => (
                  <button
                    key={w}
                    type="button"
                    aria-label={`粗细 ${w}px`}
                    onClick={() => {
                      setStrokeWidth(w);
                      if (selectedTextItem) {
                        setHistoryStack((prev) => [...prev, annotations]);
                        setRedoStack([]);
                        setAnnotations((prev) =>
                          prev.map((a) =>
                            a.id === selectedTextItem.id ? { ...a, strokeWidth: w } : a
                          )
                        );
                      }
                    }}
                    className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded transition-colors ${
                      strokeWidth === w
                        ? 'bg-sky-500/20 ring-1 ring-sky-500'
                        : 'hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <span
                      className="rounded-full bg-slate-700 dark:bg-slate-200"
                      style={{ width: w + 3, height: w + 3 }}
                    />
                  </button>
                ))}
              </div>

              <div className="h-3.5 w-px bg-slate-200 dark:bg-slate-700" />

              <div className="flex items-center gap-1.5" role="group" aria-label="标注颜色">
                {ANNOTATION_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={`选择颜色 ${c}`}
                    onClick={() => {
                      setStrokeColor(c);
                      if (selectedTextItem) {
                        setHistoryStack((prev) => [...prev, annotations]);
                        setRedoStack([]);
                        setAnnotations((prev) =>
                          prev.map((a) =>
                            a.id === selectedTextItem.id ? { ...a, color: c } : a
                          )
                        );
                      }
                    }}
                    className={`h-4 w-4 cursor-pointer rounded-full border border-slate-400/50 transition-transform ${
                      strokeColor === c ? 'scale-115 ring-2 ring-sky-500 ring-offset-1 dark:ring-offset-slate-900' : ''
                    }`}
                    style={{ backgroundColor: c }}
                  />
                ))}
              </div>

              {selectedTextItem && (
                <>
                  <div className="h-3.5 w-px bg-slate-200 dark:bg-slate-700" />
                  <button
                    type="button"
                    aria-label="编辑选中文字"
                    onClick={() => openTextEditorForItem(selectedTextItem)}
                    className="cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium text-sky-600 hover:bg-sky-500/10 dark:text-sky-400"
                  >
                    编辑文字
                  </button>
                  <button
                    type="button"
                    aria-label="删除选中文字"
                    onClick={deleteSelectedAnnotation}
                    className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium text-rose-500 hover:bg-rose-500/10"
                  >
                    删除
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Snow Shot 风格右侧独立可拖拽「文字识别 / 双语翻译」伴侣窗口（彻底解放底部浮动工具栏空间） */}
      {selection &&
        interaction.kind === 'idle' &&
        (visionPanelOpen || ocrLoading || translateLoading || Boolean(visionError)) && (
          <VisionCompanionPanel
            selection={selection}
            viewport={viewport}
            activeTab={visionTab}
            onChangeTab={setVisionTab}
            ocrLoading={ocrLoading}
            ocrResult={ocrResult}
            hoveredOcrLineIndex={hoveredOcrLineIndex}
            onHoverOcrLine={setHoveredOcrLineIndex}
            onRunOcr={() => void handleRunOcr()}
            translateLoading={translateLoading}
            translationBlocks={translationBlocks}
            onUpdateTranslationBlock={handleUpdateTranslationBlock}
            showInPlaceTranslation={showTranslation}
            onToggleInPlaceTranslation={() => setShowTranslation((prev) => !prev)}
            targetLang={targetLang}
            onChangeTargetLang={(nextLang) => void handleRunTranslate(nextLang)}
            onRetranslate={() => void handleRunTranslate(undefined, true)}
            translationEngineNote={translationEngineNote}
            visionError={visionError}
            onClose={() => {
              visionAbortRef.current?.abort();
              setOcrLoading(false);
              setTranslateLoading(false);
              setVisionError(null);
              setHoveredOcrLineIndex(null);
              setVisionPanelOpen(false);
            }}
            onNotify={onNotify}
          />
        )}

      {/* 鼠标旁像素级放大镜 */}
      {showMagnifier && (
        <PixelMagnifier
          cursorX={cursor.x}
          cursorY={cursor.y}
          viewport={viewport}
          sourceCanvas={sourceCanvas}
          pixelColor={pixelColor}
          colorMode={colorMode}
          selectionSize={
            selection ? { width: selection.width, height: selection.height } : null
          }
        />
      )}
    </div>
  );
};
