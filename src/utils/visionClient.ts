/**
 * SnapLite 纯本地离线 OCR 与原位翻译调度层
 * - 零外部 API、零 API Key、零联网请求、零 Node 服务端依赖
 * - 桌面端 OCR：直接调用 Windows 10/11 内置离线 Windows.Media.Ocr 引擎 + 本地文档排版还原
 * - 浏览器端 OCR：仅使用内核原生端侧 TextDetector（若存在），绝不偷偷拉取外部 CDN 或云端 API
 * - 离线原位翻译：使用本地 OCR 坐标 + 预缓存像素底色采样 + 内核端侧 Translator API
 */

import { captureBridge, dataUrlToUint8Array, isTauriDesktopRuntime } from './captureBridge';
import {
  detectTextLanguageLocal,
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
}

interface NativeTextDetector {
  detect: (source: CanvasImageSource) => Promise<
    Array<{
      rawValue: string;
      boundingBox: { x: number; y: number; width: number; height: number };
    }>
  >;
}

async function dataUrlToCanvas(dataUrl: string): Promise<HTMLCanvasElement | null> {
  if (typeof document === 'undefined') return null;
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('无法解码选区图像数据'));
    img.src = dataUrl;
  });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, img.naturalWidth || img.width);
  canvas.height = Math.max(1, img.naturalHeight || img.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx?.drawImage(img, 0, 0);
  return canvas;
}

async function runBrowserLocalTextDetector(
  canvas: HTMLCanvasElement
): Promise<{ lines: OcrRawLine[]; language: string } | null> {
  const Ctor = (globalThis as unknown as { TextDetector?: new () => NativeTextDetector })
    .TextDetector;
  if (typeof Ctor !== 'function') return null;
  const detector = new Ctor();
  const detected = await detector.detect(canvas);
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
  canvasHint?: HTMLCanvasElement | null
): Promise<OcrResult> {
  const startMs = performance.now();
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  // 1. Windows 桌面端：原生离线 Windows.Media.Ocr（零联网、免密钥、0 安装包增量）
  if (isTauriDesktopRuntime()) {
    const pngBytes = dataUrlToUint8Array(imageDataUrl);
    const nativeRes = await captureBridge.runLocalOcr(pngBytes);
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (!nativeRes) {
      throw new Error('桌面端离线 OCR 引擎暂时不可用。');
    }
    const formatted = formatOcrLinesToDocument(
      nativeRes.lines,
      Math.max(1, nativeRes.imageWidth || canvasHint?.width || 1),
      Math.max(1, nativeRes.imageHeight || canvasHint?.height || 1)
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

  // 2. Web 浏览器环境：优先尝试系统/浏览器内置端侧 TextDetector（零 CDN、零外部 API）
  const canvas = canvasHint ?? (await dataUrlToCanvas(imageDataUrl));
  if (canvas) {
    const browserRes = await runBrowserLocalTextDetector(canvas).catch(() => null);
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (browserRes) {
      const formatted = formatOcrLinesToDocument(browserRes.lines, canvas.width, canvas.height);
      return {
        markdown: formatted.markdown,
        plainText: formatted.plainText,
        paragraphs: formatted.paragraphs,
        language: browserRes.language,
        elapsedMs: Math.round(performance.now() - startMs),
        engine: 'TextDetector (端侧离线)',
      };
    }
  }

  throw new Error(
    '当前浏览器内核不支持本地离线 OCR；打包到 Windows 桌面端后将直接调用系统内置 Windows.Media.Ocr，完全离线、免密钥、零外部接口。'
  );
}

/**
 * 纯本地离线原位翻译：先执行本地 OCR 定位文字块，再调用设备端侧 Translator API 翻译并自动采样原图底色
 */
export async function requestImageTranslate(
  imageDataUrl: string,
  targetLang: SupportedLocalLang = 'auto',
  signal?: AbortSignal,
  canvasHint?: HTMLCanvasElement | null
): Promise<TranslateImageResult> {
  const startMs = performance.now();
  const canvas = canvasHint ?? (await dataUrlToCanvas(imageDataUrl));
  const ocr = await requestImageOcr(imageDataUrl, 'markdown', signal, canvas);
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
  let translatedRes: { sourceLang: string; targetLang: string; translations: string[] };
  let engineLabel = '本地离线 OCR + 端侧 Translator';

  if (isTauriDesktopRuntime()) {
    const packStatus = await captureBridge.getOfflineTranslationPackStatus().catch(() => null);
    if (packStatus?.phase === 'ready' && packStatus.runnerReady) {
      const detectedSrc = detectTextLanguageLocal(candidateTexts.join(' '));
      const resolvedTarget = resolveTargetLanguage(detectedSrc, targetLang);
      translatedRes = await captureBridge.translateWithLocalPack(
        detectedSrc,
        resolvedTarget,
        candidateTexts
      );
      engineLabel = 'OPUS-MT 轻量专业翻译包 (100% 离线)';
    } else if (packStatus?.phase === 'downloading' || packStatus?.phase === 'extracting') {
      throw new Error(
        `OPUS-MT 轻量离线翻译包正在后台静默下载（${packStatus.percent}%），完成后即可断网秒译。`
      );
    } else {
      translatedRes = await translateTextsLocally(candidateTexts, targetLang);
    }
  } else {
    translatedRes = await translateTextsLocally(candidateTexts, targetLang);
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
  };
}
