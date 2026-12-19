export interface NamingContext {
  date?: Date;
  type?: 'Capture' | 'Pin' | 'GIF' | 'MP4';
  width?: number;
  height?: number;
  seq?: number;
}

export const DEFAULT_NAMING_TEMPLATE = 'SnapLite_{YYYY}-{MM}-{DD}_{HH}{mm}{ss}';

export function formatFileNameFromTemplate(
  template: string,
  ctx: NamingContext = {}
): string {
  const now = ctx.date ?? new Date();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');

  const base = (template && template.trim()) || DEFAULT_NAMING_TEMPLATE;
  const replaced = base
    .replace(/\{YYYY\}/g, String(now.getFullYear()))
    .replace(/\{MM\}/g, pad2(now.getMonth() + 1))
    .replace(/\{DD\}/g, pad2(now.getDate()))
    .replace(/\{HH\}/g, pad2(now.getHours()))
    .replace(/\{mm\}/g, pad2(now.getMinutes()))
    .replace(/\{ss\}/g, pad2(now.getSeconds()))
    .replace(/\{type\}/g, ctx.type ?? 'Capture')
    .replace(/\{W\}/g, String(ctx.width ?? 0))
    .replace(/\{H\}/g, String(ctx.height ?? 0))
    .replace(/\{seq\}/g, pad3(ctx.seq ?? 1));

  // 过滤跨平台文件名非法字符
  return replaced.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
