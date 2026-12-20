import React, { useEffect, useState } from 'react';
import {
  EyeOff,
  Frame,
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

export const MINI_RECORDING_PILL_WIDTH = 368;
export const MINI_RECORDING_PILL_HEIGHT = 42;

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
  const belowY = rect.y + rect.height + 12;
  const aboveY = rect.y - pillHeight - 12;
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
  const pauseSuffix = cleanPauseKey ? ` ${cleanPauseKey}` : '';
  const stopHintText = cleanStopKey ? `随时按 ${cleanStopKey} 结束录制` : '右键托盘即可停止录制';

  const [capsulePos, setCapsulePos] = useState(() =>
    computeInitialRecordingPillPosition(
      rect,
      isStarted ? MINI_RECORDING_PILL_WIDTH : 520,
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
        Math.min(
          window.innerWidth - MINI_RECORDING_PILL_WIDTH,
          dragStart.ox + (e.clientX - dragStart.mx)
        )
      );
      const ny = Math.max(
        8,
        Math.min(
          window.innerHeight - MINI_RECORDING_PILL_HEIGHT - 4,
          dragStart.oy + (e.clientY - dragStart.my)
        )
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

  // 静默录制态：无选框、无悬浮条干扰（桌面端靠红点托盘+原生提示卡片感知；Web 预览保留右下角微标）
  if (isStarted && silentHidden) {
    if (isDesktopOverlay) {
      return null;
    }
    return (
      <div
        role="region"
        aria-label="静默录制状态微标"
        data-testid="silent-recording-indicator"
        className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-xl border border-slate-700/80 bg-slate-900/95 px-3 py-2 text-xs text-slate-100 shadow-xl backdrop-blur-md"
      >
        <span
          className={`h-2.5 w-2.5 rounded-full ${
            isPaused ? 'bg-amber-400' : 'bg-rose-500 animate-pulse'
          }`}
        />
        <span className="font-medium whitespace-nowrap">
          {isPaused ? '已暂停' : '静默录制中'}
        </span>
        <span className="font-mono tabular-nums text-slate-300">{formatDurationMs(elapsedMs)}</span>
        <button
          type="button"
          aria-label={isPaused ? '继续录制' : '暂停录制'}
          onClick={onTogglePause}
          className="rounded-md bg-slate-700 px-2 py-1 text-[11px] font-medium text-slate-100 hover:bg-slate-600 whitespace-nowrap"
        >
          {isPaused ? `继续${pauseSuffix}` : `暂停${pauseSuffix}`}
        </button>
        <button
          type="button"
          aria-label="停止并完成录制"
          onClick={onStop}
          className="rounded-md bg-rose-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-500 whitespace-nowrap"
        >
          停止{stopSuffix}
        </button>
      </div>
    );
  }

  // 桌面端非静默录制控制条：选区外侧淡淡的穿透边框已由原生 Win32 窗绘制，此处仅承载简洁高辨识度控制条
  if (isStarted && isDesktopOverlay) {
    return (
      <div
        role="region"
        aria-label="选框录制迷你停止条"
        data-testid="recording-control-capsule"
        className="flex h-screen w-screen select-none items-center justify-between gap-2 rounded-xl border border-slate-700/85 bg-slate-950/95 px-3 text-xs text-slate-100 shadow-2xl"
      >
        <div className="flex items-center gap-2 font-mono tabular-nums">
          <span
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${
              isPaused ? 'bg-amber-400' : 'bg-rose-500 animate-pulse'
            }`}
          />
          <span className="text-[13px] font-semibold text-white">{formatDurationMs(elapsedMs)}</span>
          <span className="text-[10px] font-medium text-slate-400 whitespace-nowrap">
            {isPaused ? '已暂停' : mode.toUpperCase()}
          </span>
          {mode === 'mp4' && (
            <span
              title={recordAudio ? '正在录制声音' : '已静音'}
              className={`flex items-center ${recordAudio ? 'text-emerald-400' : 'text-slate-500'}`}
            >
              {recordAudio ? <Mic className="h-3.5 w-3.5" /> : <MicOff className="h-3.5 w-3.5" />}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label={isPaused ? '继续录制' : '暂停录制'}
            onClick={onTogglePause}
            className={`flex h-7 items-center gap-1 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap transition-colors ${
              isPaused
                ? 'bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                : 'bg-slate-800 text-slate-100 hover:bg-slate-700'
            }`}
          >
            {isPaused ? (
              <Play className="h-3 w-3 fill-current" />
            ) : (
              <Pause className="h-3 w-3 fill-current" />
            )}
            <span>{isPaused ? `继续${pauseSuffix}` : `暂停${pauseSuffix}`}</span>
          </button>

          <button
            type="button"
            aria-label="停止并完成录制"
            onClick={onStop}
            className="flex h-7 items-center gap-1 rounded-lg bg-rose-600 px-3 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-rose-500"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
            <span>停止</span>
          </button>

          <button
            type="button"
            aria-label="隐藏控制条进入纯静默录制"
            title={`切为静默录制（${stopHintText}）`}
            onClick={onToggleSilentHidden}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
          >
            <EyeOff className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* 选区外框：录制时在选区外侧显示 2px 淡淡的半透明提示框（绝不侵入录屏区域，鼠标完全穿透） */}
      <div
        data-testid="recording-region-frame"
        style={{
          left: rect.x - 2,
          top: rect.y - 2,
          width: rect.width + 4,
          height: rect.height + 4,
        }}
        className={`pointer-events-none fixed z-40 rounded-[3px] border-2 transition-colors ${
          isStarted
            ? isPaused
              ? 'border-amber-400/70'
              : 'border-rose-400/60'
            : silentHidden
              ? 'border-dashed border-sky-400/70'
              : 'border-sky-400/90'
        }`}
      >
        {!isStarted && (
          <div
            data-testid="recording-dimension-badge"
            className="absolute -top-7 left-0 flex items-center gap-1.5 rounded-md border border-slate-700/80 bg-slate-950/95 px-2 py-0.5 font-mono text-[11px] tabular-nums text-slate-100 shadow-lg"
          >
            <span>{mode.toUpperCase()}</span>
            <span className="text-slate-400">·</span>
            <span>
              {rect.width} × {rect.height}
              {mode === 'gif' && gifScale !== 1
                ? ` → ${Math.round(rect.width * gifScale)} × ${Math.round(rect.height * gifScale)}`
                : ''}
            </span>
          </div>
        )}

        {phase === 'countdown' && (
          <div className="flex h-full w-full items-center justify-center bg-slate-950/15">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-slate-700/80 bg-slate-900/95 font-mono text-3xl font-bold tabular-nums text-white shadow-2xl">
              {countdownLeft}
            </div>
          </div>
        )}
      </div>

      {/* 悬浮控制条：准备态清晰分区，开录后自动收拢为简洁高辨识度控制胶囊 */}
      <div
        role="region"
        aria-label="选框录制悬浮控制胶囊"
        data-testid="recording-control-capsule"
        style={{ left: capsulePos.x, top: capsulePos.y }}
        className="fixed z-50 flex items-center gap-2 rounded-xl border border-slate-300/90 bg-white/95 px-3 py-1.5 text-xs text-slate-800 shadow-2xl backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-950/95 dark:text-slate-100"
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
            {/* 格式切换 */}
            <div className="flex items-center rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
              <button
                type="button"
                onClick={() => onChangeMode('mp4')}
                className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors ${
                  mode === 'mp4'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
              >
                MP4
              </button>
              <button
                type="button"
                onClick={() => onChangeMode('gif')}
                className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors ${
                  mode === 'gif'
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
              >
                GIF
              </button>
            </div>

            {mode === 'gif' ? (
              <div className="flex items-center gap-1">
                <select
                  aria-label="GIF 录制帧率"
                  value={fps}
                  onChange={(e) => onChangeFps(Number(e.target.value))}
                  className="h-7 rounded-lg border border-slate-200 bg-white px-1.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  <option value={10}>10fps</option>
                  <option value={15}>15fps</option>
                  <option value={20}>20fps</option>
                </select>
                <select
                  aria-label="GIF 缩放比例"
                  value={gifScale}
                  onChange={(e) => onChangeGifScale(Number(e.target.value) as 1 | 0.75 | 0.5)}
                  className="h-7 rounded-lg border border-slate-200 bg-white px-1.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  <option value={1}>100%</option>
                  <option value={0.75}>75%</option>
                  <option value={0.5}>50%</option>
                </select>
              </div>
            ) : (
              /* MP4 声音开关：醒目易辨认，默认开启 */
              <button
                type="button"
                aria-label="切换录制系统声音与麦克风"
                title={recordAudio ? '当前已开启声音录制（系统声音 + 麦克风）' : '当前为静音录制'}
                onClick={onToggleAudio}
                className={`flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11px] font-medium whitespace-nowrap transition-colors ${
                  recordAudio
                    ? 'bg-emerald-500/20 text-emerald-700 ring-1 ring-emerald-500/40 dark:text-emerald-300'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-white'
                }`}
              >
                {recordAudio ? <Mic className="h-3.5 w-3.5" /> : <MicOff className="h-3.5 w-3.5" />}
                <span>{recordAudio ? '声音开' : '静音'}</span>
              </button>
            )}

            {/* 带框 vs 静默 直观切换 */}
            <div className="flex items-center rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
              <button
                type="button"
                aria-label="带淡淡边框录制"
                title="非静默：选区外保留淡淡的录制提示框与简洁停止条"
                onClick={() => {
                  if (silentHidden) onToggleSilentHidden();
                }}
                className={`flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors ${
                  !silentHidden
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
              >
                <Frame className="h-3 w-3" />
                <span>带框</span>
              </button>
              <button
                type="button"
                aria-label="切换纯静默无界面录制"
                title={`静默：隐藏边框与控制条，托盘红点提示（${stopHintText}）`}
                onClick={() => {
                  if (!silentHidden) onToggleSilentHidden();
                }}
                className={`flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors ${
                  silentHidden
                    ? 'bg-amber-500/20 text-amber-700 shadow-xs dark:bg-amber-500/25 dark:text-amber-200'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
              >
                <EyeOff className="h-3 w-3" />
                <span>静默</span>
              </button>
            </div>

            {/* 光标开关 */}
            <button
              type="button"
              aria-label="切换录制鼠标光标"
              title={showCursor ? '录制光标：开启' : '录制光标：关闭'}
              onClick={onToggleCursor}
              className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                showCursor
                  ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'
              }`}
            >
              <MousePointer className="h-3.5 w-3.5" />
            </button>

            <div className="h-4 w-px bg-slate-200 dark:bg-slate-700" />

            {phase === 'ready' && (
              <button
                type="button"
                aria-label="开始录制"
                onClick={onStartNow}
                className="flex h-7 items-center gap-1.5 rounded-lg bg-rose-600 px-3 text-xs font-medium whitespace-nowrap text-white shadow-xs transition-colors hover:bg-rose-500"
              >
                <Play className="h-3 w-3 fill-current" />
                <span>开始录制</span>
              </button>
            )}

            <button
              type="button"
              aria-label="放弃当前录制"
              title="取消录制"
              onClick={onDiscard}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-rose-500/10 hover:text-rose-500"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </>
        ) : (
          /* 录制进行中：高对比状态圆点 + 计时器 + 声音指示 + 暂停 (F8) + 停止 + 切静默 */
          <>
            <span
              className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                isPaused ? 'bg-amber-400' : 'bg-rose-500 animate-pulse'
              }`}
            />
            <span className="font-mono text-[13px] font-semibold tabular-nums">
              {formatDurationMs(elapsedMs)}
            </span>
            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
              {isPaused ? '已暂停' : mode.toUpperCase()}
            </span>
            {mode === 'mp4' && (
              <span
                title={recordAudio ? '正在录制声音' : '已静音'}
                className={`flex items-center ${
                  recordAudio ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'
                }`}
              >
                {recordAudio ? <Mic className="h-3.5 w-3.5" /> : <MicOff className="h-3.5 w-3.5" />}
              </span>
            )}

            <button
              type="button"
              aria-label={isPaused ? '继续录制' : '暂停录制'}
              onClick={onTogglePause}
              className={`ml-1 flex h-7 items-center gap-1 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap transition-colors ${
                isPaused
                  ? 'bg-amber-500/20 text-amber-700 hover:bg-amber-500/30 dark:text-amber-300'
                  : 'bg-slate-200/90 text-slate-800 hover:bg-slate-300/90 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700'
              }`}
            >
              {isPaused ? (
                <Play className="h-3 w-3 fill-current" />
              ) : (
                <Pause className="h-3 w-3 fill-current" />
              )}
              <span>{isPaused ? `继续${pauseSuffix}` : `暂停${pauseSuffix}`}</span>
            </button>

            <button
              type="button"
              aria-label="停止并完成录制"
              onClick={onStop}
              className="flex h-7 items-center gap-1 rounded-lg bg-rose-600 px-3 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-rose-500"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              <span>停止{stopSuffix}</span>
            </button>

            <button
              type="button"
              aria-label="隐藏控制条进入纯静默录制"
              title={`切为静默录制（${stopHintText}）`}
              onClick={onToggleSilentHidden}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <EyeOff className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>
    </>
  );
};
