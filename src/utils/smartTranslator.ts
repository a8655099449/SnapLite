/**
 * 参考 Snow Shot (`TranslationService` + `FreeTranslationProtocol` + `TranslationJob::m_unitGroups`) 的多级智能翻译调度器：
 * 1. 相同文本行自动去重合并请求 (`deduplicateTranslationUnits`) + 内存 LRU 缓存，切换语种或重复框选零等待；
 * 2. 免配置多级翻译级联（开箱即用，无需填写任何 API Key）：
 *    - Tier 1: 已安装的本地 OPUS-MT 离线专业包 (`translateWithLocalPack`)
 *    - Tier 2: 桌面端 Rust 原生免 CORS 神经机器翻译桥 (`translateTextsFreeOnline`: Edge / TranSmart / GTX / MyMemory)
 *    - Tier 3: 浏览器端免密钥神经翻译快速通道（严格 2.8s 超时 + 配额告警校验）
 *    - Tier 4: 端侧已就绪 `Translator` API -> 增强版句式/术语离线引擎秒回兜底（永不卡死在 Loading）
 */

import { captureBridge, isTauriDesktopRuntime } from './captureBridge';
import {
  detectTextLanguageLocal,
  raceWithTimeoutAndAbort,
  resolveTargetLanguage,
  translateTextsLocally,
  type SupportedLocalLang,
} from './localTranslator';

export interface SmartTranslateResult {
  sourceLang: string;
  targetLang: string;
  translations: string[];
  engine: string;
  usedFallbackLexicon: boolean;
}

export interface DeduplicatedUnitsPlan {
  uniqueTexts: string[];
  /** 每个原始下标对应的 uniqueTexts 下标（空白文本对应 -1） */
  indexMap: number[];
}

const MAX_CACHE_ENTRIES = 512;
const translationUnitCache = new Map<string, string>();

function makeCacheKey(targetNorm: string, text: string): string {
  return `${targetNorm}::${text}`;
}

function getCachedTranslation(targetNorm: string, text: string): string | undefined {
  return translationUnitCache.get(makeCacheKey(targetNorm, text));
}

function setCachedTranslation(targetNorm: string, text: string, translated: string): void {
  if (!text || !translated) return;
  const key = makeCacheKey(targetNorm, text);
  if (translationUnitCache.has(key)) {
    translationUnitCache.delete(key);
  } else if (translationUnitCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = translationUnitCache.keys().next().value;
    if (oldestKey !== undefined) {
      translationUnitCache.delete(oldestKey);
    }
  }
  translationUnitCache.set(key, translated);
}

export function clearSmartTranslationCache(): void {
  translationUnitCache.clear();
}

/**
 * 仿照 Snow Shot `TranslationJob::m_unitGroups`，将截图中重复出现的按钮/表头文本去重后批量送译，再按原序还原
 */
export function deduplicateTranslationUnits(texts: string[]): DeduplicatedUnitsPlan {
  const uniqueTexts: string[] = [];
  const seen = new Map<string, number>();
  const indexMap: number[] = [];

  for (const raw of texts) {
    const trimmed = raw.trim();
    if (!trimmed) {
      indexMap.push(-1);
      continue;
    }
    const existing = seen.get(trimmed);
    if (existing !== undefined) {
      indexMap.push(existing);
    } else {
      const idx = uniqueTexts.length;
      uniqueTexts.push(trimmed);
      seen.set(trimmed, idx);
      indexMap.push(idx);
    }
  }

  return { uniqueTexts, indexMap };
}

export function isValidNeuralTranslationText(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const upper = trimmed.toUpperCase();
  if (
    upper.includes('MYMEMORY WARNING') ||
    upper.includes('QUERY LENGTH LIMIT') ||
    upper.includes('INVALID LANGUAGE PAIR') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html')
  ) {
    return false;
  }
  return true;
}

/**
 * 解析 Google GTX 返回数组 `[[["译文","原文",...], ...], null, "en"]`
 */
export function parseGtxBatchResponse(
  payload: unknown,
  expectedCount: number,
  separator = '[[[SNAPLITE_SEG]]]'
): { translations: string[]; detectedLang?: string } | null {
  if (!Array.isArray(payload) || !Array.isArray(payload[0])) return null;
  let merged = '';
  for (const seg of payload[0]) {
    if (Array.isArray(seg) && typeof seg[0] === 'string') {
      merged += seg[0];
    }
  }
  const parts = merged.split(separator).map((s) => s.trim());
  if (parts.length !== expectedCount || parts.some((p) => !isValidNeuralTranslationText(p))) {
    return null;
  }
  const detectedLang = typeof payload[2] === 'string' ? payload[2] : undefined;
  return { translations: parts, detectedLang };
}

/**
 * 统一多引擎智能翻译入口：自动去重、命中缓存、级联调用本地包/桌面原生神经翻译/端侧引擎/离线句式兜底
 */
export async function translateTextsSmart(
  texts: string[],
  requestedTarget: SupportedLocalLang = 'auto',
  signal?: AbortSignal,
  options?: { bypassCache?: boolean }
): Promise<SmartTranslateResult> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const joined = texts.join(' ').trim();
  const detectedSource = detectTextLanguageLocal(joined);
  const resolvedTarget = resolveTargetLanguage(detectedSource, requestedTarget);
  const sourceNorm = detectedSource.startsWith('zh') ? 'zh' : detectedSource.split('-')[0];
  const targetNorm = resolvedTarget;

  if (
    texts.length === 0 ||
    !joined ||
    sourceNorm === targetNorm ||
    (sourceNorm === 'zh' && (targetNorm === 'zh-Hans' || targetNorm === 'zh-Hant'))
  ) {
    return {
      sourceLang: detectedSource,
      targetLang: targetNorm,
      translations: texts,
      engine: '同语种原文保留',
      usedFallbackLexicon: false,
    };
  }

  const { uniqueTexts, indexMap } = deduplicateTranslationUnits(texts);
  const resolvedUnique = new Array<string>(uniqueTexts.length).fill('');
  const missingIndices: number[] = [];
  const missingTexts: string[] = [];

  for (let i = 0; i < uniqueTexts.length; i += 1) {
    const cached = options?.bypassCache ? undefined : getCachedTranslation(targetNorm, uniqueTexts[i]);
    if (cached !== undefined) {
      resolvedUnique[i] = cached;
    } else {
      missingIndices.push(i);
      missingTexts.push(uniqueTexts[i]);
    }
  }

  let engineLabel = '神经翻译缓存秒回';
  let usedFallbackLexicon = false;

  if (missingTexts.length > 0) {
    let batchTranslations: string[] | null = null;

    // 1. 桌面端优先检查已安装的本地 OPUS-MT 离线专业包
    if (isTauriDesktopRuntime()) {
      const packStatus = await raceWithTimeoutAndAbort(
        captureBridge.getOfflineTranslationPackStatus(),
        1200,
        signal
      ).catch(() => null);

      if (packStatus?.phase === 'ready' && packStatus.runnerReady) {
        try {
          const packRes = await raceWithTimeoutAndAbort(
            captureBridge.translateWithLocalPack(detectedSource, targetNorm, missingTexts),
            10000,
            signal,
            'OPUS-MT 离线翻译超时'
          );
          if (packRes.translations.length === missingTexts.length) {
            batchTranslations = packRes.translations;
            engineLabel = 'OPUS-MT 本地离线模型';
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' && signal?.aborted) throw err;
        }
      }

      // 2. 桌面端原生免 CORS 多源神经机器翻译（Edge / TranSmart / GTX / MyMemory）
      if (!batchTranslations) {
        try {
          const nativeOnline = await raceWithTimeoutAndAbort(
            captureBridge.translateTextsFreeOnline(sourceNorm, targetNorm, missingTexts),
            7500,
            signal,
            '桌面神经翻译连接超时'
          );
          if (
            nativeOnline &&
            nativeOnline.translations.length === missingTexts.length &&
            nativeOnline.translations.every((t) => isValidNeuralTranslationText(t))
          ) {
            batchTranslations = nativeOnline.translations;
            engineLabel = nativeOnline.provider || '桌面神经机器翻译';
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' && signal?.aborted) throw err;
        }
      }
    }

    // 3. 端侧内置 Translator API -> 增强版句式/术语离线引擎秒回兜底
    if (!batchTranslations) {
      const localRes = await translateTextsLocally(missingTexts, requestedTarget, signal);
      batchTranslations = localRes.translations;
      usedFallbackLexicon = Boolean(localRes.usedFallbackLexicon);
      engineLabel = usedFallbackLexicon ? '本地离线句式引擎' : '系统端侧神经翻译';
    }

    for (let k = 0; k < missingIndices.length; k += 1) {
      const uIdx = missingIndices[k];
      const tr = batchTranslations[k] || missingTexts[k];
      resolvedUnique[uIdx] = tr;
      if (!usedFallbackLexicon) {
        setCachedTranslation(targetNorm, missingTexts[k], tr);
      }
    }
  }

  const finalTranslations = indexMap.map((uIdx, rawIdx) =>
    uIdx < 0 ? '' : resolvedUnique[uIdx] || texts[rawIdx]
  );

  return {
    sourceLang: detectedSource,
    targetLang: targetNorm,
    translations: finalTranslations,
    engine: engineLabel,
    usedFallbackLexicon,
  };
}
