import React, { useEffect, useState } from 'react';
import {
  GripVertical,
  Mic,
  MicOff,
  MousePointer,
  Pause,
  Play,
  Square,
  Trash2,
} from 'lucide-react';
import type { CaptureRect, RecordingFormat } from '../types/snaplite';
import { formatBytes, formatDurationMs } from '../utils/naming';

export type RecordingLifecyclePhase = 'ready' | 'countdown' | 'recording' | 'paused';

interface RecordingOverlayProps {
  mode: RecordingFormat;
  rect: CaptureRect;
  phase: RecordingLifecyclePhase;
  countdownLeft: number;
  elapsedMs: number;
  estimatedBytes: number;
  fps: number;
  gifScale: 1 | 0.75 | 0.5;
  showCursor: boolean;
  recordAudio: boolean;
  onChangeMode: (mode: RecordingFormat) => void;
  onChangeFps: (fps: number) => void;
  onChangeGifScale: (scale: 1 | 0.75 | 0.5) => void;
  onToggleCursor: () => void;
  onToggleAudio: () => void;
  onStartNow: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onDiscard: () => void;
}

export const RecordingOverlay: React.FC<RecordingOverlayProps> = ({
  mode,
  rect,
  phase,
  countdownLeft,
  elapsedMs,
  estimatedBytes,
  fps,
  gifScale,
  showCursor,
  recordAudio,
  onChangeMode,
  onChangeFps,
  onChangeGifScale,
  onToggleCursor,
  onToggleAudio,
  onStartNow,
  onPause,
  onResume,
  onStop,
  onDiscard,
}) => {
  // 默认将悬浮录制控制胶囊放在选区外部下方或上方，絕不遮挡选区内容，且支持自由拖动
  const [capsulePos, setCapsulePos] = useState(() => {
    const capsuleW = 540;
    const preferredX = Math.max(
      12,
      Math.min(rect.x + rect.width - capsuleW, window.innerWidth - capsuleW - 12)
    );
    const belowY = rect.y + rect.height + 12;
    const aboveY = rect.y - 58;
    const preferredY =
      belowY + 52 < window.innerHeight
        ? belowY
        : aboveY >= 12
          ? aboveY
          : Math.max(12, window.innerHeight - 66);
    return { x: preferredX, y: preferredY };
  });

  const [dragStart, setDragStart] = useState<{
    mx: number;
    my: number;
    ox: number;
    oy: number;
  } | null>(null);

  useEffect(() => {
    if (!dragStart) return;
    const onMove = (e: MouseEvent) => {
      const nx = Math.max(
        8,
        Math.min(window.innerWidth - 320, dragStart.ox + (e.clientX - dragStart.mx))
      );
      const ny = Math.max(
        8,
        Math.min(window.innerHeight - 54, dragStart.oy + (e.clientY - dragStart.my))
      );
      setCapsulePos({ x: nx, y: ny });
    };
    const onUp = () => setDragStart(null);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [dragStart]);

  const isStarted = phase === 'recording' || phase === 'paused';

  return (
    <>
      {/* 仅保留可点击穿透的极细录制边框（pointer-events-none，零全屏 Canvas 性能开销） */}
      <div
        data-testid="recording-region-frame"
        style={{
          left: rect.x - 2,
          top: rect.y - 2,
          width: rect.width + 4,
          height: rect.height + 4,
        }}
        className={`pointer-events-none fixed z-40 rounded-xs border-2 ${
          phase === 'recording'
            ? 'border-rose-500'
            : phase === 'paused'
              ? 'border-amber-400 border-dashed'
              : 'border-sky-400'
        }`}
      >
        {/* 选区左上角细尺寸提示 */}
        <div className="absolute -top-6 left-0 rounded bg-slate-900/90 px-2 py-0.5 font-mono text-[11px] tabular-nums text-slate-200">
          {mode.toUpperCase()} · {rect.width} × {rect.height}
          {mode === 'gif' && gifScale !== 1
            ? ` → ${Math.round(rect.width * gifScale)} × ${Math.round(rect.height * gifScale)}`
            : ''}
        </div>

        {/* 倒计时中心半透明数字提示 */}
        {phase === 'countdown' && (
          <div className="flex h-full w-full items-center justify-center bg-slate-950/25">
            <div className="flex h-20 w-20 items-center justify-center rounded-2xl border border-slate-700 bg-slate-900/90 font-mono text-4xl font-bold tabular-nums text-white shadow-2xl">
              {countdownLeft}
            </div>
          </div>
        )}
      </div>

      {/* 可自由拖动悬浮控制胶囊 */}
      <div
        role="region"
        aria-label="选框录制悬浮控制胶囊"
        data-testid="recording-control-capsule"
        style={{ left: capsulePos.x, top: capsulePos.y }}
        className="fixed z-50 flex flex-wrap items-center gap-2 rounded-xl border border-slate-300/90 bg-white/95 px-3 py-2 text-xs text-slate-800 shadow-2xl backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:text-slate-100"
      >
        {/* 拖拽手柄 */}
        <div
          aria-label="拖动录制控制条"
          onMouseDown={(e) => {
            e.preventDefault();
            setDragStart({
              mx: e.clientX,
              my: e.clientY,
              ox: capsulePos.x,
              oy: capsulePos.y,
            });
          }}
          className="flex cursor-grab items-center text-slate-400 hover:text-slate-600 active:cursor-grabbing dark:hover:text-slate-200"
        >
          <GripVertical className="h-4 w-4" />
        </div>

        {/* 格式标识与切换（录制开始前可一键切换 MP4 / GIF） */}
        {!isStarted ? (
          <div className="flex items-center rounded-md bg-slate-100 p-0.5 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => onChangeMode('mp4')}
              className={`rounded px-2 py-1 font-mono text-[11px] font-semibold transition-colors ${
                mode === 'mp4'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400'
              }`}
            >
              MP4
            </button>
            <button
              type="button"
              onClick={() => onChangeMode('gif')}
              className={`rounded px-2 py-1 font-mono text-[11px] font-semibold transition-colors ${
                mode === 'gif'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400'
              }`}
            >
              GIF
            </button>
          </div>
        ) : (
          <span className="font-mono text-xs font-bold tracking-tight text-rose-600 dark:text-rose-400">
            {phase === 'paused' ? `${mode.toUpperCase()} 已暂停` : `REC · ${mode.toUpperCase()}`}
          </span>
        )}

        {/* 实时计时器与预计体积（仅在录制或暂停中显示） */}
        {isStarted && (
          <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
            <span className="font-semibold">{formatDurationMs(elapsedMs)}</span>
            <span aria-hidden="true" className="text-slate-400">
              ·
            </span>
            <span className="text-slate-500 dark:text-slate-400">
              约 {formatBytes(estimatedBytes)}
            </span>
          </div>
        )}

        {/* GIF 专属参数选择：帧率 (10 / 15 / 20 fps) 与缩放比例 (100% / 75% / 50%) */}
        {mode === 'gif' && !isStarted && (
          <>
            <div className="h-4 w-px bg-slate-200 dark:bg-slate-700" />
            <label className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
              <span>帧率</span>
              <select
                aria-label="GIF 录制帧率"
                value={fps}
                onChange={(e) => onChangeFps(Number(e.target.value))}
                className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value={10}>10 fps</option>
                <option value={15}>15 fps</option>
                <option value={20}>20 fps</option>
              </select>
            </label>

            <label className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
              <span>尺寸</span>
              <select
                aria-label="GIF 缩放比例"
                value={gifScale}
                onChange={(e) => onChangeGifScale(Number(e.target.value) as 1 | 0.75 | 0.5)}
                className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value={1}>100%</option>
                <option value={0.75}>75%</option>
                <option value={0.5}>50%</option>
              </select>
            </label>
          </>
        )}

        <div className="h-4 w-px bg-slate-200 dark:bg-slate-700" />

        {/* 快捷开关：显示光标；音频开关在 GIF 模式下自动隐藏 */}
        <button
          type="button"
          aria-label="切换录制鼠标光标"
          title={showCursor ? '包含鼠标光标：开启' : '包含鼠标光标：关闭'}
          disabled={isStarted}
          onClick={onToggleCursor}
          className={`flex h-7 items-center gap-1 rounded-md px-2 text-[11px] whitespace-nowrap shrink-0 transition-colors disabled:opacity-50 ${
            showCursor
              ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
              : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
          }`}
        >
          <MousePointer className="h-3.5 w-3.5" />
          <span>光标</span>
        </button>

        {mode === 'mp4' && (
          <button
            type="button"
            aria-label="切换录制系统声音与麦克风"
            title={recordAudio ? '录制声音：开启' : '录制声音：关闭'}
            disabled={isStarted}
            onClick={onToggleAudio}
            className={`flex h-7 items-center gap-1 rounded-md px-2 text-[11px] whitespace-nowrap shrink-0 transition-colors disabled:opacity-50 ${
              recordAudio
                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
            }`}
          >
            {recordAudio ? <Mic className="h-3.5 w-3.5" /> : <MicOff className="h-3.5 w-3.5" />}
            <span>声音</span>
          </button>
        )}

        <div className="h-4 w-px bg-slate-200 dark:bg-slate-700" />

        {/* 录制控制主按钮 */}
        {phase === 'ready' && (
          <button
            type="button"
            aria-label="开始录制"
            onClick={onStartNow}
            className="flex h-7 items-center gap-1.5 rounded-md bg-rose-600 px-3 text-xs font-medium whitespace-nowrap shrink-0 text-white transition-colors hover:bg-rose-500"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            <span>开始录制</span>
          </button>
        )}

        {phase === 'recording' && (
          <>
            <button
              type="button"
              aria-label="暂停录制"
              onClick={onPause}
              className="flex h-7 items-center gap-1 rounded-md bg-slate-100 px-2.5 text-xs font-medium whitespace-nowrap shrink-0 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <Pause className="h-3.5 w-3.5" />
              <span>暂停</span>
            </button>
            <button
              type="button"
              aria-label="停止并完成录制"
              onClick={onStop}
              className="flex h-7 items-center gap-1 rounded-md bg-rose-600 px-3 text-xs font-medium whitespace-nowrap shrink-0 text-white hover:bg-rose-500"
            >
              <Square className="h-3 w-3 fill-current" />
              <span>停止</span>
            </button>
          </>
        )}

        {phase === 'paused' && (
          <>
            <button
              type="button"
              aria-label="继续录制"
              onClick={onResume}
              className="flex h-7 items-center gap-1 rounded-md bg-sky-600 px-2.5 text-xs font-medium whitespace-nowrap shrink-0 text-white hover:bg-sky-500"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              <span>继续</span>
            </button>
            <button
              type="button"
              aria-label="停止并完成录制"
              onClick={onStop}
              className="flex h-7 items-center gap-1 rounded-md bg-rose-600 px-3 text-xs font-medium whitespace-nowrap shrink-0 text-white hover:bg-rose-500"
            >
              <Square className="h-3 w-3 fill-current" />
              <span>完成</span>
            </button>
          </>
        )}

        <button
          type="button"
          aria-label="放弃当前录制"
          title="放弃录制"
          onClick={onDiscard}
          className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-rose-500/10 hover:text-rose-500"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </>
  );
};
