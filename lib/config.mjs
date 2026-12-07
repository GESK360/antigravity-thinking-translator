import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteJson, getConfigPath } from './paths.mjs';

export const ENGINES = new Set(['google-free', 'youdao-free', 'mymemory-free', 'openai']);
export const VIEW_MODES = new Set(['bilingual', 'zh-only']);
export const PROXY_MODES = new Set(['auto', 'manual', 'off']);

export const DEFAULT_SYSTEM_PROMPT =
  '你是一名资深软件工程技术翻译专家。请将以下 AI Agent 的英文思考过程（Chain-of-Thought）准确、自然、简洁地翻译为简体中文。保留代码标识符、文件名、路径、命令与专有名词，保留原有的段落与 Markdown 结构，仅输出翻译结果，不要添加任何前言或解释。';

export const DEFAULT_CONFIG = {
  engine: 'google-free',
  viewMode: 'bilingual',
  autoTranslate: true,
  skipChinese: true,
  inlineHook: {
    enabled: true,
    mode: 'zh-only',
    collapsed: false,
    timeoutMs: 6000,
  },
  proxy: {
    mode: 'auto',
    url: '',
  },
  openai: {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
  },
};

function sanitizeString(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

function sanitizeBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function sanitizeNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function mergeConfig(base, raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const inlineSrc = src.inlineHook && typeof src.inlineHook === 'object' ? src.inlineHook : {};
  const proxySrc = src.proxy && typeof src.proxy === 'object' ? src.proxy : {};
  const openaiSrc = src.openai && typeof src.openai === 'object' ? src.openai : {};

  return {
    engine: ENGINES.has(src.engine) ? src.engine : base.engine,
    viewMode: VIEW_MODES.has(src.viewMode) ? src.viewMode : base.viewMode,
    autoTranslate: sanitizeBool(src.autoTranslate, base.autoTranslate),
    skipChinese: sanitizeBool(src.skipChinese, base.skipChinese),
    inlineHook: {
      enabled: sanitizeBool(inlineSrc.enabled, base.inlineHook.enabled),
      mode: VIEW_MODES.has(inlineSrc.mode) ? inlineSrc.mode : base.inlineHook.mode,
      collapsed: sanitizeBool(inlineSrc.collapsed, base.inlineHook.collapsed),
      timeoutMs: sanitizeNumber(inlineSrc.timeoutMs, base.inlineHook.timeoutMs, 1000, 11000),
    },
    proxy: {
      mode: PROXY_MODES.has(proxySrc.mode) ? proxySrc.mode : base.proxy.mode,
      url: sanitizeString(proxySrc.url, base.proxy.url).trim(),
    },
    openai: {
      baseUrl: sanitizeString(openaiSrc.baseUrl, base.openai.baseUrl).trim() || DEFAULT_CONFIG.openai.baseUrl,
      apiKey: sanitizeString(openaiSrc.apiKey, base.openai.apiKey).trim(),
      model: sanitizeString(openaiSrc.model, base.openai.model).trim() || DEFAULT_CONFIG.openai.model,
      systemPrompt: sanitizeString(openaiSrc.systemPrompt, base.openai.systemPrompt).trim() || DEFAULT_SYSTEM_PROMPT,
    },
  };
}

/**
 * Loads configuration from disk, deep-merging with defaults.
 */
export function loadConfig(dataDir) {
  const filePath = getConfigPath(dataDir);
  if (!existsSync(filePath)) {
    return mergeConfig(DEFAULT_CONFIG, {});
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    return mergeConfig(DEFAULT_CONFIG, raw);
  } catch {
    return mergeConfig(DEFAULT_CONFIG, {});
  }
}

/**
 * Merges a partial patch into the current configuration and writes atomically
 * with restricted permissions (`0o600`). Preserves stored `openai.apiKey` unless
 * a non-empty key is passed or `openai.clearApiKey === true`.
 */
export function saveConfig(patch, dataDir) {
  const current = loadConfig(dataDir);
  const src = patch && typeof patch === 'object' ? patch : {};
  const openaiPatch = src.openai && typeof src.openai === 'object' ? { ...src.openai } : null;

  if (openaiPatch) {
    if (openaiPatch.clearApiKey === true) {
      openaiPatch.apiKey = '';
    } else if (!openaiPatch.apiKey) {
      openaiPatch.apiKey = current.openai.apiKey;
    }
    delete openaiPatch.clearApiKey;
  }

  const next = mergeConfig(current, {
    ...src,
    ...(openaiPatch ? { openai: openaiPatch } : {}),
  });

  atomicWriteJson(getConfigPath(dataDir), next, { mode: 0o600 });
  return next;
}

function maskApiKey(apiKey) {
  if (!apiKey) return '';
  if (apiKey.length <= 8) return '••••••••';
  return `${apiKey.slice(0, 3)}••••${apiKey.slice(-4)}`;
}

/**
 * Returns a client-safe configuration object without exposing raw API secrets.
 */
export function toPublicConfig(cfg) {
  const full = mergeConfig(DEFAULT_CONFIG, cfg);
  return {
    ...full,
    openai: {
      baseUrl: full.openai.baseUrl,
      model: full.openai.model,
      systemPrompt: full.openai.systemPrompt,
      hasApiKey: Boolean(full.openai.apiKey),
      apiKeyMasked: maskApiKey(full.openai.apiKey),
    },
  };
}
