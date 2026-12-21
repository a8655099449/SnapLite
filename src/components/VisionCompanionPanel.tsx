import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  GripHorizontal,
  Languages,
  Link2,
  Loader2,
  RefreshCw,
  ScanText,
  X,
} from 'lucide-react';
import type { CaptureRect } from '../types/snaplite';
import type { SupportedLocalLang } from '../utils/localTranslator';
import type { TranslationBlock } from '../utils/translationRenderer';
import type { OcrResult } from '../utils/visionClient';

export type VisionCompanionTab = 'ocr' | 'translate';
export type OcrViewFormat = 'plain' | 'markdown' | 'lines';

interface VisionCompanionPanelProps {
  selection: CaptureRect;
  viewport: { width: number; height: number };
  activeTab: VisionCompanionTab;
  onChangeTab: (tab: VisionCompanionTab) => void;
  ocrLoading: boolean;
  ocrResult: OcrResult | null;
  hoveredOcrLineIndex: number | null;
  onHoverOcrLine: (index: number | null) => void;
  onRunOcr: () => void;
  translateLoading: boolean;
  translationBlocks: TranslationBlock[] | null;
  onUpdateTranslationBlock: (index: number, nextTranslated: string) => void;
  showInPlaceTranslation: boolean;
  onToggleInPlaceTranslation: () => void;
  targetLang: SupportedLocalLang;
  onChangeTargetLang: (lang: SupportedLocalLang) => void;
  onRetranslate: () => void;
  translationEngineNote: string | null;
  visionError: string | null;
  onClose: () => void;
  onNotify: (message: string) => void;
}

const PANEL_WIDTH = 368;
const PANEL_MAX_HEIGHT = 472;

const TARGET_LANG_OPTIONS: Array<{ value: SupportedLocalLang; label: string }> = [
  { value: 'auto', label: '智能互译' },
  { value: 'zh-CN', label: '简体中文' },
  { value: 'zh-TW', label: '繁體中文' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: '日本語' },
  { value: 'ko', label: '한국어' },
];

export function computeVisionCompanionPosition(
  selection: CaptureRect,
  viewport: { width: number; height: number }
): { left: number; top: number } {
  const gap = 14;
  const margin = 12;
  const estH = Math.min(PANEL_MAX_HEIGHT, Math.max(280, viewport.height - 32));

  // 1. 优先停靠在选区右侧（Snow Shot 默认伴侣窗口位置）
  let left = selection.x + selection.width + gap;
  if (left + PANEL_WIDTH + margin > viewport.width) {
    // 2. 右侧不足则停靠在选区左侧
    if (selection.x - PANEL_WIDTH - gap >= margin) {
      left = selection.x - PANEL_WIDTH - gap;
    } else {
      // 3. 全屏大选区时贴靠视口右内侧并避开底部浮动工具栏
      left = Math.max(margin, viewport.width - PANEL_WIDTH - margin);
    }
  }

  const top = Math.max(margin, Math.min(selection.y, viewport.height - estH - margin));
  return { left, top };
}

export const VisionCompanionPanel: React.FC<VisionCompanionPanelProps> = ({
  selection,
  viewport,
  activeTab,
  onChangeTab,
  ocrLoading,
  ocrResult,
  hoveredOcrLineIndex,
  onHoverOcrLine,
  onRunOcr,
  translateLoading,
  translationBlocks,
  onUpdateTranslationBlock,
  showInPlaceTranslation,
  onToggleInPlaceTranslation,
  targetLang,
  onChangeTargetLang,
  onRetranslate,
  translationEngineNote,
  visionError,
  onClose,
  onNotify,
}) => {
  const defaultPos = useMemo(
    () => computeVisionCompanionPosition(selection, viewport),
    [selection, viewport]
  );
  const [dragOffset, setDragOffset] = useState<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const dragStartRef = useRef<{
    startX: number;
    startY: number;
    origDx: number;
    origDy: number;
  } | null>(null);

  const [ocrFormat, setOcrFormat] = useState<OcrViewFormat>('plain');
  const [editableOcrText, setEditableOcrText] = useState<string>('');
  const [copiedFlag, setCopiedFlag] = useState<string | null>(null);

  useEffect(() => {
    if (!ocrResult) {
      setEditableOcrText('');
      return;
    }
    setEditableOcrText(ocrFormat === 'markdown' ? ocrResult.markdown : ocrResult.plainText);
  }, [ocrResult, ocrFormat]);

  // 提取识别文本中的链接便于一键复制
  const detectedUrls = useMemo(() => {
    const src = ocrResult?.plainText ?? '';
    if (!src) return [];
    const matches = src.match(/https?:\/\/[^\s)\]"'<>]+/gi) ?? [];
    return Array.from(new Set(matches)).slice(0, 4);
  }, [ocrResult?.plainText]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = dragStartRef.current;
      if (!drag) return;
      setDragOffset({
        dx: drag.origDx + (e.clientX - drag.startX),
        dy: drag.origDy + (e.clientY - drag.startY),
      });
    };
    const onUp = () => {
      dragStartRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const clampedLeft = Math.max(
    8,
    Math.min(viewport.width - PANEL_WIDTH - 8, defaultPos.left + dragOffset.dx)
  );
  const clampedTop = Math.max(
    8,
    Math.min(viewport.height - 220, defaultPos.top + dragOffset.dy)
  );

  const flashCopied = (tag: string, msg: string) => {
    setCopiedFlag(tag);
    onNotify(msg);
    window.setTimeout(() => {
      setCopiedFlag((prev) => (prev === tag ? null : prev));
    }, 1500);
  };

  const handleCopyText = async (text: string, tag: string, msg: string) => {
    if (!text.trim()) return;
    await navigator.clipboard?.writeText?.(text).catch(() => {});
    flashCopied(tag, msg);
  };

  const lineCount = ocrResult?.lines?.length ?? ocrResult?.paragraphs?.length ?? 0;
  const charCount = editableOcrText.trim().length;

  return (
    <aside
      role="region"
      aria-label="文字识别与双语翻译对照面板"
      data-testid="vision-companion-panel"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{
        left: clampedLeft,
        top: clampedTop,
        width: PANEL_WIDTH,
        maxHeight: Math.min(PANEL_MAX_HEIGHT, viewport.height - 24),
      }}
      className="fixed z-50 flex select-text flex-col overflow-hidden rounded-xl border border-slate-200/95 bg-white/98 text-slate-800 shadow-2xl backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/98 dark:text-slate-100"
    >
      {/* 顶部可拖拽标题栏 + 双标签切换（文字识别 / 双语翻译） */}
      <div
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('button,select')) return;
          e.preventDefault();
          dragStartRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origDx: dragOffset.dx,
            origDy: dragOffset.dy,
          };
        }}
        className="flex cursor-move select-none items-center justify-between gap-2 border-b border-slate-200/90 bg-slate-50/90 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/75"
      >
        <div
          role="tablist"
          aria-label="识别与翻译视图切换"
          className="flex items-center gap-1 rounded-lg bg-slate-200/75 p-0.5 dark:bg-slate-800/90"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ocr'}
            onClick={() => {
              onChangeTab('ocr');
              if (!ocrResult && !ocrLoading) {
                onRunOcr();
              }
            }}
            className={`flex h-6 cursor-pointer items-center gap-1 rounded-md px-2.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              activeTab === 'ocr'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            <ScanText className="h-3.5 w-3.5 text-sky-500" />
            <span>文字识别</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'translate'}
            onClick={() => {
              onChangeTab('translate');
              if (!translationBlocks && !translateLoading) {
                onRetranslate();
              }
            }}
            className={`flex h-6 cursor-pointer items-center gap-1 rounded-md px-2.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              activeTab === 'translate'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            <Languages className="h-3.5 w-3.5 text-indigo-500" />
            <span>双语翻译</span>
          </button>
        </div>

        <div className="flex items-center gap-1 text-slate-400">
          <GripHorizontal className="h-3.5 w-3.5 opacity-65" aria-hidden="true" />
          <button
            type="button"
            aria-label="关闭识别与翻译面板"
            onClick={onClose}
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 错误横幅（若存在） */}
      {visionError && (
        <div
          data-testid="vision-error-banner"
          className="border-b border-amber-500/30 bg-amber-50/90 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
        >
          {visionError}
        </div>
      )}

      {/* ==================== 标签页 1：文字识别 (OCR) ==================== */}
      {activeTab === 'ocr' && (
        <div data-testid="ocr-result-panel" className="flex min-h-0 flex-1 flex-col">
          {/* 工具副栏：排版模式切换 + 统计 */}
          <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 px-3 py-1.5 dark:border-slate-800/80">
            <div className="flex items-center gap-0.5 rounded-md bg-slate-100 p-0.5 dark:bg-slate-800/80">
              {(
                [
                  { id: 'plain', label: '智能段落' },
                  { id: 'markdown', label: 'Markdown' },
                  { id: 'lines', label: '图上逐行' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setOcrFormat(item.id)}
                  className={`cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                    ocrFormat === item.id
                      ? 'bg-white text-sky-700 shadow-2xs dark:bg-slate-900 dark:text-sky-300'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5 text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
              <span>{lineCount} 行</span>
              <span aria-hidden="true">·</span>
              <span>{charCount} 字</span>
            </div>
          </div>

          {/* 主体内容区 */}
          <div className="min-h-[180px] flex-1 overflow-y-auto p-3">
            {ocrLoading ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="h-5 w-5 animate-spin text-sky-500" />
                <span>正在执行超分双引擎文字识别...</span>
              </div>
            ) : !ocrResult || (!ocrResult.plainText.trim() && (ocrResult.lines?.length ?? 0) === 0) ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-center text-xs text-slate-500 dark:text-slate-400">
                <span>选区内暂未识别到清晰文字</span>
                <button
                  type="button"
                  onClick={onRunOcr}
                  className="cursor-pointer rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  重新识别
                </button>
              </div>
            ) : ocrFormat === 'lines' && ocrResult.lines && ocrResult.lines.length > 0 ? (
              <div className="space-y-1">
                <div className="mb-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                  悬停与截图上文字框联动高亮，单击任一行即刻复制
                </div>
                {ocrResult.lines.map((ln, idx) => {
                  const active = hoveredOcrLineIndex === idx;
                  return (
                    <button
                      key={`${idx}_${ln.x}_${ln.y}`}
                      type="button"
                      onMouseEnter={() => onHoverOcrLine(idx)}
                      onMouseLeave={() => onHoverOcrLine(null)}
                      onClick={() =>
                        void handleCopyText(
                          ln.text,
                          `line_${idx}`,
                          `已复制第 ${idx + 1} 行文字`
                        )
                      }
                      className={`flex w-full cursor-pointer items-start justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors ${
                        active
                          ? 'border-sky-400 bg-sky-50/90 text-slate-900 dark:border-sky-500/70 dark:bg-sky-500/15 dark:text-white'
                          : 'border-slate-200/80 bg-slate-50/60 text-slate-700 hover:border-slate-300 hover:bg-slate-100/80 dark:border-slate-800 dark:bg-slate-950/50 dark:text-slate-200 dark:hover:border-slate-700'
                      }`}
                    >
                      <span className="min-w-0 flex-1 break-words leading-relaxed">
                        {ln.text}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-slate-400">
                        {copiedFlag === `line_${idx}` ? '已复制' : `#${idx + 1}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <textarea
                aria-label="OCR 识别结果可编辑文本框"
                value={editableOcrText}
                onChange={(e) => setEditableOcrText(e.target.value)}
                rows={8}
                className="h-48 w-full resize-y rounded-lg border border-slate-200 bg-slate-50/80 p-2.5 font-mono text-xs leading-relaxed text-slate-800 outline-none focus:border-sky-500 dark:border-slate-800 dark:bg-slate-950/85 dark:text-slate-100 dark:focus:border-sky-400"
              />
            )}

            {/* 检测到的 URL 快捷复制 */}
            {detectedUrls.length > 0 && (
              <div className="mt-2.5 space-y-1 border-t border-slate-200/80 pt-2 dark:border-slate-800">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  识别到链接（点击复制）
                </div>
                {detectedUrls.map((url) => (
                  <button
                    key={url}
                    type="button"
                    onClick={() => void handleCopyText(url, url, '已复制识别到的链接')}
                    className="flex w-full cursor-pointer items-center gap-1.5 rounded border border-slate-200/80 px-2 py-1 text-left text-[11px] text-sky-600 hover:bg-sky-500/10 dark:border-slate-800 dark:text-sky-400"
                  >
                    <Link2 className="h-3 w-3 shrink-0" />
                    <span className="truncate">{url}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* OCR 底部操作栏：一键转翻译 + 复制全文 */}
          <div className="flex items-center justify-between gap-2 border-t border-slate-200/90 bg-slate-50/80 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/80">
            <button
              type="button"
              disabled={ocrLoading || !ocrResult}
              onClick={() => {
                onChangeTab('translate');
                onRetranslate();
              }}
              className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium whitespace-nowrap shrink-0 text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-default disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Languages className="h-3.5 w-3.5 text-indigo-500" />
              <span>一键翻译</span>
            </button>

            <button
              type="button"
              disabled={!editableOcrText.trim()}
              onClick={() =>
                void handleCopyText(
                  editableOcrText,
                  'ocr_all',
                  ocrFormat === 'markdown' ? '已复制 Markdown 识别文本' : '已复制全部识别文本'
                )
              }
              className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md bg-sky-600 px-3 text-xs font-semibold whitespace-nowrap shrink-0 text-white transition-colors hover:bg-sky-500 disabled:cursor-default disabled:opacity-40"
            >
              {copiedFlag === 'ocr_all' ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{copiedFlag === 'ocr_all' ? '已复制' : '复制全文'}</span>
            </button>
          </div>
        </div>
      )}

      {/* ==================== 标签页 2：双语翻译 (Translate) ==================== */}
      {activeTab === 'translate' && (
        <div data-testid="translation-control-strip" className="flex min-h-0 flex-1 flex-col">
          {/* 翻译工具副栏：目标语种 + 原位覆盖开关 + 重试 */}
          <div className="flex items-center justify-between gap-1.5 border-b border-slate-200/80 px-3 py-1.5 dark:border-slate-800/80">
            <div className="flex items-center gap-1.5">
              <select
                aria-label="翻译目标语言"
                value={targetLang}
                onChange={(e) => onChangeTargetLang(e.target.value as SupportedLocalLang)}
                className="h-6 cursor-pointer rounded-md border border-slate-300 bg-white px-2 text-xs font-medium text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              >
                {TARGET_LANG_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value} className="dark:bg-slate-900">
                    {opt.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                aria-label="重新翻译"
                title="重新翻译当前选区"
                disabled={translateLoading}
                onClick={onRetranslate}
                className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md border border-slate-200 text-slate-600 transition-colors hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <RefreshCw className={`h-3 w-3 ${translateLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <button
              type="button"
              onClick={onToggleInPlaceTranslation}
              className={`flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                showInPlaceTranslation
                  ? 'bg-indigo-500/15 text-indigo-700 hover:bg-indigo-500/25 dark:text-indigo-300'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {showInPlaceTranslation ? (
                <>
                  <Eye className="h-3 w-3" />
                  <span>原位覆盖开启</span>
                </>
              ) : (
                <>
                  <EyeOff className="h-3 w-3" />
                  <span>当前显示原图</span>
                </>
              )}
            </button>
          </div>

          {/* 引擎与条数静默元数据 */}
          {translationBlocks && translationBlocks.length > 0 && (
            <div className="flex items-center gap-1.5 border-b border-slate-200/60 px-3 py-1 text-[11px] text-slate-500 dark:border-slate-800/60 dark:text-slate-400">
              <span className="tabular-nums">共 {translationBlocks.length} 处文本</span>
              {translationEngineNote && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{translationEngineNote}</span>
                </>
              )}
            </div>
          )}

          {/* 双语对照可编辑列表（修改任意译文实时同步到截图原位覆盖层！） */}
          <div className="min-h-[180px] flex-1 space-y-2 overflow-y-auto p-3">
            {translateLoading ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
                <span>正在识别并翻译选区文字...</span>
              </div>
            ) : !translationBlocks || translationBlocks.length === 0 ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-center text-xs text-slate-500 dark:text-slate-400">
                <span>选区内暂未检测到可翻译的文字段落</span>
                <button
                  type="button"
                  onClick={onRetranslate}
                  className="cursor-pointer rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  重试翻译
                </button>
              </div>
            ) : (
              translationBlocks.map((blk, idx) => (
                <div
                  key={`${idx}_${blk.box.join('_')}`}
                  className="rounded-lg border border-slate-200/85 bg-slate-50/65 p-2 dark:border-slate-800 dark:bg-slate-950/60"
                >
                  <div className="mb-1 flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 break-words text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                      {blk.original}
                    </div>
                    <button
                      type="button"
                      aria-label={`复制第 ${idx + 1} 段译文`}
                      onClick={() =>
                        void handleCopyText(
                          blk.translated,
                          `tr_${idx}`,
                          `已复制第 ${idx + 1} 段译文`
                        )
                      }
                      className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[10px] text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
                    >
                      {copiedFlag === `tr_${idx}` ? '已复制' : '复制'}
                    </button>
                  </div>
                  <input
                    type="text"
                    aria-label={`编辑第 ${idx + 1} 段译文`}
                    value={blk.translated}
                    onChange={(e) => onUpdateTranslationBlock(idx, e.target.value)}
                    className="w-full rounded border border-transparent bg-white/90 px-2 py-1 text-xs font-medium text-slate-900 outline-none transition-colors focus:border-indigo-500 dark:bg-slate-900/90 dark:text-slate-100 dark:focus:border-indigo-400"
                  />
                </div>
              ))
            )}
          </div>

          {/* 翻译底部操作栏：复制双语对照 + 复制全部译文 */}
          <div className="flex items-center justify-between gap-2 border-t border-slate-200/90 bg-slate-50/80 px-3 py-2 dark:border-slate-800 dark:bg-slate-950/80">
            <button
              type="button"
              disabled={!translationBlocks || translationBlocks.length === 0}
              onClick={() => {
                if (!translationBlocks) return;
                const bilingual = translationBlocks
                  .map((b) => `${b.original}\n${b.translated}`)
                  .join('\n\n');
                void handleCopyText(bilingual, 'tr_bilingual', '已复制双语对照文本');
              }}
              className="flex h-7 cursor-pointer items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 text-xs font-medium whitespace-nowrap shrink-0 text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-default disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <span>{copiedFlag === 'tr_bilingual' ? '已复制双语' : '复制双语对照'}</span>
            </button>

            <button
              type="button"
              disabled={!translationBlocks || translationBlocks.length === 0}
              onClick={() => {
                if (!translationBlocks) return;
                const allTranslated = translationBlocks.map((b) => b.translated).join('\n');
                void handleCopyText(allTranslated, 'tr_all', '已复制全部译文');
              }}
              className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md bg-indigo-600 px-3 text-xs font-semibold whitespace-nowrap shrink-0 text-white transition-colors hover:bg-indigo-500 disabled:cursor-default disabled:opacity-40"
            >
              {copiedFlag === 'tr_all' ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{copiedFlag === 'tr_all' ? '已复制' : '复制全部译文'}</span>
            </button>
          </div>
        </div>
      )}
    </aside>
  );
};
