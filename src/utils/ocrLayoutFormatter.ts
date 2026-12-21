/**
 * 本地离线 OCR 智能文档排版还原器（纯 TypeScript，零外部依赖、零网络调用）
 * 将系统离线 OCR 返回的行/词级像素坐标智能还原为可直接粘贴到 Word/Notion/飞书的文档格式：
 * - 修复 Windows.Media.Ocr 中文逐字插空问题（如「你 好 世 界」->「你好世界」）
 * - 自动识别标题层级（# / ##）
 * - 自动识别表格多列对齐（| 列1 | 列2 |）
 * - 自动识别代码块与缩进（```lang ... ```）
 * - 自动识别无序/有序列表与合并自然段软换行
 */

import { repairLatinOcrText } from './ocrPostProcessor';

export interface OcrWordBox {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrRawLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  words?: OcrWordBox[];
}

export interface FormattedOcrDocument {
  markdown: string;
  plainText: string;
  paragraphs: Array<{
    box: [number, number, number, number];
    text: string;
    isCode: boolean;
  }>;
}

const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/;
const CJK_SPACE_FIX_RE = /([\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef])\s+(?=[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef])/g;
const CJK_PUNCT_SPACE_RE = /([\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af])\s+([，。！？；：、）】》」』”’])/g;
const LIST_ITEM_RE = /^(?:[-*•·▪▸]\s+|\d{1,3}[.)、]\s+)/;
const CODE_HINT_RE =
  /(?:^\s*(?:const|let|var|function|export|import|interface|type|class|fn|pub|struct|enum|impl|def|return|if|for|while|async|await)\b|^\s*\$\s+|=>|::|;\s*$|\{\s*$|\}\s*$|#include\b|SELECT\s+.+\s+FROM\b|POST\s+\/|GET\s+\/)/i;

/**
 * 清理 Windows OCR 在中文字符间插入的多余空格，并修复英文等宽拆字、竖线误识与大小写翻转
 */
export function normalizeOcrLineText(raw: string): string {
  let out = raw.replace(/\r/g, '').trim();
  if (!out) return '';
  out = out.replace(CJK_SPACE_FIX_RE, '$1');
  out = out.replace(CJK_PUNCT_SPACE_RE, '$1$2');
  out = out.replace(/([（【《「『“‘])\s+([\u3400-\u9fff\u3040-\u30ff\uac00-\ud7afA-Za-z0-9])/g, '$1$2');
  out = out.replace(/([，。！？；：、）】》」』])\s+/g, '$1');
  out = repairLatinOcrText(out);
  return out;
}

/**
 * 拆分同一 OcrRawLine 内跨列的大间距词块（Windows.Media.Ocr 常把表格同一行的多列合并为单个 Line）
 */
export function splitWideGapLines(lines: OcrRawLine[]): OcrRawLine[] {
  const result: OcrRawLine[] = [];
  for (const ln of lines) {
    if (!ln.words || ln.words.length < 2) {
      result.push(ln);
      continue;
    }
    const words = [...ln.words]
      .filter((w) => w.text && w.text.trim().length > 0 && w.width > 0 && w.height > 0)
      .sort((a, b) => a.x - b.x);
    if (words.length < 2) {
      result.push(ln);
      continue;
    }

    const gapThreshold = Math.max((ln.height || words[0].height || 16) * 1.75, 26);
    const segments: OcrWordBox[][] = [[words[0]]];

    for (let i = 1; i < words.length; i += 1) {
      const prev = words[i - 1];
      const cur = words[i];
      const gap = cur.x - (prev.x + prev.width);
      if (gap > gapThreshold) {
        segments.push([cur]);
      } else {
        segments[segments.length - 1].push(cur);
      }
    }

    if (segments.length === 1) {
      result.push(ln);
      continue;
    }

    for (const seg of segments) {
      const minX = Math.min(...seg.map((w) => w.x));
      const minY = Math.min(...seg.map((w) => w.y));
      const maxX = Math.max(...seg.map((w) => w.x + w.width));
      const maxY = Math.max(...seg.map((w) => w.y + w.height));
      result.push({
        text: seg.map((w) => w.text).join(' '),
        x: minX,
        y: minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
        words: seg,
      });
    }
  }
  return result;
}

/**
 * 按视觉基线合并同一水平行的碎片文本（例如表格的多个单元格）
 */
function groupLinesIntoVisualRows(lines: OcrRawLine[]): OcrRawLine[][] {
  const expanded = splitWideGapLines(lines);
  const valid = expanded
    .map((ln) => ({ ...ln, text: normalizeOcrLineText(ln.text) }))
    .filter((ln) => ln.text.length > 0 && ln.width > 0 && ln.height > 0);

  if (valid.length === 0) return [];
  valid.sort((a, b) => a.y - b.y || a.x - b.x);

  const rows: OcrRawLine[][] = [];
  for (const line of valid) {
    const centerY = line.y + line.height * 0.5;
    let placed = false;
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 3); i -= 1) {
      const row = rows[i];
      const ref = row[0];
      const refCenterY = ref.y + ref.height * 0.5;
      const tol = Math.max(ref.height, line.height) * 0.55;
      if (Math.abs(centerY - refCenterY) <= tol) {
        row.push(line);
        placed = true;
        break;
      }
    }
    if (!placed) rows.push([line]);
  }

  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
  }
  rows.sort((a, b) => a[0].y - b[0].y);
  return rows;
}

function median(values: number[]): number {
  if (values.length === 0) return 16;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function isLikelyTableBlock(rows: OcrRawLine[][], startIdx: number, bodyH = 16): number {
  const firstRow = rows[startIdx];
  if (firstRow.length < 2) return 0;
  if (firstRow.some((cell) => isCodeLine(cell.text))) return 0;

  let count = 0;
  const expectedCols = firstRow.length;
  for (let i = startIdx; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.length < 2 || Math.abs(r.length - expectedCols) > 1) break;
    if (r.some((cell) => isCodeLine(cell.text))) break;
    if (i > startIdx) {
      const prevRow = rows[i - 1];
      const prevBottom = Math.max(...prevRow.map((c) => c.y + c.height));
      const curTop = Math.min(...r.map((c) => c.y));
      if (curTop - prevBottom > Math.max(bodyH * 2.8, 56)) break;
    }
    count += 1;
  }
  return count >= 2 ? count : 0;
}

/**
 * 检测多窗口并排或双栏排版中的全高空白纵向分栏沟槽（Gutter）：
 * 若存在宽度 >= max(bodyH * 2.8, 48) 的纵向空白带且并非对齐表格，则按左栏 -> 右栏顺序独立还原排版，
 * 彻底消除左右并排窗口文字串行、代码块吞噬右侧窗口正文的问题。
 */
function partitionLinesByVerticalColumns(lines: OcrRawLine[]): OcrRawLine[][] {
  if (lines.length < 4) return [lines];

  const probeRows = groupLinesIntoVisualRows(lines);
  if (probeRows.length >= 2) {
    const hMed = median(probeRows.flatMap((r) => r.map((c) => c.height)));
    if (isLikelyTableBlock(probeRows, 0, hMed) >= Math.ceil(probeRows.length * 0.6)) {
      return [lines];
    }
  }

  const bodyH = median(lines.map((l) => l.height));
  const minGutter = Math.max(bodyH * 2.8, 48);
  const intervals = lines
    .map((l) => ({ start: l.x, end: l.x + l.width }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  let mergedEnd = intervals[0].end;
  let bestSplitX: number | null = null;
  let bestGap = 0;

  for (let i = 1; i < intervals.length; i += 1) {
    const cur = intervals[i];
    if (cur.start - mergedEnd >= minGutter) {
      const gap = cur.start - mergedEnd;
      if (gap > bestGap) {
        bestGap = gap;
        bestSplitX = (mergedEnd + cur.start) / 2;
      }
    }
    if (cur.end > mergedEnd) {
      mergedEnd = cur.end;
    }
  }

  if (bestSplitX === null) return [lines];

  const left = lines.filter((l) => l.x + l.width * 0.5 < bestSplitX!);
  const right = lines.filter((l) => l.x + l.width * 0.5 >= bestSplitX!);
  if (left.length === 0 || right.length === 0) return [lines];

  return [
    ...partitionLinesByVerticalColumns(left),
    ...partitionLinesByVerticalColumns(right),
  ];
}

function formatTableMarkdown(tableRows: OcrRawLine[][]): string[] {
  const maxCols = Math.max(...tableRows.map((r) => r.length));
  const normalizeRow = (r: OcrRawLine[]) => {
    const cells = r.map((c) => c.text.replace(/\|/g, '\\|'));
    while (cells.length < maxCols) cells.push('');
    return `| ${cells.join(' | ')} |`;
  };
  const sep = `| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`;
  const lines = [normalizeRow(tableRows[0]), sep];
  for (let i = 1; i < tableRows.length; i += 1) {
    lines.push(normalizeRow(tableRows[i]));
  }
  return lines;
}

function joinSoftWrappedLines(prev: string, next: string): string {
  if (!prev) return next;
  if (!next) return prev;
  const prevEnd = prev[prev.length - 1];
  const nextStart = next[0];
  if (CJK_CHAR_RE.test(prevEnd) && CJK_CHAR_RE.test(nextStart)) {
    return `${prev}${next}`;
  }
  return `${prev} ${next}`;
}

function isCodeLine(text: string): boolean {
  return CODE_HINT_RE.test(text);
}

function guessCodeLanguage(codeLines: string[]): string {
  const joined = codeLines.join('\n');
  if (/\b(?:interface|export\s+type|const\s+\w+:)\b|=>/.test(joined)) return 'ts';
  if (/\b(?:fn\s+\w+|pub\s+struct|impl\s+|let\s+mut)\b/.test(joined)) return 'rust';
  if (/\b(?:def\s+\w+|import\s+\w+|from\s+\w+\s+import)\b/.test(joined)) return 'python';
  if (/^\s*\$\s+|cargo\s+build|npm\s+run/m.test(joined)) return 'bash';
  if (/\bSELECT\b.*\bFROM\b/i.test(joined)) return 'sql';
  return '';
}

function toNormalizedBox(
  x: number,
  y: number,
  width: number,
  height: number,
  imageWidth: number,
  imageHeight: number
): [number, number, number, number] {
  const iw = Math.max(1, imageWidth);
  const ih = Math.max(1, imageHeight);
  const ymin = Math.max(0, Math.min(998, Math.round((y / ih) * 1000)));
  const xmin = Math.max(0, Math.min(998, Math.round((x / iw) * 1000)));
  const ymax = Math.max(ymin + 2, Math.min(1000, Math.round(((y + height) / ih) * 1000)));
  const xmax = Math.max(xmin + 2, Math.min(1000, Math.round(((x + width) / iw) * 1000)));
  return [ymin, xmin, ymax, xmax];
}

function stripMarkdownFormatting(md: string): string {
  return md
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*\|?-{3,}.*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatSingleColumnLines(
  columnLines: OcrRawLine[],
  imageWidth: number,
  imageHeight: number,
  mdBlocks: string[],
  paragraphs: FormattedOcrDocument['paragraphs']
): void {
  const rawRows = groupLinesIntoVisualRows(columnLines);
  if (rawRows.length === 0) return;

  const allHeights = rawRows.flatMap((r) => r.map((ln) => ln.height));
  const bodyH = median(allHeights);

  // 将非表格行中间距过大的同行碎片拆成独立逻辑行，避免不相关的左右卡片被拼成同一段
  const rows: OcrRawLine[][] = [];
  let rIdx = 0;
  while (rIdx < rawRows.length) {
    const tCount = isLikelyTableBlock(rawRows, rIdx, bodyH);
    if (tCount > 0) {
      for (let k = 0; k < tCount; k += 1) {
        rows.push(rawRows[rIdx + k]);
      }
      rIdx += tCount;
      continue;
    }
    const r = rawRows[rIdx];
    if (r.length > 1) {
      const rH = Math.max(...r.map((ln) => ln.height));
      const wideGap = Math.max(rH * 2.2, 40);
      let currentGroup: OcrRawLine[] = [r[0]];
      for (let k = 1; k < r.length; k += 1) {
        const prev = r[k - 1];
        const cur = r[k];
        if (cur.x - (prev.x + prev.width) > wideGap) {
          rows.push(currentGroup);
          currentGroup = [cur];
        } else {
          currentGroup.push(cur);
        }
      }
      rows.push(currentGroup);
    } else {
      rows.push(r);
    }
    rIdx += 1;
  }

  let i = 0;
  while (i < rows.length) {
    // 1. 表格区块探测（连续多行且列数匹配）
    const tableRowCount = isLikelyTableBlock(rows, i, bodyH);
    if (tableRowCount > 0) {
      const slice = rows.slice(i, i + tableRowCount);
      mdBlocks.push(formatTableMarkdown(slice).join('\n'));
      for (const row of slice) {
        for (const cell of row) {
          paragraphs.push({
            box: toNormalizedBox(cell.x, cell.y, cell.width, cell.height, imageWidth, imageHeight),
            text: cell.text,
            isCode: isCodeLine(cell.text),
          });
        }
      }
      i += tableRowCount;
      continue;
    }

    const row = rows[i];
    const rowText = row.map((ln) => ln.text).join(' ').trim();
    const rowMinX = row[0].x;
    const rowY = Math.min(...row.map((ln) => ln.y));
    const rowMaxX = Math.max(...row.map((ln) => ln.x + ln.width));
    const rowMaxY = Math.max(...row.map((ln) => ln.y + ln.height));
    const rowH = Math.max(...row.map((ln) => ln.height));

    // 2. 标题探测（显著高于正文中位行高）
    if (rowH >= bodyH * 1.28 && !isCodeLine(rowText) && rowText.length <= 80) {
      const prefix = rowH >= bodyH * 1.55 ? '# ' : '## ';
      mdBlocks.push(`${prefix}${rowText}`);
      paragraphs.push({
        box: toNormalizedBox(rowMinX, rowY, rowMaxX - rowMinX, rowMaxY - rowY, imageWidth, imageHeight),
        text: rowText,
        isCode: false,
      });
      i += 1;
      continue;
    }

    // 3. 代码块探测（连续代码特征行，且严格限制在同一水平栏位与合理行距内）
    if (isCodeLine(rowText)) {
      const codeLines: string[] = [];
      const blockBaseX = rowMinX;
      const maxIndentX = blockBaseX + Math.max(140, (rowMaxX - rowMinX) * 0.65);
      let j = i;
      while (j < rows.length) {
        const cur = rows[j];
        const curText = cur.map((ln) => ln.text).join(' ');
        const prev = j > i ? rows[j - 1][0] : null;
        const gap = prev ? cur[0].y - (prev.y + prev.height) : 0;
        const inSameColumn = cur[0].x >= blockBaseX - bodyH * 2 && cur[0].x <= maxIndentX;
        const withinVerticalSpan = j === i || (gap >= -4 && gap <= bodyH * 2.2);
        if (
          j === i ||
          (inSameColumn &&
            withinVerticalSpan &&
            (isCodeLine(curText) || (gap <= bodyH * 1.15 && cur[0].x > blockBaseX + 8)))
        ) {
          const indentSpaces = Math.max(
            0,
            Math.round((cur[0].x - blockBaseX) / Math.max(6, bodyH * 0.5))
          );
          const prefix = indentSpaces >= 2 && indentSpaces <= 16 ? ' '.repeat(indentSpaces) : '';
          codeLines.push(`${prefix}${curText}`);
          j += 1;
        } else {
          break;
        }
      }
      if (codeLines.length >= 2 || /^\s*(?:const|let|fn|pub|import|export|\$)\b/.test(rowText)) {
        const lang = guessCodeLanguage(codeLines);
        mdBlocks.push(`\`\`\`${lang}\n${codeLines.join('\n')}\n\`\`\``);
        i = j;
        continue;
      }
    }

    // 4. 列表项探测
    if (LIST_ITEM_RE.test(rowText)) {
      const items: string[] = [];
      let j = i;
      while (j < rows.length) {
        const cur = rows[j];
        const curText = cur.map((ln) => ln.text).join(' ').trim();
        if (!LIST_ITEM_RE.test(curText)) break;
        const normalized = curText.replace(/^[•·▪▸]\s+/, '- ');
        items.push(normalized);
        const cMinX = cur[0].x;
        const cY = Math.min(...cur.map((ln) => ln.y));
        const cMaxX = Math.max(...cur.map((ln) => ln.x + ln.width));
        const cMaxY = Math.max(...cur.map((ln) => ln.y + ln.height));
        paragraphs.push({
          box: toNormalizedBox(cMinX, cY, cMaxX - cMinX, cMaxY - cY, imageWidth, imageHeight),
          text: curText.replace(LIST_ITEM_RE, '').trim(),
          isCode: false,
        });
        j += 1;
      }
      mdBlocks.push(items.join('\n'));
      i = j;
      continue;
    }

    // 5. 普通自然段合并（相邻行间距紧凑且左边界对齐时自动合并，避免跨面板误并）
    let mergedText = rowText;
    let pMinX = rowMinX;
    let pMinY = rowY;
    let pMaxX = rowMaxX;
    let pMaxY = rowMaxY;
    let j = i + 1;

    while (j < rows.length) {
      if (isLikelyTableBlock(rows, j, bodyH) > 0) break;
      const nextRow = rows[j];
      const nextText = nextRow.map((ln) => ln.text).join(' ').trim();
      const nextH = Math.max(...nextRow.map((ln) => ln.height));
      const gap = nextRow[0].y - pMaxY;
      const alignedX = Math.abs(nextRow[0].x - rowMinX) <= Math.max(bodyH * 2.5, 36);
      if (
        gap >= -2 &&
        gap <= bodyH * 0.9 &&
        alignedX &&
        nextH < bodyH * 1.25 &&
        !LIST_ITEM_RE.test(nextText) &&
        !isCodeLine(nextText) &&
        !/[。！？.!?]$/.test(mergedText)
      ) {
        mergedText = joinSoftWrappedLines(mergedText, nextText);
        pMinX = Math.min(pMinX, nextRow[0].x);
        pMinY = Math.min(pMinY, Math.min(...nextRow.map((ln) => ln.y)));
        pMaxX = Math.max(pMaxX, Math.max(...nextRow.map((ln) => ln.x + ln.width)));
        pMaxY = Math.max(pMaxY, Math.max(...nextRow.map((ln) => ln.y + ln.height)));
        j += 1;
      } else {
        break;
      }
    }

    mdBlocks.push(mergedText);
    paragraphs.push({
      box: toNormalizedBox(pMinX, pMinY, pMaxX - pMinX, pMaxY - pMinY, imageWidth, imageHeight),
      text: mergedText,
      isCode: false,
    });
    i = j;
  }
}

/**
 * 将本地 OCR 行坐标集合智能重构为 Markdown 文档 + 纯文本 + 原位翻译段落框
 */
export function formatOcrLinesToDocument(
  rawLines: OcrRawLine[],
  imageWidth: number,
  imageHeight: number
): FormattedOcrDocument {
  const cleaned = splitWideGapLines(rawLines)
    .map((ln) => ({ ...ln, text: normalizeOcrLineText(ln.text) }))
    .filter((ln) => ln.text.length > 0 && ln.width > 0 && ln.height > 0);

  if (cleaned.length === 0) {
    return { markdown: '', plainText: '', paragraphs: [] };
  }

  const columns = partitionLinesByVerticalColumns(cleaned);
  const mdBlocks: string[] = [];
  const paragraphs: FormattedOcrDocument['paragraphs'] = [];

  for (const colLines of columns) {
    formatSingleColumnLines(colLines, imageWidth, imageHeight, mdBlocks, paragraphs);
  }

  const markdown = mdBlocks.join('\n\n').trim();
  return {
    markdown,
    plainText: stripMarkdownFormatting(markdown),
    paragraphs,
  };
}
