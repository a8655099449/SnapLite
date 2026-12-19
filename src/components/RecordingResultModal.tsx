import React from 'react';
import {
  Copy,
  Download,
  FolderOpen,
  Pin,
  Trash2,
  X,
} from 'lucide-react';
import type { RecordingResult } from '../types/snaplite';
import { formatBytes, formatDurationMs } from '../utils/naming';

interface RecordingResultModalProps {
  result: RecordingResult;
  onSaveAs: (result: RecordingResult) => void;
  onCopyPath: (filePath: string) => void;
  onOpenFolder: (filePath: string) => void;
  onPinResult?: (result: RecordingResult) => void;
  onDiscard: (result: RecordingResult) => void;
  onClose: () => void;
}

export const RecordingResultModal: React.FC<RecordingResultModalProps> = ({
  result,
  onSaveAs,
  onCopyPath,
  onOpenFolder,
  onPinResult,
  onDiscard,
  onClose,
}) => {
  return (
    <div
      role="dialog"
      aria-label="录制结果预览窗口"
      data-testid="recording-result-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
    >
      <div className="w-full max-w-xl overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100">
        {/* 头部 */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <div>
            <h2 className="text-sm font-semibold">
              {result.format === 'gif' ? 'GIF 动图录制完成' : 'MP4 视频录制完成'}
            </h2>
            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
              <span>
                {result.width} × {result.height}
              </span>
              <span aria-hidden="true">·</span>
              <span>{formatDurationMs(result.durationMs)}</span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(result.sizeBytes)}</span>
            </div>
          </div>

          <button
            type="button"
            aria-label="关闭录制预览窗口"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 媒体即时回放区 */}
        <div className="flex max-h-[360px] min-h-[200px] items-center justify-center bg-slate-950 p-4">
          {result.format === 'gif' && result.previewUrl ? (
            <img
              src={result.previewUrl}
              alt="GIF 录制结果回放"
              referrerPolicy="no-referrer"
              className="max-h-[320px] max-w-full rounded border border-slate-800 object-contain"
            />
          ) : result.previewUrl ? (
            <video
              src={result.previewUrl}
              controls
              autoPlay
              loop
              muted
              playsInline
              className="max-h-[320px] max-w-full rounded border border-slate-800 object-contain"
            />
          ) : (
            <div className="text-xs text-slate-400">录制文件已写入：{result.filePath}</div>
          )}
        </div>

        {/* 文件路径展示条 */}
        <div className="border-t border-slate-200 bg-slate-50 px-5 py-2.5 dark:border-slate-800 dark:bg-slate-950/60">
          <div className="flex items-center justify-between gap-3">
            <code className="truncate text-[11px] text-slate-600 dark:text-slate-400">
              {result.filePath}
            </code>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => onCopyPath(result.filePath)}
                className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Copy className="h-3.5 w-3.5" />
                <span>复制路径</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenFolder(result.filePath)}
                className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>打开所在文件夹</span>
              </button>
            </div>
          </div>
        </div>

        {/* 底部操作栏 */}
        <div className="flex items-center justify-between border-t border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <button
            type="button"
            onClick={() => onDiscard(result)}
            className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>丢弃此录制</span>
          </button>

          <div className="flex items-center gap-2">
            {result.format === 'gif' && onPinResult && (
              <button
                type="button"
                onClick={() => onPinResult(result)}
                className="flex items-center gap-1.5 rounded-lg border border-slate-300 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Pin className="h-3.5 w-3.5 text-sky-500" />
                <span>贴到屏幕</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onSaveAs(result)}
              className="flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500"
            >
              <Download className="h-3.5 w-3.5" />
              <span>一键另存为 (.{result.format})</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
