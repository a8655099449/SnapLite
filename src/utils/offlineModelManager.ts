/**
 * 轻量专业离线翻译包（OPUS-MT / MarianMT INT8 中英双向）纯逻辑管理模块
 * - 安装包本体保持 ~2.5 MB，模型包在桌面端安装启动后于后台静默下载到 %LOCALAPPDATA%\SnapLite\models\
 * - 支持多镜像源回退（优先国内镜像，GitHub Release 兜底）、HTTPS 安全校验、断点续传进度格式化与磁盘清理
 */

export type OfflineModelPackPhase =
  | 'not-installed'
  | 'downloading'
  | 'paused'
  | 'extracting'
  | 'ready'
  | 'error';

export interface OfflineModelPackStatus {
  packId: string;
  phase: OfflineModelPackPhase;
  installed: boolean;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  diskBytes: number;
  installDir: string | null;
  runnerReady: boolean;
  activeMirror: string | null;
  error: string | null;
}

export const LIGHTWEIGHT_TRANSLATION_PACK = {
  id: 'opus-mt-zh-en-int8-v1',
  name: 'OPUS-MT 轻量专业翻译包',
  subtitle: '中英双向 INT8 量化模型 + 轻量离线推理组件',
  sizeLabel: '约 98 MB',
  estimatedBytes: 98 * 1024 * 1024,
  defaultMirrors: [
    'https://releases.kkjss.top/models/snaplite-opus-mt-zh-en-int8-v1.zip',
    'https://github.com/a8655099449/SnapLite/releases/download/models-v1/snaplite-opus-mt-zh-en-int8-v1.zip',
  ],
} as const;

export function createDefaultOfflinePackStatus(): OfflineModelPackStatus {
  return {
    packId: LIGHTWEIGHT_TRANSLATION_PACK.id,
    phase: 'not-installed',
    installed: false,
    downloadedBytes: 0,
    totalBytes: LIGHTWEIGHT_TRANSLATION_PACK.estimatedBytes,
    percent: 0,
    diskBytes: 0,
    installDir: null,
    runnerReady: false,
    activeMirror: null,
    error: null,
  };
}

/**
 * 校验自定义模型镜像源是否安全合法（仅允许无控制字符的 HTTPS 域名链接）
 */
export function validateModelMirrorUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true; // 留空代表使用默认镜像列表
  if (!trimmed.startsWith('https://')) return false;
  if (/[\r\n"'<>]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && parsed.hostname.includes('.');
  } catch {
    return false;
  }
}

/**
 * 按优先级生成实际下载镜像列表（自定义镜像优先，其次内置国内镜像与 GitHub 兜底）
 */
export function buildModelPackMirrors(customMirrorUrl?: string): string[] {
  const list: string[] = [];
  const trimmed = customMirrorUrl?.trim() ?? '';
  if (trimmed && validateModelMirrorUrl(trimmed)) {
    list.push(trimmed);
  }
  for (const url of LIGHTWEIGHT_TRANSLATION_PACK.defaultMirrors) {
    if (!list.includes(url)) {
      list.push(url);
    }
  }
  return list;
}

export function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getModelPackPhaseLabel(status: OfflineModelPackStatus): string {
  switch (status.phase) {
    case 'ready':
      return status.runnerReady ? '已就绪 · 100% 离线可用' : '模型已下载 · 缺少推理组件';
    case 'downloading':
      return `后台静默下载中 · ${Math.min(99, Math.max(0, status.percent))}%`;
    case 'extracting':
      return '正在校验并解压模型包...';
    case 'paused':
      return `已暂停 · 可断点续传（${status.percent}%）`;
    case 'error':
      return '后台下载未完成';
    default:
      return '未下载（安装后自动后台静默获取）';
  }
}

export function shouldAutoTriggerSilentDownload(
  autoDownloadEnabled: boolean,
  status: OfflineModelPackStatus
): boolean {
  if (!autoDownloadEnabled) return false;
  return status.phase === 'not-installed' || status.phase === 'paused';
}
