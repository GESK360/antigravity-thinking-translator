import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

function runNodeAsync(scriptPath, { input, env }) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(process.execPath, [scriptPath], { encoding: 'utf8', env }, (err, stdout) => {
      if (err) reject(err);
      else resolvePromise(stdout);
    });
    if (input !== undefined) {
      child.stdin.end(input);
    }
  });
}

import { TranslationCache } from '../lib/cache.mjs';
import { DEFAULT_CONFIG, loadConfig, saveConfig, toPublicConfig } from '../lib/config.mjs';
import { normalizeProxyUrl, resolveProxyUrl } from '../lib/proxy.mjs';
import { parseTranscriptContent } from '../lib/transcript.mjs';
import { chunkText, decodeHtmlEntities, isMostlyChinese, translateThought } from '../lib/translator.mjs';
import { ThoughtService } from '../sidecars/thought_panel/service.mjs';

const REPO_ROOT = resolve('.');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'thought-cn-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('transcript.mjs parses PLANNER_RESPONSE thinking blocks and skips partial lines', () => {
  const sample = [
    JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: 'hello' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-07T10:00:00Z',
      model: 'gemini-next',
      thinking: 'First inspect the directory structure and read package.json.',
      tool_calls: [{ name: 'read_file' }, { function: { name: 'run_command' } }],
    }),
    JSON.stringify({ type: 'GENERIC', step_index: 2, content: 'tool result' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, thinking: '' }),
    '{"type":"PLANNER_RESPONSE","step_index":4,"thinking":"unfinished...',
  ].join('\n');

  const items = parseTranscriptContent(sample);
  assert.equal(items.length, 1);
  assert.equal(items[0].stepIndex, 1);
  assert.equal(items[0].model, 'gemini-next');
  assert.deepEqual(items[0].toolCalls, ['read_file', 'run_command']);
  assert.match(items[0].thinking, /inspect the directory/);
});

test('translator.mjs detects Chinese, chunks text, handles fallback and caching', async () => {
  await withTempDir(async (dir) => {
    assert.equal(isMostlyChinese('这是一段完整的中文思维链分析过程，包含多个汉字。'), true);
    assert.equal(isMostlyChinese('Let us inspect the workspace and plan the architecture.'), false);

    const chunks = chunkText('Para one.\n\nPara two.\n\nPara three.', 15);
    assert.ok(chunks.length >= 2);
    assert.equal(chunks.join(''), 'Para one.\n\nPara two.\n\nPara three.');

    const cache = new TranslationCache({ dataDir: dir });
    const seenUrls = [];

    // 1. google-free (client=at & client=gtx fail) -> youdao-free fallback (POST)
    const fallbackCfg = { ...DEFAULT_CONFIG, engine: 'google-free', skipChinese: true };
    const fallbackReq = async (url, opts) => {
      seenUrls.push(`${opts.method}:${url}`);
      if (url.includes('translate.googleapis.com') || url.includes('translate.google.com')) {
        return { status: 429, headers: {}, body: 'Too Many Requests' };
      }
      return {
        status: 200,
        headers: {},
        body: '<html><ul id="translateResult"><li>检查工作区结构。</li></ul></html>',
      };
    };

    const res1 = await translateThought('Inspect the workspace structure.', fallbackCfg, {
      cache,
      requestFn: fallbackReq,
    });
    assert.equal(res1.translated, '检查工作区结构。');
    assert.equal(res1.engineUsed, 'youdao-free');
    assert.equal(res1.cached, false);
    assert.equal(seenUrls.length, 3);
    assert.ok(seenUrls[0].includes('client=at'));
    assert.ok(seenUrls[1].includes('client=gtx'));
    assert.ok(seenUrls[2].includes('m.youdao.com/translate'));

    // 2. google-free client=at fails -> client=gtx succeeds
    const gtxUrls = [];
    const resGtx = await translateThought('Verify fallback to gtx.', fallbackCfg, {
      requestFn: async (url) => {
        gtxUrls.push(url);
        if (url.includes('client=at')) return { status: 429, headers: {}, body: '429' };
        return {
          status: 200,
          headers: {},
          body: JSON.stringify([[['验证回退到 gtx。', 'Verify fallback to gtx.']]]),
        };
      },
    });
    assert.equal(resGtx.engineUsed, 'google-free');
    assert.equal(resGtx.translated, '验证回退到 gtx。');
    assert.equal(gtxUrls.length, 2);

    // 3. Cache hit skips network
    const res2 = await translateThought('Inspect the workspace structure.', fallbackCfg, {
      cache,
      requestFn: async () => {
        throw new Error('Should not hit network on cache hit');
      },
    });
    assert.equal(res2.cached, true);
    assert.equal(res2.translated, '检查工作区结构。');

    // 4. force: true bypasses cache and uses Google client=at
    const res3 = await translateThought('Inspect the workspace structure.', fallbackCfg, {
      cache,
      force: true,
      requestFn: async (url, opts) => {
        assert.ok(url.includes('client=at'));
        assert.match(opts.headers['User-Agent'], /^GoogleTranslate\//);
        return {
          status: 200,
          headers: {},
          body: JSON.stringify([[['强制重新翻译完成。', 'Inspect the workspace structure.']]]),
        };
      },
    });
    assert.equal(res3.cached, false);
    assert.equal(res3.engineUsed, 'google-free');
    assert.equal(res3.translated, '强制重新翻译完成。');

    // 5. youdao-free HTML entity decoding, multi-chunk & POST -> GET fallback
    assert.equal(decodeHtmlEntities('A &amp; B &lt;tag&gt; &#39;ok&#39; &#x4E2D;'), "A & B <tag> 'ok' 中");
    const ydCfg = { ...DEFAULT_CONFIG, engine: 'youdao-free', skipChinese: true };
    const ydCalls = [];
    const longText = `${'Inspect module A. '.repeat(45)}\n\n${'Verify module B. '.repeat(45)}`;
    const resYd = await translateThought(longText, ydCfg, {
      requestFn: async (url, opts) => {
        ydCalls.push(opts.method);
        if (opts.method === 'POST') {
          return { status: 500, headers: {}, body: 'err' };
        }
        assert.ok(url.includes('inputtext='));
        return {
          status: 200,
          headers: {},
          body: '<ul id="translateResult"><li>检查模块 &amp; &lt;代码&gt;</li><li>&#39;完成&#39;</li></ul>',
        };
      },
    });
    assert.equal(resYd.engineUsed, 'youdao-free');
    assert.ok(ydCalls.includes('POST') && ydCalls.includes('GET'));
    assert.match(resYd.translated, /检查模块 & <代码>\n'完成'/);

    // 4. OpenAI-compatible with and without API key
    const authHeaders = [];
    const openaiReq = async (_url, opts) => {
      authHeaders.push(opts.headers.Authorization || null);
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ choices: [{ message: { content: '使用大模型翻译。' } }] }),
      };
    };

    const withKeyCfg = {
      ...DEFAULT_CONFIG,
      engine: 'openai',
      openai: { ...DEFAULT_CONFIG.openai, apiKey: 'sk-secret' },
    };
    const res4 = await translateThought('Using remote LLM.', withKeyCfg, { requestFn: openaiReq });
    assert.equal(res4.translated, '使用大模型翻译。');
    assert.equal(authHeaders[0], 'Bearer sk-secret');

    const noKeyCfg = {
      ...DEFAULT_CONFIG,
      engine: 'openai',
      openai: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen2.5:7b', systemPrompt: 'translate' },
    };
    const res5 = await translateThought('Using local Ollama.', noKeyCfg, { requestFn: openaiReq });
    assert.equal(res5.translated, '使用大模型翻译。');
    assert.equal(authHeaders[1], null);
  });
});

test('config.mjs masks apiKey, preserves secret on partial update, and clears on clearApiKey', () => {
  withTempDir((dir) => {
    const initial = loadConfig(dir);
    assert.equal(initial.engine, 'google-free');

    const saved = saveConfig(
      { engine: 'openai', openai: { apiKey: 'sk-1234567890abcdef', model: 'deepseek-chat' } },
      dir
    );
    assert.equal(saved.openai.apiKey, 'sk-1234567890abcdef');

    const pub = toPublicConfig(saved);
    assert.equal(pub.openai.hasApiKey, true);
    assert.equal(pub.openai.apiKeyMasked, 'sk-••••cdef');
    assert.equal('apiKey' in pub.openai, false);

    // Partial update with empty apiKey preserves existing key
    const updated = saveConfig({ openai: { model: 'deepseek-reasoner', apiKey: '' } }, dir);
    assert.equal(updated.openai.apiKey, 'sk-1234567890abcdef');
    assert.equal(updated.openai.model, 'deepseek-reasoner');

    // Explicit clearApiKey wipes secret
    const cleared = saveConfig({ openai: { clearApiKey: true } }, dir);
    assert.equal(cleared.openai.apiKey, '');
    assert.equal(toPublicConfig(cleared).openai.hasApiKey, false);
  });
});

test('proxy.mjs bypasses loopback and normalizes manual proxy URLs', () => {
  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('http=127.0.0.1:8888;https=127.0.0.1:7890'), 'http://127.0.0.1:7890');

  assert.equal(resolveProxyUrl({ mode: 'manual', url: 'http://127.0.0.1:7890' }, 'http://127.0.0.1:11434/v1'), null);
  assert.equal(resolveProxyUrl({ mode: 'manual', url: 'http://localhost:7890' }, 'http://localhost:8080'), null);
  assert.equal(resolveProxyUrl({ mode: 'manual', url: '127.0.0.1:7890' }, 'https://api.deepseek.com/v1'), 'http://127.0.0.1:7890');
  assert.equal(resolveProxyUrl({ mode: 'off', url: 'http://127.0.0.1:7890' }, 'https://api.deepseek.com/v1'), null);
});

test('hooks/post-invocation.mjs translates latest step, deduplicates, and respects enabled flag', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'thought-cn-hook-'));
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '正在检查项目文件与构建配置。' } }] }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    saveConfig(
      {
        engine: 'openai',
        inlineHook: { enabled: true, mode: 'bilingual', collapsed: false, timeoutMs: 4000 },
        openai: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock-model', apiKey: '' },
      },
      dir
    );

    const transcriptPath = join(dir, 'transcript_full.jsonl');
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: 'hi' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 5,
          thinking: 'Inspecting project files and build configuration.',
        }),
      ].join('\n'),
      'utf8'
    );

    const payload = JSON.stringify({
      conversationId: '11111111-2222-3333-4444-555555555555',
      transcriptPath,
      hookEventName: 'PostInvocation',
    });

    const env = { ...process.env, THOUGHT_CN_DATA_DIR: dir };
    const out1 = await runNodeAsync(join(REPO_ROOT, 'hooks', 'post-invocation.mjs'), {
      input: payload,
      env,
    });
    const parsed1 = JSON.parse(out1);
    assert.equal(parsed1.injectSteps.length, 1);
    assert.match(parsed1.injectSteps[0].systemMessage.systemMessage, /正在检查项目文件与构建配置/);
    assert.match(parsed1.injectSteps[0].systemMessage.systemMessage, /查看英文原文/);

    // Second invocation on same stepIndex must deduplicate -> {}
    const out2 = await runNodeAsync(join(REPO_ROOT, 'hooks', 'post-invocation.mjs'), {
      input: payload,
      env,
    });
    assert.deepEqual(JSON.parse(out2), {});

    // New step with inlineHook disabled -> {}
    saveConfig({ inlineHook: { enabled: false } }, dir);
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 6,
        thinking: 'Second step thinking text.',
      }) + '\n',
      'utf8'
    );
    const out3 = await runNodeAsync(join(REPO_ROOT, 'hooks', 'post-invocation.mjs'), {
      input: payload,
      env,
    });
    assert.deepEqual(JSON.parse(out3), {});
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sidecars/thought_panel/service.mjs queues background translation and handles retranslate', async () => {
  await withTempDir(async (dir) => {
    let version = 1;
    const svc = new ThoughtService({
      dataDir: dir,
      readThoughtsFn: () => ({
        filePath: '/mock/transcript_full.jsonl',
        mtimeMs: 1000,
        size: 200,
        items: [
          {
            stepIndex: 1,
            createdAt: '2026-12-07T10:00:00Z',
            model: 'gemini-next',
            thinking: 'Analyzing user request and dependencies.',
            thinkingHash: 'abc',
            toolCalls: ['read_file'],
          },
        ],
      }),
      requestFn: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify([[['正在分析用户请求与依赖项。v' + version, 'Analyzing']]]),
      }),
    });

    const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const snap1 = svc.getThoughtsSnapshot(convId);
    assert.equal(snap1.items.length, 1);
    assert.equal(snap1.items[0].status, 'translating');

    await svc.waitForIdle();
    const snap2 = svc.getThoughtsSnapshot(convId);
    assert.equal(snap2.items[0].status, 'done');
    assert.equal(snap2.items[0].translated, '正在分析用户请求与依赖项。v1');

    // Etag match returns unchanged: true
    const snap3 = svc.getThoughtsSnapshot(convId, { clientEtag: snap2.etag });
    assert.equal(snap3.unchanged, true);

    // Retranslate bumps translation
    version = 2;
    const retran = svc.retranslate({ conversationId: convId, stepIndex: 1 });
    assert.equal(retran.ok, true);
    assert.equal(retran.queued, 1);
    await svc.waitForIdle();

    const snap4 = svc.getThoughtsSnapshot(convId);
    assert.equal(snap4.items[0].translated, '正在分析用户请求与依赖项。v2');
  });
});
