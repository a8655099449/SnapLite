import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  FolderOpen,
  Pin,
  X,
} from 'lucide-react';
import type { RecordingResult } from '../types/snaplite';
import { formatBytes, formatDurationMs } from '../utils/naming';

export const RECORDING_RESULT_TOAST_WIDTH = 324;
export const RECORDING_RESULT_TOAST_HEIGHT = 104;
export const RECORDING_RESULT_AUTO_CLOSE_MS = 5000;

interface RecordingResultModalProps {
  result: RecordingResult;
  isDesktopOverlay?: boolean;
  onSaveAs: (result: RecordingResult) => void;
  onCopyPath: (filePath: string) => void;
  onOpenFolder: (filePath: string) => void;
  onPinResult?: (result: RecordingResult) => void;
  onDiscard: (result: RecordingResult) => void;
  onClose: () => void;
}

export const RecordingResultModal: React.FC<RecordingResultModalProps> = ({
  result,
  isDesktopOverlay = false,
  onCopyPath,
  onOpenFolder,
  onPinResult,
  onClose,
}) => {
  const [hovered, setHovered] = useState(false);
  const [mounted, setMounted] = useState(false);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // 每次新录制结果到来时重置入场动画与悬停态
  useEffect(() => {
    setHovered(false);
    setMounted(false);
    const raf = window.requestAnimationFrame(() => setMounted(true));
    return () => window.cancelAnimationFrame(raf);
  }, [result.sessionId, result.filePath]);

  // 5 秒自动关闭（鼠标悬停时暂停倒计时，移开后继续；使用 ref 防止父组件重绘意外重置定时器）
  useEffect(() => {
    if (hovered) return;
    const timer = window.setTimeout(() => {
      onCloseRef.current();
    }, RECORDING_RESULT_AUTO_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [hovered, result.sessionId, result.filePath]);

  const previewImg = result.thumbnailUrl || (result.format === 'gif' ? result.previewUrl : undefined);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="录制完成通知"
      data-testid="recording-result-modal"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={
        isDesktopOverlay
          ? 'h-screen w-screen overflow-hidden bg-transparent p-0'
          : 'fixed right-4 top-4 z-50 w-[324px]'
      }
    >
      <div
        className={`relative flex h-[104px] w-full flex-col justify-between overflow-hidden rounded-xl border border-slate-200/90 bg-white/97 p-3 text-slate-900 shadow-2xl transition-all duration-200 ease-out dark:border-slate-700/90 dark:bg-slate-900/97 dark:text-slate-100 ${
          mounted ? 'translate-y-0 scale-100 opacity-100' : '-translate-y-1.5 scale-90 opacity-0'
        }`}
      >
        {/* 主体信息行：缩略图 + 标题元数据 + 关闭 */}
        <div className="flex items-center gap-2.5">
          <div className="h-11 w-16 shrink-0 overflow-hidden rounded-md border border-slate-200 bg-slate-950 dark:border-slate-700">
            {previewImg ? (
              <img
                src={previewImg}
                alt="录制缩略图"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center font-mono text-[10px] font-semibold text-slate-400">
                {result.format.toUpperCase()}
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              <span className="truncate text-xs font-semibold">
                {result.format === 'gif' ? 'GIF 动图已保存' : 'MP4 视频已保存'}
              </span>
            </div>
            <div className="mt-0.5 flex items-center gap-1 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
              <span>
                {result.width}×{result.height}
              </span>
              <span aria-hidden="true">·</span>
              <span>{formatDurationMs(result.durationMs)}</span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(result.sizeBytes)}</span>
            </div>
          </div>

          <button
            type="button"
            aria-label="关闭录制完成通知"
            onClick={onClose}
            className="flex h-6 w-6 shrink-0 items-center justify-center self-start rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* 底部操作行：打开文件所在位置 + 复制路径 / 贴图 */}
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              onOpenFolder(result.filePath);
              onClose();
            }}
            className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-sky-500"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span>打开文件所在位置</span>
          </button>

          <button
            type="button"
            aria-label="复制文件路径"
            title="复制文件路径"
            onClick={() => onCopyPath(result.filePath)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <Copy className="h-3.5 w-3.5" />
          </button>

          {result.format === 'gif' && onPinResult && (
            <button
              type="button"
              aria-label="贴到屏幕"
              title="贴到屏幕"
              onClick={() => onPinResult(result)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-sky-600 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:text-sky-400 dark:hover:bg-slate-800"
            >
              <Pin className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* 5s 自动关闭进度条（悬停暂停） */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-slate-200/70 dark:bg-slate-800">
          <div
            className="h-full origin-left bg-sky-500"
            style={{
              width: mounted && !hovered ? '0%' : '100%',
              transition:
                mounted && !hovered
                  ? `width ${RECORDING_RESULT_AUTO_CLOSE_MS}ms linear`
                  : 'none',
            }}
          />
        </div>
      </div>
    </div>
  );
};
