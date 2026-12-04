/**
 * AI 桥接层：Service Worker ↔ offscreen document
 *
 * 职责：
 *  1. 按需创建/复用 offscreen document（只有它有 window，能访问 Summarizer）
 *  2. 带超时地调用 AI，避免 SW 被挂死
 *  3. AI 不可用时按配置自动降级到纯 JS 启发式引擎
 */
import { heuristicSummary } from '../lib/heuristic.js';
import { isSupportedOutputLanguage, describeSupportedLanguages } from '../lib/languages.js';

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
const AI_TIMEOUT_MS = 300000;       // 5 分钟：首次调用可能触发 2GB 模型下载
const PROBE_TIMEOUT_MS = 20000;

let creatingPromise = null;

async function hasOffscreen() {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  } catch {
    return false;
  }
}

export async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (creatingPromise) {
    await creatingPromise;
    return;
  }
  creatingPromise = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: [chrome.offscreen.Reason.DOM_PARSER],
        justification:
          '在本地调用 Chrome 内置 AI（Gemini Nano）为网页生成摘要，需要 window 环境，数据不出本机。',
      });
    } catch (err) {
      // 并发点击可能重复创建，Chrome 只允许一个 offscreen document
      if (!/single offscreen document/i.test(String(err?.message || ''))) {
        throw new Error('无法创建 AI 运行环境：' + (err?.message || err));
      }
    }
  })();
  try {
    await creatingPromise;
  } finally {
    creatingPromise = null;
  }
}

function sendToOffscreen(message, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('本地 AI 响应超时')), timeoutMs);
    chrome.runtime.sendMessage(message)
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

/**
 * 输出语言是否受 Chrome 内置 AI 支持。不支持时整条 AI 链路都不该启动：
 * 既不能传该语言（会 abort），新版 Chrome 也不允许省略（会报错），
 * 只能改走本地抽取式摘要。返回 null 表示可用；否则返回面向用户的原因。
 */
function unsupportedLanguageReason(settings = {}) {
  const lang = settings.outputLanguage;
  if (lang === undefined || lang === null || String(lang).trim() === '') return null;
  if (isSupportedOutputLanguage(lang)) return null;
  return `输出语言「${lang}」不在 Chrome 内置 AI 支持范围（仅 ${describeSupportedLanguages()}），已改用本地抽取式摘要（抽取原句、保持原文语言）`;
}

/**
 * 预热：把模型冷启动（把权重载入内存/显存）从「点击之后」挪到之前。
 * 失败一律吞掉 —— 预热只是加速，真正调用还有自己的重试与降级。
 */
export async function warmupAI(settings = {}) {
  if (settings.enableAI === false) return { ok: false, skipped: true };
  // 输出语言不支持时根本不会用内置 AI，别白白加载模型（也会触发 Chrome 报错）
  const langReason = unsupportedLanguageReason(settings);
  if (langReason) return { ok: false, skipped: true, reason: langReason };
  try {
    await ensureOffscreen();
  } catch {
    return { ok: false, skipped: true };
  }
  try {
    const res = await sendToOffscreen({ type: 'L2T_AI_WARMUP', settings }, AI_TIMEOUT_MS);
    return res || { ok: false };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** 配置变了就把旧 session 丢掉，否则会一直用旧参数 */
export async function disposeAISessions() {
  try {
    if (!(await hasOffscreen())) return;
    await sendToOffscreen({ type: 'L2T_AI_DISPOSE' }, 5000);
  } catch { /* noop */ }
}

/** 供配置页调用：探测模型可用性（带上输出语言，避免 Chrome 报缺省告警） */
export async function probeAI(settings = {}) {
  // 输出语言不受支持时不必创建 offscreen / 探测模型，直接给结论
  const langReason = unsupportedLanguageReason(settings);
  if (langReason) {
    return {
      ok: true,
      supported: false,
      apiVersion: 'none',
      availability: 'language-unsupported',
      message: langReason,
    };
  }
  try {
    await ensureOffscreen();
  } catch (err) {
    return {
      ok: false,
      supported: false,
      availability: 'error',
      message: String(err?.message || err),
    };
  }
  try {
    const res = await sendToOffscreen({ type: 'L2T_AI_AVAILABILITY', settings }, PROBE_TIMEOUT_MS);
    return res || { ok: false, message: '未收到 AI 引擎响应' };
  } catch (err) {
    return { ok: false, message: String(err?.message || err) };
  }
}

/**
 * 生成摘要：优先本地 Gemini Nano，失败按配置降级。
 * @returns {Promise<{summary:string, engine:string, degraded:boolean, reason?:string}>}
 */
export async function summarizePage({ page, settings, onProgress }) {
  const useAI = settings.enableAI !== false;

  if (!useAI) {
    const h = heuristicSummary(page, settings);
    return { ...h, degraded: true, reason: '已在设置中关闭内置 AI' };
  }

  // 输出语言不被内置 AI 支持：直接走本地抽取式摘要，不创建 offscreen、不加载模型
  const langReason = unsupportedLanguageReason(settings);
  if (langReason) {
    onProgress?.({ stage: 'fallback', message: '输出语言不支持内置 AI，改用本地抽取式摘要…' });
    const h = heuristicSummary(page, settings);
    return { ...h, degraded: true, reason: langReason };
  }

  try {
    await ensureOffscreen();
    const res = await sendToOffscreen(
      { type: 'L2T_AI_SUMMARIZE', text: page.text, settings, page },
      AI_TIMEOUT_MS
    );

    if (!res) throw new Error('AI 引擎无响应（offscreen document 可能已关闭）');
    if (!res.ok) throw new Error(res.error || '本地 AI 生成失败');
    if (!res.summary || !String(res.summary).trim()) throw new Error('本地 AI 返回了空摘要');

    return {
      summary: String(res.summary),
      engine: res.engine || 'gemini-nano',
      degraded: false,
      chunks: res.chunks || 1,
    };
  } catch (err) {
    const reason = String(err?.message || err);
    if (settings.autoFallback === false) {
      throw new Error('本地 AI 不可用：' + reason);
    }
    onProgress?.({ stage: 'fallback', message: 'AI 不可用，切换到本地启发式摘要…' });
    const h = heuristicSummary(page, settings);
    return { ...h, degraded: true, reason };
  }
}
