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
  sampleBlockColorsFromCanvas,
  type SupportedLocalLang,
} from './localTranslator';
import {
  formatOcrLinesToDocument,
  type FormattedOcrDocument,
  type OcrRawLine,
} from './ocrLayoutFormatter';
import {
  fuseDualEngineOcrLines,
  repairOcrLinesAccuracy,
  scoreOcrLinesQuality,
} from './ocrPostProcessor';
import { mapOcrLinesToOriginalSpace, preprocessCanvasForOcr } from './ocrPreprocessor';
import { translateTextsSmart } from './smartTranslator';
import type { TranslationBlock } from './translationRenderer';

export interface OcrResult {
  markdown: string;
  plainText: string;
  language: string;
  elapsedMs: number;
  paragraphs?: FormattedOcrDocument['paragraphs'];
  /** 原图像素空间下的逐行精确识别框（供图上点选/框选高亮层渲染） */
  lines?: OcrRawLine[];
  imageWidth?: number;
  imageHeight?: number;
  engine?: string;
}

export interface TranslateImageResult {
  sourceLang: string;
  targetLang: string;
  blocks: TranslationBlock[];
  elapsedMs: number;
  engine?: string;
  usedFallbackLexicon?: boolean;
  ocrResult?: OcrResult;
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
 * 纯本地离线 OCR 识别：同时返回图上逐行坐标框与智能还原的 Markdown / 纯文本文档排版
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

  // 1. Windows 桌面端：无损超分 + ClearType 亚像素去彩 + 双引擎 (CJK + English) 词级融合 + 质量评分回退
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

      let fusedLines = nativeRes
        ? fuseDualEngineOcrLines(
            mapOcrLinesToOriginalSpace(nativeRes.lines, preprocessed),
            mapOcrLinesToOriginalSpace(nativeRes.latinLines ?? [], preprocessed)
          )
        : [];

      // 若暗色反相后识别行数为 0 或健康度得分极低（如混合明暗渐变卡片），使用不反相的超分原色图回退对比并择优录取
      if (
        preprocessed.invertedDarkBg &&
        (fusedLines.length === 0 || scoreOcrLinesQuality(fusedLines) < 6)
      ) {
        const uninvertedPrep = preprocessCanvasForOcr(rawCanvas, { allowDarkInversion: false });
        const uninvertedBytes = dataUrlToUint8Array(uninvertedPrep.pngDataUrl);
        const retryRes = await raceWithTimeoutAndAbort(
          captureBridge.runLocalOcr(uninvertedBytes),
          12000,
          signal,
          'Windows 本地离线 OCR 重试超时'
        ).catch(() => null);
        if (retryRes) {
          const retryFused = fuseDualEngineOcrLines(
            mapOcrLinesToOriginalSpace(retryRes.lines, uninvertedPrep),
            mapOcrLinesToOriginalSpace(retryRes.latinLines ?? [], uninvertedPrep)
          );
          if (
            retryFused.length > 0 &&
            (fusedLines.length === 0 ||
              scoreOcrLinesQuality(retryFused) > scoreOcrLinesQuality(fusedLines))
          ) {
            nativeRes = retryRes;
            fusedLines = retryFused;
          }
        }
      }

      if (!nativeRes) {
        throw new Error('桌面端离线 OCR 引擎暂时不可用。');
      }

      const formatted = formatOcrLinesToDocument(fusedLines, origW, origH);
      const engineDetail = nativeRes.latinLanguage
        ? `Windows.Media.Ocr 双引擎融合 (${nativeRes.language} + ${nativeRes.latinLanguage})`
        : `Windows.Media.Ocr 超分离线引擎 (${nativeRes.language || 'auto'})`;
      return {
        markdown: formatted.markdown,
        plainText: formatted.plainText,
        paragraphs: formatted.paragraphs,
        lines: fusedLines,
        imageWidth: origW,
        imageHeight: origH,
        language: detectTextLanguageLocal(formatted.plainText),
        elapsedMs: Math.round(performance.now() - startMs),
        engine: engineDetail,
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
    const fusedFallback = fuseDualEngineOcrLines(nativeRes.lines, nativeRes.latinLines ?? []);
    const imgW = Math.max(1, nativeRes.imageWidth || 1);
    const imgH = Math.max(1, nativeRes.imageHeight || 1);
    const formatted = formatOcrLinesToDocument(fusedFallback, imgW, imgH);
    return {
      markdown: formatted.markdown,
      plainText: formatted.plainText,
      paragraphs: formatted.paragraphs,
      lines: fusedFallback,
      imageWidth: imgW,
      imageHeight: imgH,
      language: detectTextLanguageLocal(formatted.plainText),
      elapsedMs: Math.round(performance.now() - startMs),
      engine: 'Windows.Media.Ocr (双引擎离线融合)',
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
      const mapped = repairOcrLinesAccuracy(
        mapOcrLinesToOriginalSpace(browserRes.lines, preprocessed)
      );
      const formatted = formatOcrLinesToDocument(mapped, rawCanvas.width, rawCanvas.height);
      return {
        markdown: formatted.markdown,
        plainText: formatted.plainText,
        paragraphs: formatted.paragraphs,
        lines: mapped,
        imageWidth: rawCanvas.width,
        imageHeight: rawCanvas.height,
        language: detectTextLanguageLocal(formatted.plainText),
        elapsedMs: Math.round(performance.now() - startMs),
        engine: 'TextDetector (端侧超分增强)',
      };
    }
  }

  // 3. Web 模拟桌面预览沙箱兜底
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
      lines: scaledLines,
      imageWidth: imgW,
      imageHeight: imgH,
      language: detectTextLanguageLocal(formatted.plainText),
      elapsedMs: Math.round(performance.now() - startMs),
      engine: '本地画布空间文本提取',
    };
  }

  throw new Error(
    '当前浏览器内核不支持本地离线 OCR；在 Windows 桌面端将直接调用系统内置 Windows.Media.Ocr 双引擎超分识别。'
  );
}

/**
 * 直接复用已有 OCR 结果执行多级智能翻译（用于「识别 -> 一键翻译」或「切换目标语言」，免去重复 OCR 开销）
 */
export async function translateOcrResult(
  ocr: OcrResult,
  targetLang: SupportedLocalLang = 'auto',
  canvas: HTMLCanvasElement | null = null,
  signal?: AbortSignal,
  options?: { bypassCache?: boolean }
): Promise<TranslateImageResult> {
  const startMs = performance.now();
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
      ocrResult: ocr,
    };
  }

  const candidateTexts = candidateBlocks.map((b) => b.text);
  const smartRes = await translateTextsSmart(candidateTexts, targetLang, signal, options);

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const blocks: TranslationBlock[] = candidateBlocks.map((item, idx) => {
    const colors = sampleBlockColorsFromCanvas(canvas, item.box);
    return {
      box: item.box,
      original: item.text,
      translated: smartRes.translations[idx] || item.text,
      bgHex: colors.bgHex,
      fgHex: colors.fgHex,
      align: 'left',
      weight: 'normal',
    };
  });

  return {
    sourceLang: smartRes.sourceLang,
    targetLang: smartRes.targetLang,
    blocks,
    elapsedMs: Math.round(performance.now() - startMs),
    engine: smartRes.engine,
    usedFallbackLexicon: smartRes.usedFallbackLexicon,
    ocrResult: ocr,
  };
}

/**
 * 原位 + 双语对照截图翻译：先执行超分增强双引擎 OCR 定位文字块，再通过多级免密钥神经翻译管线生成原位覆盖与双语对照结果
 */
export async function requestImageTranslate(
  imageDataUrl: string,
  targetLang: SupportedLocalLang = 'auto',
  signal?: AbortSignal,
  canvasHint?: HTMLCanvasElement | null,
  sceneContext?: VisionSceneContext,
  existingOcr?: OcrResult | null,
  options?: { bypassCache?: boolean }
): Promise<TranslateImageResult> {
  const startMs = performance.now();
  const canvas = canvasHint ?? (await dataUrlToCanvas(imageDataUrl, signal));
  const ocr =
    existingOcr ??
    (await requestImageOcr(imageDataUrl, 'markdown', signal, canvas, sceneContext));
  const res = await translateOcrResult(ocr, targetLang, canvas, signal, options);
  return {
    ...res,
    elapsedMs: Math.round(performance.now() - startMs),
  };
}
