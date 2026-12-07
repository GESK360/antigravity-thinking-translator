import { createHash } from 'node:crypto';
import { TranslationCache, makeCacheKey } from '../../lib/cache.mjs';
import { loadConfig, saveConfig, toPublicConfig } from '../../lib/config.mjs';
import { isValidConversationId } from '../../lib/paths.mjs';
import { httpRequest } from '../../lib/proxy.mjs';
import { readConversationThoughts } from '../../lib/transcript.mjs';
import { diagnoseConnection, isMostlyChinese, translateThought } from '../../lib/translator.mjs';

const MAX_CONCURRENCY = 3;
const MAX_ENQUEUE_PER_POLL = 6;

/**
 * Stateful sidecar service managing transcript reading, translation queueing,
 * cache lifecycle, configuration updates, and diagnostics.
 */
export class ThoughtService {
  #dataDir;
  #requestFn;
  #readThoughtsFn;
  #cache;
  #inFlight = new Map();
  #queue = [];
  #activeCount = 0;
  #errors = new Map();
  #revision = 1;

  constructor({ dataDir, requestFn = httpRequest, readThoughtsFn = readConversationThoughts } = {}) {
    this.#dataDir = dataDir;
    this.#requestFn = requestFn;
    this.#readThoughtsFn = readThoughtsFn;
    this.#cache = new TranslationCache({ dataDir });
  }

  #cacheKeyFor(thinking, config) {
    return makeCacheKey({
      text: thinking,
      engine: config.engine,
      model: config.openai?.model,
      systemPrompt: config.openai?.systemPrompt,
    });
  }

  #enqueue(item, config, { force = false } = {}) {
    const key = this.#cacheKeyFor(item.thinking, config);
    if (this.#inFlight.has(key)) {
      return this.#inFlight.get(key);
    }

    let resolveTask;
    const taskPromise = new Promise((resolve) => {
      resolveTask = resolve;
    });
    this.#inFlight.set(key, taskPromise);

    this.#queue.push({
      key,
      thinking: item.thinking,
      config,
      force,
      resolveTask,
    });
    this.#pumpQueue();
    return taskPromise;
  }

  #pumpQueue() {
    while (this.#activeCount < MAX_CONCURRENCY && this.#queue.length > 0) {
      const job = this.#queue.shift();
      this.#activeCount += 1;

      translateThought(job.thinking, job.config, {
        cache: this.#cache,
        force: job.force,
        requestFn: this.#requestFn,
      })
        .then((res) => {
          this.#errors.delete(job.key);
          this.#revision += 1;
          job.resolveTask(res);
        })
        .catch((err) => {
          this.#errors.set(job.key, {
            message: err?.message || '翻译失败',
            at: Date.now(),
          });
          this.#revision += 1;
          job.resolveTask(null);
        })
        .finally(() => {
          this.#inFlight.delete(job.key);
          this.#activeCount -= 1;
          this.#pumpQueue();
        });
    }
  }

  /**
   * Wait until all currently queued/in-flight translations finish (used in tests).
   */
  async waitForIdle() {
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight.values()]);
    }
  }

  getConfig() {
    const cfg = loadConfig(this.#dataDir);
    return {
      config: toPublicConfig(cfg),
      cacheCount: this.#cache.size(),
    };
  }

  updateConfig(patch) {
    const next = saveConfig(patch, this.#dataDir);
    this.#errors.clear();
    this.#revision += 1;
    return {
      config: toPublicConfig(next),
      cacheCount: this.#cache.size(),
    };
  }

  clearCache() {
    this.#cache.clear();
    this.#errors.clear();
    this.#revision += 1;
    return { ok: true, cacheCount: 0 };
  }

  async diagnose() {
    const cfg = loadConfig(this.#dataDir);
    return diagnoseConnection(cfg, { requestFn: this.#requestFn });
  }

  retranslate({ conversationId, stepIndex, all = false } = {}) {
    if (!conversationId || !isValidConversationId(conversationId)) {
      return { ok: false, queued: 0, error: '无效的会话 ID' };
    }
    const cfg = loadConfig(this.#dataDir);
    const { items } = this.#readThoughtsFn(conversationId);
    let queued = 0;

    for (const item of items) {
      if (!all && Number(stepIndex) !== item.stepIndex) continue;
      if (cfg.skipChinese && isMostlyChinese(item.thinking)) continue;
      const key = this.#cacheKeyFor(item.thinking, cfg);
      this.#cache.delete(key);
      this.#errors.delete(key);
      this.#enqueue(item, cfg, { force: true });
      queued += 1;
    }

    this.#revision += 1;
    return { ok: true, queued };
  }

  getThoughtsSnapshot(conversationId, { clientEtag = '' } = {}) {
    const cfg = loadConfig(this.#dataDir);
    if (!conversationId || !isValidConversationId(conversationId)) {
      return {
        conversationId: conversationId || null,
        items: [],
        stats: { total: 0, translated: 0, translating: 0, pending: 0, errors: 0 },
        config: toPublicConfig(cfg),
        cacheCount: this.#cache.size(),
        etag: 'no-conv',
      };
    }

    const transcript = this.#readThoughtsFn(conversationId);
    const rawItems = transcript.items || [];

    // Enqueue missing translations newest-first so visible cards appear fastest
    if (cfg.autoTranslate) {
      let enqueued = 0;
      for (let i = rawItems.length - 1; i >= 0 && enqueued < MAX_ENQUEUE_PER_POLL; i -= 1) {
        const item = rawItems[i];
        if (cfg.skipChinese && isMostlyChinese(item.thinking)) continue;
        const key = this.#cacheKeyFor(item.thinking, cfg);
        if (!this.#cache.get(key) && !this.#inFlight.has(key) && !this.#errors.has(key)) {
          this.#enqueue(item, cfg, { force: false });
          enqueued += 1;
        }
      }
    }

    const stats = {
      total: rawItems.length,
      translated: 0,
      translating: 0,
      pending: 0,
      errors: 0,
    };

    const statusDigest = [];
    const items = rawItems.map((item) => {
      if (cfg.skipChinese && isMostlyChinese(item.thinking)) {
        stats.translated += 1;
        statusDigest.push(`${item.stepIndex}:zh`);
        return {
          ...item,
          status: 'chinese',
          translated: item.thinking,
          engineUsed: 'native-zh',
          error: null,
        };
      }

      const key = this.#cacheKeyFor(item.thinking, cfg);
      const hit = this.#cache.get(key);
      if (hit) {
        stats.translated += 1;
        statusDigest.push(`${item.stepIndex}:done:${hit.engineUsed}`);
        return {
          ...item,
          status: 'done',
          translated: hit.translated,
          engineUsed: hit.engineUsed || cfg.engine,
          error: null,
        };
      }

      if (this.#inFlight.has(key)) {
        stats.translating += 1;
        statusDigest.push(`${item.stepIndex}:translating`);
        return {
          ...item,
          status: 'translating',
          translated: '',
          engineUsed: cfg.engine,
          error: null,
        };
      }

      const err = this.#errors.get(key);
      if (err) {
        stats.errors += 1;
        statusDigest.push(`${item.stepIndex}:err`);
        return {
          ...item,
          status: 'error',
          translated: '',
          engineUsed: cfg.engine,
          error: err.message,
        };
      }

      stats.pending += 1;
      statusDigest.push(`${item.stepIndex}:pending`);
      return {
        ...item,
        status: 'pending',
        translated: '',
        engineUsed: cfg.engine,
        error: null,
      };
    });

    const etag = createHash('sha256')
      .update(
        `${conversationId}|${transcript.mtimeMs}|${transcript.size}|${this.#revision}|${statusDigest.join(',')}`
      )
      .digest('hex')
      .slice(0, 24);

    if (clientEtag && clientEtag === etag) {
      return {
        conversationId,
        unchanged: true,
        etag,
      };
    }

    return {
      conversationId,
      transcriptPath: transcript.filePath || null,
      items,
      stats,
      config: toPublicConfig(cfg),
      cacheCount: this.#cache.size(),
      etag,
    };
  }
}
