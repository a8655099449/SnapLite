/**
 * SnapLite 纯本地离线 OCR 与原位翻译调度层
 * - 零外部 API、零 API Key、零联网请求、零 Node 服务端依赖
 * - 桌面端 OCR：无损 PNG + 自适应 2x/3x 超分 + 暗色底自动反相锐化 + 24px 静默留白 -> Windows.Media.Ocr
 * - 浏览器端 OCR：优先使用内核原生端侧 TextDetector，不可用时支持内置模拟桌面空间文本精确提取
 * - 离线原位翻译：优先调用已就绪的 OPUS-MT 轻量包 -> 端侧已就绪 Translator -> 内置毫秒级离线词典兜底（永不无限 Loading）
 */

import type { CaptureRect } from '../types/snaplite';
import { captureBridge, dataUrlToUint8Array, isTauriDesktopRuntime } from './captureBridge';
import { extractSimulatedSceneOcrLines } from './desktopSceneRenderer';
import {
  detectTextLanguageLocal,
  raceWithTimeoutAndAbort,
  resolveTargetLanguage,
  sampleBlockColorsFromCanvas,
  translateTextsLocally,
  type SupportedLocalLang,
} from './localTranslator';
import {
  formatOcrLinesToDocument,
  type FormattedOcrDocument,
  type OcrRawLine,
} from './ocrLayoutFormatter';
import { mapOcrLinesToOriginalSpace, preprocessCanvasForOcr } from './ocrPreprocessor';
import type { TranslationBlock } from './translationRenderer';

export interface OcrResult {
  markdown: string;
  plainText: string;
  language: string;
  elapsedMs: number;
  paragraphs?: FormattedOcrDocument['paragraphs'];
  engine?: string;
}

export interface TranslateImageResult {
  sourceLang: string;
  targetLang: string;
  blocks: TranslationBlock[];
  elapsedMs: number;
  engine?: string;
  usedFallbackLexicon?: boolean;
}

export interface VisionSceneContext {
  selectionRect?: CaptureRect;
  viewportWidth?: number;
  viewportHeight?: number;
  isCustomScreenFrame?: boolean;
}

interface NativeTextDetector {
  detect: (source: CanvasImageSource) => Promise<
    Array<{
      rawValue: string;
      boundingBox: { x: number; y: number; width: number; height: number };
    }>
  >;
}

async function dataUrlToCanvas(dataUrl: string, signal?: AbortSignal): Promise<HTMLCanvasElement | null> {
  if (typeof document === 'undefined' || !dataUrl) return null;
  const img = new Image();
  await raceWithTimeoutAndAbort(
    new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('无法解码选区图像数据'));
      img.src = dataUrl;
    }),
    4000,
    signal,
    '选区图像解码超时'
  );
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, img.naturalWidth || img.width);
  canvas.height = Math.max(1, img.naturalHeight || img.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx?.drawImage(img, 0, 0);
  return canvas;
}

async function runBrowserLocalTextDetector(
  canvas: HTMLCanvasElement,
  signal?: AbortSignal
): Promise<{ lines: OcrRawLine[]; language: string } | null> {
  const Ctor = (globalThis as unknown as { TextDetector?: new () => NativeTextDetector })
    .TextDetector;
  if (typeof Ctor !== 'function') return null;
  const detector = new Ctor();
  const detected = await raceWithTimeoutAndAbort(
    detector.detect(canvas),
    4500,
    signal,
    '浏览器端侧 TextDetector 识别超时'
  );
  const lines: OcrRawLine[] = detected
    .filter((item) => item.rawValue && item.rawValue.trim().length > 0)
    .map((item) => ({
      text: item.rawValue.trim(),
      x: item.boundingBox.x,
      y: item.boundingBox.y,
      width: item.boundingBox.width,
      height: item.boundingBox.height,
    }));
  const joined = lines.map((l) => l.text).join(' ');
  return {
    lines,
    language: detectTextLanguageLocal(joined),
  };
}

/**
 * 纯本地离线 OCR 识别并智能还原 Markdown / 纯文本文档排版
 */
export async function requestImageOcr(
  imageDataUrl: string,
  _format: 'markdown' | 'plain' = 'markdown',
  signal?: AbortSignal,
  canvasHint?: HTMLCanvasElement | null,
  sceneContext?: VisionSceneContext
): Promise<OcrResult> {
  const startMs = performance.now();
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const rawCanvas = canvasHint ?? (await dataUrlToCanvas(imageDataUrl, signal));

  // 1. Windows 桌面端：先做自适应超分 + 暗色底反相锐化 + 24px 静默留白，再调用 Windows.Media.Ocr
  if (isTauriDesktopRuntime()) {
    const origW = Math.max(1, rawCanvas?.width ?? 1);
    const origH = Math.max(1, rawCanvas?.height ?? 1);

    if (rawCanvas) {
      const preprocessed = preprocessCanvasForOcr(rawCanvas);
      const enhancedBytes = dataUrlToUint8Array(preprocessed.pngDataUrl);
      let nativeRes = await raceWithTimeoutAndAbort(
        captureBridge.runLocalOcr(enhancedBytes),
        15000,
        signal,
        'Windows 本地离线 OCR 响应超时'
      );

      let mappedLines = nativeRes
        ? mapOcrLinesToOriginalSpace(nativeRes.lines, preprocessed)
        : [];

      // 若暗色反相增强后意外返回 0 行，使用原始无损 PNG 兜底重试一次，确保召回率只增不减
      if (mappedLines.length === 0 && preprocessed.invertedDarkBg) {
        const rawPngBytes = dataUrlToUint8Array(rawCanvas.toDataURL('image/png'));
        const retryRes = await raceWithTimeoutAndAbort(
          captureBridge.runLocalOcr(rawPngBytes),
          12000,
          signal,
          'Windows 本地离线 OCR 重试超时'
        ).catch(() => null);
        if (retryRes && retryRes.lines.length > 0) {
          nativeRes = retryRes;
          mappedLines = retryRes.lines;
        }
      }

      if (!nativeRes) {
        throw new Error('桌面端离线 OCR 引擎暂时不可用。');
      }

      const formatted = formatOcrLinesToDocument(mappedLines, origW, origH);
      return {
        markdown: formatted.markdown,
        plainText: formatted.plainText,
        paragraphs: formatted.paragraphs,
        language:
          nativeRes.language && nativeRes.language !== 'auto'
            ? nativeRes.language
            : detectTextLanguageLocal(formatted.plainText),
        elapsedMs: Math.round(performance.now() - startMs),
        engine: 'Windows.Media.Ocr (超分增强离线引擎)',
      };
    }

    const fallbackBytes = dataUrlToUint8Array(imageDataUrl);
    const nativeRes = await raceWithTimeoutAndAbort(
      captureBridge.runLocalOcr(fallbackBytes),
      15000,
      signal,
      'Windows 本地离线 OCR 响应超时'
    );
    if (!nativeRes) {
      throw new Error('桌面端离线 OCR 引擎暂时不可用。');
    }
    const formatted = formatOcrLinesToDocument(
      nativeRes.lines,
      Math.max(1, nativeRes.imageWidth || 1),
      Math.max(1, nativeRes.imageHeight || 1)
    );
    return {
      markdown: formatted.markdown,
      plainText: formatted.plainText,
      paragraphs: formatted.paragraphs,
      language: nativeRes.language || 'auto',
      elapsedMs: Math.round(performance.now() - startMs),
      engine: 'Windows.Media.Ocr (本地离线)',
    };
  }

  // 2. Web 浏览器环境：优先使用预处理增强画布驱动浏览器端侧 TextDetector
  if (rawCanvas) {
    const preprocessed = preprocessCanvasForOcr(rawCanvas);
    const browserRes = await runBrowserLocalTextDetector(preprocessed.canvas, signal).catch(
      () => null
    );
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (browserRes && browserRes.lines.length > 0) {
      const mapped = mapOcrLinesToOriginalSpace(browserRes.lines, preprocessed);
      const formatted = formatOcrLinesToDocument(mapped, rawCanvas.width, rawCanvas.height);
      return {
        markdown: formatted.markdown,
        plainText: formatted.plainText,
        paragraphs: formatted.paragraphs,
        language: browserRes.language,
        elapsedMs: Math.round(performance.now() - startMs),
        engine: 'TextDetector (端侧超分增强)',
      };
    }
  }

  // 3. Web 模拟桌面预览沙箱兜底（当浏览器未开启实验性 TextDetector 时，精确提取选区内模拟桌面绘制的真实文本坐标）
  if (sceneContext?.selectionRect && !sceneContext.isCustomScreenFrame) {
    const vw = sceneContext.viewportWidth || (typeof window !== 'undefined' ? window.innerWidth : 1440);
    const vh = sceneContext.viewportHeight || (typeof window !== 'undefined' ? window.innerHeight : 900);
    const dpr =
      rawCanvas && sceneContext.selectionRect.width > 0
        ? rawCanvas.width / sceneContext.selectionRect.width
        : 1;
    const rawSceneLines = extractSimulatedSceneOcrLines(vw, vh, sceneContext.selectionRect);
    const scaledLines: OcrRawLine[] = rawSceneLines.map((ln) => ({
      text: ln.text,
      x: Math.round(ln.x * dpr),
      y: Math.round(ln.y * dpr),
      width: Math.max(1, Math.round(ln.width * dpr)),
      height: Math.max(1, Math.round(ln.height * dpr)),
    }));
    const imgW = rawCanvas?.width ?? Math.max(1, sceneContext.selectionRect.width);
    const imgH = rawCanvas?.height ?? Math.max(1, sceneContext.selectionRect.height);
    const formatted = formatOcrLinesToDocument(scaledLines, imgW, imgH);
    return {
      markdown: formatted.markdown,
      plainText: formatted.plainText,
      paragraphs: formatted.paragraphs,
      language: detectTextLanguageLocal(formatted.plainText),
      elapsedMs: Math.round(performance.now() - startMs),
      engine: '本地画布空间文本提取 (Web 预览)',
    };
  }

  throw new Error(
    '当前浏览器内核不支持本地离线 OCR；在 Windows 桌面端将直接调用系统内置 Windows.Media.Ocr 超分增强引擎，完全离线、免密钥。'
  );
}

/**
 * 纯本地离线原位翻译：先执行超分增强 OCR 定位文字块，再按优先级调用：
 * 1) 已安装的 OPUS-MT 轻量专业包 -> 2) 已就绪的端侧 Translator -> 3) 内置毫秒级离线词典兜底（绝不卡死）
 */
export async function requestImageTranslate(
  imageDataUrl: string,
  targetLang: SupportedLocalLang = 'auto',
  signal?: AbortSignal,
  canvasHint?: HTMLCanvasElement | null,
  sceneContext?: VisionSceneContext
): Promise<TranslateImageResult> {
  const startMs = performance.now();
  const canvas = canvasHint ?? (await dataUrlToCanvas(imageDataUrl, signal));
  const ocr = await requestImageOcr(imageDataUrl, 'markdown', signal, canvas, sceneContext);
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const candidateBlocks = (ocr.paragraphs ?? []).filter(
    (p) => !p.isCode && p.text.trim().length > 0
  );
  if (candidateBlocks.length === 0) {
    return {
      sourceLang: ocr.language,
      targetLang,
      blocks: [],
      elapsedMs: Math.round(performance.now() - startMs),
      engine: ocr.engine,
    };
  }

  const candidateTexts = candidateBlocks.map((b) => b.text);
  let translatedRes: {
    sourceLang: string;
    targetLang: string;
    translations: string[];
    usedFallbackLexicon?: boolean;
  } | null = null;
  let engineLabel = '本地离线 OCR + 端侧翻译';

  if (isTauriDesktopRuntime()) {
    const packStatus = await raceWithTimeoutAndAbort(
      captureBridge.getOfflineTranslationPackStatus(),
      1500,
      signal
    ).catch(() => null);

    if (packStatus?.phase === 'ready' && packStatus.runnerReady) {
      const detectedSrc = detectTextLanguageLocal(candidateTexts.join(' '));
      const resolvedTarget = resolveTargetLanguage(detectedSrc, targetLang);
      try {
        translatedRes = await raceWithTimeoutAndAbort(
          captureBridge.translateWithLocalPack(detectedSrc, resolvedTarget, candidateTexts),
          12500,
          signal,
          'OPUS-MT 离线翻译响应超时'
        );
        engineLabel = 'OPUS-MT 轻量专业翻译包 (100% 离线)';
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') throw err;
        // 本地推理器异常或超时时无缝降级，绝不卡死在 Loading
        translatedRes = null;
      }
    }
  }

  if (!translatedRes) {
    const localRes = await translateTextsLocally(candidateTexts, targetLang, signal);
    translatedRes = localRes;
    if (localRes.usedFallbackLexicon) {
      engineLabel = '内置离线词典秒译 (可在设置启用 OPUS-MT 增强包)';
    }
  }

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const blocks: TranslationBlock[] = candidateBlocks.map((item, idx) => {
    const colors = sampleBlockColorsFromCanvas(canvas, item.box);
    return {
      box: item.box,
      original: item.text,
      translated: translatedRes.translations[idx] || item.text,
      bgHex: colors.bgHex,
      fgHex: colors.fgHex,
      align: 'left',
      weight: 'normal',
    };
  });

  return {
    sourceLang: translatedRes.sourceLang,
    targetLang: translatedRes.targetLang,
    blocks,
    elapsedMs: Math.round(performance.now() - startMs),
    engine: engineLabel,
    usedFallbackLexicon: Boolean(translatedRes.usedFallbackLexicon),
  };
}
