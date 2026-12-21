/**
 * 100% 本地离线翻译与原位色值采样工具（零外部 API、零 API Key、零联网中转）
 * - 优先使用系统/浏览器内核内置端侧 Translator API（WebView2 / Chromium 本地神经网络模型）
 * - 原位背景色/文字色直接从预缓存的 PixelBufferSnapshot 采样，比猜测颜色更贴合原图
 */

import { getOrCreatePixelSnapshot, samplePixelFromSnapshot } from './pixelBuffer';

export type SupportedLocalLang = 'auto' | 'zh-CN' | 'en' | 'ja' | 'ko' | 'zh-TW';

interface OnDeviceTranslatorInstance {
  translate: (text: string) => Promise<string>;
  destroy?: () => void;
}

interface OnDeviceTranslatorGlobal {
  availability?: (options: { sourceLanguage: string; targetLanguage: string }) => Promise<string>;
  create?: (options: {
    sourceLanguage: string;
    targetLanguage: string;
  }) => Promise<OnDeviceTranslatorInstance>;
}

interface OnDeviceLanguageDetectorGlobal {
  create?: () => Promise<{
    detect: (text: string) => Promise<Array<{ detectedLanguage?: string; confidence?: number }>>;
    destroy?: () => void;
  }>;
}

/**
 * 纯本地 Unicode 脚本语种快速判定（零网络、微秒级）
 */
export function detectTextLanguageLocal(text: string): string {
  const sample = text.trim();
  if (!sample) return 'en';

  let cjk = 0;
  let kana = 0;
  let hangul = 0;
  let latin = 0;

  for (const ch of sample) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x31f0 && code <= 0x31ff)) {
      kana += 1;
    } else if (code >= 0xac00 && code <= 0xd7af) {
      hangul += 1;
    } else if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
      cjk += 1;
    } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      latin += 1;
    }
  }

  if (kana > 0 && kana >= hangul) return 'ja';
  if (hangul > 0 && hangul >= cjk) return 'ko';
  if (cjk > 0 && cjk >= latin * 0.25) return 'zh';
  return 'en';
}

export function resolveTargetLanguage(
  detectedSource: string,
  requested: SupportedLocalLang
): string {
  if (requested === 'zh-CN') return 'zh-Hans';
  if (requested === 'zh-TW') return 'zh-Hant';
  if (requested === 'en') return 'en';
  if (requested === 'ja') return 'ja';
  if (requested === 'ko') return 'ko';
  // auto 智能互译：外文译中文，中文译英文
  return detectedSource.startsWith('zh') ? 'en' : 'zh-Hans';
}

function getTranslatorGlobal(): OnDeviceTranslatorGlobal | null {
  const g = globalThis as unknown as {
    Translator?: OnDeviceTranslatorGlobal;
    ai?: { translator?: OnDeviceTranslatorGlobal };
  };
  return g.Translator ?? g.ai?.translator ?? null;
}

function getLanguageDetectorGlobal(): OnDeviceLanguageDetectorGlobal | null {
  const g = globalThis as unknown as {
    LanguageDetector?: OnDeviceLanguageDetectorGlobal;
    ai?: { languageDetector?: OnDeviceLanguageDetectorGlobal };
  };
  return g.LanguageDetector ?? g.ai?.languageDetector ?? null;
}

export function isOnDeviceTranslatorAvailable(): boolean {
  const api = getTranslatorGlobal();
  return Boolean(api && typeof api.create === 'function');
}

function toHexByte(v: number): string {
  return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0').toUpperCase();
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

/**
 * 直接从截图画布边缘像素采样局部底色与高对比度前景色（用于无损原位译文覆盖）
 */
export function sampleBlockColorsFromCanvas(
  canvas: HTMLCanvasElement | null,
  box: [number, number, number, number]
): { bgHex: string; fgHex: string } {
  if (!canvas || canvas.width < 2 || canvas.height < 2) {
    return { bgHex: '#0F172A', fgHex: '#F8FAFC' };
  }
  const snap = getOrCreatePixelSnapshot(canvas);
  if (!snap) {
    return { bgHex: '#0F172A', fgHex: '#F8FAFC' };
  }

  const [ymin, xmin, ymax, xmax] = box;
  const x0 = Math.max(0, Math.floor((xmin / 1000) * canvas.width));
  const x1 = Math.min(canvas.width - 1, Math.ceil((xmax / 1000) * canvas.width));
  const y0 = Math.max(0, Math.floor((ymin / 1000) * canvas.height));
  const y1 = Math.min(canvas.height - 1, Math.ceil((ymax / 1000) * canvas.height));

  const samplesR: number[] = [];
  const samplesG: number[] = [];
  const samplesB: number[] = [];

  const pushSample = (px: number, py: number) => {
    const cx = Math.max(0, Math.min(canvas.width - 1, Math.round(px)));
    const cy = Math.max(0, Math.min(canvas.height - 1, Math.round(py)));
    const rgb = samplePixelFromSnapshot(snap, cx, cy);
    if (!rgb) return;
    samplesR.push(rgb.r);
    samplesG.push(rgb.g);
    samplesB.push(rgb.b);
  };

  const stepX = Math.max(1, Math.floor((x1 - x0) / 8));
  for (let x = x0; x <= x1; x += stepX) {
    pushSample(x, Math.max(0, y0 - 2));
    pushSample(x, Math.min(canvas.height - 1, y1 + 2));
  }
  pushSample(Math.max(0, x0 - 2), (y0 + y1) / 2);
  pushSample(Math.min(canvas.width - 1, x1 + 2), (y0 + y1) / 2);

  if (samplesR.length === 0) {
    return { bgHex: '#0F172A', fgHex: '#F8FAFC' };
  }

  const pickMedian = (arr: number[]) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  const mr = pickMedian(samplesR);
  const mg = pickMedian(samplesG);
  const mb = pickMedian(samplesB);
  const bgHex = rgbToHex(mr, mg, mb);
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * toLinear(mr) + 0.7152 * toLinear(mg) + 0.0722 * toLinear(mb);
  const fgHex = lum > 0.48 ? '#0F172A' : '#F8FAFC';
  return { bgHex, fgHex };
}

/**
 * 使用设备内置离线 Translator API 批量翻译文本块（零外部接口、零 API Key）
 */
export async function translateTextsLocally(
  texts: string[],
  requestedTarget: SupportedLocalLang
): Promise<{
  sourceLang: string;
  targetLang: string;
  translations: string[];
}> {
  const joined = texts.join(' ').trim();
  let detectedSource = detectTextLanguageLocal(joined);

  const detectorApi = getLanguageDetectorGlobal();
  if (detectorApi?.create && joined.length >= 6) {
    try {
      const detector = await detectorApi.create();
      const results = await detector.detect(joined.slice(0, 400));
      const top = results[0]?.detectedLanguage;
      if (top) detectedSource = top;
      detector.destroy?.();
    } catch {
      // 忽略端侧探测异常，保持快速 Unicode 脚本判定结果
    }
  }

  const targetLang = resolveTargetLanguage(detectedSource, requestedTarget);
  const translatorApi = getTranslatorGlobal();
  if (!translatorApi || typeof translatorApi.create !== 'function') {
    throw new Error(
      '当前系统内核未启用端侧离线翻译组件。SnapLite 不依赖任何外部 API Key；OCR 已可完全离线使用，离线原位翻译需在支持的 Edge/Chromium WebView2 内核中启用内置端侧语言包。'
    );
  }

  const sourceNorm = detectedSource.startsWith('zh') ? 'zh' : detectedSource.split('-')[0];
  const targetNorm = targetLang.startsWith('zh') ? targetLang : targetLang.split('-')[0];

  if (sourceNorm === targetNorm || (sourceNorm === 'zh' && targetNorm === 'zh-Hans')) {
    return {
      sourceLang: detectedSource,
      targetLang,
      translations: texts,
    };
  }

  if (typeof translatorApi.availability === 'function') {
    const status = await translatorApi
      .availability({ sourceLanguage: sourceNorm, targetLanguage: targetNorm })
      .catch(() => 'unavailable');
    if (status === 'unavailable') {
      throw new Error(
        `当前设备暂未包含 ${sourceNorm} → ${targetNorm} 的本地离线翻译语言包（SnapLite 全程不联网调用第三方密钥接口）。`
      );
    }
  }

  const translator = await translatorApi.create({
    sourceLanguage: sourceNorm,
    targetLanguage: targetNorm,
  });

  try {
    const translations: string[] = [];
    for (const item of texts) {
      const trimmed = item.trim();
      if (!trimmed) {
        translations.push('');
        continue;
      }
      const out = await translator.translate(trimmed);
      translations.push(out.trim() || trimmed);
    }
    return { sourceLang: sourceNorm, targetLang: targetNorm, translations };
  } finally {
    translator.destroy?.();
  }
}
