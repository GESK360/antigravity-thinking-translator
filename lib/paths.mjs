import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

const UUID_ID_RE = /^[0-9a-f-]{8,}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * Returns true if the given conversation ID matches Antigravity's UUID or
 * qualified `v1/<realm>/<actor>/<leaf>` format without path traversal.
 */
export function isValidConversationId(id) {
  if (typeof id !== 'string' || !id) return false;
  if (UUID_ID_RE.test(id)) return true;
  if (!id.startsWith('v1/') || id.includes('..')) return false;
  const parts = id.split('/');
  return (
    parts.length === 4 &&
    V1_REALM_RE.test(parts[1]) &&
    V1_ACTOR_RE.test(parts[2]) &&
    V1_LEAF_RE.test(parts[3])
  );
}

/**
 * Resolves the persistent data directory for thought-cn configuration, cache,
 * and hook deduplication state.
 */
export function getDataDir(overrideDir) {
  if (overrideDir) return resolve(overrideDir);
  if (process.env.THOUGHT_CN_DATA_DIR) return resolve(process.env.THOUGHT_CN_DATA_DIR);
  return join(homedir(), '.gemini', 'config', 'thought-cn-data');
}

export function getConfigPath(dataDir) {
  return join(getDataDir(dataDir), 'config.json');
}

export function getCachePath(dataDir) {
  return join(getDataDir(dataDir), 'cache.json');
}

export function getHookStatePath(dataDir) {
  return join(getDataDir(dataDir), 'hook-state.json');
}

/**
 * Writes JSON atomically via a same-directory temp file and rename.
 */
export function atomicWriteJson(filePath, data, { mode } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  writeFileSync(tmpPath, payload, { encoding: 'utf8', ...(mode ? { mode } : {}) });
  renameSync(tmpPath, filePath);
  if (mode && process.platform !== 'win32') {
    try {
      chmodSync(filePath, mode);
    } catch {
      // Best-effort permission tightening
    }
  }
}

/**
 * Lists candidate Antigravity appData directories that contain a `brain/` folder.
 */
export function getCandidateAppDataDirs() {
  const candidates = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir || typeof dir !== 'string') return;
    const resolved = resolve(dir);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    if (existsSync(join(resolved, 'brain'))) {
      candidates.push(resolved);
    }
  };

  add(process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR);
  add(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);

  const geminiRoot = join(homedir(), '.gemini');
  add(join(geminiRoot, 'antigravity'));
  add(join(geminiRoot, 'antigravity-ide'));
  add(join(geminiRoot, 'antigravity-cli'));

  try {
    const entries = readdirSync(geminiRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        add(join(geminiRoot, entry.name));
      }
    }
  } catch {
    // Ignore unreadable ~/.gemini
  }

  return candidates;
}

function isWithinBrain(appDataDir, targetPath) {
  try {
    const brainReal = realpathSync(join(appDataDir, 'brain'));
    const prefix = brainReal.endsWith(sep) ? brainReal : brainReal + sep;
    const targetReal = realpathSync(targetPath);
    return targetReal.startsWith(prefix);
  } catch {
    return false;
  }
}

/**
 * Resolves existing transcript_full.jsonl and transcript.jsonl paths for a
 * given conversation ID, ensuring containment inside `brain/`.
 */
export function resolveTranscriptPaths(conversationId) {
  if (!isValidConversationId(conversationId)) {
    return { fullPath: null, compactPath: null, preferredPath: null };
  }

  const segments = conversationId.split('/');
  for (const appDataDir of getCandidateAppDataDirs()) {
    const brainRoot = resolve(appDataDir, 'brain');
    const convDir = resolve(brainRoot, ...segments);
    const prefix = brainRoot.endsWith(sep) ? brainRoot : brainRoot + sep;
    if (!convDir.startsWith(prefix)) continue;

    const logsDir = join(convDir, '.system_generated', 'logs');
    const fullCandidate = join(logsDir, 'transcript_full.jsonl');
    const compactCandidate = join(logsDir, 'transcript.jsonl');

    const fullPath = existsSync(fullCandidate) && isWithinBrain(appDataDir, fullCandidate)
      ? fullCandidate
      : null;
    const compactPath = existsSync(compactCandidate) && isWithinBrain(appDataDir, compactCandidate)
      ? compactCandidate
      : null;

    if (fullPath || compactPath) {
      return {
        fullPath,
        compactPath,
        preferredPath: fullPath || compactPath,
      };
    }
  }

  return { fullPath: null, compactPath: null, preferredPath: null };
}
