import type { CaptureRect, WindowRectInfo } from '../types/snaplite';

export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export interface ViewportSize {
  width: number;
  height: number;
}

export interface ToolbarPosition {
  left: number;
  top: number;
  placement: 'below' | 'above' | 'inside-bottom';
}

export function normalizeRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number
): CaptureRect {
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  const width = Math.abs(x2 - x1);
  const height = Math.abs(y2 - y1);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export function clampRectToViewport(
  rect: CaptureRect,
  viewport: ViewportSize,
  minSize = 8
): CaptureRect {
  const maxW = Math.max(minSize, Math.round(viewport.width));
  const maxH = Math.max(minSize, Math.round(viewport.height));
  const width = Math.max(minSize, Math.min(Math.round(rect.width), maxW));
  const height = Math.max(minSize, Math.min(Math.round(rect.height), maxH));
  const x = Math.max(0, Math.min(Math.round(rect.x), maxW - width));
  const y = Math.max(0, Math.min(Math.round(rect.y), maxH - height));
  return { x, y, width, height };
}

export function resizeRectByHandle(
  initial: CaptureRect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  viewport: ViewportSize,
  minSize = 12
): CaptureRect {
  let left = initial.x;
  let top = initial.y;
  let right = initial.x + initial.width;
  let bottom = initial.y + initial.height;

  if (handle.includes('w')) left += dx;
  if (handle.includes('e')) right += dx;
  if (handle.includes('n')) top += dy;
  if (handle.includes('s')) bottom += dy;

  const normalized = normalizeRect(left, top, right, bottom);
  return clampRectToViewport(
    {
      x: normalized.x,
      y: normalized.y,
      width: Math.max(minSize, normalized.width),
      height: Math.max(minSize, normalized.height),
    },
    viewport,
    minSize
  );
}

export function nudgeRect(
  rect: CaptureRect,
  dx: number,
  dy: number,
  viewport: ViewportSize,
  resizeMode = false
): CaptureRect {
  if (resizeMode) {
    return clampRectToViewport(
      {
        ...rect,
        width: rect.width + dx,
        height: rect.height + dy,
      },
      viewport,
      8
    );
  }
  return clampRectToViewport(
    {
      ...rect,
      x: rect.x + dx,
      y: rect.y + dy,
    },
    viewport,
    8
  );
}

/**
 * 将系统枚举到的物理像素矩形（如 Win32 DWMWA_EXTENDED_FRAME_BOUNDS）
 * 转换为覆盖层窗口内的 CSS 逻辑坐标（与 MouseEvent clientX / clientY 严格对齐）
 */
export function physicalToLogicalRect(
  physRect: CaptureRect,
  originX = 0,
  originY = 0,
  scaleFactor = 1
): CaptureRect {
  const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    x: Math.round((physRect.x - originX) / safeScale),
    y: Math.round((physRect.y - originY) / safeScale),
    width: Math.max(1, Math.round(physRect.width / safeScale)),
    height: Math.max(1, Math.round(physRect.height / safeScale)),
  };
}

/**
 * 将覆盖层窗口内的 CSS 逻辑选区矩形还原为桌面物理像素坐标
 * （用于高分屏下原生贴图定位与 MediaFoundation / GIF 区域像素录制）
 */
export function logicalToPhysicalRect(
  logicalRect: CaptureRect,
  originX = 0,
  originY = 0,
  scaleFactor = 1
): CaptureRect {
  const safeScale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    x: Math.round(originX + logicalRect.x * safeScale),
    y: Math.round(originY + logicalRect.y * safeScale),
    width: Math.max(1, Math.round(logicalRect.width * safeScale)),
    height: Math.max(1, Math.round(logicalRect.height * safeScale)),
  };
}

export function normalizeWindowsToLogical(
  windows: WindowRectInfo[],
  originX = 0,
  originY = 0,
  scaleFactor = 1
): WindowRectInfo[] {
  return windows.map((win) => ({
    ...win,
    rect: physicalToLogicalRect(win.rect, originX, originY, scaleFactor),
  }));
}

export function findTopmostWindowAtPoint(
  px: number,
  py: number,
  windows: WindowRectInfo[]
): WindowRectInfo | null {
  const sorted = [...windows].sort((a, b) => a.zOrder - b.zOrder);
  for (const win of sorted) {
    const { x, y, width, height } = win.rect;
    if (px >= x && px <= x + width && py >= y && py <= y + height) {
      return win;
    }
  }
  return null;
}

/**
 * 智能浮动工具栏边缘避让计算：
 * 默认紧贴选区右下外侧；若底部空间不足则翻到选区右上外侧；
 * 若上下均无空间（如全屏选区），则收敛到选区内部右下角，且严格保证左右不越界。
 */
export function computeFloatingToolbarPosition(
  selection: CaptureRect,
  toolbarSize: { width: number; height: number },
  viewport: ViewportSize,
  gap = 10,
  edgePadding = 12
): ToolbarPosition {
  const maxLeft = Math.max(edgePadding, viewport.width - toolbarSize.width - edgePadding);
  // 默认右对齐选区右边缘
  const preferredLeft = selection.x + selection.width - toolbarSize.width;
  const left = Math.round(Math.max(edgePadding, Math.min(preferredLeft, maxLeft)));

  const belowTop = selection.y + selection.height + gap;
  if (belowTop + toolbarSize.height + edgePadding <= viewport.height) {
    return { left, top: Math.round(belowTop), placement: 'below' };
  }

  const aboveTop = selection.y - toolbarSize.height - gap;
  if (aboveTop >= edgePadding) {
    return { left, top: Math.round(aboveTop), placement: 'above' };
  }

  const insideTop = Math.max(
    edgePadding,
    Math.min(
      selection.y + selection.height - toolbarSize.height - gap,
      viewport.height - toolbarSize.height - edgePadding
    )
  );
  return { left, top: Math.round(insideTop), placement: 'inside-bottom' };
}

/**
 * 放大镜浮窗边缘避让计算（避免鼠标靠近右/下边缘时被裁切）
 */
export function computeMagnifierPosition(
  cursorX: number,
  cursorY: number,
  boxSize: { width: number; height: number },
  viewport: ViewportSize,
  offset = 22
): { left: number; top: number } {
  let left = cursorX + offset;
  let top = cursorY + offset;
  if (left + boxSize.width + 10 > viewport.width) {
    left = cursorX - boxSize.width - offset;
  }
  if (top + boxSize.height + 10 > viewport.height) {
    top = cursorY - boxSize.height - offset;
  }
  return {
    left: Math.max(8, Math.round(left)),
    top: Math.max(8, Math.round(top)),
  };
}

/**
 * 贴图（Pin）四周 8 方向（四边 + 四角）等比拖拽缩放计算：
 * 自动锚定拖拽对侧边/对角顶点不漂移，行为与原生 Win32 Layered 贴图窗完全一致。
 */
export function computePinResizeByHandle(params: {
  startPos: { x: number; y: number };
  startScale: number;
  naturalSize: { width: number; height: number };
  handle: ResizeHandle;
  dx: number;
  dy: number;
  minScale?: number;
  maxScale?: number;
}): { scale: number; x: number; y: number; width: number; height: number } {
  const minScale = params.minScale ?? 0.2;
  const maxScale = params.maxScale ?? 4.0;
  const origW = Math.max(1, params.naturalSize.width);
  const origH = Math.max(1, params.naturalSize.height);
  const startW = Math.max(36, Math.round(origW * params.startScale));
  const startH = Math.max(28, Math.round(origH * params.startScale));
  const { handle, dx, dy } = params;

  let rawScale = params.startScale;
  if (handle === 'e') {
    rawScale = (startW + dx) / origW;
  } else if (handle === 'w') {
    rawScale = (startW - dx) / origW;
  } else if (handle === 's') {
    rawScale = (startH + dy) / origH;
  } else if (handle === 'n') {
    rawScale = (startH - dy) / origH;
  } else if (handle === 'se') {
    rawScale = ((startW + dx) / origW + (startH + dy) / origH) * 0.5;
  } else if (handle === 'nw') {
    rawScale = ((startW - dx) / origW + (startH - dy) / origH) * 0.5;
  } else if (handle === 'ne') {
    rawScale = ((startW + dx) / origW + (startH - dy) / origH) * 0.5;
  } else if (handle === 'sw') {
    rawScale = ((startW - dx) / origW + (startH + dy) / origH) * 0.5;
  }

  const scale = Number(Math.max(minScale, Math.min(maxScale, rawScale)).toFixed(3));
  const width = Math.max(36, Math.round(origW * scale));
  const height = Math.max(28, Math.round(origH * scale));

  let x = params.startPos.x;
  if (handle === 'w' || handle === 'nw' || handle === 'sw') {
    x = params.startPos.x + (startW - width);
  } else if (handle === 'n' || handle === 's') {
    x = Math.round(params.startPos.x - (width - startW) / 2);
  }

  let y = params.startPos.y;
  if (handle === 'n' || handle === 'nw' || handle === 'ne') {
    y = params.startPos.y + (startH - height);
  } else if (handle === 'w' || handle === 'e') {
    y = Math.round(params.startPos.y - (height - startH) / 2);
  }

  return { scale, x, y, width, height };
}
