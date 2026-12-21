import type { WindowRectInfo } from '../types/snaplite';

export interface DesktopSceneLayout {
  width: number;
  height: number;
  dark: boolean;
  tickMs: number;
}

/**
 * 根据视口尺寸生成 4 个模拟应用窗口坐标（与 Canvas 像素绘制严格 1:1 对齐），
 * 在浏览器 / AI Studio 沙箱预览模式下提供真实的窗口自动吸附高亮、像素级放大镜取色与动态录屏帧源。
 */
export function getSimulatedDesktopWindows(width: number, height: number): WindowRectInfo[] {
  const safeW = Math.max(800, width);
  const safeH = Math.max(560, height);

  const leftColX = Math.round(safeW * 0.05);
  const topRowY = Math.round(Math.max(64, safeH * 0.1));
  const editorW = Math.round(Math.min(580, safeW * 0.43));
  const editorH = Math.round(Math.min(390, safeH * 0.46));

  const rightColX = Math.round(leftColX + editorW + Math.max(24, safeW * 0.03));
  const profilerW = Math.round(Math.min(480, safeW - rightColX - safeW * 0.05));
  const profilerH = Math.round(Math.min(255, safeH * 0.31));

  const paletteX = Math.round(leftColX + 36);
  const paletteY = Math.round(topRowY + editorH + 22);
  const paletteW = Math.round(Math.min(460, safeW * 0.36));
  const paletteH = Math.round(Math.min(230, safeH - paletteY - 28));

  const terminalX = Math.round(rightColX - 16);
  const terminalY = Math.round(topRowY + profilerH + 22);
  const terminalW = Math.round(Math.min(500, safeW - terminalX - safeW * 0.04));
  const terminalH = Math.round(Math.min(295, safeH - terminalY - 28));

  return [
    {
      id: 'win-code-editor',
      title: 'captureBridge.ts — Visual Studio Code',
      appName: 'Code.exe',
      zOrder: 1,
      rect: { x: leftColX, y: topRowY, width: editorW, height: editorH },
    },
    {
      id: 'win-profiler',
      title: 'Frame Latency & Memory Telemetry',
      appName: 'SnapProfiler.exe',
      zOrder: 2,
      rect: { x: rightColX, y: topRowY, width: Math.max(280, profilerW), height: profilerH },
    },
    {
      id: 'win-terminal',
      title: 'cargo build --release (x86_64-pc-windows-msvc)',
      appName: 'WindowsTerminal.exe',
      zOrder: 3,
      rect: {
        x: terminalX,
        y: terminalY,
        width: Math.max(280, terminalW),
        height: Math.max(150, terminalH),
      },
    },
    {
      id: 'win-palette',
      title: 'Design System — Color Swatches & Grid',
      appName: 'Figma.exe',
      zOrder: 4,
      rect: {
        x: paletteX,
        y: paletteY,
        width: Math.max(280, paletteW),
        height: Math.max(140, paletteH),
      },
    },
  ];
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export function renderSimulatedDesktopToCanvas(
  ctx: CanvasRenderingContext2D,
  layout: DesktopSceneLayout
): WindowRectInfo[] {
  const { width, height, dark, tickMs } = layout;
  const windows = getSimulatedDesktopWindows(width, height);

  ctx.save();
  // 1. 桌面背景壁纸与精密网格
  const bgGrad = ctx.createLinearGradient(0, 0, width, height);
  if (dark) {
    bgGrad.addColorStop(0, '#0b101b');
    bgGrad.addColorStop(0.55, '#101827');
    bgGrad.addColorStop(1, '#0d1522');
  } else {
    bgGrad.addColorStop(0, '#eef2f7');
    bgGrad.addColorStop(0.55, '#e5ecf5');
    bgGrad.addColorStop(1, '#dde6f2');
  }
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // 柔和几何光晕装饰（让放大镜取色和马赛克效果更丰富清晰）
  const radial = ctx.createRadialGradient(
    width * 0.72,
    height * 0.24,
    20,
    width * 0.72,
    height * 0.24,
    width * 0.38
  );
  radial.addColorStop(0, dark ? 'rgba(14, 165, 233, 0.14)' : 'rgba(14, 165, 233, 0.16)');
  radial.addColorStop(1, 'rgba(14, 165, 233, 0)');
  ctx.fillStyle = radial;
  ctx.fillRect(0, 0, width, height);

  // 细点阵参考线
  ctx.fillStyle = dark ? 'rgba(148, 163, 184, 0.11)' : 'rgba(71, 85, 105, 0.12)';
  const step = 28;
  for (let gx = 20; gx < width; gx += step) {
    for (let gy = 64; gy < height; gy += step) {
      ctx.fillRect(gx, gy, 1.2, 1.2);
    }
  }

  const drawWindowShell = (
    win: WindowRectInfo,
    headerBg: string,
    bodyBg: string,
    borderColor: string,
    accentDot: string
  ) => {
    const { x, y, width: w, height: h } = win.rect;
    ctx.save();
    ctx.shadowColor = dark ? 'rgba(0, 0, 0, 0.45)' : 'rgba(15, 23, 42, 0.12)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 10;
    drawRoundedRect(ctx, x, y, w, h, 10);
    ctx.fillStyle = bodyBg;
    ctx.fill();
    ctx.restore();

    ctx.save();
    drawRoundedRect(ctx, x, y, w, h, 10);
    ctx.clip();

    // 标题栏
    ctx.fillStyle = headerBg;
    ctx.fillRect(x, y, w, 34);
    ctx.fillStyle = borderColor;
    ctx.fillRect(x, y + 33.5, w, 1);

    // 窗口控制点与标题
    const dots = ['#ef4444', '#f59e0b', accentDot];
    dots.forEach((c, idx) => {
      ctx.beginPath();
      ctx.arc(x + 16 + idx * 16, y + 17, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = c;
      ctx.fill();
    });

    ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = dark ? '#cbd5e1' : '#334155';
    ctx.fillText(win.title, x + 68, y + 21);

    ctx.restore();

    // 外边框
    drawRoundedRect(ctx, x, y, w, h, 10);
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 1;
    ctx.stroke();
  };

  // 按 zOrder 从底到顶绘制（zOrder 越大越靠下，因此逆序绘制使 zOrder=1 在最顶层）
  const orderedForPaint = [...windows].sort((a, b) => b.zOrder - a.zOrder);

  for (const win of orderedForPaint) {
    const { x, y, width: w, height: h } = win.rect;

    if (win.id === 'win-palette') {
      drawWindowShell(
        win,
        dark ? '#161f30' : '#f8fafc',
        dark ? '#111827' : '#ffffff',
        dark ? 'rgba(148,163,184,0.18)' : 'rgba(15,23,42,0.12)',
        '#10b981'
      );
      const swatches = [
        { hex: '#0EA5E9', name: 'Sky 500' },
        { hex: '#10B981', name: 'Emerald' },
        { hex: '#F59E0B', name: 'Amber' },
        { hex: '#EF4444', name: 'Rose Red' },
        { hex: '#6366F1', name: 'Indigo' },
      ];
      const pad = 16;
      const gap = 10;
      const cardW = Math.floor((w - pad * 2 - gap * (swatches.length - 1)) / swatches.length);
      const cardH = Math.max(66, Math.min(118, h - 76));
      swatches.forEach((sw, i) => {
        const sx = x + pad + i * (cardW + gap);
        const sy = y + 50;
        drawRoundedRect(ctx, sx, sy, cardW, cardH, 7);
        ctx.fillStyle = sw.hex;
        ctx.fill();

        ctx.font = '600 11px "JetBrains Mono", Consolas, monospace';
        ctx.fillStyle = dark ? '#e2e8f0' : '#1e293b';
        ctx.fillText(sw.hex, sx, sy + cardH + 16);
      });
    }

    if (win.id === 'win-terminal') {
      drawWindowShell(
        win,
        '#12161f',
        '#0c0f17',
        'rgba(148,163,184,0.22)',
        '#22c55e'
      );
      ctx.font = '12px "JetBrains Mono", Consolas, monospace';
      const lines = [
        { text: '$ cargo build --release --target x86_64-pc-windows-msvc', color: '#e2e8f0' },
        { text: '   Compiling snaplite-platform v0.1.0 (src-tauri)', color: '#38bdf8' },
        { text: '   Compiling gif v0.13.1 (streaming encoder)', color: '#94a3b8' },
        { text: '   Linking Win32 Layered Pin & MediaFoundation H.264...', color: '#94a3b8' },
        { text: '   Finished release [optimized + lto] in 4.18s', color: '#34d399' },
        { text: '   Binary Size: 2.34 MB (WebView2 Shared Runtime)', color: '#fbbf24' },
      ];
      const maxLines = Math.floor((h - 54) / 22);
      lines.slice(0, maxLines).forEach((ln, idx) => {
        ctx.fillStyle = ln.color;
        ctx.fillText(ln.text, x + 16, y + 56 + idx * 22);
      });
      // 动态闪烁光标（验证 GIF / MP4 录制包含真实动态帧）
      const blinkOn = Math.floor(tickMs / 480) % 2 === 0;
      const promptY = y + 56 + Math.min(lines.length, maxLines) * 22;
      if (promptY < y + h - 12) {
        ctx.fillStyle = '#38bdf8';
        ctx.fillText('$ ', x + 16, promptY);
        if (blinkOn) {
          ctx.fillStyle = '#38bdf8';
          ctx.fillRect(x + 32, promptY - 11, 8, 14);
        }
      }
    }

    if (win.id === 'win-profiler') {
      drawWindowShell(
        win,
        dark ? '#172033' : '#f8fafc',
        dark ? '#111827' : '#ffffff',
        dark ? 'rgba(148,163,184,0.2)' : 'rgba(15,23,42,0.12)',
        '#0ea5e9'
      );
      // 实时动态柱状波形图（录 GIF / MP4 时能直观看到动态变化回放）
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillStyle = dark ? '#94a3b8' : '#64748b';
      ctx.fillText('Warm Overlay Latency: 18 ms  ·  Pin RAM: 3.1 MB', x + 18, y + 56);

      const chartX = x + 18;
      const chartY = y + 72;
      const chartW = w - 36;
      const chartH = Math.max(70, h - 92);

      ctx.strokeStyle = dark ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.08)';
      ctx.beginPath();
      ctx.moveTo(chartX, chartY + chartH / 2);
      ctx.lineTo(chartX + chartW, chartY + chartH / 2);
      ctx.stroke();

      const barCount = 24;
      const gap = 4;
      const barW = Math.max(4, (chartW - gap * (barCount - 1)) / barCount);
      const phase = tickMs / 320;
      for (let i = 0; i < barCount; i += 1) {
        const wave =
          0.48 +
          0.32 * Math.sin(phase + i * 0.42) +
          0.14 * Math.cos(phase * 1.6 - i * 0.25);
        const bh = Math.max(8, Math.min(chartH - 6, wave * chartH));
        const bx = chartX + i * (barW + gap);
        const by = chartY + chartH - bh;
        drawRoundedRect(ctx, bx, by, barW, bh, 3);
        ctx.fillStyle = i === barCount - 1 ? '#10b981' : '#0ea5e9';
        ctx.fill();
      }
    }

    if (win.id === 'win-code-editor') {
      drawWindowShell(
        win,
        dark ? '#182235' : '#f1f5f9',
        dark ? '#0f172a' : '#ffffff',
        dark ? 'rgba(148,163,184,0.22)' : 'rgba(15,23,42,0.14)',
        '#10b981'
      );

      // 行号边栏
      ctx.fillStyle = dark ? 'rgba(30, 41, 59, 0.45)' : 'rgba(241, 245, 249, 0.85)';
      ctx.fillRect(x + 1, y + 35, 42, h - 36);

      ctx.font = '12.5px "JetBrains Mono", Consolas, monospace';
      const codeRows: Array<{ num: string; tokens: Array<{ t: string; c: string }> }> = [
        {
          num: '01',
          tokens: [
            { t: 'export interface ', c: dark ? '#c084fc' : '#7c3aed' },
            { t: 'PlatformCaptureBackend ', c: dark ? '#38bdf8' : '#0284c7' },
            { t: '{', c: dark ? '#94a3b8' : '#475569' },
          ],
        },
        {
          num: '02',
          tokens: [
            { t: '  captureScreen', c: dark ? '#60a5fa' : '#2563eb' },
            { t: '(rect?: CaptureRect): Promise<CaptureFrame>;', c: dark ? '#cbd5e1' : '#334155' },
          ],
        },
        {
          num: '03',
          tokens: [
            { t: '  listCapturableWindows', c: dark ? '#60a5fa' : '#2563eb' },
            { t: '(): Promise<WindowRectInfo[]>;', c: dark ? '#cbd5e1' : '#334155' },
          ],
        },
        {
          num: '04',
          tokens: [
            { t: '  pinImage', c: dark ? '#34d399' : '#059669' },
            { t: '(payload: PinPayload): Promise<{ pinId: string }>;', c: dark ? '#cbd5e1' : '#334155' },
          ],
        },
        {
          num: '05',
          tokens: [
            { t: '  startRecording', c: dark ? '#fbbf24' : '#d97706' },
            { t: '(opts: RecordOpts): Promise<{ sessionId: string }>;', c: dark ? '#cbd5e1' : '#334155' },
          ],
        },
        {
          num: '06',
          tokens: [
            { t: '  stopRecording', c: dark ? '#fbbf24' : '#d97706' },
            { t: '(id: string): Promise<RecordingSummary>;', c: dark ? '#cbd5e1' : '#334155' },
          ],
        },
        {
          num: '07',
          tokens: [{ t: '}', c: dark ? '#94a3b8' : '#475569' }],
        },
        {
          num: '08',
          tokens: [{ t: '', c: '#64748b' }],
        },
        {
          num: '09',
          tokens: [
            { t: '// Native Win32 Layered Pin · Zero Multi-WebView Overhead', c: dark ? '#64748b' : '#94a3b8' },
          ],
        },
        {
          num: '10',
          tokens: [
            { t: 'const ', c: dark ? '#c084fc' : '#7c3aed' },
            { t: 'WARM_OVERLAY_POPUP_BUDGET_MS ', c: dark ? '#f8fafc' : '#0f172a' },
            { t: '= 50;', c: dark ? '#34d399' : '#059669' },
          ],
        },
        {
          num: '11',
          tokens: [
            { t: 'const ', c: dark ? '#c084fc' : '#7c3aed' },
            { t: 'TARGET_BUNDLE_MAX_MB ', c: dark ? '#f8fafc' : '#0f172a' },
            { t: '= 2.5;', c: dark ? '#f43f5e' : '#e11d48' },
          ],
        },
      ];

      const visibleRows = Math.floor((h - 56) / 24);
      codeRows.slice(0, visibleRows).forEach((row, idx) => {
        const ry = y + 60 + idx * 24;
        ctx.fillStyle = dark ? '#475569' : '#94a3b8';
        ctx.fillText(row.num, x + 12, ry);

        let cursorX = x + 54;
        for (const tok of row.tokens) {
          ctx.fillStyle = tok.c;
          ctx.fillText(tok.t, cursorX, ry);
          cursorX += ctx.measureText(tok.t).width;
        }
      });
    }
  }

  ctx.restore();
  return windows;
}

/**
 * 在浏览器 Web 预览模式下（当无实验性 TextDetector 时），根据用户实际框选的选区坐标
 * 精确计算与内置模拟桌面各窗口真实绘制文本行的交集并转换为选区局部坐标（零网络、1:1 对齐画面）
 */
export function extractSimulatedSceneOcrLines(
  viewportWidth: number,
  viewportHeight: number,
  selection: { x: number; y: number; width: number; height: number }
): Array<{ text: string; x: number; y: number; width: number; height: number }> {
  const windows = getSimulatedDesktopWindows(viewportWidth, viewportHeight);
  const absLines: Array<{ text: string; x: number; y: number; width: number; height: number }> = [];

  for (const win of windows) {
    const { x, y, width: w, height: h } = win.rect;
    absLines.push({
      text: win.title,
      x: x + 68,
      y: y + 9,
      width: Math.min(w - 78, Math.max(115, Math.ceil(win.title.length * 7.6) + 10)),
      height: 17,
    });

    if (win.id === 'win-code-editor') {
      const codeStrings = [
        'export interface PlatformCaptureBackend {',
        '  captureScreen(rect?: CaptureRect): Promise<CaptureFrame>;',
        '  listCapturableWindows(): Promise<WindowRectInfo[]>;',
        '  pinImage(payload: PinPayload): Promise<{ pinId: string }>;',
        '  startRecording(opts: RecordOpts): Promise<{ sessionId: string }>;',
        '  stopRecording(id: string): Promise<RecordingSummary>;',
        '}',
        '',
        '// Native Win32 Layered Pin · Zero Multi-WebView Overhead',
        'const WARM_OVERLAY_POPUP_BUDGET_MS = 50;',
        'const TARGET_BUNDLE_MAX_MB = 2.5;',
      ];
      const visibleRows = Math.floor((h - 56) / 24);
      codeStrings.slice(0, visibleRows).forEach((str, idx) => {
        if (!str.trim()) return;
        absLines.push({
          text: str,
          x: x + 54,
          y: y + 47 + idx * 24,
          width: Math.min(w - 62, Math.max(60, Math.ceil(str.length * 7.85) + 10)),
          height: 17,
        });
      });
    } else if (win.id === 'win-profiler') {
      absLines.push({
        text: 'Warm Overlay Latency: 18 ms · Pin RAM: 3.1 MB',
        x: x + 18,
        y: y + 43,
        width: Math.min(w - 32, 322),
        height: 17,
      });
    } else if (win.id === 'win-terminal') {
      const termLines = [
        '$ cargo build --release --target x86_64-pc-windows-msvc',
        'Compiling snaplite-platform v0.1.0 (src-tauri)',
        'Compiling gif v0.13.1 (streaming encoder)',
        'Linking Win32 Layered Pin & MediaFoundation H.264...',
        'Finished release [optimized + lto] in 4.18s',
        'Binary Size: 2.34 MB (WebView2 Shared Runtime)',
      ];
      const maxLines = Math.floor((h - 54) / 22);
      termLines.slice(0, maxLines).forEach((str, idx) => {
        absLines.push({
          text: str,
          x: x + 16,
          y: y + 43 + idx * 22,
          width: Math.min(w - 28, Math.max(90, Math.ceil(str.length * 7.55) + 10)),
          height: 16,
        });
      });
    } else if (win.id === 'win-palette') {
      const swatches = ['#0EA5E9', '#10B981', '#F59E0B', '#EF4444', '#6366F1'];
      const pad = 16;
      const gap = 10;
      const cardW = Math.floor((w - pad * 2 - gap * (swatches.length - 1)) / swatches.length);
      const cardH = Math.max(66, Math.min(118, h - 76));
      swatches.forEach((hex, i) => {
        absLines.push({
          text: hex,
          x: x + pad + i * (cardW + gap),
          y: y + 50 + cardH + 4,
          width: Math.max(46, cardW),
          height: 14,
        });
      });
    }
  }

  const sx0 = selection.x;
  const sy0 = selection.y;
  const sx1 = selection.x + selection.width;
  const sy1 = selection.y + selection.height;

  const localLines: Array<{ text: string; x: number; y: number; width: number; height: number }> = [];
  for (const ln of absLines) {
    const lx0 = Math.max(sx0, ln.x);
    const ly0 = Math.max(sy0, ln.y);
    const lx1 = Math.min(sx1, ln.x + ln.width);
    const ly1 = Math.min(sy1, ln.y + ln.height);
    const interW = lx1 - lx0;
    const interH = ly1 - ly0;
    if (interW >= Math.min(28, ln.width * 0.35) && interH >= ln.height * 0.5) {
      localLines.push({
        text: ln.text,
        x: Math.max(0, Math.round(lx0 - sx0)),
        y: Math.max(0, Math.round(ly0 - sy0)),
        width: Math.max(12, Math.round(interW)),
        height: Math.max(10, Math.round(interH)),
      });
    }
  }

  return localLines;
}
