import React, { useEffect, useState } from 'react';
import {
  EyeOff,
  GripVertical,
  Mic,
  MicOff,
  MousePointer,
  Pause,
  Play,
  Square,
  X,
} from 'lucide-react';
import type { CaptureRect, RecordingFormat } from '../types/snaplite';
import { formatDurationMs } from '../utils/naming';

export type RecordingLifecyclePhase = 'ready' | 'countdown' | 'recording' | 'paused';

export const MINI_RECORDING_PILL_WIDTH = 324;
export const MINI_RECORDING_PILL_HEIGHT = 40;

export function computeInitialRecordingPillPosition(
  rect: CaptureRect,
  pillWidth: number,
  pillHeight: number,
  viewportWidth: number,
  viewportHeight: number
): { x: number; y: number } {
  const preferredX = Math.max(
    12,
    Math.min(rect.x + rect.width - pillWidth, viewportWidth - pillWidth - 12)
  );
  const belowY = rect.y + rect.height + 10;
  const aboveY = rect.y - pillHeight - 10;
  const preferredY =
    belowY + pillHeight + 8 <= viewportHeight
      ? belowY
      : aboveY >= 8
        ? aboveY
        : Math.max(12, viewportHeight - pillHeight - 14);
  return { x: Math.round(preferredX), y: Math.round(preferredY) };
}

interface RecordingOverlayProps {
  mode: RecordingFormat;
  rect: CaptureRect;
  phase: RecordingLifecyclePhase;
  countdownLeft: number;
  elapsedMs: number;
  fps: number;
  gifScale: 1 | 0.75 | 0.5;
  showCursor: boolean;
  recordAudio: boolean;
  silentHidden: boolean;
  stopShortcutLabel: string;
  pauseShortcutLabel?: string;
  isDesktopOverlay?: boolean;
  onChangeMode: (mode: RecordingFormat) => void;
  onChangeFps: (fps: number) => void;
  onChangeGifScale: (scale: 1 | 0.75 | 0.5) => void;
  onToggleCursor: () => void;
  onToggleAudio: () => void;
  onToggleSilentHidden: () => void;
  onTogglePause: () => void;
  onStartNow: () => void;
  onStop: () => void;
  onDiscard: () => void;
}

export const RecordingOverlay: React.FC<RecordingOverlayProps> = ({
  mode,
  rect,
  phase,
  countdownLeft,
  elapsedMs,
  fps,
  gifScale,
  showCursor,
  recordAudio,
  silentHidden,
  stopShortcutLabel,
  pauseShortcutLabel = 'F8',
  isDesktopOverlay = false,
  onChangeMode,
  onChangeFps,
  onChangeGifScale,
  onToggleCursor,
  onToggleAudio,
  onToggleSilentHidden,
  onTogglePause,
  onStartNow,
  onStop,
  onDiscard,
}) => {
  const isStarted = phase === 'recording' || phase === 'paused';
  const isPaused = phase === 'paused';
  const cleanStopKey = stopShortcutLabel.trim();
  const cleanPauseKey = pauseShortcutLabel.trim();
  const stopSuffix = cleanStopKey ? ` (${cleanStopKey})` : '';
  const pauseSuffix = cleanPauseKey ? ` (${cleanPauseKey})` : '';
  const stopHintText = cleanStopKey ? `随时按 ${cleanStopKey} 结束录制` : '可随时右键托盘结束录制';

  const [capsulePos, setCapsulePos] = useState(() =>
    computeInitialRecordingPillPosition(
      rect,
      isStarted ? MINI_RECORDING_PILL_WIDTH : 480,
      MINI_RECORDING_PILL_HEIGHT,
      window.innerWidth,
      window.innerHeight
    )
  );

  const [dragStart, setDragStart] = useState<{
    mx: number;
    my: number;
    ox: number;
    oy: number;
  } | null>(null);

  useEffect(() => {
    if (!dragStart || isDesktopOverlay) return;
    const onMove = (e: MouseEvent) => {
      const nx = Math.max(
        8,
        Math.min(window.innerWidth - MINI_RECORDING_PILL_WIDTH, dragStart.ox + (e.clientX - dragStart.mx))
      );
      const ny = Math.max(
        8,
        Math.min(window.innerHeight - MINI_RECORDING_PILL_HEIGHT - 4, dragStart.oy + (e.clientY - dragStart.my))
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
  }, [dragStart, isDesktopOverlay]);

  // 纯静默录制态：零屏幕选框与悬浮面板干扰（桌面端窗口已隐藏并用红色托盘+启动卡片提示；Web 预览保留右下角状态微标）
  if (isStarted && silentHidden) {
    if (isDesktopOverlay) {
      return null;
    }
    return (
      <div
        role="region"
        aria-label="静默录制状态微标"
        data-testid="silent-recording-indicator"
        className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-lg border border-slate-700/80 bg-slate-900/92 px-2.5 py-1.5 text-xs text-slate-200 shadow-lg backdrop-blur-md"
      >
        <span
          className={`h-2 w-2 rounded-full ${
            isPaused ? 'bg-amber-400' : 'bg-rose-500 animate-pulse'
          }`}
        />
        <span className="font-medium whitespace-nowrap">
          {isPaused ? '已暂停' : '静默录制中'}
        </span>
        <span className="font-mono tabular-nums">{formatDurationMs(elapsedMs)}</span>
        <button
          type="button"
          aria-label={isPaused ? '继续录制' : '暂停录制'}
          onClick={onTogglePause}
          className="rounded bg-slate-700 px-2 py-0.5 font-medium text-slate-100 hover:bg-slate-600 whitespace-nowrap"
        >
          {isPaused ? `继续${pauseSuffix}` : `暂停${pauseSuffix}`}
        </button>
        <button
          type="button"
          aria-label="停止并完成录制"
          onClick={onStop}
          className="rounded bg-rose-600 px-2 py-0.5 font-medium text-white hover:bg-rose-500 whitespace-nowrap"
        >
          停止{stopSuffix}
        </button>
      </div>
    );
  }

  // 桌面端已开录的迷你胶囊窗口模式：整个 324x40 小窗即控制条本身，包含状态指示、暂停(F8)、停止与静默隐藏
  if (isStarted && isDesktopOverlay) {
    return (
      <div
        role="region"
        aria-label="选框录制迷你停止条"
        data-testid="recording-control-capsule"
        className="flex h-screen w-screen select-none items-center justify-between gap-2 rounded-lg border border-slate-700/90 bg-slate-900/96 px-2.5 text-xs text-slate-100 shadow-xl"
      >
        <div className="flex items-center gap-1.5 font-mono tabular-nums">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              isPaused ? 'bg-amber-400' : 'bg-rose-500 animate-pulse'
            }`}
          />
          <span className="font-semibold">{formatDurationMs(elapsedMs)}</span>
          <span className="text-[10px] text-slate-400 whitespace-nowrap">
            {isPaused ? '已暂停' : mode.toUpperCase()}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label={isPaused ? '继续录制' : '暂停录制'}
            onClick={onTogglePause}
            className={`flex h-6 items-center gap-1 rounded px-2 text-xs font-medium whitespace-nowrap transition-colors ${
              isPaused
                ? 'bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
            }`}
          >
            {isPaused ? <Play className="h-2.5 w-2.5 fill-current" /> : <Pause className="h-2.5 w-2.5 fill-current" />}
            <span>{isPaused ? `继续${pauseSuffix}` : `暂停${pauseSuffix}`}</span>
          </button>

          <button
            type="button"
            aria-label="停止并完成录制"
            onClick={onStop}
            className="flex h-6 items-center gap-1 rounded bg-rose-600 px-2.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-rose-500"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
            <span>停止</span>
          </button>

          <button
            type="button"
            aria-label="隐藏控制条进入纯静默录制"
            title={`隐藏控制条（${stopHintText}）`}
            onClick={onToggleSilentHidden}
            className="flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
          >
            <EyeOff className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* 选区预览细框：录制中保留清晰可见但不刺眼的虚线框，暂停时切换琥珀色 */}
      <div
        data-testid="recording-region-frame"
        style={{
          left: rect.x - 1,
          top: rect.y - 1,
          width: rect.width + 2,
          height: rect.height + 2,
        }}
        className={`pointer-events-none fixed z-40 rounded-xs border ${
          isStarted
            ? isPaused
              ? 'border-dashed border-amber-400/80'
              : 'border-dashed border-rose-400/75'
            : 'border-sky-400'
        }`}
      >
        {!isStarted && (
          <div className="absolute -top-6 left-0 rounded bg-slate-900/90 px-2 py-0.5 font-mono text-[11px] tabular-nums text-slate-200">
            {mode.toUpperCase()} · {rect.width} × {rect.height}
            {mode === 'gif' && gifScale !== 1
              ? ` → ${Math.round(rect.width * gifScale)} × ${Math.round(rect.height * gifScale)}`
              : ''}
          </div>
        )}

        {phase === 'countdown' && (
          <div className="flex h-full w-full items-center justify-center bg-slate-950/20">
            <div className="flex h-16 w-16 items-center justify-center rounded-xl border border-slate-700 bg-slate-900/90 font-mono text-3xl font-bold tabular-nums text-white shadow-xl">
              {countdownLeft}
            </div>
          </div>
        )}
      </div>

      {/* 极简悬浮控制条：录制开始后收敛为紧凑胶囊并显示录制中/已暂停状态 */}
      <div
        role="region"
        aria-label="选框录制悬浮控制胶囊"
        data-testid="recording-control-capsule"
        style={{ left: capsulePos.x, top: capsulePos.y }}
        className="fixed z-50 flex items-center gap-1.5 rounded-lg border border-slate-300/90 bg-white/95 px-2.5 py-1.5 text-xs text-slate-800 shadow-xl backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:text-slate-100"
      >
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
          <GripVertical className="h-3.5 w-3.5" />
        </div>

        {!isStarted ? (
          <>
            <div className="flex items-center rounded bg-slate-100 p-0.5 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => onChangeMode('mp4')}
                className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold transition-colors ${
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
                className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold transition-colors ${
                  mode === 'gif'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                    : 'text-slate-500 hover:text-slate-900 dark:text-slate-400'
                }`}
              >
                GIF
              </button>
            </div>

            {mode === 'gif' && (
              <>
                <select
                  aria-label="GIF 录制帧率"
                  value={fps}
                  onChange={(e) => onChangeFps(Number(e.target.value))}
                  className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  <option value={10}>10fps</option>
                  <option value={15}>15fps</option>
                  <option value={20}>20fps</option>
                </select>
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
              </>
            )}

            <button
              type="button"
              aria-label="切换录制鼠标光标"
              title={showCursor ? '录制光标：开启' : '录制光标：关闭'}
              onClick={onToggleCursor}
              className={`flex h-6 items-center gap-1 rounded px-1.5 text-[11px] whitespace-nowrap transition-colors ${
                showCursor
                  ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                  : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
              }`}
            >
              <MousePointer className="h-3 w-3" />
              <span>光标</span>
            </button>

            {mode === 'mp4' && (
              <button
                type="button"
                aria-label="切换录制系统声音与麦克风"
                title={recordAudio ? '录制声音：开启（默认）' : '录制声音：关闭'}
                onClick={onToggleAudio}
                className={`flex h-6 items-center gap-1 rounded px-1.5 text-[11px] whitespace-nowrap transition-colors ${
                  recordAudio
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
                }`}
              >
                {recordAudio ? <Mic className="h-3 w-3" /> : <MicOff className="h-3 w-3" />}
                <span>声音</span>
              </button>
            )}

            <button
              type="button"
              aria-label="切换纯静默无界面录制"
              title={`开录后隐藏控制条（托盘变红点提示，${stopHintText}）`}
              onClick={onToggleSilentHidden}
              className={`flex h-6 items-center gap-1 rounded px-1.5 text-[11px] whitespace-nowrap transition-colors ${
                silentHidden
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
              }`}
            >
              <EyeOff className="h-3 w-3" />
              <span>静默</span>
            </button>

            <div className="h-3.5 w-px bg-slate-200 dark:bg-slate-700" />

            {phase === 'ready' && (
              <button
                type="button"
                aria-label="开始录制"
                onClick={onStartNow}
                className="flex h-6 items-center gap-1 rounded bg-rose-600 px-2.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-rose-500"
              >
                <Play className="h-3 w-3 fill-current" />
                <span>开始{cleanPauseKey ? ` (${cleanPauseKey}暂停)` : ''}</span>
              </button>
            )}

            <button
              type="button"
              aria-label="放弃当前录制"
              title="取消录制"
              onClick={onDiscard}
              className="flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-rose-500/10 hover:text-rose-500"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </>
        ) : (
          /* 录制进行中：清晰展示状态圆点 + 计时器 + 暂停/继续 (F8) + 停止 + 静默隐藏 */
          <>
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                isPaused ? 'bg-amber-400' : 'bg-rose-500 animate-pulse'
              }`}
            />
            <span className="font-mono text-xs font-semibold tabular-nums">
              {formatDurationMs(elapsedMs)}
            </span>
            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
              {isPaused ? '已暂停' : mode.toUpperCase()}
            </span>

            <button
              type="button"
              aria-label={isPaused ? '继续录制' : '暂停录制'}
              onClick={onTogglePause}
              className={`ml-1 flex h-6 items-center gap-1 rounded px-2 text-xs font-medium whitespace-nowrap transition-colors ${
                isPaused
                  ? 'bg-amber-500/20 text-amber-700 hover:bg-amber-500/30 dark:text-amber-300'
                  : 'bg-slate-200/90 text-slate-800 hover:bg-slate-300/90 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700'
              }`}
            >
              {isPaused ? <Play className="h-2.5 w-2.5 fill-current" /> : <Pause className="h-2.5 w-2.5 fill-current" />}
              <span>{isPaused ? `继续${pauseSuffix}` : `暂停${pauseSuffix}`}</span>
            </button>

            <button
              type="button"
              aria-label="停止并完成录制"
              onClick={onStop}
              className="flex h-6 items-center gap-1 rounded bg-rose-600 px-2.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-rose-500"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              <span>停止{stopSuffix}</span>
            </button>

            <button
              type="button"
              aria-label="隐藏控制条进入纯静默录制"
              title={`隐藏控制条（${stopHintText}）`}
              onClick={onToggleSilentHidden}
              className="flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <EyeOff className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>
    </>
  );
};
