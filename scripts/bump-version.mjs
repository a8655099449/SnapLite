import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHANGELOG_TITLE = '# SnapLite Changelog';

/**
 * 严格遵循逢 10 进 1 版本递增规则：
 * 0.1.2 -> 0.1.3 ... 0.1.9 -> 0.2.0 ... 0.9.9 -> 1.0.0
 */
export function bumpBase10Version(version) {
  const clean = String(version).trim().replace(/^v/i, '');
  const parts = clean.split('.');
  if (parts.length !== 3) {
    throw new Error(`Invalid semantic version (expected X.Y.Z): ${version}`);
  }
  const nums = parts.map((s) => {
    if (!/^\d+$/.test(s)) {
      throw new Error(`Invalid numeric segment in version: ${version}`);
    }
    return Number.parseInt(s, 10);
  });

  let [major, minor, patch] = nums;
  if (minor >= 10 || patch >= 10) {
    throw new Error(`Base-10 version segments minor/patch must be 0..9: ${version}`);
  }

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

export function readCurrentVersion(rootDir = process.cwd()) {
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!pkg.version || typeof pkg.version !== 'string') {
    throw new Error(`Missing version field in ${pkgPath}`);
  }
  return pkg.version.trim();
}

/**
 * 同步更新全仓 4 处版本定义：
 * 1. package.json
 * 2. src-tauri/Cargo.toml
 * 3. src-tauri/tauri.conf.json
 * 4. src/constants/version.ts
 */
export function syncVersionAcrossFiles(rootDir, targetVersion) {
  const cleanVer = String(targetVersion).trim().replace(/^v/i, '');
  // 验证格式合法
  bumpBase10Version(cleanVer);

  // 1. package.json
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = cleanVer;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  // 2. src-tauri/Cargo.toml（仅替换 [package] 段内的 version = "..."）
  const cargoPath = path.join(rootDir, 'src-tauri/Cargo.toml');
  if (fs.existsSync(cargoPath)) {
    const cargoRaw = fs.readFileSync(cargoPath, 'utf8');
    const updatedCargo = cargoRaw.replace(
      /(\[package\][\s\S]*?\nversion\s*=\s*")([^"]+)(")/,
      `$1${cleanVer}$3`
    );
    fs.writeFileSync(cargoPath, updatedCargo, 'utf8');
  }

  // 3. src-tauri/tauri.conf.json
  const tauriConfPath = path.join(rootDir, 'src-tauri/tauri.conf.json');
  if (fs.existsSync(tauriConfPath)) {
    const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
    tauriConf.version = cleanVer;
    fs.writeFileSync(tauriConfPath, `${JSON.stringify(tauriConf, null, 2)}\n`, 'utf8');
  }

  // 4. src/constants/version.ts
  const versionTsPath = path.join(rootDir, 'src/constants/version.ts');
  if (fs.existsSync(versionTsPath)) {
    const tsRaw = fs.readFileSync(versionTsPath, 'utf8');
    const updatedTs = tsRaw.replace(
      /export const APP_VERSION\s*=\s*'[^']+';/,
      `export const APP_VERSION = '${cleanVer}';`
    );
    fs.writeFileSync(versionTsPath, updatedTs, 'utf8');
  }

  return cleanVer;
}

/**
 * 将已发布版本 docs/releases/v<releasedVersion>.md 顶部追加归档到 CHANGELOG.md，
 * 并预建下一开发版本的 docs/releases/v<nextVersion>.md 占位模板。
 */
export function archiveReleaseNotes(
  rootDir,
  releasedVersion,
  nextVersion = bumpBase10Version(releasedVersion),
  dateStr = new Date().toISOString().slice(0, 10)
) {
  const cleanReleased = String(releasedVersion).trim().replace(/^v/i, '');
  const cleanNext = String(nextVersion).trim().replace(/^v/i, '');

  const releasesDir = path.join(rootDir, 'docs/releases');
  fs.mkdirSync(releasesDir, { recursive: true });

  const releasedDocPath = path.join(releasesDir, `v${cleanReleased}.md`);
  let releaseEntry = '';
  if (fs.existsSync(releasedDocPath)) {
    const raw = fs.readFileSync(releasedDocPath, 'utf8').trim();
    // 将一级标题 `# SnapLite vX.Y.Z` 规范化为二级归档标题 `## vX.Y.Z (YYYY-MM-DD)`
    const bodyWithoutH1 = raw.replace(/^#\s+[^\n]+\n*/, '').trim();
    releaseEntry = `## v${cleanReleased} (${dateStr})\n\n${bodyWithoutH1}`;
  } else {
    releaseEntry = `## v${cleanReleased} (${dateStr})\n\n### 本次更新内容\n\n- 常规构建与体验优化。`;
  }

  const changelogPath = path.join(rootDir, 'CHANGELOG.md');
  const existingChangelog = fs.existsSync(changelogPath)
    ? fs.readFileSync(changelogPath, 'utf8')
    : '';

  const versionHeadingRegex = new RegExp(`^##\\s+v${cleanReleased.replace(/\./g, '\\.')}\\b`, 'm');
  if (!versionHeadingRegex.test(existingChangelog)) {
    let nextChangelog;
    if (!existingChangelog.trim()) {
      nextChangelog = `${CHANGELOG_TITLE}\n\n${releaseEntry}\n`;
    } else if (existingChangelog.startsWith(CHANGELOG_TITLE)) {
      const rest = existingChangelog.slice(CHANGELOG_TITLE.length).trim();
      nextChangelog = rest
        ? `${CHANGELOG_TITLE}\n\n${releaseEntry}\n\n---\n\n${rest}\n`
        : `${CHANGELOG_TITLE}\n\n${releaseEntry}\n`;
    } else {
      nextChangelog = `${CHANGELOG_TITLE}\n\n${releaseEntry}\n\n---\n\n${existingChangelog.trim()}\n`;
    }
    fs.writeFileSync(changelogPath, nextChangelog, 'utf8');
  }

  const nextDocPath = path.join(releasesDir, `v${cleanNext}.md`);
  if (!fs.existsSync(nextDocPath)) {
    const placeholder = [
      `# SnapLite v${cleanNext}`,
      '',
      `> 预建日期：${dateStr} · 下一版本迭代记录`,
      '',
      '### 本次更新内容',
      '',
      '- 持续优化桌面端截图、贴图与无 FFmpeg 录制体验。',
      '',
    ].join('\n');
    fs.writeFileSync(nextDocPath, placeholder, 'utf8');
  }

  return {
    releasedVersion: cleanReleased,
    nextVersion: cleanNext,
    changelogPath,
    nextDocPath,
  };
}

/**
 * CI 发版成功后一键归档当前版本并推进到下一开发版本
 */
export function advanceRelease(rootDir = process.cwd(), dateStr) {
  const previousVersion = readCurrentVersion(rootDir);
  const nextVersion = bumpBase10Version(previousVersion);
  archiveReleaseNotes(rootDir, previousVersion, nextVersion, dateStr);
  syncVersionAcrossFiles(rootDir, nextVersion);
  return { previousVersion, nextVersion };
}

function appendGithubOutputs(kv) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(kv)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  fs.appendFileSync(outPath, `${lines}\n`, 'utf8');
}

function runCli(argv) {
  const rootDir = process.cwd();
  const [cmd = 'advance', ...rest] = argv;

  if (cmd === 'current') {
    const ver = readCurrentVersion(rootDir);
    process.stdout.write(`${ver}\n`);
    return;
  }

  if (cmd === 'next') {
    const dryRun = rest.includes('--dry-run');
    const explicitBase = rest.find((a) => !a.startsWith('--'));
    const baseVer = explicitBase ?? readCurrentVersion(rootDir);
    const nextVer = bumpBase10Version(baseVer);
    if (!dryRun) {
      syncVersionAcrossFiles(rootDir, nextVer);
      appendGithubOutputs({ previous_version: baseVer, next_version: nextVer });
    }
    process.stdout.write(`${nextVer}\n`);
    return;
  }

  if (cmd === 'sync') {
    const targetVer = rest[0] ?? readCurrentVersion(rootDir);
    const synced = syncVersionAcrossFiles(rootDir, targetVer);
    process.stdout.write(`Synced version ${synced} across all targets\n`);
    return;
  }

  if (cmd === 'archive') {
    const curVer = rest[0] ?? readCurrentVersion(rootDir);
    const nextVer = rest[1] ?? bumpBase10Version(curVer);
    const res = archiveReleaseNotes(rootDir, curVer, nextVer);
    appendGithubOutputs({
      previous_version: res.releasedVersion,
      next_version: res.nextVersion,
    });
    process.stdout.write(
      `Archived v${res.releasedVersion} -> CHANGELOG.md and ensured docs/releases/v${res.nextVersion}.md\n`
    );
    return;
  }

  if (cmd === 'advance') {
    const { previousVersion, nextVersion } = advanceRelease(rootDir);
    appendGithubOutputs({
      previous_version: previousVersion,
      next_version: nextVersion,
    });
    process.stdout.write(
      `Advanced release v${previousVersion} -> v${nextVersion} (CHANGELOG archived & next template created)\n`
    );
    return;
  }

  throw new Error(
    `Unknown bump-version command "${cmd}". Expected: current | next | sync | archive | advance`
  );
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runCli(process.argv.slice(2));
}
