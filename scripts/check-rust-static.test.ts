import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runRustStaticChecks, stripRustCommentsAndLiterals } from './check-rust-static.mjs';

test('stripRustCommentsAndLiterals strips comments, raw strings, and char literals while preserving newlines', () => {
  const src = [
    '// PlatformError::FakeInComment',
    '/* outer /* nested { */ PlatformError::FakeNested */',
    'let s = r#"PlatformError::FakeRaw { ("#;',
    'let c = \'{\';',
    'fn ok<\'a>(x: &\'a str) { let _ = x; }',
  ].join('\n');

  const stripped = stripRustCommentsAndLiterals(src);
  assert.equal(stripped.split('\n').length, src.split('\n').length);
  assert.equal(stripped.includes('FakeInComment'), false);
  assert.equal(stripped.includes('FakeNested'), false);
  assert.equal(stripped.includes('FakeRaw'), false);
  assert.ok(stripped.includes("fn ok<'a>(x: &'a str)"));
});

test('runRustStaticChecks passes cleanly on SnapLite src-tauri codebase', () => {
  const result = runRustStaticChecks(process.cwd());
  assert.equal(
    result.ok,
    true,
    `Expected zero Rust static check errors, got:\n${result.errors.join('\n')}`
  );
  assert.ok(result.filesChecked >= 5);
});

test('runRustStaticChecks catches missing super imports, invalid enum variants, unregistered commands, private crate calls, and unbalanced braces', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snaplite-rust-check-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src-tauri', 'src', 'platform'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'src-tauri', 'src', 'helper.rs'),
      'fn internal_only() {}\npub fn public_ok() {}\n'
    );
    fs.writeFileSync(
      path.join(tmp, 'src-tauri', 'src', 'platform', 'mod.rs'),
      [
        'pub enum PlatformError {',
        '    InternalError(String),',
        '}',
        'pub struct LocalOcrResult { pub language: String }',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(tmp, 'src-tauri', 'src', 'platform', 'windows.rs'),
      [
        'use super::{PlatformError};',
        'fn demo() -> LocalOcrResult {',
        '    let _ = PlatformError::Native("bad".into());',
        '    let _ = crate::helper::internal_only();',
        '    LocalOcrResult { language: "zh".into() }',
        // 故意缺少闭合 }
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(tmp, 'src-tauri', 'src', 'lib.rs'),
      [
        'pub mod helper;',
        'pub mod platform;',
        'pub mod missing_mod;',
        '#[tauri::command]',
        'fn forgot_to_register() {}',
        'pub fn run() {',
        '    let _ = tauri::generate_handler![non_existent_cmd];',
        '}',
      ].join('\n')
    );

    const res = runRustStaticChecks(tmp);
    assert.equal(res.ok, false);
    const joined = res.errors.join('\n');
    assert.ok(joined.includes('未闭合'), `expected delimiter error: ${joined}`);
    assert.ok(joined.includes('missing_mod'), `expected missing mod error: ${joined}`);
    assert.ok(joined.includes('PlatformError::Native'), `expected invalid enum error: ${joined}`);
    assert.ok(joined.includes('LocalOcrResult'), `expected missing super import error: ${joined}`);
    assert.ok(joined.includes('forgot_to_register'), `expected unregistered command error: ${joined}`);
    assert.ok(joined.includes('non_existent_cmd'), `expected nonexistent command error: ${joined}`);
    assert.ok(joined.includes('internal_only'), `expected private crate call error: ${joined}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
