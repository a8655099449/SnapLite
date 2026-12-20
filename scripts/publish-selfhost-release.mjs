#!/usr/bin/env node
/**
 * Upload built desktop installers + latest.json + versions.json to the self-hosted
 * SFTP chroot server (https://releases.kkjss.top/<app>/) and prune versions older than 5.
 *
 * Zero external npm dependencies (uses Node.js built-ins + system scp/sftp).
 * Gracefully skips when ASSETS_SSH_HOST or ASSETS_SSH_KEY is not configured.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const MAX_KEEP_VERSIONS = 5;
const SKIP_EXTENSIONS = new Set(['.sig', '.blockmap', '.yml', '.yaml', '.json', '.html']);

function parseArgs(argv) {
  const args = {};
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    if (eq === -1) args[raw.slice(2)] = 'true';
    else args[raw.slice(2, eq)] = raw.slice(eq + 1);
  }
  return args;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return { sha256: hash.digest('hex'), size: data.byteLength };
}

function normalizePrivateKey(rawKey) {
  let clean = rawKey.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!clean.endsWith('\n')) clean += '\n';
  return clean;
}

async function fetchExistingVersions(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data?.versions) ? data.versions : [];
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return [];
  }
}

function runCmd(bin, args, label) {
  const res = spawnSync(bin, args, { encoding: 'utf8' });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`${label} failed (exit ${res.status}): ${detail}`);
  }
  return res.stdout || '';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const appId = (args.app || '').trim().toLowerCase();
  const tag = (args.tag || '').trim();
  const artifactsDir = path.resolve(args.dir || '');
  const repo = (args.repo || process.env.GITHUB_REPOSITORY || '').trim();
  const notesFile = args['notes-file'] ? path.resolve(args['notes-file']) : '';

  if (!appId || !/^[a-z0-9-]+$/.test(appId)) {
    throw new Error('Missing or invalid --app=<id>');
  }
  if (!tag) {
    throw new Error('Missing --tag=vX.Y.Z');
  }
  if (!artifactsDir || !fs.existsSync(artifactsDir)) {
    throw new Error(`Artifacts directory not found: ${artifactsDir}`);
  }

  const baseUrl = (process.env.RELEASES_BASE_URL || 'https://releases.kkjss.top').replace(/\/+$/, '');
  const sshHost = (process.env.ASSETS_SSH_HOST || '').trim();
  const sshUser = (process.env.ASSETS_SSH_USER || 'liteupload').trim();
  const sshKey = process.env.ASSETS_SSH_KEY || '';
  const remoteBase = (process.env.ASSETS_REMOTE_DIR || '/lite-releases').replace(/\/+$/, '');
  const version = tag.replace(/^[vV]/, '');

  const entries = fs.readdirSync(artifactsDir, { withFileTypes: true });
  const uploadFiles = [];
  const assets = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (SKIP_EXTENSIONS.has(ext)) continue;
    const fullPath = path.join(artifactsDir, entry.name);
    const { sha256, size } = sha256File(fullPath);
    uploadFiles.push({ name: entry.name, fullPath });
    if (entry.name.toLowerCase() !== 'sha256sums.txt') {
      assets.push({
        name: entry.name,
        download_url: `${baseUrl}/${appId}/${entry.name}`,
        size,
        sha256,
      });
    }
  }

  if (uploadFiles.length === 0) {
    console.log(`[selfhost] No installer files found in ${artifactsDir}, skipping.`);
    return;
  }

  const notes =
    notesFile && fs.existsSync(notesFile)
      ? fs.readFileSync(notesFile, 'utf8').slice(0, 4000)
      : '';

  const publishedAt = new Date().toISOString();
  const latestPayload = {
    tag_name: tag,
    version,
    name: `${appId} ${tag}`,
    published_at: publishedAt,
    release_url: repo ? `https://github.com/${repo}/releases/tag/${tag}` : `${baseUrl}/${appId}/latest.json`,
    notes,
    assets,
  };

  const latestPath = path.join(artifactsDir, 'latest.json');
  fs.writeFileSync(latestPath, JSON.stringify(latestPayload, null, 2), 'utf8');

  if (!sshHost || !sshKey.trim()) {
    console.log(
      `[selfhost] ASSETS_SSH_HOST or ASSETS_SSH_KEY not set — generated local ${latestPath} and skipped upload.`
    );
    return;
  }

  const existingVersions = await fetchExistingVersions(`${baseUrl}/${appId}/versions.json`);
  const merged = [
    {
      version,
      tag_name: tag,
      published_at: publishedAt,
      files: uploadFiles.map((f) => f.name),
    },
    ...existingVersions.filter((v) => v && v.version !== version),
  ];

  const keptVersions = merged.slice(0, MAX_KEEP_VERSIONS);
  const prunedVersions = merged.slice(MAX_KEEP_VERSIONS);
  const keptFiles = new Set(keptVersions.flatMap((v) => (Array.isArray(v.files) ? v.files : [])));
  const staleFiles = [
    ...new Set(
      prunedVersions
        .flatMap((v) => (Array.isArray(v.files) ? v.files : []))
        .filter((name) => typeof name === 'string' && name && !name.includes('/') && !keptFiles.has(name))
    ),
  ];

  const versionsPayload = {
    app: appId,
    max_keep: MAX_KEEP_VERSIONS,
    versions: keptVersions,
  };
  const versionsPath = path.join(artifactsDir, 'versions.json');
  fs.writeFileSync(versionsPath, JSON.stringify(versionsPayload, null, 2), 'utf8');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-release-ssh-'));
  const keyPath = path.join(tmpDir, 'id_ed25519');
  const batchPath = path.join(tmpDir, 'prune.sftp');
  const sshOpts = [
    '-i',
    keyPath,
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
  ];

  try {
    fs.writeFileSync(keyPath, normalizePrivateKey(sshKey), { mode: 0o600 });

    const remoteDir = `${remoteBase}/${appId}/`;
    const filePaths = uploadFiles.map((f) => f.fullPath);

    console.log(`[selfhost] Uploading ${filePaths.length} artifact(s) to ${sshUser}@${sshHost}:${remoteDir}`);
    runCmd('scp', [...sshOpts, ...filePaths, `${sshUser}@${sshHost}:${remoteDir}`], 'scp installers');

    // Upload versions.json then latest.json last so clients never see a dangling reference
    runCmd('scp', [...sshOpts, versionsPath, latestPath, `${sshUser}@${sshHost}:${remoteDir}`], 'scp manifests');

    if (staleFiles.length > 0) {
      const commands = staleFiles.map((f) => `-rm ${remoteDir}${f}`).join('\n') + '\n';
      fs.writeFileSync(batchPath, commands, 'utf8');
      console.log(`[selfhost] Pruning ${staleFiles.length} stale file(s) older than ${MAX_KEEP_VERSIONS} versions...`);
      runCmd('sftp', [...sshOpts, '-b', batchPath, `${sshUser}@${sshHost}`], 'sftp prune');
    }

    console.log(`[selfhost] Published ${baseUrl}/${appId}/latest.json (keeping ${keptVersions.length}/${MAX_KEEP_VERSIONS} versions)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[selfhost] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
