/**
 * 100% 本地离线翻译与原位色值采样工具（零外部 API、零 API Key、零联网中转）
 * - 优先使用系统/浏览器内核已就绪的端侧 Translator API（严格探测 availability === 'available' | 'readily'，绝不触发无响应后台下载）
 * - 全链路内置超时与 AbortSignal 竞态保护，彻底根治翻译无限 Loading 卡死问题
 * - 当端侧神经网络包未安装时，自动回退至毫秒级内置离线双语技术/界面词典引擎，确保断网即点即译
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
  availability?: () => Promise<string>;
  create?: () => Promise<{
    detect: (text: string) => Promise<Array<{ detectedLanguage?: string; confidence?: number }>>;
    destroy?: () => void;
  }>;
}

/**
 * 统一超时 + AbortSignal 竞态包装器：防止任何原生/WebView2 Promise 永久挂起导致 UI 无限转圈
 */
export function raceWithTimeoutAndAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
  timeoutMessage = '本地处理超时，已自动中止'
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(timeoutMessage));
    }, Math.max(50, timeoutMs));

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const cleanup = () => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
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
 * 参考 Snow Shot ScreenshotOcrLuminance 采样策略：
 * 在文本外框四周边框带采样真实背景像素，按亮度中位数聚类剔除误触的字形笔画像素，计算精准覆盖底色与 WCAG 高对比前景色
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

  const samples: Array<{ r: number; g: number; b: number; luma: number }> = [];

  const pushSample = (px: number, py: number) => {
    const cx = Math.max(0, Math.min(canvas.width - 1, Math.round(px)));
    const cy = Math.max(0, Math.min(canvas.height - 1, Math.round(py)));
    const rgb = samplePixelFromSnapshot(snap, cx, cy);
    if (!rgb) return;
    const luma = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
    samples.push({ r: rgb.r, g: rgb.g, b: rgb.b, luma });
  };

  const stepX = Math.max(1, Math.floor((x1 - x0) / 10));
  for (let x = x0; x <= x1; x += stepX) {
    pushSample(x, Math.max(0, y0 - 3));
    pushSample(x, Math.max(0, y0 - 1));
    pushSample(x, Math.min(canvas.height - 1, y1 + 1));
    pushSample(x, Math.min(canvas.height - 1, y1 + 3));
  }
  const stepY = Math.max(1, Math.floor((y1 - y0) / 4));
  for (let y = y0; y <= y1; y += stepY) {
    pushSample(Math.max(0, x0 - 3), y);
    pushSample(Math.min(canvas.width - 1, x1 + 3), y);
  }

  if (samples.length === 0) {
    return { bgHex: '#0F172A', fgHex: '#F8FAFC' };
  }

  // 按亮度排序，截取中间 60% 像素求均值以滤除相邻字形笔画与高亮边框噪点
  samples.sort((a, b) => a.luma - b.luma);
  const trimStart = Math.floor(samples.length * 0.2);
  const trimEnd = Math.max(trimStart + 1, Math.ceil(samples.length * 0.8));
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  const count = trimEnd - trimStart;
  for (let i = trimStart; i < trimEnd; i += 1) {
    sumR += samples[i].r;
    sumG += samples[i].g;
    sumB += samples[i].b;
  }

  const mr = Math.round(sumR / count);
  const mg = Math.round(sumG / count);
  const mb = Math.round(sumB / count);
  const bgHex = rgbToHex(mr, mg, mb);
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * toLinear(mr) + 0.7152 * toLinear(mg) + 0.0722 * toLinear(mb);
  const fgHex = lum > 0.45 ? '#0F172A' : '#F8FAFC';
  return { bgHex, fgHex };
}

// ============================================================================
// 内置毫秒级离线双语句式模板与术语翻译兜底引擎（完全断网时可用，严禁把介词 in/to/on 误译为乱码）
// ============================================================================

const EN_TO_ZH_SENTENCE_TEMPLATES: Array<[RegExp, string]> = [
  [
    /^([-*•]\s*)?(\d+)\s+commits?\s+to\s+([A-Za-z0-9_./-]+)\s+since\s+this\s+release\b/i,
    '$1自此版本发布以来向 $3 分支提交了 $2 次更改',
  ],
  [
    /^([-*•]\s*)?(\d+)\s+commits?\s+to\s+([A-Za-z0-9_./-]+)\s+since\s+([A-Za-z0-9_./-]+)\b/i,
    '$1自 $4 以来向 $3 分支提交了 $2 次更改',
  ],
  [
    /^Merged\s+pull\s+request\s+#?(\d+)\s+(?:from|into)\s+([A-Za-z0-9_./-]+)/i,
    '已合并来自 $2 的拉取请求 #$1',
  ],
  [
    /^Pull\s+request\s+#?(\d+)\s+merged\s+into\s+([A-Za-z0-9_./-]+)/i,
    '拉取请求 #$1 已合并至 $2',
  ],
  [
    /\bFinished\s+release\s+\[optimized\s*\+\s*lto\]\s+target\(s\)\s+in\s+([\d.]+s)/gi,
    '已完成发行版构建 [优化 + LTO]，耗时 $1',
  ],
  [
    /\bFinished\s+release\s+\[optimized\s*\+\s*lto\]\s+in\s+([\d.]+s)/gi,
    '已完成发行版构建 [优化 + LTO]，耗时 $1',
  ],
  [
    /\bCompiling\s+([A-Za-z0-9_-]+)\s+v([\d.]+(?:\S*)?)/gi,
    '正在编译 $1 v$2',
  ],
];

const EN_TO_ZH_PHRASES: Array<[RegExp, string]> = [
  [/\bWarm Overlay Latency\b/gi, '预热覆盖层延迟'],
  [/\bFrame Latency & Memory Telemetry\b/gi, '帧延迟与内存遥测监控'],
  [/\bDesign System\b/gi, '设计系统'],
  [/\bColor Swatches & Grid\b/gi, '色板与栅格规范'],
  [/\bNative Win32 Layered Pin\b/gi, '原生 Win32 分层贴图窗'],
  [/\bZero Multi-WebView Overhead\b/gi, '零多实例 WebView 内存开销'],
  [/\bWebView2 Shared Runtime\b/gi, 'WebView2 共享运行时'],
  [/\bShared Runtime\b/gi, '共享运行时'],
  [/\bBinary Size\b/gi, '二进制体积'],
  [/\bPin RAM\b/gi, '贴图内存'],
  [/\bstreaming encoder\b/gi, '流式编码器'],
  [/\bFinished release \[optimized \+ lto\] in\b/gi, '已完成发行版构建 [优化 + LTO]，耗时'],
  [/\bVisual Studio Code\b/gi, 'Visual Studio Code 编辑器'],
  [/\bScreen Capture\b/gi, '屏幕截图'],
  [/\bScrolling Capture\b/gi, '滚动长截图'],
  [/\bScroll Capture\b/gi, '滚动长截图'],
  [/\bRegion Recording\b/gi, '区域录屏'],
  [/\bIn-Place Translation\b/gi, '原位翻译'],
  [/\bText Recognition\b/gi, '文字识别'],
  [/\bSave As\b/gi, '另存为'],
  [/\bCopy to Clipboard\b/gi, '复制到剪贴板'],
  [/\bPermission Denied\b/gi, '权限被拒绝'],
  [/\bFile Not Found\b/gi, '未找到文件'],
  [/\bConnection Timeout\b/gi, '连接超时'],
  [/\bNetwork Error\b/gi, '网络错误'],
  [/\bPull requests?\b/gi, '拉取请求'],
  [/\bRelease notes?\b/gi, '发行说明'],
  [/\bLatest release\b/gi, '最新版本'],
  [/\bSource code\b/gi, '源代码'],
  [/\bsince this release\b/gi, '自此版本发布以来'],
  [/\bcommits? to\b/gi, '次提交至'],
  [/\bopen source\b/gi, '开源'],
  [/\bkeyboard shortcuts?\b/gi, '键盘快捷键'],
  [/\bcommand palette\b/gi, '命令面板'],
  [/\bdark mode\b/gi, '深色模式'],
  [/\blight mode\b/gi, '浅色模式'],
  [/\bsearch results?\b/gi, '搜索结果'],
  [/\bno results found\b/gi, '未找到匹配结果'],
  [/\ball rights reserved\b/gi, '保留所有权利'],
  [/\bsign in\b/gi, '登录'],
  [/\bsign out\b/gi, '退出登录'],
  [/\bsign up\b/gi, '注册'],
  [/\blearn more\b/gi, '了解更多'],
  [/\bget started\b/gi, '快速开始'],
  [/\bread more\b/gi, '阅读更多'],
  [/\bview all\b/gi, '查看全部'],
  [/\bcheck for updates\b/gi, '检查更新'],
  [/\bup to date\b/gi, '已是最新'],
];

const EN_TO_ZH_WORDS: Record<string, string> = {
  compiling: '正在编译',
  linking: '正在链接',
  finished: '已完成',
  release: '版本',
  releases: '版本发布',
  debug: '调试',
  optimized: '已优化',
  commit: '提交',
  commits: '提交',
  branch: '分支',
  branches: '分支',
  tag: '标签',
  tags: '标签',
  issue: '问题',
  issues: '问题',
  merged: '已合并',
  merge: '合并',
  repository: '仓库',
  repositories: '仓库',
  changelog: '更新日志',
  assets: '资源包',
  author: '作者',
  contributors: '贡献者',
  license: '许可证',
  documentation: '文档',
  docs: '文档',
  overview: '概览',
  features: '功能特性',
  feature: '特性',
  performance: '性能',
  security: '安全',
  privacy: '隐私',
  general: '常规',
  advanced: '高级',
  appearance: '外观',
  account: '账户',
  profile: '个人资料',
  frame: '帧',
  latency: '延迟',
  memory: '内存',
  telemetry: '遥测',
  binary: '二进制',
  size: '大小',
  design: '设计',
  system: '系统',
  color: '颜色',
  swatches: '色板',
  grid: '网格',
  native: '原生',
  layered: '分层',
  pin: '贴图',
  zero: '零',
  overhead: '开销',
  warm: '预热',
  overlay: '覆盖层',
  window: '窗口',
  windows: '窗口',
  capture: '捕获',
  screenshot: '截图',
  screenshots: '截图',
  record: '录制',
  recording: '录制中',
  video: '视频',
  audio: '音频',
  microphone: '麦克风',
  silent: '静默',
  settings: '设置',
  preferences: '偏好设置',
  history: '历史记录',
  shortcut: '快捷键',
  shortcuts: '快捷键',
  save: '保存',
  saved: '已保存',
  copy: '复制',
  copied: '已复制',
  paste: '粘贴',
  edit: '编辑',
  select: '选择',
  selected: '已选中',
  export: '导出',
  import: '导入',
  share: '分享',
  preview: '预览',
  search: '搜索',
  filter: '筛选',
  sort: '排序',
  refresh: '刷新',
  retry: '重试',
  cancel: '取消',
  close: '关闭',
  open: '打开',
  delete: '删除',
  remove: '移除',
  clear: '清除',
  reset: '重置',
  apply: '应用',
  confirm: '确认',
  continue: '继续',
  back: '返回',
  next: '下一步',
  previous: '上一步',
  update: '更新',
  updated: '已更新',
  download: '下载',
  downloading: '下载中',
  upload: '上传',
  install: '安装',
  installed: '已安装',
  ready: '就绪',
  loading: '加载中',
  processing: '处理中',
  error: '错误',
  errors: '错误',
  warning: '警告',
  warnings: '警告',
  success: '成功',
  failed: '失败',
  enabled: '已启用',
  disabled: '已禁用',
  automatic: '自动',
  auto: '自动',
  manual: '手动',
  scroll: '滚动',
  scrolling: '滚动',
  translate: '翻译',
  translation: '译文',
  recognize: '识别',
  recognition: '识别',
  language: '语言',
  languages: '语言',
  offline: '离线',
  online: '在线',
  local: '本地',
  model: '模型',
  models: '模型',
  engine: '引擎',
  fast: '快速',
  lightweight: '轻量',
  width: '宽度',
  height: '高度',
  scale: '缩放',
  opacity: '透明度',
  quality: '质量',
  format: '格式',
  folder: '文件夹',
  directory: '目录',
  path: '路径',
  file: '文件',
  files: '文件',
  name: '名称',
  title: '标题',
  description: '描述',
  details: '详情',
  time: '时间',
  date: '日期',
  status: '状态',
  version: '版本',
  build: '构建',
  target: '目标',
  shared: '共享',
  runtime: '运行时',
  total: '总计',
  average: '平均',
  current: '当前',
  default: '默认',
  custom: '自定义',
  optional: '可选',
  required: '必填',
  and: '与',
};

const ZH_TO_EN_PHRASES: Array<[string, string]> = [
  ['自此版本发布以来', 'since this release'],
  ['预热覆盖层延迟', 'Warm Overlay Latency'],
  ['帧延迟与内存遥测监控', 'Frame Latency & Memory Telemetry'],
  ['滚动长截图', 'Scrolling Capture'],
  ['原位翻译', 'In-Place Translation'],
  ['双语对照', 'Bilingual View'],
  ['文字识别', 'Text Recognition'],
  ['离线识别', 'Offline OCR'],
  ['屏幕贴图', 'Screen Pin'],
  ['选框录制', 'Region Recording'],
  ['偏好设置', 'Preferences'],
  ['历史记录', 'History'],
  ['快捷键', 'Shortcuts'],
  ['开机自启动', 'Launch at Login'],
  ['复制到剪贴板', 'Copy to Clipboard'],
  ['另存为', 'Save As'],
  ['拉取请求', 'Pull Request'],
  ['更新日志', 'Changelog'],
  ['已完成', 'Completed'],
  ['正在下载', 'Downloading'],
  ['截图', 'Screenshot'],
  ['录制', 'Record'],
  ['贴图', 'Pin'],
  ['保存', 'Save'],
  ['取消', 'Cancel'],
  ['完成', 'Done'],
  ['名称', 'Name'],
  ['耗时', 'Elapsed'],
  ['状态', 'Status'],
  ['设置', 'Settings'],
  ['离线', 'Offline'],
  ['本地', 'Local'],
  ['翻译', 'Translate'],
  ['识别', 'Recognize'],
  ['轻量', 'Lightweight'],
  ['工具', 'Tool'],
];

const EN_TO_JA_WORDS: Record<string, string> = {
  compiling: 'コンパイル中',
  linking: 'リンク中',
  finished: '完了',
  release: 'リリース',
  commit: 'コミット',
  commits: 'コミット',
  branch: 'ブランチ',
  latency: 'レイテンシ',
  memory: 'メモリ',
  design: 'デザイン',
  system: 'システム',
  color: 'カラー',
  capture: 'キャプチャ',
  screenshot: 'スクリーンショット',
  recording: '録画',
  settings: '設定',
  save: '保存',
  copy: 'コピー',
  cancel: 'キャンセル',
  offline: 'オフライン',
  translate: '翻訳',
};

const EN_TO_KO_WORDS: Record<string, string> = {
  compiling: '컴파일 중',
  linking: '링크 중',
  finished: '완료',
  release: '릴리스',
  commit: '커밋',
  commits: '커밋',
  branch: '브랜치',
  latency: '지연 시간',
  memory: '메모리',
  design: '디자인',
  system: '시스템',
  color: '색상',
  capture: '캡처',
  screenshot: '스크린샷',
  recording: '녹화',
  settings: '설정',
  save: '저장',
  copy: '복사',
  cancel: '취소',
  offline: '오프라인',
  translate: '번역',
};

function maskTechnicalTokens(input: string): {
  masked: string;
  restore: (text: string) => string;
} {
  const saved: string[] = [];
  const stash = (token: string): string => {
    const id = saved.length;
    saved.push(token);
    return `\uE000${id}\uE001`;
  };

  let masked = input
    // 保护多行块中的 `$ ...` 终端命令行
    .replace(/^\$\s+[^\n]+/gm, (m) => stash(m))
    // 保护 CLI 参数如 `--release`、`--target`、`-O3`
    .replace(/(^|[\s([,])(--?[A-Za-z][A-Za-z0-9_-]*)/g, (_m, pre: string, flag: string) => `${pre}${stash(flag)}`)
    // 保护版本号如 `v0.2.3`
    .replace(/\bv\d+\.\d+(?:\.\d+)*(?:-[A-Za-z0-9.]+)?\b/g, (m) => stash(m))
    // 保护连字符技术标识与平台三元组如 `x86_64-pc-windows-msvc`、`src-tauri`
    .replace(/\b[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)+\b/g, (m) => stash(m))
    // 保护 Rust/C++ 作用域标识符如 `std::io::Result`
    .replace(/\b[A-Za-z0-9_]+(?:::[A-Za-z0-9_]+)+\b/g, (m) => stash(m));

  return {
    masked,
    restore: (text: string) =>
      text.replace(/\uE000(\d+)\uE001/g, (_m, idxStr: string) => saved[Number(idxStr)] ?? ''),
  };
}

/**
 * 纯本地零延迟内置离线句式与短语翻译（在系统断网且未安装端侧神经网络包时提供稳定兜底，永不卡死）
 */
export function translateTextsWithBuiltinLexicon(
  texts: string[],
  sourceLang: string,
  targetLang: string
): string[] {
  const srcIsZh = sourceLang.startsWith('zh');
  const dstIsZh = targetLang.startsWith('zh');
  const dstIsJa = targetLang.startsWith('ja');
  const dstIsKo = targetLang.startsWith('ko');

  return texts.map((raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return '';

    // 纯色值 / 纯数字 / URL / 单行终端命令原样保留
    if (/^(?:#[0-9a-fA-F]{3,8}|[\d.,\s%+-]+|https?:\/\/\S+|\$\s+[^\n]+)$/i.test(trimmed)) {
      return trimmed;
    }

    if (!srcIsZh && dstIsZh) {
      let out = trimmed;
      for (const [pattern, replacement] of EN_TO_ZH_SENTENCE_TEMPLATES) {
        if (pattern.test(out)) {
          out = out.replace(pattern, replacement);
          return out.replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1');
        }
      }
      for (const [pattern, replacement] of EN_TO_ZH_PHRASES) {
        out = out.replace(pattern, replacement);
      }
      const { masked, restore } = maskTechnicalTokens(out);
      out = masked.replace(/\b([A-Za-z]{2,})\b/g, (word) => {
        const mapped = EN_TO_ZH_WORDS[word.toLowerCase()];
        return mapped ?? word;
      });
      // 清理相连中文词之间的多余空格并还原技术标识符
      out = restore(out.replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1'));
      return out;
    }

    if (srcIsZh && targetLang === 'en') {
      let out = trimmed;
      for (const [zh, en] of ZH_TO_EN_PHRASES) {
        if (out.includes(zh)) {
          out = out.split(zh).join(` ${en} `);
        }
      }
      return out.replace(/\s{2,}/g, ' ').trim();
    }

    if (!srcIsZh && dstIsJa) {
      const { masked, restore } = maskTechnicalTokens(trimmed);
      return restore(
        masked.replace(/\b([A-Za-z]{2,})\b/g, (word) => {
          const mapped = EN_TO_JA_WORDS[word.toLowerCase()];
          return mapped ?? word;
        })
      );
    }

    if (!srcIsZh && dstIsKo) {
      const { masked, restore } = maskTechnicalTokens(trimmed);
      return restore(
        masked.replace(/\b([A-Za-z]{2,})\b/g, (word) => {
          const mapped = EN_TO_KO_WORDS[word.toLowerCase()];
          return mapped ?? word;
        })
      );
    }

    if (srcIsZh && dstIsJa) {
      let enBridge = trimmed;
      for (const [zh, en] of ZH_TO_EN_PHRASES) {
        if (enBridge.includes(zh)) {
          enBridge = enBridge.split(zh).join(` ${en} `);
        }
      }
      return enBridge
        .replace(/\b([A-Za-z]{2,})\b/g, (w) => EN_TO_JA_WORDS[w.toLowerCase()] ?? w)
        .replace(/\s{2,}/g, ' ')
        .trim();
    }

    return trimmed;
  });
}

function isTranslatorReadyStatus(status: string): boolean {
  const norm = status.trim().toLowerCase();
  // 严禁在 'downloadable' / 'after-download' / 'downloading' 状态下直接调用 create()，
  // 因为在 WebView2 或国内离线网络下 create() 会静默等待不存在的组件更新器而永久挂起！
  return norm === 'available' || norm === 'readily';
}

/**
 * 使用设备内置离线 Translator API 批量翻译文本块；若内核未就绪则毫秒级自动切换内置离线词典兜底（零外部接口、零卡死）
 */
export async function translateTextsLocally(
  texts: string[],
  requestedTarget: SupportedLocalLang,
  signal?: AbortSignal
): Promise<{
  sourceLang: string;
  targetLang: string;
  translations: string[];
  usedFallbackLexicon?: boolean;
}> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const joined = texts.join(' ').trim();
  let detectedSource = detectTextLanguageLocal(joined);

  // 仅当端侧 LanguageDetector 已就绪时限时 1.2s 调用，绝不阻塞
  const detectorApi = getLanguageDetectorGlobal();
  if (detectorApi?.create && joined.length >= 6) {
    try {
      let canUseDetector = true;
      if (typeof detectorApi.availability === 'function') {
        const detStatus = await raceWithTimeoutAndAbort(
          detectorApi.availability(),
          800,
          signal
        ).catch(() => 'unavailable');
        canUseDetector = isTranslatorReadyStatus(detStatus);
      }
      if (canUseDetector) {
        const detector = await raceWithTimeoutAndAbort(detectorApi.create(), 1200, signal);
        try {
          const results = await raceWithTimeoutAndAbort(
            detector.detect(joined.slice(0, 400)),
            1200,
            signal
          );
          const top = results[0]?.detectedLanguage;
          if (top) detectedSource = top;
        } finally {
          detector.destroy?.();
        }
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      // 探测超时或未就绪时保持微秒级本地 Unicode 判定结果
    }
  }

  const targetLang = resolveTargetLanguage(detectedSource, requestedTarget);
  const sourceNorm = detectedSource.startsWith('zh') ? 'zh' : detectedSource.split('-')[0];
  const targetNorm = targetLang.startsWith('zh') ? targetLang : targetLang.split('-')[0];

  if (
    sourceNorm === targetNorm ||
    (sourceNorm === 'zh' && (targetNorm === 'zh-Hans' || targetNorm === 'zh-Hant'))
  ) {
    return {
      sourceLang: detectedSource,
      targetLang,
      translations: texts,
      usedFallbackLexicon: false,
    };
  }

  const translatorApi = getTranslatorGlobal();
  if (translatorApi && typeof translatorApi.create === 'function') {
    try {
      let ready = false;
      if (typeof translatorApi.availability === 'function') {
        const status = await raceWithTimeoutAndAbort(
          translatorApi.availability({ sourceLanguage: sourceNorm, targetLanguage: targetNorm }),
          1500,
          signal
        ).catch(() => 'unavailable');
        ready = isTranslatorReadyStatus(status);
      }

      if (ready) {
        const translator = await raceWithTimeoutAndAbort(
          translatorApi.create({
            sourceLanguage: sourceNorm,
            targetLanguage: targetNorm,
          }),
          2500,
          signal,
          '端侧翻译组件初始化超时'
        );

        try {
          const translations: string[] = [];
          for (const item of texts) {
            const trimmed = item.trim();
            if (!trimmed) {
              translations.push('');
              continue;
            }
            const out = await raceWithTimeoutAndAbort(
              translator.translate(trimmed),
              4500,
              signal,
              '端侧单段翻译超时'
            );
            translations.push(out.trim() || trimmed);
          }
          return {
            sourceLang: sourceNorm,
            targetLang: targetNorm,
            translations,
            usedFallbackLexicon: false,
          };
        } finally {
          translator.destroy?.();
        }
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      // 端侧神经网络未就绪或超时，无缝降级至内置离线词典
    }
  }

  // 毫秒级内置离线词典与技术短语兜底：杜绝一直 Loading 或空白报错
  const fallbackTranslations = translateTextsWithBuiltinLexicon(texts, sourceNorm, targetNorm);
  return {
    sourceLang: sourceNorm,
    targetLang: targetNorm,
    translations: fallbackTranslations,
    usedFallbackLexicon: true,
  };
}
