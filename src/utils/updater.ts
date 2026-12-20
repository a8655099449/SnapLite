import { APP_VERSION, DEFAULT_GITHUB_REPO, compareVersions } from '../constants/version';
import { SafeStorage, safeStorage } from './safeStorage';

export const UPDATE_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 小时冷却防 GitHub API 403
export const SELF_HOSTED_MANIFEST_URL = 'https://releases.kkjss.top/snaplite/latest.json';
export const MEMORY_CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟内存缓存
export const STARTUP_CHECK_DELAY_MS = 3000; // 启动延迟 3 秒检查一次

const STORAGE_LAST_CHECK_KEY = 'snaplite.updater.lastCheckAt';
const STORAGE_CACHED_RELEASE_KEY = 'snaplite.updater.lastRelease';
const STORAGE_SKIPPED_VERSION_KEY = 'snaplite.updater.skippedVersion';

export interface ReleaseAssetInfo {
  name: string;
  browserDownloadUrl: string;
  size: number;
  sha256?: string;
}

export interface UpdateCheckResult {
  status: 'up-to-date' | 'update-available' | 'skipped' | 'cooldown' | 'error';
  currentVersion: string;
  latestVersion: string;
  releaseName?: string;
  releaseNotes?: string;
  htmlUrl?: string;
  publishedAt?: string;
  assets: ReleaseAssetInfo[];
  checkedAt: number;
  fromCache: boolean;
  nextAllowedCheckAt?: number;
  errorMessage?: string;
}

export type UpdateInstallPhase =
  | 'idle'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'ready-to-restart'
  | 'error';

export interface UpdateInstallProgress {
  phase: Exclude<UpdateInstallPhase, 'idle' | 'available'>;
  version: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  message?: string;
}

const ALLOWED_UPDATE_HOSTS: ReadonlySet<string> = new Set([
  'releases.kkjss.top',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export function isAllowedUpdateDownloadUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_UPDATE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function sanitizeInstallerFilename(rawName: string): string {
  const base = rawName.trim().split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.+/g, '.');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'SnapLite-Setup.exe';
  }
  if (!/\.(exe|msi)$/i.test(cleaned)) {
    return `${cleaned}.exe`;
  }
  return cleaned;
}

export function pickPreferredInstallerAsset(assets: ReleaseAssetInfo[]): ReleaseAssetInfo | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const usable = assets.filter((a) => isAllowedUpdateDownloadUrl(a.browserDownloadUrl));
  if (usable.length === 0) return null;

  // 优先选择 Windows x64 NSIS setup.exe（支持无 UAC 弹窗静默覆盖与无感后台预安装）
  const nsisSetup = usable.find((a) => /setup\.exe$/i.test(a.name) && /x64/i.test(a.name));
  if (nsisSetup) return nsisSetup;

  const anySetupExe = usable.find((a) => /setup\.exe$/i.test(a.name));
  if (anySetupExe) return anySetupExe;

  const anyExe = usable.find((a) => /\.exe$/i.test(a.name));
  if (anyExe) return anyExe;

  const x64Msi = usable.find((a) => /\.msi$/i.test(a.name) && /x64/i.test(a.name));
  if (x64Msi) return x64Msi;

  return usable.find((a) => /\.msi$/i.test(a.name)) ?? null;
}

export interface UpdaterOptions {
  repo?: string;
  currentVersion?: string;
  force?: boolean;
  now?: number;
  storage?: SafeStorage;
  fetcher?: typeof fetch;
}

interface MemoryCacheEntry {
  repo: string;
  expiresAt: number;
  payload: Omit<UpdateCheckResult, 'fromCache' | 'status'>;
}

let memoryCache: MemoryCacheEntry | null = null;
let startupCheckScheduled = false;

export function resetUpdaterMemoryCache(): void {
  memoryCache = null;
}

function extractSha256FromBody(body: string, assetName: string): string | undefined {
  if (!body) return undefined;
  const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`([a-fA-F0-9]{64})\\s+\\*?${escaped}`, 'i');
  const match = body.match(regex);
  if (match?.[1]) return match[1].toLowerCase();
  const reverseRegex = new RegExp(`${escaped}[^a-fA-F0-9\\n]{1,24}([a-fA-F0-9]{64})`, 'i');
  const revMatch = body.match(reverseRegex);
  return revMatch?.[1]?.toLowerCase();
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto?.subtle !== 'undefined') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  throw new Error('Web Crypto SHA-256 API unavailable in current runtime');
}

export async function verifyAssetSha256(
  bytes: Uint8Array,
  expectedSha256Hex: string
): Promise<boolean> {
  const cleanExpected = expectedSha256Hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanExpected)) {
    return false;
  }
  const actual = await computeSha256Hex(bytes);
  return actual === cleanExpected;
}

export function getSkippedVersion(storage: SafeStorage = safeStorage): string | null {
  return storage.getItem(STORAGE_SKIPPED_VERSION_KEY);
}

export function setSkippedVersion(
  version: string | null,
  storage: SafeStorage = safeStorage
): void {
  if (!version) {
    storage.removeItem(STORAGE_SKIPPED_VERSION_KEY);
  } else {
    storage.setItem(STORAGE_SKIPPED_VERSION_KEY, version.trim().replace(/^v/i, ''));
  }
}

export function getLastUpdateCheckTime(storage: SafeStorage = safeStorage): number | null {
  const raw = storage.getItem(STORAGE_LAST_CHECK_KEY);
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveStatus(
  currentVersion: string,
  latestVersion: string,
  skippedVersion: string | null
): 'up-to-date' | 'update-available' | 'skipped' {
  if (compareVersions(latestVersion, currentVersion) <= 0) {
    return 'up-to-date';
  }
  const cleanLatest = latestVersion.replace(/^v/i, '');
  if (skippedVersion && compareVersions(cleanLatest, skippedVersion) === 0) {
    return 'skipped';
  }
  return 'update-available';
}

export async function checkForUpdates(options: UpdaterOptions = {}): Promise<UpdateCheckResult> {
  const repo = (options.repo ?? DEFAULT_GITHUB_REPO).trim() || DEFAULT_GITHUB_REPO;
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const force = Boolean(options.force);
  const now = options.now ?? Date.now();
  const storage = options.storage ?? safeStorage;
  const fetcher = options.fetcher ?? globalThis.fetch;
  const skipped = getSkippedVersion(storage);

  // 1. 优先命中 5 分钟内存缓存（非强制刷新时）
  if (!force && memoryCache && memoryCache.repo === repo && now < memoryCache.expiresAt) {
    const cached = memoryCache.payload;
    return {
      ...cached,
      status: resolveStatus(currentVersion, cached.latestVersion, skipped),
      fromCache: true,
    };
  }

  // 2. 24 小时持久化冷却拦截（防后台或频繁启动触发 GitHub API 403 限流）
  const lastCheckAt = getLastUpdateCheckTime(storage);
  if (!force && lastCheckAt !== null && now - lastCheckAt < UPDATE_COOLDOWN_MS) {
    const persisted = storage.getJSON<Omit<UpdateCheckResult, 'fromCache' | 'status'> | null>(
      STORAGE_CACHED_RELEASE_KEY,
      null
    );
    const nextAllowedCheckAt = lastCheckAt + UPDATE_COOLDOWN_MS;
    if (persisted) {
      const baseStatus = resolveStatus(currentVersion, persisted.latestVersion, skipped);
      return {
        ...persisted,
        status: baseStatus === 'update-available' ? 'update-available' : 'cooldown',
        fromCache: true,
        nextAllowedCheckAt,
      };
    }
    return {
      status: 'cooldown',
      currentVersion,
      latestVersion: currentVersion,
      assets: [],
      checkedAt: lastCheckAt,
      fromCache: true,
      nextAllowedCheckAt,
    };
  }

  // 3. 优先请求自建镜像更新源（releases.kkjss.top，无 API 限流），失败再自动兜底 GitHub Releases
  try {
    const manifestUrl =
      !options.fetcher && repo.toLowerCase() === 'a8655099449/snaplite'
        ? SELF_HOSTED_MANIFEST_URL
        : null;
    if (manifestUrl) {
      try {
        const mRes = await fetcher(manifestUrl, {
          headers: { Accept: 'application/json' },
        });
        if (mRes.ok) {
          const m = (await mRes.json()) as {
            tag_name?: string;
            version?: string;
            name?: string;
            notes?: string;
            release_url?: string;
            published_at?: string;
            assets?: Array<{
              name?: string;
              download_url?: string;
              size?: number;
              sha256?: string;
            }>;
          };
          const rawTag = m.tag_name ?? m.version;
          if (typeof rawTag === 'string' && rawTag.trim()) {
            const latestVersion = rawTag.trim().replace(/^v/i, '');
            const assets: ReleaseAssetInfo[] = (m.assets ?? []).map((a) => ({
              name: a.name ?? 'unknown',
              browserDownloadUrl: a.download_url ?? '',
              size: a.size ?? 0,
              sha256:
                typeof a.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(a.sha256.trim())
                  ? a.sha256.trim().toLowerCase()
                  : undefined,
            }));
            const basePayload: Omit<UpdateCheckResult, 'fromCache' | 'status'> = {
              currentVersion,
              latestVersion,
              releaseName: m.name || `SnapLite v${latestVersion}`,
              releaseNotes: m.notes ?? '',
              htmlUrl: m.release_url || `https://github.com/${repo}/releases/tag/v${latestVersion}`,
              publishedAt: m.published_at,
              assets,
              checkedAt: now,
            };
            storage.setItem(STORAGE_LAST_CHECK_KEY, String(now));
            memoryCache = {
              repo,
              expiresAt: now + MEMORY_CACHE_TTL_MS,
              payload: basePayload,
            };
            storage.setJSON(STORAGE_CACHED_RELEASE_KEY, basePayload);
            return {
              ...basePayload,
              status: resolveStatus(currentVersion, latestVersion, skipped),
              fromCache: false,
            };
          }
        }
      } catch {
        // Fall through silently to GitHub Releases API fallback
      }
    }

    const url = `https://api.github.com/repos/${repo}/releases/latest`;
    const res = await fetcher(url, {
      headers: {
        Accept: 'application/vnd.github+json',
      },
    });

    storage.setItem(STORAGE_LAST_CHECK_KEY, String(now));

    if (res.status === 404) {
      // 仓库尚未发布首个 Release 时视为当前已是最新，不弹错误打扰用户
      const basePayload: Omit<UpdateCheckResult, 'fromCache' | 'status'> = {
        currentVersion,
        latestVersion: currentVersion,
        releaseName: `v${currentVersion}`,
        releaseNotes: '当前仓库暂未发布公开 Release，本地版本已是最新构建。',
        htmlUrl: `https://github.com/${repo}/releases`,
        assets: [],
        checkedAt: now,
      };
      memoryCache = {
        repo,
        expiresAt: now + MEMORY_CACHE_TTL_MS,
        payload: basePayload,
      };
      storage.setJSON(STORAGE_CACHED_RELEASE_KEY, basePayload);
      return {
        ...basePayload,
        status: 'up-to-date',
        fromCache: false,
      };
    }

    if (!res.ok) {
      const limitHint =
        res.status === 403 ? 'GitHub API 访问受限（403 Rate Limit），已自动进入冷却保护。' : '';
      return {
        status: 'error',
        currentVersion,
        latestVersion: currentVersion,
        assets: [],
        checkedAt: now,
        fromCache: false,
        errorMessage: limitHint || `检查更新失败（HTTP ${res.status}）`,
      };
    }

    const data = (await res.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      assets?: Array<{
        name?: string;
        browser_download_url?: string;
        size?: number;
        digest?: string;
      }>;
    };

    const latestVersion = (data.tag_name ?? currentVersion).replace(/^v/i, '');
    const bodyText = data.body ?? '';
    const assets: ReleaseAssetInfo[] = (data.assets ?? []).map((a) => {
      const name = a.name ?? 'unknown';
      const digestSha =
        typeof a.digest === 'string' && a.digest.startsWith('sha256:')
          ? a.digest.slice('sha256:'.length).toLowerCase()
          : extractSha256FromBody(bodyText, name);
      return {
        name,
        browserDownloadUrl: a.browser_download_url ?? '',
        size: a.size ?? 0,
        sha256: digestSha,
      };
    });

    const basePayload: Omit<UpdateCheckResult, 'fromCache' | 'status'> = {
      currentVersion,
      latestVersion,
      releaseName: data.name || `v${latestVersion}`,
      releaseNotes: bodyText,
      htmlUrl: data.html_url || `https://github.com/${repo}/releases`,
      publishedAt: data.published_at,
      assets,
      checkedAt: now,
    };

    memoryCache = {
      repo,
      expiresAt: now + MEMORY_CACHE_TTL_MS,
      payload: basePayload,
    };
    storage.setJSON(STORAGE_CACHED_RELEASE_KEY, basePayload);

    return {
      ...basePayload,
      status: resolveStatus(currentVersion, latestVersion, skipped),
      fromCache: false,
    };
  } catch (err) {
    return {
      status: 'error',
      currentVersion,
      latestVersion: currentVersion,
      assets: [],
      checkedAt: now,
      fromCache: false,
      errorMessage: err instanceof Error ? err.message : '网络连接异常，无法连接 GitHub Releases',
    };
  }
}

/**
 * 默认关闭后台定时轮询！
 * 仅当用户显式开启“启动时检查更新”后，在启动延迟 3 秒时最多执行单次检查（受 24h 冷却保护）。
 */
export function scheduleStartupUpdateCheck(
  enabled: boolean,
  repo: string,
  onResult: (res: UpdateCheckResult) => void
): () => void {
  if (!enabled || startupCheckScheduled) {
    return () => {};
  }
  startupCheckScheduled = true;
  const timer = globalThis.setTimeout(() => {
    void checkForUpdates({ repo, force: false }).then(onResult);
  }, STARTUP_CHECK_DELAY_MS);

  return () => {
    globalThis.clearTimeout(timer);
  };
}
