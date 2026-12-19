export const APP_NAME = 'SnapLite';
export const APP_VERSION = '0.1.5';
export const DEFAULT_GITHUB_REPO = 'a8655099449/SnapLite';

/**
 * 逢 10 进 1 版本递进规则：
 * 0.1.0 -> 0.1.1 ... 0.1.9 -> 0.2.0 ... 0.9.9 -> 1.0.0
 */
export function bumpBase10Version(version: string): string {
  const clean = version.trim().replace(/^v/i, '');
  const parts = clean.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n) || n < 0)) {
    throw new Error(`Invalid version string: ${version}`);
  }
  let [major, minor, patch] = parts;
  patch += 1;
  if (patch >= 10) {
    patch = 0;
    minor += 1;
  }
  if (minor >= 10) {
    minor = 0;
    major += 1;
  }
  return `${major}.${minor}.${patch}`;
}

/**
 * 比较两个语义化版本号：a > b 返回 1，a < b 返回 -1，相等返回 0
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((s) => Number.parseInt(s, 10) || 0);

  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}
