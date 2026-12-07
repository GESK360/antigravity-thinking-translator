import { makeCacheKey } from './cache.mjs';
import { DEFAULT_SYSTEM_PROMPT } from './config.mjs';
import { httpRequest, resolveProxyUrl } from './proxy.mjs';

const CJK_RE = /[\u4e00-\u9fff]/g;
const LATIN_RE = /[A-Za-z]/g;
const GOOGLE_AT_ENDPOINT =
  'https://translate.googleapis.com/translate_a/single?client=at&sl=auto&tl=zh-CN&dt=t';
const GOOGLE_AT_UA = 'GoogleTranslate/6.29.59279 (iPhone; iOS 15.4; en; iPhone14,2)';
const GOOGLE_GTX_ENDPOINT =
  'https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&ie=UTF-8&oe=UTF-8';
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const YOUDAO_MOBILE_ENDPOINT = 'https://m.youdao.com/translate';
const MOBILE_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

/**
 * Decodes common named and numeric HTML entities returned by HTML translation pages.
 */
export function decodeHtmlEntities(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number(dec);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    });
}

function stripHtmlTags(str) {
  return String(str ?? '').replace(/<[^>]*>/g, '');
}

/**
 * Returns true if the text is already predominantly Simplified/Traditional Chinese.
 */
export function isMostlyChinese(text) {
  if (!text || typeof text !== 'string') return false;
  const cjk = (text.match(CJK_RE) || []).length;
  const latin = (text.match(LATIN_RE) || []).length;
  return cjk >= 8 && cjk / Math.max(1, cjk + latin) >= 0.4;
}

/**
 * Splits long text into chunks bounded by `maxChars`, preserving paragraphs,
 * line breaks, and sentence boundaries wherever possible.
 */
export function chunkText(text, maxChars = 2400) {
  const normalized = String(text ?? '');
  if (normalized.length <= maxChars) return [normalized];

  const chunks = [];
  const paragraphs = normalized.split(/(\n\n+)/);
  let current = '';

  const pushCurrent = () => {
    if (current) {
      chunks.push(current);
      current = '';
    }
  };

  for (const part of paragraphs) {
    if (!part) continue;
    if (current.length + part.length <= maxChars) {
      current += part;
      continue;
    }
    pushCurrent();
    if (part.length <= maxChars) {
      current = part;
      continue;
    }

    // Split oversized paragraph by single lines, then sentences, then hard slice
    const lines = part.split(/(\n)/);
    for (const line of lines) {
      if (!line) continue;
      if (current.length + line.length <= maxChars) {
        current += line;
        continue;
      }
      pushCurrent();
      if (line.length <= maxChars) {
        current = line;
        continue;
      }

      const sentences = line.split(/(?<=[.!?。！？])\s+/);
      for (const sent of sentences) {
        if (!sent) continue;
        const piece = current ? ` ${sent}` : sent;
        if (current.length + piece.length <= maxChars) {
          current += piece;
          continue;
        }
        pushCurrent();
        if (sent.length <= maxChars) {
          current = sent;
        } else {
          for (let i = 0; i < sent.length; i += maxChars) {
            chunks.push(sent.slice(i, i + maxChars));
          }
        }
      }
    }
  }
  pushCurrent();
  return chunks.length > 0 ? chunks : [normalized];
}

async function requestGoogleChunk(chunk, url, userAgent, { proxyConfig, timeoutMs, requestFn }) {
  const res = await requestFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'User-Agent': userAgent,
      Accept: 'application/json, text/plain, */*',
    },
    body: `q=${encodeURIComponent(chunk)}`,
    timeoutMs,
    proxyConfig,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Google Free HTTP ${res.status}`);
  }
  const data = JSON.parse(res.body);
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Google Free returned unexpected payload');
  }
  return data[0].map((seg) => (Array.isArray(seg) && seg[0] ? seg[0] : '')).join('');
}

/**
 * Translates English text to Simplified Chinese via Google Translate's keyless
 * endpoint (`client=at` primary to avoid `client=gtx` 429 rate limits on shared
 * proxy IPs, with automatic fallback to `translate.google.com` `client=gtx`).
 */
export async function translateWithGoogleFree(
  text,
  { proxyConfig, timeoutMs = 8000, requestFn = httpRequest, endpoint } = {}
) {
  const primaryUrl = endpoint || GOOGLE_AT_ENDPOINT;
  const chunks = chunkText(text, 2500);
  const out = [];

  for (const chunk of chunks) {
    if (!chunk.trim()) {
      out.push(chunk);
      continue;
    }
    try {
      out.push(
        await requestGoogleChunk(chunk, primaryUrl, GOOGLE_AT_UA, {
          proxyConfig,
          timeoutMs,
          requestFn,
        })
      );
    } catch (primaryErr) {
      if (endpoint) {
        throw primaryErr;
      }
      out.push(
        await requestGoogleChunk(chunk, GOOGLE_GTX_ENDPOINT, CHROME_UA, {
          proxyConfig,
          timeoutMs,
          requestFn,
        })
      );
    }
  }

  return out.join('');
}

function parseYoudaoMobileHtml(html) {
  const ulMatch = /<ul\s+id=["']translateResult["'][^>]*>([\s\S]*?)<\/ul>/i.exec(String(html ?? ''));
  if (!ulMatch) return '';
  const lines = [];
  const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let match;
  while ((match = liRe.exec(ulMatch[1])) !== null) {
    const cleaned = decodeHtmlEntities(stripHtmlTags(match[1])).trim();
    if (cleaned) lines.push(cleaned);
  }
  return lines.join('\n');
}

/**
 * Translates text to Simplified Chinese via Youdao's mobile endpoint
 * (`m.youdao.com/translate`, POST primary with GET fallback), avoiding the
 * `dict.youdao.com/webtranslate` channel that feeds fake corpus on some proxy IPs.
 */
export async function translateWithYoudaoFree(
  text,
  { proxyConfig, timeoutMs = 8000, requestFn = httpRequest, endpoint = YOUDAO_MOBILE_ENDPOINT } = {}
) {
  const chunks = chunkText(text, 800);
  const out = [];

  for (const chunk of chunks) {
    if (!chunk.trim()) {
      out.push(chunk);
      continue;
    }

    let translated = '';
    let lastErr = null;

    try {
      const postRes = await requestFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': MOBILE_SAFARI_UA,
          Referer: `${endpoint}`,
        },
        body: `inputtext=${encodeURIComponent(chunk)}&type=AUTO`,
        timeoutMs,
        proxyConfig,
      });
      if (postRes.status < 200 || postRes.status >= 300) {
        throw new Error(`Youdao Free HTTP ${postRes.status}`);
      }
      translated = parseYoudaoMobileHtml(postRes.body);
      if (!translated) {
        throw new Error('Youdao Free 未解析到译文');
      }
    } catch (postErr) {
      lastErr = postErr;
      const getUrl = `${endpoint}?inputtext=${encodeURIComponent(chunk)}&keyfrom=webfanyi&type=AUTO`;
      const getRes = await requestFn(getUrl, {
        method: 'GET',
        headers: {
          'User-Agent': MOBILE_SAFARI_UA,
          Referer: 'https://m.youdao.com/',
        },
        timeoutMs,
        proxyConfig,
      });
      if (getRes.status < 200 || getRes.status >= 300) {
        throw new Error(`Youdao Free HTTP ${getRes.status} (POST: ${lastErr.message})`);
      }
      translated = parseYoudaoMobileHtml(getRes.body);
      if (!translated) {
        throw new Error(`Youdao Free 未解析到译文 (POST: ${lastErr.message})`);
      }
    }

    out.push(translated);
  }

  return out.join('');
}

/**
 * Translates English text to Simplified Chinese via MyMemory free public API.
 */
export async function translateWithMyMemory(
  text,
  { proxyConfig, timeoutMs = 8000, requestFn = httpRequest, endpoint = 'https://api.mymemory.translated.net/get' } = {}
) {
  const chunks = chunkText(text, 450);
  const out = [];

  for (const chunk of chunks) {
    if (!chunk.trim()) {
      out.push(chunk);
      continue;
    }
    const url = `${endpoint}?q=${encodeURIComponent(chunk)}&langpair=en|zh-CN`;
    const res = await requestFn(url, {
      method: 'GET',
      timeoutMs,
      proxyConfig,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`MyMemory HTTP ${res.status}`);
    }
    const data = JSON.parse(res.body);
    const translated = data?.responseData?.translatedText;
    if (typeof translated !== 'string' || !translated) {
      throw new Error(data?.responseDetails || 'MyMemory returned empty translation');
    }
    out.push(translated);
  }

  return out.join('');
}

/**
 * Translates text using an OpenAI-compatible `/chat/completions` endpoint
 * (DeepSeek, OpenAI, OpenRouter, local Ollama, LM Studio, etc.).
 */
export async function translateWithOpenAI(
  text,
  { openaiConfig, proxyConfig, timeoutMs = 15000, requestFn = httpRequest } = {}
) {
  const baseUrlRaw = (openaiConfig?.baseUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrlRaw) {
    throw new Error('OpenAI Base URL 未配置');
  }
  const parsed = new URL(baseUrlRaw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('OpenAI Base URL 必须使用 http:// 或 https://');
  }
  const model = (openaiConfig?.model || '').trim();
  if (!model) {
    throw new Error('OpenAI 模型名称未配置');
  }

  const endpoint = baseUrlRaw.endsWith('/chat/completions')
    ? baseUrlRaw
    : `${baseUrlRaw}/chat/completions`;
  const systemPrompt = (openaiConfig?.systemPrompt || '').trim() || DEFAULT_SYSTEM_PROMPT;
  const apiKey = (openaiConfig?.apiKey || '').trim();

  const headers = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const chunks = chunkText(text, 12000);
  const out = [];

  for (const chunk of chunks) {
    if (!chunk.trim()) {
      out.push(chunk);
      continue;
    }
    const res = await requestFn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: chunk },
        ],
      }),
      timeoutMs,
      proxyConfig,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`OpenAI API HTTP ${res.status}: ${res.body.slice(0, 180)}`);
    }
    const data = JSON.parse(res.body);
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('OpenAI API 返回内容为空');
    }
    out.push(content.trim());
  }

  return out.join('\n\n');
}

/**
 * Translates a thinking block according to the active plugin configuration,
 * using cache deduplication and automatic free-engine fallback.
 */
export async function translateThought(
  text,
  config,
  { cache = null, force = false, timeoutMs, requestFn = httpRequest, googleEndpoint, youdaoEndpoint, myMemoryEndpoint } = {}
) {
  const source = String(text ?? '');
  const startedAt = Date.now();

  if (!source.trim()) {
    return {
      translated: '',
      engineUsed: config.engine,
      cached: false,
      alreadyChinese: false,
      latencyMs: 0,
    };
  }

  if (config.skipChinese && isMostlyChinese(source)) {
    return {
      translated: source,
      engineUsed: 'native-zh',
      cached: false,
      alreadyChinese: true,
      latencyMs: Date.now() - startedAt,
    };
  }

  const key = makeCacheKey({
    text: source,
    engine: config.engine,
    model: config.openai?.model,
    systemPrompt: config.openai?.systemPrompt,
  });

  if (!force && cache) {
    const hit = cache.get(key);
    if (hit) {
      return {
        translated: hit.translated,
        engineUsed: hit.engineUsed || config.engine,
        cached: true,
        alreadyChinese: false,
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  let translated = '';
  let engineUsed = config.engine;

  if (config.engine === 'openai') {
    translated = await translateWithOpenAI(source, {
      openaiConfig: config.openai,
      proxyConfig: config.proxy,
      timeoutMs: timeoutMs ?? 15000,
      requestFn,
    });
  } else if (config.engine === 'youdao-free') {
    translated = await translateWithYoudaoFree(source, {
      proxyConfig: config.proxy,
      timeoutMs: timeoutMs ?? 8000,
      requestFn,
      endpoint: youdaoEndpoint,
    });
    engineUsed = 'youdao-free';
  } else if (config.engine === 'mymemory-free') {
    translated = await translateWithMyMemory(source, {
      proxyConfig: config.proxy,
      timeoutMs: timeoutMs ?? 8000,
      requestFn,
      endpoint: myMemoryEndpoint,
    });
  } else {
    try {
      translated = await translateWithGoogleFree(source, {
        proxyConfig: config.proxy,
        timeoutMs: timeoutMs ?? 8000,
        requestFn,
        endpoint: googleEndpoint,
      });
      engineUsed = 'google-free';
    } catch (googleErr) {
      try {
        translated = await translateWithYoudaoFree(source, {
          proxyConfig: config.proxy,
          timeoutMs: timeoutMs ?? 8000,
          requestFn,
          endpoint: youdaoEndpoint,
        });
        engineUsed = 'youdao-free';
      } catch (ydErr) {
        throw new Error(`Google Free (${googleErr.message}) 与 有道翻译 (${ydErr.message}) 均失败`);
      }
    }
  }

  if (cache && translated) {
    cache.set(key, { translated, engineUsed });
  }

  return {
    translated,
    engineUsed,
    cached: false,
    alreadyChinese: false,
    latencyMs: Date.now() - startedAt,
  };
}

/**
 * Runs a 1-click connectivity & translation test for the active configuration.
 */
export async function diagnoseConnection(config, { requestFn = httpRequest, timeoutMs = 8000 } = {}) {
  const probeText = 'Checking tool execution plan and verifying file paths.';
  const targetForProxy =
    config.engine === 'openai'
      ? config.openai?.baseUrl || 'https://api.deepseek.com/v1'
      : config.engine === 'youdao-free'
        ? YOUDAO_MOBILE_ENDPOINT
        : config.engine === 'mymemory-free'
          ? 'https://api.mymemory.translated.net/get'
          : 'https://translate.googleapis.com/translate_a/single';

  const resolvedProxy = resolveProxyUrl(config.proxy, targetForProxy);
  const startedAt = Date.now();

  try {
    const res = await translateThought(probeText, { ...config, skipChinese: false }, {
      force: true,
      timeoutMs,
      requestFn,
    });
    return {
      ok: true,
      engine: res.engineUsed,
      proxyMode: config.proxy?.mode || 'auto',
      resolvedProxy,
      latencyMs: Date.now() - startedAt,
      sampleInput: probeText,
      sampleOutput: res.translated,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      engine: config.engine,
      proxyMode: config.proxy?.mode || 'auto',
      resolvedProxy,
      latencyMs: Date.now() - startedAt,
      sampleInput: probeText,
      sampleOutput: '',
      error: err.message,
    };
  }
}
