import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  advanceRelease,
  archiveReleaseNotes,
  bumpBase10Version,
  readCurrentVersion,
  syncVersionAcrossFiles,
} from './bump-version.mjs';

function createTempRepoFixture(initialVersion = '0.1.2') {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'snaplite-bump-test-'));
  fs.mkdirSync(path.join(tmpRoot, 'src-tauri'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'src/constants'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'docs/releases'), { recursive: true });

  fs.writeFileSync(
    path.join(tmpRoot, 'package.json'),
    JSON.stringify({ name: 'snaplite', version: initialVersion }, null, 2),
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpRoot, 'src-tauri/Cargo.toml'),
    [
      '[package]',
      'name = "snaplite"',
      `version = "${initialVersion}"`,
      'edition = "2021"',
      '',
      '[dependencies]',
      'tauri = { version = "2.1" }',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpRoot, 'src-tauri/tauri.conf.json'),
    JSON.stringify({ productName: 'SnapLite', version: initialVersion }, null, 2),
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpRoot, 'src/constants/version.ts'),
    `export const APP_NAME = 'SnapLite';\nexport const APP_VERSION = '${initialVersion}';\n`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(tmpRoot, `docs/releases/v${initialVersion}.md`),
    `# SnapLite v${initialVersion}\n\n### 本次更新内容\n\n- 修复依赖冲突并新增单实例保护。\n`,
    'utf8'
  );

  return tmpRoot;
}

test('bump-version.mjs strictly follows base-10 carry rule (0.1.2 -> 0.1.3, 0.1.9 -> 0.2.0, 0.9.9 -> 1.0.0)', () => {
  assert.equal(bumpBase10Version('0.1.2'), '0.1.3');
  assert.equal(bumpBase10Version('0.1.9'), '0.2.0');
  assert.equal(bumpBase10Version('0.9.9'), '1.0.0');
  assert.equal(bumpBase10Version('v1.9.9'), '2.0.0');
  assert.throws(() => bumpBase10Version('0.1.10'));
  assert.throws(() => bumpBase10Version('invalid'));
});

test('syncVersionAcrossFiles updates package.json, Cargo.toml, tauri.conf.json, and version.ts without touching dependency versions', () => {
  const tmpRoot = createTempRepoFixture('0.1.2');
  try {
    syncVersionAcrossFiles(tmpRoot, '0.1.9');
    assert.equal(readCurrentVersion(tmpRoot), '0.1.9');

    const cargo = fs.readFileSync(path.join(tmpRoot, 'src-tauri/Cargo.toml'), 'utf8');
    assert.ok(cargo.includes('version = "0.1.9"'));
    assert.ok(cargo.includes('tauri = { version = "2.1" }'));

    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(tmpRoot, 'src-tauri/tauri.conf.json'), 'utf8')
    );
    assert.equal(tauriConf.version, '0.1.9');

    const versionTs = fs.readFileSync(
      path.join(tmpRoot, 'src/constants/version.ts'),
      'utf8'
    );
    assert.ok(versionTs.includes("export const APP_VERSION = '0.1.9';"));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('advanceRelease and archiveReleaseNotes prepend CHANGELOG.md idempotently and scaffold next release doc', () => {
  const tmpRoot = createTempRepoFixture('0.1.9');
  try {
    const step1 = advanceRelease(tmpRoot, '2026-12-19');
    assert.deepEqual(step1, { previousVersion: '0.1.9', nextVersion: '0.2.0' });
    assert.equal(readCurrentVersion(tmpRoot), '0.2.0');

    const nextTemplate = fs.readFileSync(
      path.join(tmpRoot, 'docs/releases/v0.2.0.md'),
      'utf8'
    );
    assert.ok(nextTemplate.includes('# SnapLite v0.2.0'));
    assert.ok(nextTemplate.includes('### 本次更新内容'));

    // 幂等校验：重复归档同一版本不会在 CHANGELOG.md 中产生重复段落
    archiveReleaseNotes(tmpRoot, '0.1.9', '0.2.0', '2026-12-19');
    const step2 = advanceRelease(tmpRoot, '2026-12-20');
    assert.deepEqual(step2, { previousVersion: '0.2.0', nextVersion: '0.2.1' });

    const changelog = fs.readFileSync(path.join(tmpRoot, 'CHANGELOG.md'), 'utf8');
    const idx020 = changelog.indexOf('## v0.2.0');
    const idx019 = changelog.indexOf('## v0.1.9');
    assert.ok(idx020 >= 0 && idx019 > idx020, 'Newer release must be prepended at the top');
    assert.equal((changelog.match(/## v0\.1\.9/g) || []).length, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
