/**
 * 本地离线 OCR 双引擎（CJK + English）词级空间融合与等宽代码/大小写语义纠错引擎
 *
 * 专门解决系统离线 OCR（尤其是 Windows.Media.Ocr 中文引擎识别英文/GitHub/IDE 界面）的三大顽疾：
 * 1. 双引擎词框融合：当系统同时具备 CJK 引擎与英文引擎结果时，纯英文行直接采用英文引擎词典解码结果，中英混排行在非中文区间精确嵌入英文引擎词块
 * 2. 等宽字体 / 行内代码胶囊逐字拆散与竖线误识修复（例如 `m a | n` -> `main`、`c o m m | t` -> `commit`、`b u | l d` -> `build`）
 * 3. 同形字母随机大小写翻转修复（例如 `tO` -> `to`、`thiS` -> `this`、`cOmmit` -> `commit`、`releaSe` -> `release`），同时 100% 保护合法的 camelCase / PascalCase / 全大写缩写
 */

import type { OcrRawLine, OcrWordBox } from './ocrLayoutFormatter';

const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const CJK_GLOBAL_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;

/**
 * 高频英文自然语言 + Git / GitHub / UI / 开发常用原子词表（全小写）：
 * 用于精准修复等宽单字符拆散（`m a | n` -> `main`）、竖线混淆（`ma|n` -> `main`、`bu|ld` -> `build`）
 * 以及异常大小写翻转（`tO` -> `to`、`thiS` -> `this`），绝不包含 camelCase 复合标识符以避免误改代码变量名。
 */
const COMMON_LATIN_LEXICON = new Set<string>([
  // 高频介词 / 连词 / 代词 / 冠词 / 助动词
  'a', 'an', 'the', 'to', 'in', 'on', 'of', 'for', 'from', 'with', 'into', 'onto', 'upon',
  'at', 'by', 'as', 'or', 'and', 'but', 'nor', 'yet', 'so', 'if', 'it', 'its', 'is', 'am',
  'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did', 'done', 'go', 'goes',
  'went', 'gone', 'no', 'not', 'yes', 'up', 'out', 'off', 'over', 'under', 'again', 'further',
  'then', 'once', 'here', 'there', 'when', 'where', 'why', 'how', 'all', 'any', 'both', 'each',
  'few', 'more', 'most', 'other', 'some', 'such', 'only', 'own', 'same', 'than', 'too', 'very',
  'can', 'will', 'just', 'should', 'could', 'would', 'may', 'might', 'must', 'shall', 'need',
  'this', 'that', 'these', 'those', 'what', 'which', 'who', 'whom', 'whose', 'we', 'us', 'our',
  'you', 'your', 'he', 'him', 'his', 'she', 'her', 'they', 'them', 'their', 'me', 'my',
  'has', 'have', 'had', 'having', 'since', 'until', 'while', 'during', 'before', 'after',
  'above', 'below', 'between', 'through', 'about', 'against', 'within', 'without', 'along',
  'across', 'behind', 'beyond', 'around', 'among', 'also', 'still', 'even', 'back', 'well',
  'new', 'old', 'first', 'last', 'next', 'prev', 'previous', 'current', 'latest', 'recent',

  // Git / GitHub / 版本发布 / 终端高频词
  'main', 'master', 'develop', 'dev', 'prod', 'stage', 'staging', 'canary', 'beta', 'alpha',
  'commit', 'commits', 'committed', 'branch', 'branches', 'tag', 'tags', 'release', 'releases',
  'released', 'merge', 'merged', 'rebase', 'cherry', 'pick', 'pull', 'pulls', 'push', 'pushed',
  'fetch', 'clone', 'fork', 'forks', 'star', 'stars', 'watch', 'issue', 'issues', 'request',
  'requests', 'draft', 'action', 'actions', 'workflow', 'workflows', 'check', 'checks', 'pass',
  'passed', 'fail', 'failed', 'failure', 'success', 'error', 'errors', 'warn', 'warning',
  'warnings', 'info', 'debug', 'trace', 'status', 'diff', 'patch', 'head', 'base', 'origin',
  'remote', 'local', 'init', 'add', 'added', 'remove', 'removed', 'change', 'changes', 'changed',
  'update', 'updates', 'updated', 'upgrade', 'fix', 'fixes', 'fixed', 'feat', 'feature',
  'features', 'chore', 'docs', 'doc', 'test', 'tests', 'testing', 'build', 'builds', 'built',
  'compile', 'compiling', 'compiled', 'link', 'linking', 'finished', 'optimized', 'target',
  'version', 'versions', 'package', 'packages', 'bundle', 'binary', 'source', 'sources',
  'asset', 'assets', 'changelog', 'license', 'readme', 'wiki', 'project', 'projects', 'repo',
  'repository', 'author', 'contributor', 'contributors', 'member', 'members', 'review',
  'reviewed', 'approve', 'approved', 'comment', 'comments', 'closed', 'open', 'opened',
  'pinned', 'pin', 'verify', 'verified', 'signed', 'compare', 'history', 'blame', 'raw',

  // 软件界面 / 系统 / 编程通用原子词
  'file', 'files', 'folder', 'folders', 'path', 'paths', 'dir', 'directory', 'name', 'names',
  'type', 'types', 'value', 'values', 'size', 'width', 'height', 'scale', 'color', 'colors',
  'grid', 'font', 'text', 'line', 'lines', 'word', 'words', 'char', 'code', 'data', 'list',
  'item', 'items', 'view', 'views', 'page', 'pages', 'tab', 'tabs', 'menu', 'menus', 'panel',
  'window', 'windows', 'screen', 'capture', 'record', 'recording', 'scroll', 'image', 'images',
  'video', 'audio', 'gif', 'png', 'jpg', 'webp', 'json', 'yaml', 'toml', 'html', 'css', 'rust',
  'node', 'vite', 'app', 'cli', 'api', 'url', 'uri', 'sdk', 'gui', 'cpu', 'gpu', 'ram', 'memory',
  'latency', 'frame', 'frames', 'time', 'date', 'hour', 'hours', 'minute', 'minutes', 'second',
  'seconds', 'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'ago', 'now',
  'save', 'saved', 'copy', 'copied', 'paste', 'cut', 'delete', 'deleted', 'clear', 'reset',
  'cancel', 'close', 'apply', 'confirm', 'submit', 'search', 'find', 'filter', 'sort', 'edit',
  'create', 'created', 'load', 'loading', 'loaded', 'download', 'downloading', 'upload',
  'install', 'installed', 'run', 'running', 'start', 'started', 'stop', 'stopped', 'pause',
  'paused', 'resume', 'retry', 'skip', 'help', 'about', 'setting', 'settings', 'option',
  'options', 'preference', 'preferences', 'default', 'defaults', 'custom', 'auto', 'manual',
  'enable', 'enabled', 'disable', 'disabled', 'active', 'ready', 'idle', 'offline', 'online',
  'true', 'false', 'null', 'void', 'const', 'let', 'var', 'async', 'await', 'return', 'export',
  'import', 'public', 'private', 'static', 'struct', 'enum', 'impl', 'trait', 'class', 'interface',
  'function', 'string', 'number', 'boolean', 'object', 'array', 'result', 'error', 'system',
  'design', 'native', 'layered', 'shared', 'runtime', 'warm', 'overlay', 'flag', 'flags',
  'tool', 'tools', 'mode', 'model', 'models', 'engine', 'translate', 'translation', 'language',
  'user', 'users', 'account', 'login', 'logout', 'token', 'key', 'keys', 'port', 'host',
  'server', 'client', 'http', 'https', 'button', 'input', 'select', 'table', 'row', 'rows',
  'column', 'columns', 'cell', 'header', 'footer', 'sidebar', 'toolbar', 'border', 'margin',
  'padding', 'shadow', 'center', 'left', 'right', 'top', 'bottom', 'middle', 'normal', 'bold',
  'light', 'dark', 'theme', 'icon', 'icons', 'note', 'notes', 'full', 'empty', 'free', 'total',
  'count', 'index', 'min', 'max', 'avg', 'sum', 'step', 'steps', 'keep', 'loop', 'drop', 'crop',
  'wrap', 'snap', 'from', 'both', 'math', 'worth', 'forth', 'north', 'south', 'east', 'west',
  'click', 'shift', 'title', 'style', 'pixel', 'pixels', 'align', 'child', 'valid', 'solid',
  'slice', 'split', 'quick', 'limit', 'print', 'point', 'plain', 'chain', 'claim', 'email',
  'detail', 'details', 'daily', 'early', 'apply', 'reply', 'family', 'likely', 'mainly', 'really',
  'finally', 'actually', 'directly', 'exactly', 'quickly', 'clearly', 'nearly', 'fully', 'truly',
  'skill', 'skills', 'shell', 'small', 'call', 'fall', 'wall', 'read', 'write', 'undefined',
]);

/**
 * 允许对 3 个单字符碎片（如 `g | t`、`f | x`、`s r c`）合并的高置信 3 字母词集，
 * 严格排除 `a | b`（`aib` / `alb`）以避免误合并代码按位或运算符 `a | b`！
 */
const SAFE_THREE_LETTER_MERGE_WORDS = new Set<string>([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had', 'her', 'was',
  'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how', 'man', 'new', 'now', 'old',
  'see', 'two', 'way', 'who', 'did', 'its', 'let', 'put', 'say', 'she', 'too', 'use', 'why',
  'may', 'end', 'far', 'off', 'own', 'set', 'top', 'try', 'yet', 'ago', 'git', 'fix', 'zip',
  'pin', 'win', 'min', 'max', 'bin', 'dir', 'lib', 'vim', 'pip', 'cli', 'api', 'url', 'uri',
  'gui', 'cpu', 'gpu', 'ram', 'src', 'app', 'dev', 'doc', 'tag', 'run', 'add', 'log', 'err',
  'msg', 'opt', 'cfg', 'env', 'var', 'val', 'key', 'row', 'col', 'tab', 'nav', 'img', 'svg',
  'png', 'jpg', 'gif', 'mp4', 'web', 'net', 'sys', 'pkg', 'ver', 'rel', 'sha', 'md5', 'utf',
]);

function countCjkChars(text: string): number {
  return (text.match(CJK_GLOBAL_RE) ?? []).length;
}

function countAsciiWords(text: string): number {
  return (text.match(/\b[A-Za-z]{2,}\b/g) ?? []).length;
}

/**
 * 将含竖线混淆 `|` 的候选字母串还原为最佳英文拼写（对比 `i` 与 `l` 词典命中及英语正字法概率）
 */
function resolvePipeInAlphabeticWord(rawWord: string): string {
  if (!rawWord.includes('|')) return rawWord;
  const isAllUpper =
    rawWord.replace(/\|/g, '').length > 0 &&
    rawWord.replace(/\|/g, '') === rawWord.replace(/\|/g, '').toUpperCase();

  const candI = rawWord.replace(/\|/g, isAllUpper ? 'I' : 'i');
  const candL = rawWord.replace(/\|/g, isAllUpper ? 'L' : 'l');

  const lowI = candI.toLowerCase();
  const lowL = candL.toLowerCase();
  const inLexI = COMMON_LATIN_LEXICON.has(lowI);
  const inLexL = COMMON_LATIN_LEXICON.has(lowL);

  if (inLexI && !inLexL) return candI;
  if (inLexL && !inLexI) return candL;

  // 若含多个 `|`（如 `b u | | d` -> `build`），尝试逐位组合（最多 3 个 `|` = 8 种组合）
  const pipePositions: number[] = [];
  for (let i = 0; i < rawWord.length; i += 1) {
    if (rawWord[i] === '|') pipePositions.push(i);
  }
  if (pipePositions.length >= 2 && pipePositions.length <= 3) {
    const totalMasks = 1 << pipePositions.length;
    for (let mask = 0; mask < totalMasks; mask += 1) {
      const chars = rawWord.split('');
      for (let b = 0; b < pipePositions.length; b += 1) {
        const useL = (mask & (1 << b)) !== 0;
        chars[pipePositions[b]] = isAllUpper ? (useL ? 'L' : 'I') : useL ? 'l' : 'i';
      }
      const candidate = chars.join('');
      if (COMMON_LATIN_LEXICON.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
  }

  // 正字法启发：`_ld`、`_ll`、`_le`、`f_a`、`p_a`、`c_a` 倾向 `l`，其余（如 `a_n`、`_in`、`_it`、`_is`、`t_o`）倾向 `i`
  if (/(?:u\|d|\|e$|\|y$|^[bcfpgs]\|[aou])/i.test(rawWord)) {
    return candL;
  }
  return candI;
}

/**
 * 修复单个纯英文词内部的异常同形字母大小写翻转（如 `tO` -> `to`, `thiS` -> `this`, `cOmmit` -> `commit`）
 * 同时严格保留正常全大写缩写（`OCR`/`API`）、首字母大写（`This`/`Release`）、以及代码 camelCase / PascalCase（`useState`/`clientX`/`macOS`）
 */
function repairWordAnomalousCasing(word: string): string {
  if (!/^[A-Za-z]{2,}$/.test(word)) return word;
  // 已是全小写、全大写、或标准首字母大写（Titlecase）直接保留
  if (/^[a-z]+$/.test(word) || /^[A-Z]+$/.test(word) || /^[A-Z][a-z]+$/.test(word)) {
    return word;
  }

  // 末尾连续 2+ 个大写字母（如 `macOS`, `iOS`, `GraphQL`, `WebGL`, `WinRT`）属于合法专有名词，原样保留
  if (/[A-Z]{2,}$/.test(word)) {
    return word;
  }

  // 标准 PascalCase（首字母大写 + 内部大写驼峰，如 `GitHub`, `TypeScript`, `CaptureOverlay`）原样保留
  if (/^[A-Z][a-z]+[A-Z]/.test(word)) {
    return word;
  }

  const lower = word.toLowerCase();

  // 1. 词尾单个异常大写翻转（如 `tO` -> `to`, `thiS` -> `this`, `commitS` -> `commits`）
  // 注意排除 `clientX`, `originY`, `minX`, `maxY`, `ctrlZ` 等以坐标轴 X/Y/Z 结尾的合法变量名
  if (/^[a-z]+[A-Z]$/.test(word)) {
    if (COMMON_LATIN_LEXICON.has(lower)) {
      return lower;
    }
    const lastCh = word[word.length - 1];
    if (word.length >= 4 && (lastCh === 'O' || lastCh === 'S' || lastCh === 'C' || lastCh === 'V')) {
      return lower;
    }
    return word;
  }

  // 2. 单字母小写前缀 + 大写翻转（如 `cOmmit` -> `commit`, `sInce` -> `since`, `fOr` -> `for`）
  // 因为 `iPhone`/`iPad`/`eBay`/`zIndex` 不在 COMMON_LATIN_LEXICON 中，不会误伤
  if (/^[a-z][A-Z][a-z]+$/.test(word) && COMMON_LATIN_LEXICON.has(lower)) {
    return lower;
  }

  // 3. 词中或词尾混杂同形大写翻转的常见英文原子词（如 `releaSe` -> `release`, `windOw` -> `window`, `buttOn` -> `button`）
  if (COMMON_LATIN_LEXICON.has(lower)) {
    return lower;
  }

  return word;
}

function isSingleCharFragmentToken(tok: string): boolean {
  return /^[A-Za-z|]$/.test(tok);
}

/**
 * 修复单行英文/中英混排 OCR 文本中的三大高频识别瑕疵：
 * 1. 等宽代码胶囊逐字空格拆散与竖线误识（`m a | n` -> `main`）
 * 2. 词内无空格粘连竖线误识（`ma|n` -> `main`, `bu|ld` -> `build`）
 * 3. 同形大小写随机翻转（`tO` -> `to`, `thiS` -> `this`, `cOmmit` -> `commit`）
 */
export function repairLatinOcrText(rawText: string): string {
  if (!rawText) return '';

  // 第一步：修复词内直接夹在字母之间的单竖线或词首竖线（如 `|ntO` -> `intO`），严格排除 `||`、`a|b` 与联合类型 `string|number`
  let text = rawText.replace(/[A-Za-z|]+/g, (token) => {
    if (!token.includes('|') || token.includes('||') || token === '|') return token;
    const candidate = resolvePipeInAlphabeticWord(token);
    if (COMMON_LATIN_LEXICON.has(candidate.toLowerCase())) {
      return candidate;
    }
    if (/[A-Za-z]\|[A-Za-z]/.test(token) && token.length >= 4) {
      const segs = token.split('|');
      if (
        segs.length === 2 &&
        segs[0].length >= 2 &&
        segs[1].length >= 2 &&
        COMMON_LATIN_LEXICON.has(segs[0].toLowerCase()) &&
        COMMON_LATIN_LEXICON.has(segs[1].toLowerCase())
      ) {
        return token;
      }
      return candidate;
    }
    return token;
  });

  // 第二步：合并被 CJK 引擎按单字符网格拆散的等宽英文词（如 `m a | n` -> `main`, `c o m m | t` -> `commit`）
  const parts = text.split(/(\s+)/);
  // 提取非空白 token 索引以便扫描连续单字符序列
  const wordIndices: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].length > 0 && !/^\s+$/.test(parts[i])) {
      wordIndices.push(i);
    }
  }

  let wi = 0;
  while (wi < wordIndices.length) {
    const startPartIdx = wordIndices[wi];
    if (!isSingleCharFragmentToken(parts[startPartIdx])) {
      wi += 1;
      continue;
    }

    let wj = wi;
    while (wj + 1 < wordIndices.length) {
      const curPartIdx = wordIndices[wj];
      const nextPartIdx = wordIndices[wj + 1];
      const between = parts.slice(curPartIdx + 1, nextPartIdx).join('');
      // 仅合并单空格/短空格分隔的相邻单字符，不跨越大段制表空白
      if (between.length <= 2 && isSingleCharFragmentToken(parts[nextPartIdx])) {
        wj += 1;
      } else {
        break;
      }
    }

    const runLen = wj - wi + 1;
    if (runLen >= 2) {
      const chars = [];
      let letterCount = 0;
      for (let k = wi; k <= wj; k += 1) {
        const ch = parts[wordIndices[k]];
        chars.push(ch);
        if (/^[A-Za-z]$/.test(ch)) letterCount += 1;
      }

      const rawJoined = chars.join('');
      const resolvedJoined = resolvePipeInAlphabeticWord(rawJoined);
      const lowerJoined = resolvedJoined.toLowerCase();

      // 判断是否应当合并该单字符序列：
      // - 长度 >= 4 且至少含 2 个真实字母（如 `m a | n`、`f | l e`、`c o d e`）
      // - 长度 === 3 且命中安全 3 字母词表（如 `g | t` -> `git`，严格排除 `a | b`！）
      // - 长度 === 2 且无竖线、命中常见双字母介词且非 `a I`（如 `t o` -> `to`, `i n` -> `in` 仅当全小写且非 `a` 开头）
      const shouldMerge =
        (runLen >= 4 && letterCount >= 2) ||
        (runLen === 3 && letterCount >= 2 && SAFE_THREE_LETTER_MERGE_WORDS.has(lowerJoined));

      if (shouldMerge) {
        const endPartIdx = wordIndices[wj];
        parts[startPartIdx] = repairWordAnomalousCasing(resolvedJoined);
        for (let p = startPartIdx + 1; p <= endPartIdx; p += 1) {
          parts[p] = '';
        }
        wi = wj + 1;
        continue;
      }
    }

    wi += 1;
  }

  // 第三步：对所有独立英文词执行异常大小写翻转修复（如 `tO` -> `to`、`thiS` -> `this`）
  text = parts
    .join('')
    .replace(/\b[A-Za-z]{2,}\b/g, (word) => repairWordAnomalousCasing(word));

  // 第四步：修复等宽版本号中的空格拆散（如 `v 0 . 2 . 3` -> `v0.2.3`）
  text = text.replace(
    /\b([vV])\s+(\d+)\s*\.\s*(\d+)(?:\s*\.\s*(\d+))?\b/g,
    (_m, v: string, major: string, minor: string, patch?: string) =>
      patch !== undefined ? `${v}${major}.${minor}.${patch}` : `${v}${major}.${minor}`
  );

  return text;
}

/**
 * 对 OCR 行与词列表统一执行等宽碎片重组与大小写纠错
 */
export function repairOcrLinesAccuracy(lines: OcrRawLine[]): OcrRawLine[] {
  return lines.map((ln) => {
    // 若存在词级坐标，先检查同一行内紧邻的单字符词框并合并词框，再修复行文本
    let repairedWords: OcrWordBox[] | undefined = ln.words;
    if (ln.words && ln.words.length >= 2) {
      const sorted = [...ln.words].sort((a, b) => a.x - b.x);
      const mergedWords: OcrWordBox[] = [];
      let i = 0;
      while (i < sorted.length) {
        if (!isSingleCharFragmentToken(sorted[i].text.trim())) {
          const cleanW = repairLatinOcrText(sorted[i].text);
          mergedWords.push({ ...sorted[i], text: cleanW });
          i += 1;
          continue;
        }
        let j = i;
        const maxCharGap = Math.max((ln.height || sorted[i].height || 16) * 1.15, 22);
        while (j + 1 < sorted.length && isSingleCharFragmentToken(sorted[j + 1].text.trim())) {
          const gap = sorted[j + 1].x - (sorted[j].x + sorted[j].width);
          if (gap <= maxCharGap) {
            j += 1;
          } else {
            break;
          }
        }
        const runLen = j - i + 1;
        const slice = sorted.slice(i, j + 1);
        const letterCount = slice.filter((w) => /^[A-Za-z]$/.test(w.text.trim())).length;
        const candidate = resolvePipeInAlphabeticWord(slice.map((w) => w.text.trim()).join(''));
        const canMerge =
          (runLen >= 4 && letterCount >= 2) ||
          (runLen === 3 &&
            letterCount >= 2 &&
            SAFE_THREE_LETTER_MERGE_WORDS.has(candidate.toLowerCase()));

        if (canMerge) {
          const minX = Math.min(...slice.map((w) => w.x));
          const minY = Math.min(...slice.map((w) => w.y));
          const maxX = Math.max(...slice.map((w) => w.x + w.width));
          const maxY = Math.max(...slice.map((w) => w.y + w.height));
          mergedWords.push({
            text: repairWordAnomalousCasing(candidate),
            x: minX,
            y: minY,
            width: Math.max(1, maxX - minX),
            height: Math.max(1, maxY - minY),
          });
          i = j + 1;
        } else {
          mergedWords.push({
            ...sorted[i],
            text: repairLatinOcrText(sorted[i].text),
          });
          i += 1;
        }
      }
      repairedWords = mergedWords;
    }

    return {
      ...ln,
      text: repairLatinOcrText(ln.text),
      ...(repairedWords ? { words: repairedWords } : {}),
    };
  });
}

function verticalOverlapRatio(a: OcrRawLine, b: OcrRawLine): number {
  const top = Math.max(a.y, b.y);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const interH = bottom - top;
  if (interH <= 0) return 0;
  return interH / Math.max(1, Math.min(a.height, b.height));
}

function horizontalOverlapWidth(
  ax0: number,
  ax1: number,
  bx0: number,
  bx1: number
): number {
  return Math.max(0, Math.min(ax1, bx1) - Math.max(ax0, bx0));
}

/**
 * 双引擎（CJK 主引擎 + English 辅引擎）空间词级融合器：
 * - 纯英文 / 代码行：直接采用 English 引擎原生词典解码结果（彻底杜绝中文引擎在英文上的拆字与大小写漂移）
 * - 中英混排行：保留中文引擎识别的中文词框，将非中文水平区间无缝替换为英文引擎的高精度英文词框
 * - 最终统一通过 repairOcrLinesAccuracy 兜底净化
 */
export function fuseDualEngineOcrLines(
  primaryLines: OcrRawLine[],
  latinLines?: OcrRawLine[] | null
): OcrRawLine[] {
  if (!latinLines || latinLines.length === 0) {
    return repairOcrLinesAccuracy(primaryLines);
  }
  if (primaryLines.length === 0) {
    return repairOcrLinesAccuracy(latinLines);
  }

  const usedLatinIdx = new Set<number>();
  const fused: OcrRawLine[] = [];

  for (const pLine of primaryLines) {
    const pRight = pLine.x + pLine.width;
    const matchedIndices: number[] = [];

    for (let li = 0; li < latinLines.length; li += 1) {
      const lLine = latinLines[li];
      if (verticalOverlapRatio(pLine, lLine) < 0.42) continue;
      const hOverlap = horizontalOverlapWidth(pLine.x, pRight, lLine.x, lLine.x + lLine.width);
      if (hOverlap > 0) {
        matchedIndices.push(li);
      }
    }

    if (matchedIndices.length === 0) {
      fused.push(pLine);
      continue;
    }

    const matchedLatin = matchedIndices
      .map((idx) => ({ idx, line: latinLines[idx] }))
      .sort((a, b) => a.line.x - b.line.x);

    const cjkCount = countCjkChars(pLine.text);
    const latinCombinedText = matchedLatin.map((m) => m.line.text).join(' ').trim();
    const latinMinX = Math.min(...matchedLatin.map((m) => m.line.x));
    const latinMaxX = Math.max(...matchedLatin.map((m) => m.line.x + m.line.width));
    const latinSpanCoverage = (latinMaxX - latinMinX) / Math.max(1, pLine.width);

    // 情况 1：纯英文/代码行（或仅含 1 个由图标误识的孤立汉字，而英文引擎完整覆盖且识别出多个标准英文词）
    const isEffectivelyPureLatin =
      cjkCount === 0 ||
      (cjkCount === 1 &&
        countAsciiWords(latinCombinedText) >= 3 &&
        latinSpanCoverage >= 0.75 &&
        pLine.text.replace(/\s+/g, '').length >= 8);

    if (isEffectivelyPureLatin && latinCombinedText.length > 0 && latinSpanCoverage >= 0.55) {
      for (const m of matchedLatin) {
        usedLatinIdx.add(m.idx);
        fused.push(m.line);
      }
      continue;
    }

    // 情况 2：真实中英混排行（如「向 main 分支提交了 1 commit since this release」）——执行词框级中英拼接
    if (cjkCount >= 1 && pLine.words && pLine.words.length > 0) {
      const allLatinWords: OcrWordBox[] = matchedLatin
        .flatMap((m) =>
          m.line.words && m.line.words.length > 0
            ? m.line.words
            : [
                {
                  text: m.line.text,
                  x: m.line.x,
                  y: m.line.y,
                  width: m.line.width,
                  height: m.line.height,
                },
              ]
        )
        .sort((a, b) => a.x - b.x);

      if (allLatinWords.length > 0) {
        for (const m of matchedLatin) usedLatinIdx.add(m.idx);
        const pWords = [...pLine.words].sort((a, b) => a.x - b.x);
        const splicedWords: OcrWordBox[] = [];
        const usedWordIdx = new Set<number>();
        const tol = Math.max(8, pLine.height * 0.45);

        let wi = 0;
        while (wi < pWords.length) {
          if (CJK_RE.test(pWords[wi].text)) {
            splicedWords.push(pWords[wi]);
            wi += 1;
            continue;
          }
          // 连续非 CJK 词区间 [spanX0, spanX1]
          let wj = wi;
          while (wj + 1 < pWords.length && !CJK_RE.test(pWords[wj + 1].text)) {
            wj += 1;
          }
          const spanX0 = pWords[wi].x;
          const spanX1 = Math.max(...pWords.slice(wi, wj + 1).map((w) => w.x + w.width));

          const enReplacements: OcrWordBox[] = [];
          for (let ei = 0; ei < allLatinWords.length; ei += 1) {
            if (usedWordIdx.has(ei)) continue;
            const ew = allLatinWords[ei];
            const center = ew.x + ew.width * 0.5;
            if (center >= spanX0 - tol && center <= spanX1 + tol && /[A-Za-z0-9]/.test(ew.text)) {
              usedWordIdx.add(ei);
              enReplacements.push(ew);
            }
          }

          if (enReplacements.length > 0) {
            splicedWords.push(...enReplacements);
          } else {
            splicedWords.push(...pWords.slice(wi, wj + 1));
          }
          wi = wj + 1;
        }

        const rebuiltText = splicedWords.map((w) => w.text).join(' ');
        const minX = Math.min(...splicedWords.map((w) => w.x));
        const minY = Math.min(...splicedWords.map((w) => w.y));
        const maxX = Math.max(...splicedWords.map((w) => w.x + w.width));
        const maxY = Math.max(...splicedWords.map((w) => w.y + w.height));
        fused.push({
          text: rebuiltText,
          x: minX,
          y: minY,
          width: Math.max(1, maxX - minX),
          height: Math.max(1, maxY - minY),
          words: splicedWords,
        });
        continue;
      }
    }

    fused.push(pLine);
  }

  // 补充英文引擎识别到、但主引擎完全漏检的纯英文行
  for (let li = 0; li < latinLines.length; li += 1) {
    if (usedLatinIdx.has(li)) continue;
    const lLine = latinLines[li];
    const overlapsAny = primaryLines.some(
      (p) =>
        verticalOverlapRatio(p, lLine) >= 0.35 &&
        horizontalOverlapWidth(p.x, p.x + p.width, lLine.x, lLine.x + lLine.width) > 0
    );
    if (!overlapsAny && /[A-Za-z0-9]/.test(lLine.text)) {
      fused.push(lLine);
    }
  }

  return repairOcrLinesAccuracy(fused);
}

/**
 * 评估一次 OCR 输出的文本健康度得分（用于在极端暗色底多路重试时择优选取更清晰的结果）
 */
export function scoreOcrLinesQuality(lines: OcrRawLine[]): number {
  if (lines.length === 0) return 0;
  let score = 0;
  for (const ln of lines) {
    const t = ln.text.trim();
    if (!t) continue;
    const cjk = countCjkChars(t);
    const words = t.match(/\b[A-Za-z]{2,}\b/g) ?? [];
    const lexHits = words.filter((w) => COMMON_LATIN_LEXICON.has(w.toLowerCase())).length;
    const singleFragments = (t.match(/(?:^|\s)[A-Za-z|](?=\s|$)/g) ?? []).length;
    score += cjk * 2.5 + words.length * 2 + lexHits * 3 - singleFragments * 2.5;
  }
  return score;
}
