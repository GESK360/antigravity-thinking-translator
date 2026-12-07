import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolveTranscriptPaths } from './paths.mjs';

function extractToolNames(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  const names = [];
  for (const tc of toolCalls) {
    const name = tc?.name || tc?.function?.name || tc?.toolName || tc?.id;
    if (typeof name === 'string' && name) {
      names.push(name);
    }
  }
  return names;
}

/**
 * Parses a JSONL transcript string into ordered `PLANNER_RESPONSE` thought items.
 * Tolerates empty lines or an incomplete trailing line while Antigravity writes.
 */
export function parseTranscriptContent(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];
  const lines = rawText.split(/\r?\n/);
  const items = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // Ignore partial trailing line being flushed concurrently
      continue;
    }

    if (entry?.type !== 'PLANNER_RESPONSE') continue;
    const thinking = typeof entry.thinking === 'string' ? entry.thinking.trim() : '';
    if (!thinking) continue;

    const stepIndex = Number.isInteger(entry.step_index)
      ? entry.step_index
      : Number(entry.step_index ?? items.length);
    const thinkingHash = createHash('sha256').update(thinking).digest('hex');

    items.push({
      stepIndex,
      createdAt: typeof entry.created_at === 'string' ? entry.created_at : '',
      model: typeof entry.model === 'string' ? entry.model : '',
      thinking,
      thinkingHash,
      inputTokens: Number(entry.input_tokens || 0),
      outputTokens: Number(entry.output_tokens || 0),
      cacheReadTokens: Number(entry.cache_read_tokens || 0),
      toolCalls: extractToolNames(entry.tool_calls),
    });
  }

  return items;
}

/**
 * Reads and parses a specific transcript JSONL file on disk.
 */
export function readTranscriptFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return { items: [], filePath: null, mtimeMs: 0, size: 0 };
  }
  try {
    const st = statSync(filePath);
    const raw = readFileSync(filePath, 'utf8');
    return {
      items: parseTranscriptContent(raw),
      filePath,
      mtimeMs: st.mtimeMs,
      size: st.size,
    };
  } catch {
    return { items: [], filePath, mtimeMs: 0, size: 0 };
  }
}

/**
 * Reads all non-empty thinking blocks for a conversation ID, preferring
 * `transcript_full.jsonl` over compact `transcript.jsonl`.
 */
export function readConversationThoughts(conversationId) {
  const { preferredPath } = resolveTranscriptPaths(conversationId);
  if (!preferredPath) {
    return { items: [], filePath: null, mtimeMs: 0, size: 0 };
  }
  return readTranscriptFile(preferredPath);
}
