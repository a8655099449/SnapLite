/**
 * 本地离线 OCR 智能文档排版还原器（纯 TypeScript，零外部依赖、零网络调用）
 * 将系统离线 OCR 返回的行/词级像素坐标智能还原为可直接粘贴到 Word/Notion/飞书的文档格式：
 * - 修复 Windows.Media.Ocr 中文逐字插空问题（如「你 好 世 界」->「你好世界」）
 * - 自动识别标题层级（# / ##）
 * - 自动识别表格多列对齐（| 列1 | 列2 |）
 * - 自动识别代码块与缩进（```lang ... ```）
 * - 自动识别无序/有序列表与合并自然段软换行
 */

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
 * 清理 Windows OCR 在中文字符间插入的多余空格，同时保留英文单词间的正常空格
 */
export function normalizeOcrLineText(raw: string): string {
  let out = raw.replace(/\r/g, '').trim();
  if (!out) return '';
  out = out.replace(CJK_SPACE_FIX_RE, '$1');
  out = out.replace(CJK_PUNCT_SPACE_RE, '$1$2');
  out = out.replace(/([，。！？；：、）】》」』])\s+/g, '$1');
  return out;
}

/**
 * 按视觉基线合并同一水平行的碎片文本（例如表格的多个单元格）
 */
function groupLinesIntoVisualRows(lines: OcrRawLine[]): OcrRawLine[][] {
  const valid = lines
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

function isLikelyTableBlock(rows: OcrRawLine[][], startIdx: number): number {
  if (rows[startIdx].length < 2) return 0;
  let count = 0;
  const expectedCols = rows[startIdx].length;
  for (let i = startIdx; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.length >= 2 && Math.abs(r.length - expectedCols) <= 1) {
      count += 1;
    } else {
      break;
    }
  }
  return count >= 2 ? count : 0;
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

/**
 * 将本地 OCR 行坐标集合智能重构为 Markdown 文档 + 纯文本 + 原位翻译段落框
 */
export function formatOcrLinesToDocument(
  rawLines: OcrRawLine[],
  imageWidth: number,
  imageHeight: number
): FormattedOcrDocument {
  const rows = groupLinesIntoVisualRows(rawLines);
  if (rows.length === 0) {
    return { markdown: '', plainText: '', paragraphs: [] };
  }

  const allHeights = rows.flatMap((r) => r.map((ln) => ln.height));
  const bodyH = median(allHeights);
  const leftMargin = Math.min(...rows.map((r) => r[0].x));

  const mdBlocks: string[] = [];
  const paragraphs: FormattedOcrDocument['paragraphs'] = [];

  let i = 0;
  while (i < rows.length) {
    // 1. 表格区块探测（连续多行且列数匹配）
    const tableRowCount = isLikelyTableBlock(rows, i);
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

    // 3. 代码块探测（连续代码特征行）
    if (isCodeLine(rowText)) {
      const codeLines: string[] = [];
      let j = i;
      while (j < rows.length) {
        const cur = rows[j];
        const curText = cur.map((ln) => ln.text).join(' ');
        const prev = j > i ? rows[j - 1][0] : null;
        const gap = prev ? cur[0].y - (prev.y + prev.height) : 0;
        if (j === i || isCodeLine(curText) || (gap <= bodyH * 1.2 && cur[0].x > leftMargin + 12)) {
          const indentSpaces = Math.max(0, Math.round((cur[0].x - leftMargin) / Math.max(6, bodyH * 0.5)));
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

    // 5. 普通自然段合并（相邻行间距紧凑时自动合并，避免粘贴断行碎裂）
    let mergedText = rowText;
    let pMinX = rowMinX;
    let pMinY = rowY;
    let pMaxX = rowMaxX;
    let pMaxY = rowMaxY;
    let j = i + 1;

    while (j < rows.length) {
      if (isLikelyTableBlock(rows, j) > 0) break;
      const nextRow = rows[j];
      const nextText = nextRow.map((ln) => ln.text).join(' ').trim();
      const nextH = Math.max(...nextRow.map((ln) => ln.height));
      const gap = nextRow[0].y - pMaxY;
      if (
        gap <= bodyH * 0.9 &&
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

  const markdown = mdBlocks.join('\n\n').trim();
  return {
    markdown,
    plainText: stripMarkdownFormatting(markdown),
    paragraphs,
  };
}
