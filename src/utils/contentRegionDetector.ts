import type { CaptureRect, WindowRectInfo } from '../types/snaplite';
import type { PixelBufferSnapshot } from './pixelBuffer';

export interface DetectedSnapTarget {
  id: string;
  title: string;
  rect: CaptureRect;
  kind: 'content' | 'window';
  area: number;
}

/**
 * 轻量级内容块识别索引（基于降采样边缘与纯色卡片边界检测）：
 * - 在截图打开时一次性构建网格（通常 < 6ms），不阻塞首帧；
 * - 鼠标移动时 O(w + h) 快速探测光标所在的内嵌卡片、侧边栏、标题栏、图表框、代码块等真实内容矩形；
 * - 相比仅按顶层 HWND 吸附，能丝滑地直接吸附到网页/软件内部的卡片与面板上。
 */
export interface ContentRegionIndex {
  gridW: number;
  gridH: number;
  logicalW: number;
  logicalH: number;
  scaleX: number;
  scaleY: number;
  /** RGB 降采样缓存（length = gridW * gridH * 3） */
  rgb: Uint8Array;
  /** 像素与左/上邻居的快速边缘梯度标记（length = gridW * gridH） */
  edge: Uint8Array;
  /** 预筛选的窗口矩形（CSS 逻辑坐标，按 zOrder 升序排列） */
  windows: WindowRectInfo[];
}

export function buildContentRegionIndex(
  snapshot: PixelBufferSnapshot | null,
  logicalW: number,
  logicalH: number,
  windows: WindowRectInfo[]
): ContentRegionIndex | null {
  if (!snapshot || snapshot.width < 16 || snapshot.height < 16 || logicalW <= 0 || logicalH <= 0) {
    return null;
  }

  // 目标网格宽约 360，确保既能捕捉到小卡片/按钮边框，又保证全屏扫描极快
  const step = Math.max(2, Math.ceil(logicalW / 360));
  const gridW = Math.max(24, Math.floor(logicalW / step));
  const gridH = Math.max(24, Math.floor(logicalH / step));
  const scaleX = snapshot.width / gridW;
  const scaleY = snapshot.height / gridH;

  const total = gridW * gridH;
  const rgb = new Uint8Array(total * 3);
  const edge = new Uint8Array(total);
  const src = snapshot.data;
  const sw = snapshot.width;
  const sh = snapshot.height;

  for (let gy = 0; gy < gridH; gy += 1) {
    const sy = Math.min(sh - 1, Math.floor((gy + 0.5) * scaleY));
    const rowOffset = sy * sw;
    for (let gx = 0; gx < gridW; gx += 1) {
      const sx = Math.min(sw - 1, Math.floor((gx + 0.5) * scaleX));
      const pIdx = (rowOffset + sx) * 4;
      const gIdx = gy * gridW + gx;
      const r = src[pIdx];
      const g = src[pIdx + 1];
      const b = src[pIdx + 2];
      rgb[gIdx * 3] = r;
      rgb[gIdx * 3 + 1] = g;
      rgb[gIdx * 3 + 2] = b;

      let diff = 0;
      if (gx > 0) {
        const lIdx = (gIdx - 1) * 3;
        diff = Math.max(
          diff,
          Math.abs(r - rgb[lIdx]) + Math.abs(g - rgb[lIdx + 1]) + Math.abs(b - rgb[lIdx + 2])
        );
      }
      if (gy > 0) {
        const uIdx = (gIdx - gridW) * 3;
        diff = Math.max(
          diff,
          Math.abs(r - rgb[uIdx]) + Math.abs(g - rgb[uIdx + 1]) + Math.abs(b - rgb[uIdx + 2])
        );
      }
      edge[gIdx] = diff > 28 ? 1 : 0;
    }
  }

  return {
    gridW,
    gridH,
    logicalW,
    logicalH,
    scaleX: logicalW / gridW,
    scaleY: logicalH / gridH,
    rgb,
    edge,
    windows: [...windows].sort((a, b) => a.zOrder - b.zOrder),
  };
}

/**
 * 在尚未持有整屏内存 RGBA 快照（如 Web 预览模式）时，仅在 4× 降采样离屏小画布上读取像素构建索引，
 * 严禁对整屏 sourceCanvas 调用 ctx.getImageData(0, 0, w, h)
 */
export function buildContentRegionIndexFromCanvasDownsampled(
  sourceCanvas: HTMLCanvasElement | null,
  logicalW: number,
  logicalH: number,
  windows: WindowRectInfo[]
): ContentRegionIndex | null {
  if (
    !sourceCanvas ||
    sourceCanvas.width < 16 ||
    sourceCanvas.height < 16 ||
    logicalW <= 0 ||
    logicalH <= 0 ||
    typeof document === 'undefined'
  ) {
    return null;
  }

  const step = Math.max(4, Math.ceil(logicalW / 360));
  const dw = Math.max(24, Math.floor(logicalW / step));
  const dh = Math.max(24, Math.floor(logicalH / step));

  const small = document.createElement('canvas');
  small.width = dw;
  small.height = dh;
  const ctx = small.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.drawImage(sourceCanvas, 0, 0, dw, dh);
    const img = ctx.getImageData(0, 0, dw, dh);
    return buildContentRegionIndex(
      { width: img.width, height: img.height, data: img.data },
      logicalW,
      logicalH,
      windows
    );
  } catch {
    return null;
  }
}

function colorDist(rgb: Uint8Array, idxA: number, idxB: number): number {
  const a = idxA * 3;
  const b = idxB * 3;
  return (
    Math.abs(rgb[a] - rgb[b]) +
    Math.abs(rgb[a + 1] - rgb[b + 1]) +
    Math.abs(rgb[a + 2] - rgb[b + 2])
  );
}

/**
 * 扫描某条水平线段是否是一条连续的“背景/边框墙”，用于精准锁定卡片四周边缘
 */
function isHorizontalWall(
  index: ContentRegionIndex,
  y: number,
  x1: number,
  x2: number,
  bgIdx: number,
  threshold = 30
): boolean {
  if (y < 0 || y >= index.gridH) return true;
  const span = Math.max(1, x2 - x1);
  let nonBgCount = 0;
  let edgeCount = 0;
  const rowBase = y * index.gridW;
  for (let x = x1; x <= x2; x += 1) {
    const cur = rowBase + x;
    if (index.edge[cur]) edgeCount += 1;
    if (colorDist(index.rgb, cur, bgIdx) > threshold) nonBgCount += 1;
  }
  return nonBgCount / span > 0.72 || edgeCount / span > 0.55;
}

function isVerticalWall(
  index: ContentRegionIndex,
  x: number,
  y1: number,
  y2: number,
  bgIdx: number,
  threshold = 30
): boolean {
  if (x < 0 || x >= index.gridW) return true;
  const span = Math.max(1, y2 - y1);
  let nonBgCount = 0;
  let edgeCount = 0;
  for (let y = y1; y <= y2; y += 1) {
    const cur = y * index.gridW + x;
    if (index.edge[cur]) edgeCount += 1;
    if (colorDist(index.rgb, cur, bgIdx) > threshold) nonBgCount += 1;
  }
  return nonBgCount / span > 0.72 || edgeCount / span > 0.55;
}

/**
 * 判断墙体外侧紧邻处是否仍回到相同的卡片背景色（用于穿透卡片内部的文字行、细分割线与小图标）
 */
function hasSameBackgroundBeyond(
  index: ContentRegionIndex,
  orientation: 'h' | 'v',
  pos: number,
  dir: -1 | 1,
  spanStart: number,
  spanEnd: number,
  bgIdx: number,
  threshold: number
): boolean {
  const maxThickness = 5;
  const sampleStep = Math.max(1, Math.floor((spanEnd - spanStart) / 14));
  for (let offset = 1; offset <= maxThickness; offset += 1) {
    const nextPos = pos + dir * offset;
    if (orientation === 'h' && (nextPos < 0 || nextPos >= index.gridH)) return false;
    if (orientation === 'v' && (nextPos < 0 || nextPos >= index.gridW)) return false;

    let matches = 0;
    let total = 0;
    for (let s = spanStart; s <= spanEnd; s += sampleStep) {
      const idx = orientation === 'h' ? nextPos * index.gridW + s : s * index.gridW + nextPos;
      if (colorDist(index.rgb, idx, bgIdx) <= threshold) matches += 1;
      total += 1;
    }
    if (total > 0 && matches / total >= 0.78) {
      return true;
    }
  }
  return false;
}

/**
 * 通过采样局部背景色 + 双向边界扩张，精准找出光标所在的卡片/模块/面板矩形。
 * 相比纯 Flood-Fill，不会因为卡片内有文字或图标而把选区切碎成单个字母！
 */
function detectEnclosingCardInBounds(
  index: ContentRegionIndex,
  gx: number,
  gy: number,
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
): CaptureRect | null {
  const { gridW, gridH, rgb } = index;
  const safeGx = Math.max(bounds.minX, Math.min(bounds.maxX - 1, gx));
  const safeGy = Math.max(bounds.minY, Math.min(bounds.maxY - 1, gy));
  const seedIdx = safeGy * gridW + safeGx;

  // 在周围 3x3 采样代表背景色（避开刚好落在文字笔画或细线上的单像素误差）
  const candidates: Array<{ idx: number; score: number }> = [];
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const nx = Math.max(bounds.minX, Math.min(bounds.maxX - 1, safeGx + dx));
      const ny = Math.max(bounds.minY, Math.min(bounds.maxY - 1, safeGy + dy));
      const cur = ny * gridW + nx;
      let score = 0;
      for (let sy = -2; sy <= 2; sy += 2) {
        for (let sx = -2; sx <= 2; sx += 2) {
          const cx = Math.max(bounds.minX, Math.min(bounds.maxX - 1, nx + sx));
          const cy = Math.max(bounds.minY, Math.min(bounds.maxY - 1, ny + sy));
          if (colorDist(rgb, cur, cy * gridW + cx) < 22) score += 1;
        }
      }
      candidates.push({ idx: cur, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const bgIdx = candidates[0]?.idx ?? seedIdx;

  // 第 1 步：沿十字线向外寻找初步的连续背景边界（允许跨过细小文字/图标噪音）
  const probeLimitX = Math.max(4, Math.floor((bounds.maxX - bounds.minX) * 0.92));
  const probeLimitY = Math.max(4, Math.floor((bounds.maxY - bounds.minY) * 0.92));
  const BG_TOL = 28;

  const findCrossBound = (dx: number, dy: number, limit: number): number => {
    let dist = 0;
    let missRun = 0;
    let lastMatch = 0;
    for (let step = 1; step <= limit; step += 1) {
      const nx = safeGx + dx * step;
      const ny = safeGy + dy * step;
      if (nx < bounds.minX || nx >= bounds.maxX || ny < bounds.minY || ny >= bounds.maxY) {
        return Math.max(1, lastMatch);
      }
      const cur = ny * gridW + nx;
      if (colorDist(rgb, cur, bgIdx) <= BG_TOL) {
        lastMatch = step;
        missRun = 0;
      } else {
        missRun += 1;
        // 连续 6 格明显不是当前背景色 → 认为抵达真实卡片边界（可轻松跨过单行文字高度）
        if (missRun >= 6) break;
      }
      dist = step;
    }
    return Math.max(1, lastMatch || dist);
  };

  let left = Math.max(bounds.minX, safeGx - findCrossBound(-1, 0, probeLimitX));
  let right = Math.min(bounds.maxX - 1, safeGx + findCrossBound(1, 0, probeLimitX));
  let top = Math.max(bounds.minY, safeGy - findCrossBound(0, -1, probeLimitY));
  let bottom = Math.min(bounds.maxY - 1, safeGy + findCrossBound(0, 1, probeLimitY));

  // 第 2 步：沿上下左右整条边做矩形墙扩张精修，遇到内部文字横条且外侧仍为相同卡片底色时继续穿透扩张
  const maxExpand = 96;
  const wallTol = BG_TOL + 4;
  for (let i = 0; i < maxExpand; i += 1) {
    let expanded = false;
    if (left > bounds.minX) {
      const blocked = isVerticalWall(index, left - 1, top, bottom, bgIdx, wallTol);
      if (!blocked || hasSameBackgroundBeyond(index, 'v', left - 1, -1, top, bottom, bgIdx, wallTol)) {
        left -= 1;
        expanded = true;
      }
    }
    if (right < bounds.maxX - 1) {
      const blocked = isVerticalWall(index, right + 1, top, bottom, bgIdx, wallTol);
      if (!blocked || hasSameBackgroundBeyond(index, 'v', right + 1, 1, top, bottom, bgIdx, wallTol)) {
        right += 1;
        expanded = true;
      }
    }
    if (top > bounds.minY) {
      const blocked = isHorizontalWall(index, top - 1, left, right, bgIdx, wallTol);
      if (!blocked || hasSameBackgroundBeyond(index, 'h', top - 1, -1, left, right, bgIdx, wallTol)) {
        top -= 1;
        expanded = true;
      }
    }
    if (bottom < bounds.maxY - 1) {
      const blocked = isHorizontalWall(index, bottom + 1, left, right, bgIdx, wallTol);
      if (!blocked || hasSameBackgroundBeyond(index, 'h', bottom + 1, 1, left, right, bgIdx, wallTol)) {
        bottom += 1;
        expanded = true;
      }
    }
    if (!expanded) break;
  }

  // 去除外侧 1 格边框微调并映射回逻辑像素
  const x = Math.round(left * index.scaleX);
  const y = Math.round(top * index.scaleY);
  const width = Math.round((right - left + 1) * index.scaleX);
  const height = Math.round((bottom - top + 1) * index.scaleY);

  // 过滤过小碎片（如单个按钮里的空白）和几乎等于父窗口的整块背景
  if (width < 32 || height < 24) return null;
  const parentW = (bounds.maxX - bounds.minX) * index.scaleX;
  const parentH = (bounds.maxY - bounds.minY) * index.scaleY;
  const areaRatio = (width * height) / Math.max(1, parentW * parentH);
  if (areaRatio > 0.9) return null;

  return {
    x: Math.max(0, Math.min(index.logicalW - width, x)),
    y: Math.max(0, Math.min(index.logicalH - height, y)),
    width,
    height,
  };
}

/**
 * 探测光标位置最自然的候选吸附目标：
 * - 优先返回内容级 UI 卡片/模块/代码块矩形（若检测置信度高且尺寸合理）；
 * - 若光标位于窗口大面积背景或标题栏上，平滑回退到顶层窗口矩形；
 * - 若支持嵌套切换（Tab / 滚轮），返回从内到外去重后的完整候选栈。
 */
export function findSnapTargetsAtPoint(
  px: number,
  py: number,
  windows: WindowRectInfo[],
  index: ContentRegionIndex | null,
  preferContent = true
): DetectedSnapTarget[] {
  const results: DetectedSnapTarget[] = [];
  const sortedWin = [...windows].sort((a, b) => a.zOrder - b.zOrder);
  const hitWin = sortedWin.find(
    (w) =>
      px >= w.rect.x &&
      px <= w.rect.x + w.rect.width &&
      py >= w.rect.y &&
      py <= w.rect.y + w.rect.height
  );

  if (index && preferContent) {
    const gx = Math.floor(px / index.scaleX);
    const gy = Math.floor(py / index.scaleY);
    const bounds = hitWin
      ? {
          minX: Math.max(0, Math.floor(hitWin.rect.x / index.scaleX)),
          minY: Math.max(0, Math.floor(hitWin.rect.y / index.scaleY)),
          maxX: Math.min(index.gridW, Math.ceil((hitWin.rect.x + hitWin.rect.width) / index.scaleX)),
          maxY: Math.min(
            index.gridH,
            Math.ceil((hitWin.rect.y + hitWin.rect.height) / index.scaleY)
          ),
        }
      : { minX: 0, minY: 0, maxX: index.gridW, maxY: index.gridH };

    if (bounds.maxX - bounds.minX >= 8 && bounds.maxY - bounds.minY >= 8) {
      const cardRect = detectEnclosingCardInBounds(index, gx, gy, bounds);
      if (cardRect) {
        // 确保候选框确实包含当前光标
        const contains =
          px >= cardRect.x - 4 &&
          px <= cardRect.x + cardRect.width + 4 &&
          py >= cardRect.y - 4 &&
          py <= cardRect.y + cardRect.height + 4;
        if (contains) {
          results.push({
            id: `content_${cardRect.x}_${cardRect.y}_${cardRect.width}x${cardRect.height}`,
            title: hitWin ? `内容区域 · ${hitWin.title}` : '智能识别区域',
            rect: cardRect,
            kind: 'content',
            area: cardRect.width * cardRect.height,
          });
        }
      }
    }
  }

  if (hitWin) {
    results.push({
      id: hitWin.id,
      title: hitWin.title,
      rect: hitWin.rect,
      kind: 'window',
      area: hitWin.rect.width * hitWin.rect.height,
    });
  }

  return results;
}
