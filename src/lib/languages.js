/**
 * Chrome 内置 AI 的输出语言支持范围（以 API 报错原文为准）。
 *
 * 现状：Summarizer 只接受 de / en / es / fr / ja，中文（zh）不在其中。
 *
 * 新版 Chrome 又强制要求 availability() / create() 显式声明 outputLanguage，
 * 缺省会报：
 *   "No output language was specified in a Summarizer API request ...
 *    Please specify a supported output language code: [de, en, es, fr, ja]"
 *
 * 两条约束叠加后，「不支持的语言」既不能传（会 abort），也不能省略（会报错）。
 * 结论：这类语言不再走内置 AI，改由上层降级到本地抽取式摘要（输出原句、保持原文语言）。
 * 把这个判断收敛到一处，offscreen 引擎层和 background 编排层共用，避免各写一份白名单。
 */

export const SUPPORTED_OUTPUT_LANGS = new Set(['de', 'en', 'es', 'fr', 'ja']);

/** 归一化语言码：去空白、转小写 */
export function normalizeLang(value) {
  return String(value || '').trim().toLowerCase();
}

/** 只取主语言子标签：zh-CN → zh、en-US → en */
export function baseLang(value) {
  return normalizeLang(value).split('-')[0];
}

/** 该输出语言是否受 Chrome 内置 AI 支持（按主语言子标签判断） */
export function isSupportedOutputLanguage(value) {
  return SUPPORTED_OUTPUT_LANGS.has(baseLang(value));
}

/** 返回可传给 API 的语言码；不受支持时返回 '' */
export function resolveOutputLanguage(value) {
  const base = baseLang(value);
  return SUPPORTED_OUTPUT_LANGS.has(base) ? base : '';
}

/** 人类可读的支持列表，用于提示文案 */
export function describeSupportedLanguages() {
  return [...SUPPORTED_OUTPUT_LANGS].join(', ');
}
