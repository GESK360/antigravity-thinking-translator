import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { atomicWriteJson, getCachePath } from './paths.mjs';

const DEFAULT_MAX_ENTRIES = 1500;

/**
 * Computes a deterministic SHA-256 cache key scoped to source text and engine settings.
 */
export function makeCacheKey({ text, engine, model = '', systemPrompt = '' }) {
  const payload = JSON.stringify({
    text: String(text ?? ''),
    engine: String(engine ?? ''),
    model: engine === 'openai' ? String(model ?? '') : '',
    systemPrompt: engine === 'openai' ? String(systemPrompt ?? '') : '',
  });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Disk-backed LRU cache shared across the sidecar daemon and hook processes.
 * Checks file mtime before reads so out-of-process writes are picked up cleanly.
 */
export class TranslationCache {
  #filePath;
  #maxEntries;
  #entries = new Map();
  #loadedMtimeMs = -1;

  constructor({ dataDir, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    this.#filePath = getCachePath(dataDir);
    this.#maxEntries = maxEntries;
  }

  #syncFromDisk() {
    if (!existsSync(this.#filePath)) {
      if (this.#loadedMtimeMs !== -1) {
        this.#entries.clear();
        this.#loadedMtimeMs = -1;
      }
      return;
    }
    try {
      const st = statSync(this.#filePath);
      if (st.mtimeMs === this.#loadedMtimeMs) return;
      const parsed = JSON.parse(readFileSync(this.#filePath, 'utf8'));
      const map = new Map();
      const rawEntries = parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object'
        ? parsed.entries
        : {};
      for (const [k, v] of Object.entries(rawEntries)) {
        if (v && typeof v.translated === 'string') {
          map.set(k, v);
        }
      }
      this.#entries = map;
      this.#loadedMtimeMs = st.mtimeMs;
    } catch {
      // Ignore corrupt cache files and recover cleanly
    }
  }

  get(key) {
    this.#syncFromDisk();
    const hit = this.#entries.get(key);
    if (!hit) return null;
    // Refresh LRU order in memory
    this.#entries.delete(key);
    this.#entries.set(key, hit);
    return hit;
  }

  set(key, value) {
    this.#syncFromDisk();
    this.#entries.delete(key);
    this.#entries.set(key, {
      translated: value.translated,
      engineUsed: value.engineUsed,
      updatedAt: value.updatedAt || new Date().toISOString(),
    });
    while (this.#entries.size > this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      this.#entries.delete(oldestKey);
    }
    this.flush();
  }

  delete(key) {
    this.#syncFromDisk();
    const existed = this.#entries.delete(key);
    if (existed) this.flush();
    return existed;
  }

  clear() {
    this.#entries.clear();
    this.flush();
  }

  size() {
    this.#syncFromDisk();
    return this.#entries.size;
  }

  flush() {
    const obj = {};
    for (const [k, v] of this.#entries.entries()) {
      obj[k] = v;
    }
    atomicWriteJson(this.#filePath, { version: 1, entries: obj }, { mode: 0o600 });
    try {
      this.#loadedMtimeMs = statSync(this.#filePath).mtimeMs;
    } catch {
      this.#loadedMtimeMs = -1;
    }
  }
}
