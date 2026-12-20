import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { formatBytes } from '../utils/naming';
import {
  pickPreferredInstallerAsset,
  type UpdateCheckResult,
  type UpdateInstallPhase,
  type UpdateInstallProgress,
} from '../utils/updater';

interface UpdateNotificationCardProps {
  visible: boolean;
  result: UpdateCheckResult | null;
  phase: UpdateInstallPhase;
  progress: UpdateInstallProgress | null;
  errorMessage: string | null;
  elevated?: boolean;
  onStartDownload: () => void;
  onSkipVersion: () => void;
  onRestartNow: () => void;
  onOpenSettingsAbout: () => void;
  onDismiss: () => void;
}

export const UpdateNotificationCard: React.FC<UpdateNotificationCardProps> = ({
  visible,
  result,
  phase,
  progress,
  errorMessage,
  elevated = false,
  onStartDownload,
  onSkipVersion,
  onRestartNow,
  onOpenSettingsAbout,
  onDismiss,
}) => {
  if (!visible || !result || phase === 'idle') {
    return null;
  }

  const asset = pickPreferredInstallerAsset(result.assets);
  const version = progress?.version || result.latestVersion;
  const pct = Math.max(0, Math.min(100, progress?.percent ?? 0));
  const isBusy = phase === 'downloading' || phase === 'verifying' || phase === 'installing';
  const summaryLine = (result.releaseNotes ?? '')
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
    .find((line) => line.length > 0 && !line.toLowerCase().includes('sha-256'));

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="update-notification-card"
      className={`fixed ${elevated ? 'bottom-16' : 'bottom-5'} right-5 z-50 w-[348px] max-w-[calc(100vw-2rem)] rounded-xl border border-slate-200 bg-white/95 p-3.5 text-xs text-slate-800 shadow-2xl backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:text-slate-100`}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex min-w-0 items-start gap-2.5">
          {phase === 'ready-to-restart' ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
          ) : phase === 'error' ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          ) : isBusy ? (
            <RefreshCw className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-sky-500" />
          ) : (
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-sky-500" />
          )}

          <div className="min-w-0">
            <div className="font-semibold text-slate-900 dark:text-white">
              {phase === 'ready-to-restart'
                ? `新版本 v${version} 已安装完成`
                : phase === 'downloading'
                  ? `正在下载 v${version}（${pct}%）`
                  : phase === 'verifying'
                    ? `正在校验安装包 v${version}...`
                    : phase === 'installing'
                      ? `正在后台安装 v${version}...`
                      : phase === 'error'
                        ? `更新 v${version} 失败`
                        : `发现新版本 v${version}`}
            </div>

            {phase === 'available' && (
              <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                {summaryLine ||
                  `点击下载后将在后台自动完成安装，完成后重启即可切换至 v${version}`}
              </p>
            )}

            {isBusy && (
              <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                {phase === 'downloading' && progress && progress.totalBytes > 0
                  ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`
                  : phase === 'verifying'
                    ? '正在执行 SHA-256 完整性校验'
                    : phase === 'installing'
                      ? '安装过程不中断当前工作，完成后提示重启'
                      : '正在连接更新源...'}
              </p>
            )}

            {phase === 'ready-to-restart' && (
              <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                点击「更新并重启」即可自动切换至新版本客户端
              </p>
            )}

            {phase === 'error' && (
              <p className="mt-0.5 line-clamp-2 text-[11px] text-amber-600 dark:text-amber-300">
                {errorMessage || '下载或安装过程中出现异常，请稍后重试'}
              </p>
            )}
          </div>
        </div>

        <button
          type="button"
          aria-label="收起更新提示"
          onClick={onDismiss}
          className="rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {isBusy && (
        <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
          <div
            className="h-full rounded-full bg-sky-500 transition-all duration-200"
            style={{ width: `${phase === 'downloading' ? Math.max(4, pct) : 100}%` }}
          />
        </div>
      )}

      {phase === 'available' && (
        <div className="mt-3 flex items-center justify-between gap-2">
          <span className="truncate font-mono text-[10px] text-slate-400">
            {asset && asset.size > 0 ? formatBytes(asset.size) : '后台静默覆盖安装'}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onSkipVersion}
              className="rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              跳过
            </button>
            <button
              type="button"
              onClick={onStartDownload}
              className="flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-[11px] font-medium text-white transition-colors hover:bg-sky-500"
            >
              <Download className="h-3 w-3" />
              <span>下载并安装</span>
            </button>
          </div>
        </div>
      )}

      {phase === 'ready-to-restart' && (
        <div className="mt-3 flex items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={onDismiss}
            className="rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            稍后重启
          </button>
          <button
            type="button"
            onClick={onRestartNow}
            className="flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-medium text-white transition-colors hover:bg-emerald-500"
          >
            <RotateCcw className="h-3 w-3" />
            <span>更新并重启</span>
          </button>
        </div>
      )}

      {phase === 'error' && (
        <div className="mt-3 flex items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={onOpenSettingsAbout}
            className="rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            查看详情
          </button>
          <button
            type="button"
            onClick={onStartDownload}
            className="flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-[11px] font-medium text-white transition-colors hover:bg-sky-500"
          >
            <Download className="h-3 w-3" />
            <span>重试下载</span>
          </button>
        </div>
      )}
    </div>
  );
};
