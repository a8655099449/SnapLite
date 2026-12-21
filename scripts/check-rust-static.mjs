import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 将 Rust 源码中的注释、字符串字面量、原始字符串与字符字面量替换为等长空格/换行，
 * 保留原始行号与列号，避免后续正则/括号扫描产生误报。
 */
export function stripRustCommentsAndLiterals(source) {
  const len = source.length;
  const out = new Array(len);
  let i = 0;

  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) {
      out[k] = source[k] === '\n' ? '\n' : ' ';
    }
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // 行注释 //
    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      blank(start, i);
      continue;
    }

    // 可嵌套块注释 /* ... */
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      blank(start, i);
      continue;
    }

    // 原始字符串 r"..." / r#"..."# / br#"..."#
    if (
      (ch === 'r' || (ch === 'b' && next === 'r') || (ch === 'c' && next === 'r')) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      let p = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (p < len && source[p] === '#') {
        hashes += 1;
        p += 1;
      }
      if (source[p] === '"') {
        const start = i;
        p += 1;
        const close = `"${'#'.repeat(hashes)}`;
        const endIdx = source.indexOf(close, p);
        i = endIdx === -1 ? len : endIdx + close.length;
        blank(start, i);
        continue;
      }
    }

    // 普通字符串 "..." / b"..."
    if (
      ch === '"' ||
      ((ch === 'b' || ch === 'c') &&
        next === '"' &&
        (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1])))
    ) {
      const start = i;
      i = ch === '"' ? i + 1 : i + 2;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      blank(start, i);
      continue;
    }

    // 字符字面量 'a' / '\n' / '\x41' / '\u{...}'（区分生命周期 'a / 'static）
    if (ch === "'") {
      if (next === '\\') {
        const start = i;
        i += 2;
        while (i < len && source[i] !== "'" && source[i] !== '\n') i += 1;
        if (source[i] === "'") i += 1;
        blank(start, i);
        continue;
      }
      if (i + 2 < len && source[i + 2] === "'" && next !== '\n') {
        blank(i, i + 3);
        i += 3;
        continue;
      }
    }

    out[i] = ch;
    i += 1;
  }

  return out.join('');
}

function getLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function collectRsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectRsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      results.push(full);
    }
  }
  return results.sort();
}

function findMatchingBrace(text, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function checkDelimiters(relPath, stripped) {
  const errors = [];
  const stack = [];
  const pairs = { ')': '(', '}': '{', ']': '[' };
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === '(' || ch === '{' || ch === '[') {
      stack.push({ ch, idx: i });
    } else if (ch === ')' || ch === '}' || ch === ']') {
      const top = stack.pop();
      if (!top || top.ch !== pairs[ch]) {
        const line = getLineNumber(stripped, i);
        errors.push(`[定界符] ${relPath}:${line} 出现未匹配的 '${ch}'`);
      }
    }
  }
  for (const unclosed of stack) {
    const line = getLineNumber(stripped, unclosed.idx);
    errors.push(`[定界符] ${relPath}:${line} 存在未闭合的 '${unclosed.ch}'`);
  }
  return errors;
}

function extractPubEnumVariants(stripped) {
  const enums = new Map();
  const re = /\bpub(?:\s*\([^)]*\))?\s+enum\s+([A-Z][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\{/g;
  for (const match of stripped.matchAll(re)) {
    const enumName = match[1];
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingBrace(stripped, openIdx);
    if (closeIdx === -1) continue;
    const body = stripped.slice(openIdx + 1, closeIdx);
    const variants = new Set();

    let depthParen = 0;
    let depthBrace = 0;
    let depthBracket = 0;
    let current = '';
    const flush = () => {
      const cleaned = current
        .replace(/#\[[^\]]*\]/g, ' ')
        .trim();
      const m = cleaned.match(/^([A-Z][A-Za-z0-9_]*)\b/);
      if (m) variants.add(m[1]);
      current = '';
    };

    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i];
      if (ch === '(') depthParen += 1;
      else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
      else if (ch === '{') depthBrace += 1;
      else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
      else if (ch === '[') depthBracket += 1;
      else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);

      if (ch === ',' && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        flush();
      } else if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        current += ch;
      }
    }
    flush();

    if (!enums.has(enumName)) {
      enums.set(enumName, new Set());
    }
    const target = enums.get(enumName);
    for (const v of variants) target.add(v);
  }
  return enums;
}

function extractSuperImports(stripped) {
  const imported = new Set();
  let hasWildcard = false;

  // use super::{ A, B, C as D };
  for (const m of stripped.matchAll(/\buse\s+super::\{([\s\S]*?)\}\s*;/g)) {
    const inner = m[1];
    for (const raw of inner.split(',')) {
      const token = raw.trim();
      if (!token) continue;
      if (token === '*') {
        hasWildcard = true;
        continue;
      }
      const id = token.split(/\s+as\s+/)[0].split('::')[0].trim();
      if (id) imported.add(id);
    }
  }
  // use super::Foo; / use super::*;
  for (const m of stripped.matchAll(/\buse\s+super::(\*|[A-Za-z_][A-Za-z0-9_]*)\s*;/g)) {
    if (m[1] === '*') hasWildcard = true;
    else imported.add(m[1]);
  }
  return { imported, hasWildcard };
}

function checkModuleDeclarations(srcDir, fileMap) {
  const errors = [];
  for (const [relPath, entry] of fileMap.entries()) {
    const baseName = path.basename(relPath);
    if (baseName !== 'lib.rs' && baseName !== 'main.rs' && baseName !== 'mod.rs') continue;
    const dir = path.dirname(entry.absPath);
    for (const m of entry.stripped.matchAll(/\b(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([a-z_][a-z0-9_]*)\s*;/g)) {
      const modName = m[1];
      const fileCandidate = path.join(dir, `${modName}.rs`);
      const dirCandidate = path.join(dir, modName, 'mod.rs');
      if (!fs.existsSync(fileCandidate) && !fs.existsSync(dirCandidate)) {
        const line = getLineNumber(entry.stripped, m.index);
        errors.push(`[模块声明] ${relPath}:${line} 声明了 mod ${modName}; 但找不到 ${modName}.rs 或 ${modName}/mod.rs`);
      }
    }
  }
  return errors;
}

function checkEnumVariants(fileMap) {
  const errors = [];
  const allEnums = new Map();
  for (const entry of fileMap.values()) {
    const local = extractPubEnumVariants(entry.stripped);
    for (const [enumName, variants] of local.entries()) {
      if (!allEnums.has(enumName)) allEnums.set(enumName, new Set());
      const set = allEnums.get(enumName);
      for (const v of variants) set.add(v);
    }
  }

  for (const [relPath, entry] of fileMap.entries()) {
    for (const [enumName, validVariants] of allEnums.entries()) {
      if (validVariants.size === 0) continue;
      const re = new RegExp(`\\b${enumName}::([A-Z][A-Za-z0-9_]*)\\b`, 'g');
      for (const m of entry.stripped.matchAll(re)) {
        const variant = m[1];
        if (!validVariants.has(variant)) {
          const line = getLineNumber(entry.stripped, m.index);
          errors.push(
            `[枚举变体] ${relPath}:${line} 引用了不存在的 ${enumName}::${variant}（合法变体: ${[...validVariants].join(', ')}）`
          );
        }
      }
    }
  }
  return errors;
}

function checkPlatformSuperImports(fileMap) {
  const errors = [];
  const modKey = [...fileMap.keys()].find((k) => k.endsWith('platform/mod.rs'));
  if (!modKey) return errors;

  const modEntry = fileMap.get(modKey);
  const exportedTypes = new Set();
  for (const m of modEntry.stripped.matchAll(/\bpub\s+(?:struct|enum|trait|type)\s+([A-Z][A-Za-z0-9_]*)\b/g)) {
    exportedTypes.add(m[1]);
  }
  if (exportedTypes.size === 0) return errors;

  for (const [relPath, entry] of fileMap.entries()) {
    if (!relPath.includes('platform/') || relPath.endsWith('platform/mod.rs') || relPath.endsWith('win32_ffi.rs')) {
      continue;
    }
    const { imported, hasWildcard } = extractSuperImports(entry.stripped);
    if (hasWildcard) continue;

    // 去除 use super::{ ... }; 语句本体避免自匹配
    const codeOnly = entry.stripped.replace(/\buse\s+super::\{[\s\S]*?\}\s*;/g, (s) => s.replace(/[^\n]/g, ' '));

    for (const typeName of exportedTypes) {
      if (imported.has(typeName)) continue;
      const re = new RegExp(`(?<!super::)(?<!crate::)(?<!self::)(?<!\\.)\\b${typeName}\\b`, 'g');
      const match = re.exec(codeOnly);
      if (match) {
        const line = getLineNumber(entry.stripped, match.index);
        errors.push(
          `[漏导类型] ${relPath}:${line} 使用了 ${typeName}，但顶部 use super::{ ... } 未导入该类型`
        );
      }
    }
  }
  return errors;
}

function checkTauriCommands(fileMap) {
  const errors = [];
  const libKey = [...fileMap.keys()].find((k) => k.endsWith('src/lib.rs'));
  if (!libKey) return errors;

  const declared = new Map();
  for (const [relPath, entry] of fileMap.entries()) {
    const re = /#\[tauri::command(?:\([^)]*\))?\]\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-z_][a-z0-9_]*)\b/g;
    for (const m of entry.stripped.matchAll(re)) {
      declared.set(m[1], { relPath, line: getLineNumber(entry.stripped, m.index) });
    }
  }

  const libEntry = fileMap.get(libKey);
  const handlerMatch = libEntry.stripped.match(/tauri::generate_handler!\s*\[([\s\S]*?)\]/);
  if (!handlerMatch) return errors;

  const registered = new Set();
  for (const raw of handlerMatch[1].split(',')) {
    const name = raw.trim().split('::').pop()?.trim();
    if (!name) continue;
    registered.add(name);
    if (!declared.has(name)) {
      errors.push(`[Tauri命令] ${libKey} 的 generate_handler! 注册了 '${name}'，但未找到对应的 #[tauri::command] 函数`);
    }
  }

  for (const [cmdName, loc] of declared.entries()) {
    if (!registered.has(cmdName)) {
      errors.push(`[Tauri命令] ${loc.relPath}:${loc.line} 定义了 #[tauri::command] ${cmdName}，但未注册进 generate_handler![]`);
    }
  }

  return errors;
}

function checkCrossModuleCrateCalls(fileMap) {
  const errors = [];
  const exportsByModule = new Map();

  for (const [relPath, entry] of fileMap.entries()) {
    const m = relPath.match(/src\/([a-z_][a-z0-9_]*)\.rs$/);
    if (!m) continue;
    const modName = m[1];
    const pubSyms = new Set();
    for (const sm of entry.stripped.matchAll(/\bpub(?:\s*\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|const|static|type|mod|trait)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      pubSyms.add(sm[1]);
    }
    exportsByModule.set(modName, pubSyms);
  }

  for (const [relPath, entry] of fileMap.entries()) {
    const re = /\bcrate::([a-z_][a-z0-9_]*)::([A-Za-z_][A-Za-z0-9_]*)\b/g;
    for (const m of entry.stripped.matchAll(re)) {
      const modName = m[1];
      const sym = m[2];
      if (!exportsByModule.has(modName)) continue;
      const pubSyms = exportsByModule.get(modName);
      if (!pubSyms.has(sym)) {
        const line = getLineNumber(entry.stripped, m.index);
        errors.push(`[跨模块可见性] ${relPath}:${line} 调用了 crate::${modName}::${sym}，但 ${modName}.rs 未以 pub 导出 ${sym}`);
      }
    }
  }

  return errors;
}

function checkWin32FfiDuplicates(fileMap) {
  const errors = [];
  const ffiKey = [...fileMap.keys()].find((k) => k.endsWith('platform/win32_ffi.rs'));
  if (!ffiKey) return errors;

  const entry = fileMap.get(ffiKey);
  const seen = new Map();
  const re = /^\s*pub\s+(?:const|struct|type|fn)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm;
  for (const m of entry.stripped.matchAll(re)) {
    const sym = m[1];
    const line = getLineNumber(entry.stripped, m.index);
    if (seen.has(sym)) {
      errors.push(`[FFI重复声明] ${ffiKey}:${line} 重复声明了 '${sym}'（首次出现于第 ${seen.get(sym)} 行）`);
    } else {
      seen.set(sym, line);
    }
  }
  return errors;
}

export function runRustStaticChecks(rootDir = process.cwd()) {
  const srcDir = path.join(rootDir, 'src-tauri', 'src');
  if (!fs.existsSync(srcDir)) {
    return { ok: true, filesChecked: 0, errors: [] };
  }

  const files = collectRsFiles(srcDir);
  const fileMap = new Map();
  for (const absPath of files) {
    const relPath = path.relative(rootDir, absPath).split(path.sep).join('/');
    const raw = fs.readFileSync(absPath, 'utf8');
    const stripped = stripRustCommentsAndLiterals(raw);
    fileMap.set(relPath, { absPath, raw, stripped });
  }

  const errors = [];
  for (const [relPath, entry] of fileMap.entries()) {
    errors.push(...checkDelimiters(relPath, entry.stripped));
  }
  errors.push(...checkModuleDeclarations(srcDir, fileMap));
  errors.push(...checkEnumVariants(fileMap));
  errors.push(...checkPlatformSuperImports(fileMap));
  errors.push(...checkTauriCommands(fileMap));
  errors.push(...checkCrossModuleCrateCalls(fileMap));
  errors.push(...checkWin32FfiDuplicates(fileMap));

  return {
    ok: errors.length === 0,
    filesChecked: files.length,
    errors,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const result = runRustStaticChecks(process.cwd());
  if (!result.ok) {
    console.error(`\n❌ Rust 静态预检失败（共 ${result.errors.length} 处问题，已扫描 ${result.filesChecked} 个文件）：`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(`✅ Rust 静态预检通过（已扫描 ${result.filesChecked} 个 .rs 文件，0 处问题）`);
}
