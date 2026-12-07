import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { TranslationCache } from '../lib/cache.mjs';
import { loadConfig } from '../lib/config.mjs';
import { atomicWriteJson, getHookStatePath, resolveTranscriptPaths } from '../lib/paths.mjs';
import { readConversationThoughts, readTranscriptFile } from '../lib/transcript.mjs';
import { translateThought } from '../lib/translator.mjs';

const MAX_STATE_ENTRIES = 200;

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function loadHookState() {
  const statePath = getHookStatePath();
  if (!existsSync(statePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveHookState(state) {
  const entries = Object.entries(state);
  if (entries.length > MAX_STATE_ENTRIES) {
    entries.sort((a, b) => (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0));
    const trimmed = Object.fromEntries(entries.slice(entries.length - MAX_STATE_ENTRIES));
    atomicWriteJson(getHookStatePath(), trimmed, { mode: 0o600 });
    return;
  }
  atomicWriteJson(getHookStatePath(), state, { mode: 0o600 });
}

function resolveTranscriptFromHookInput(input) {
  const rawPath = typeof input?.transcriptPath === 'string' ? input.transcriptPath.trim() : '';
  if (rawPath) {
    if (basename(rawPath) === 'transcript.jsonl') {
      const siblingFull = join(dirname(rawPath), 'transcript_full.jsonl');
      if (existsSync(siblingFull)) {
        const res = readTranscriptFile(siblingFull);
        if (res.items.length > 0) return res;
      }
    }
    if (existsSync(rawPath)) {
      const res = readTranscriptFile(rawPath);
      if (res.items.length > 0) return res;
    }
  }
  if (input?.conversationId) {
    return readConversationThoughts(input.conversationId);
  }
  const { preferredPath } = resolveTranscriptPaths(input?.conversationId);
  return preferredPath ? readTranscriptFile(preferredPath) : { items: [] };
}

function engineLabel(engine) {
  switch (engine) {
    case 'google-free':
      return 'Google 免费翻译';
    case 'youdao-free':
      return '有道免费翻译';
    case 'mymemory-free':
      return 'MyMemory';
    case 'openai':
      return 'OpenAI 兼容';
    default:
      return engine || '翻译';
  }
}

function toBlockquote(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

function formatUserMarkdown({ stepIndex, translated, original, engineUsed, mode, collapsed }) {
  const header = `🧠 **思维链中文翻译** · 步骤 \`#${stepIndex}\` · _${engineLabel(engineUsed)}_`;

  if (collapsed) {
    const body =
      mode === 'bilingual'
        ? `${translated}\n\n---\n\n**原文（English）**\n\n${original}`
        : translated;
    return `<details>\n<summary>${header}</summary>\n\n${body}\n\n</details>`;
  }

  if (mode === 'bilingual') {
    return [
      header,
      '',
      toBlockquote(translated),
      '',
      '<details>',
      '<summary>查看英文原文</summary>',
      '',
      original,
      '',
      '</details>',
    ].join('\n');
  }

  return `${header}\n\n${toBlockquote(translated)}`;
}

async function main() {
  const rawStdin = await readStdinText();
  if (!rawStdin) {
    process.stdout.write('{}\n');
    return;
  }

  const input = JSON.parse(rawStdin);
  const config = loadConfig();
  if (!config.inlineHook?.enabled) {
    process.stdout.write('{}\n');
    return;
  }

  const convKey = input.conversationId || input.transcriptPath || 'default';
  const { items } = resolveTranscriptFromHookInput(input);
  if (!items || items.length === 0) {
    process.stdout.write('{}\n');
    return;
  }

  const latest = items[items.length - 1];
  const state = loadHookState();
  const prev = state[convKey];

  if (
    prev &&
    typeof prev.lastStepIndex === 'number' &&
    (latest.stepIndex < prev.lastStepIndex ||
      (latest.stepIndex === prev.lastStepIndex && prev.lastHash === latest.thinkingHash))
  ) {
    process.stdout.write('{}\n');
    return;
  }

  const cache = new TranslationCache();
  const result = await translateThought(latest.thinking, config, {
    cache,
    timeoutMs: config.inlineHook.timeoutMs || 6000,
  });

  state[convKey] = {
    lastStepIndex: latest.stepIndex,
    lastHash: latest.thinkingHash,
    updatedAt: Date.now(),
  };
  saveHookState(state);

  if (result.alreadyChinese && config.skipChinese) {
    process.stdout.write('{}\n');
    return;
  }

  const userMarkdown = formatUserMarkdown({
    stepIndex: latest.stepIndex,
    translated: result.translated,
    original: latest.thinking,
    engineUsed: result.engineUsed,
    mode: config.inlineHook.mode || 'zh-only',
    collapsed: Boolean(config.inlineHook.collapsed),
  });

  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: userMarkdown,
          },
        },
      ],
    }) + '\n'
  );
}

main().catch(() => {
  process.stdout.write('{}\n');
});
