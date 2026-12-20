import type { AnnotationTool } from '../types/snaplite';

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function normalizeCursorColor(color: string): string {
  const trimmed = color.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed : '#EF4444';
}

function toSvgCursorDataUri(svg: string, hotX: number, hotY: number, fallback: string): string {
  const encoded = encodeURIComponent(svg.replace(/\s+/g, ' ').trim())
    .replace(/'/g, '%27')
    .replace(/"/g, '%22');
  return `url("data:image/svg+xml,${encoded}") ${hotX} ${hotY}, ${fallback}`;
}

/**
 * 为截图覆盖层的每一种标注工具生成高对比度（白描边 + 深色/主色内描边）自定义 SVG 光标，
 * 确保在纯白网页与深色 IDE 背景上都能一眼看清当前工具与绘制热点。
 */
export function getAnnotationToolCursor(
  tool: AnnotationTool,
  strokeColor = '#EF4444',
  options?: { insideSelection?: boolean }
): string {
  const accent = normalizeCursorColor(strokeColor);
  const inside = options?.insideSelection ?? true;

  if (tool === 'select') {
    return inside ? 'move' : 'crosshair';
  }

  switch (tool) {
    case 'text': {
      // 高对比度 I-beam 工字光标 + 右下角 T 标识
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
        <path d="M9 5h10M9 21h10M14 5v16" stroke="#ffffff" stroke-width="4" stroke-linecap="round" fill="none"/>
        <path d="M9 5h10M9 21h10M14 5v16" stroke="#0f172a" stroke-width="2" stroke-linecap="round" fill="none"/>
        <circle cx="22" cy="21" r="5" fill="${accent}" stroke="#ffffff" stroke-width="1.4"/>
        <path d="M19.8 19.2h4.4M22 19.2v4.1" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round"/>
      </svg>`;
      return toSvgCursorDataUri(svg, 14, 13, 'text');
    }

    case 'rect': {
      // 十字准星 + 右下角彩色矩形小图标
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
        <path d="M11 3v16M3 11h16" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round"/>
        <path d="M11 3v16M3 11h16" stroke="#0f172a" stroke-width="1.5" stroke-linecap="round"/>
        <circle cx="11" cy="11" r="1.4" fill="${accent}"/>
        <rect x="16" y="16" width="9" height="8" rx="1.2" fill="rgba(15,23,42,0.55)" stroke="#ffffff" stroke-width="2.2"/>
        <rect x="16" y="16" width="9" height="8" rx="1.2" fill="none" stroke="${accent}" stroke-width="1.5"/>
      </svg>`;
      return toSvgCursorDataUri(svg, 11, 11, 'crosshair');
    }

    case 'ellipse': {
      // 十字准星 + 右下角彩色圆环小图标
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
        <path d="M11 3v16M3 11h16" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round"/>
        <path d="M11 3v16M3 11h16" stroke="#0f172a" stroke-width="1.5" stroke-linecap="round"/>
        <circle cx="11" cy="11" r="1.4" fill="${accent}"/>
        <ellipse cx="20.5" cy="20" rx="5" ry="4.4" fill="rgba(15,23,42,0.55)" stroke="#ffffff" stroke-width="2.2"/>
        <ellipse cx="20.5" cy="20" rx="5" ry="4.4" fill="none" stroke="${accent}" stroke-width="1.5"/>
      </svg>`;
      return toSvgCursorDataUri(svg, 11, 11, 'crosshair');
    }

    case 'arrow': {
      // 十字准星 + 高辨识度斜向箭头指示
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
        <path d="M10 3v14M3 10h14" stroke="#ffffff" stroke-width="3.4" stroke-linecap="round"/>
        <path d="M10 3v14M3 10h14" stroke="#0f172a" stroke-width="1.4" stroke-linecap="round"/>
        <path d="M14 23L23 14M23 14h-5.8M23 14v5.8" stroke="#ffffff" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
        <path d="M14 23L23 14M23 14h-5.8M23 14v5.8" stroke="${accent}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      </svg>`;
      return toSvgCursorDataUri(svg, 10, 10, 'crosshair');
    }

    case 'pen': {
      // 铅笔笔尖（热点精确落在左下角笔尖 (4, 24)）
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
        <path d="M4 24l3.6-10.2L19.4 2 26 8.6 14.2 20.4z" fill="#ffffff" stroke="#0f172a" stroke-width="1.6" stroke-linejoin="round"/>
        <path d="M8.6 14.4l5 5 10.6-10.6-5-5z" fill="${accent}"/>
        <path d="M4 24l3.6-10.2 6.6 6.6z" fill="#fde68a" stroke="#0f172a" stroke-width="1.2" stroke-linejoin="round"/>
        <path d="M4 24l1.9-4.5 2.6 2.6z" fill="#0f172a"/>
      </svg>`;
      return toSvgCursorDataUri(svg, 4, 24, 'crosshair');
    }

    case 'highlighter': {
      // 宽头荧光马克笔（热点精确落在左下角斜切笔尖 (4, 24)）
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
        <path d="M3 22l4 3 4-3-4-3z" fill="${accent}" stroke="#0f172a" stroke-width="1.2" stroke-linejoin="round"/>
        <path d="M7 19l11-11 5 5-11 11z" fill="${accent}" fill-opacity="0.88" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round"/>
        <path d="M7 19l11-11 5 5-11 11z" fill="none" stroke="#0f172a" stroke-width="1.3" stroke-linejoin="round"/>
        <path d="M16 10l5 5" stroke="#ffffff" stroke-width="1.4"/>
      </svg>`;
      return toSvgCursorDataUri(svg, 4, 24, 'crosshair');
    }

    case 'mosaic': {
      // 十字准星 + 马赛克像素方格标识
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
        <rect x="4" y="4" width="14" height="14" rx="1.5" fill="rgba(255,255,255,0.22)" stroke="#ffffff" stroke-width="2.8"/>
        <rect x="4" y="4" width="14" height="14" rx="1.5" fill="none" stroke="#0f172a" stroke-width="1.4"/>
        <rect x="6" y="6" width="4" height="4" fill="#0f172a" fill-opacity="0.75"/>
        <rect x="12" y="6" width="4" height="4" fill="#94a3b8" fill-opacity="0.85"/>
        <rect x="6" y="12" width="4" height="4" fill="#94a3b8" fill-opacity="0.85"/>
        <rect x="12" y="12" width="4" height="4" fill="#0f172a" fill-opacity="0.75"/>
        <path d="M11 2v18M2 11h18" stroke="#ffffff" stroke-width="2" stroke-opacity="0.65" stroke-linecap="round"/>
        <circle cx="11" cy="11" r="1.4" fill="${accent}"/>
      </svg>`;
      return toSvgCursorDataUri(svg, 11, 11, 'crosshair');
    }

    case 'step': {
      // 彩色数字圆点徽章光标
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">
        <circle cx="14" cy="14" r="9.5" fill="${accent}" stroke="#ffffff" stroke-width="2.2"/>
        <circle cx="14" cy="14" r="10.3" fill="none" stroke="#0f172a" stroke-width="1"/>
        <path d="M14 9v10M11.6 11.1L14 9" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      </svg>`;
      return toSvgCursorDataUri(svg, 14, 14, 'crosshair');
    }
  }
}
