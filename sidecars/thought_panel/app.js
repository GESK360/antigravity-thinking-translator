(() => {
  const $ = (id) => document.getElementById(id);
  const rawSearch =
    (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' &&
      window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
    location.search;
  const params = new URLSearchParams(rawSearch);

  const OPENAI_PRESETS = {
    deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
    lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model' },
  };

  const state = {
    etag: '',
    snapshot: null,
    viewMode: 'bilingual',
    search: '',
    stickToBottom: true,
    showOriginalSet: new Set(),
    clearKeyPending: false,
    pollTimer: null,
  };

  const getConvId = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  async function api(path, { method = 'GET', body } = {}) {
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const init = { method };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const res = await fetcher(path, init);
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
  }

  function syncTheme() {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg);
    if (m) {
      const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
      document.documentElement.dataset.theme = lum > 0.55 ? 'light' : 'dark';
      return;
    }
    if (bg.startsWith('#') && bg.length >= 7) {
      const r = parseInt(bg.slice(1, 3), 16);
      const g = parseInt(bg.slice(3, 5), 16);
      const b = parseInt(bg.slice(5, 7), 16);
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      document.documentElement.dataset.theme = lum > 0.55 ? 'light' : 'dark';
    }
  }

  window.addEventListener('message', (event) => {
    if (event.data?.type === 'theme-change') {
      requestAnimationFrame(syncTheme);
    }
  });

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderSafeMarkdown(text) {
    const escaped = escapeHtml(text);
    const lines = escaped.split(/\r?\n/);
    const html = [];
    let inList = false;

    const inlineFormat = (line) =>
      line
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

    for (const raw of lines) {
      const trimmed = raw.trim();
      if (/^[-*]\s+/.test(trimmed)) {
        if (!inList) {
          html.push('<ul>');
          inList = true;
        }
        html.push(`<li>${inlineFormat(trimmed.replace(/^[-*]\s+/, ''))}</li>`);
      } else {
        if (inList) {
          html.push('</ul>');
          inList = false;
        }
        if (trimmed) {
          html.push(`<p>${inlineFormat(raw)}</p>`);
        }
      }
    }
    if (inList) html.push('</ul>');
    return html.join('');
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('zh-CN', { hour12: false });
  }

  function engineBadge(engine) {
    if (engine === 'google-free') return 'Google 翻译';
    if (engine === 'youdao-free') return '有道翻译';
    if (engine === 'mymemory-free') return 'MyMemory';
    if (engine === 'openai') return 'OpenAI 兼容';
    if (engine === 'native-zh') return '原生中文';
    return engine || '';
  }

  function updateHeaderControls(snap) {
    const stats = snap?.stats || { total: 0, translated: 0, translating: 0, errors: 0 };
    const conv = snap?.conversationId;
    if (!conv) {
      $('status-line').textContent = '当前未绑定对话（请在任意对话中使用）';
    } else if (stats.total === 0) {
      $('status-line').textContent = `会话 ${conv.slice(0, 8)} · 暂无思维链记录`;
    } else {
      const parts = [`共 ${stats.total} 条`, `已译 ${stats.translated}`];
      if (stats.translating > 0) parts.push(`翻译中 ${stats.translating}`);
      if (stats.errors > 0) parts.push(`失败 ${stats.errors}`);
      $('status-line').textContent = parts.join(' · ');
    }

    if (window.sidecar?.ui?.setTabTitle) {
      window.sidecar.ui.setTabTitle(stats.total > 0 ? `思维链翻译 (${stats.total})` : '思维链翻译');
    }

    const hookEnabled = Boolean(snap?.config?.inlineHook?.enabled);
    const hookPill = $('hook-badge');
    hookPill.textContent = hookEnabled ? '内联: 开启' : '内联: 关闭';
    hookPill.classList.toggle('on', hookEnabled);

    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === state.viewMode);
    });
  }

  function renderTimeline() {
    const timeline = $('timeline');
    const emptyEl = $('empty-state');
    const items = state.snapshot?.items || [];
    const query = state.search.trim().toLowerCase();

    const filtered = query
      ? items.filter(
          (it) =>
            (it.translated || '').toLowerCase().includes(query) ||
            (it.thinking || '').toLowerCase().includes(query)
        )
      : items;

    timeline.querySelectorAll('.card').forEach((el) => el.remove());

    if (filtered.length === 0) {
      emptyEl.classList.remove('hidden');
      if (items.length > 0 && query) {
        emptyEl.querySelector('.empty-title').textContent = '没有匹配的思维链';
        emptyEl.querySelector('.empty-desc').textContent = '请尝试清空或修改搜索关键词。';
      } else {
        emptyEl.querySelector('.empty-title').textContent = '等待思维链输出';
        emptyEl.querySelector('.empty-desc').textContent =
          '当模型在当前会话中产生思考过程时，这里会自动实时翻译为简体中文。';
      }
      return;
    }

    emptyEl.classList.add('hidden');
    const frag = document.createDocumentFragment();

    for (const item of filtered) {
      const card = document.createElement('article');
      card.className = 'card';

      const head = document.createElement('div');
      head.className = 'card-head';

      const meta = document.createElement('div');
      meta.className = 'card-meta';
      const stepSpan = document.createElement('span');
      stepSpan.className = 'step-badge';
      stepSpan.textContent = `#${item.stepIndex}`;
      meta.appendChild(stepSpan);

      if (item.model) {
        const m = document.createElement('span');
        m.textContent = item.model;
        meta.appendChild(m);
      }
      if (item.createdAt) {
        const t = document.createElement('span');
        t.textContent = formatTime(item.createdAt);
        meta.appendChild(t);
      }

      const tag = document.createElement('span');
      tag.className = `status-tag ${item.status}`;
      if (item.status === 'translating') tag.textContent = '翻译中…';
      else if (item.status === 'pending') tag.textContent = '待翻译';
      else if (item.status === 'error') tag.textContent = '失败';
      else tag.textContent = engineBadge(item.engineUsed);
      meta.appendChild(tag);

      const actions = document.createElement('div');
      actions.className = 'card-actions';

      if (state.viewMode === 'zh-only') {
        const origBtn = document.createElement('button');
        origBtn.type = 'button';
        origBtn.className = 'mini-btn';
        const isShown = state.showOriginalSet.has(item.stepIndex);
        origBtn.textContent = isShown ? '隐藏原文' : '原文';
        origBtn.onclick = () => {
          if (state.showOriginalSet.has(item.stepIndex)) state.showOriginalSet.delete(item.stepIndex);
          else state.showOriginalSet.add(item.stepIndex);
          renderTimeline();
        };
        actions.appendChild(origBtn);
      }

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'mini-btn';
      copyBtn.textContent = '复制';
      copyBtn.onclick = async () => {
        const textToCopy = item.translated || item.thinking || '';
        try {
          await navigator.clipboard.writeText(textToCopy);
          copyBtn.textContent = '已复制';
          setTimeout(() => {
            copyBtn.textContent = '复制';
          }, 1200);
        } catch {
          copyBtn.textContent = '失败';
        }
      };
      actions.appendChild(copyBtn);

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'mini-btn';
      retryBtn.textContent = '重译';
      retryBtn.onclick = async () => {
        await api('/api/retranslate', {
          method: 'POST',
          body: { conversationId: getConvId(), stepIndex: item.stepIndex },
        });
        state.etag = '';
        await pollNow();
      };
      actions.appendChild(retryBtn);

      head.append(meta, actions);
      card.appendChild(head);

      if (item.status === 'error') {
        const errBox = document.createElement('div');
        errBox.className = 'error-box';
        errBox.textContent = `翻译失败：${item.error || '未知错误'}`;
        card.appendChild(errBox);
      } else if (item.translated) {
        const zhDiv = document.createElement('div');
        zhDiv.className = 'zh-body';
        zhDiv.innerHTML = renderSafeMarkdown(item.translated);
        card.appendChild(zhDiv);
      } else {
        const pendingDiv = document.createElement('div');
        pendingDiv.className = 'status-line';
        pendingDiv.textContent = item.status === 'translating' ? '正在翻译为简体中文…' : '等待翻译队列…';
        card.appendChild(pendingDiv);
      }

      const showOriginal =
        state.viewMode === 'bilingual' ||
        state.showOriginalSet.has(item.stepIndex) ||
        item.status === 'error';
      if (showOriginal && item.status !== 'chinese') {
        const enBox = document.createElement('div');
        enBox.className = 'en-box';
        enBox.textContent = item.thinking;
        card.appendChild(enBox);
      }

      if (Array.isArray(item.toolCalls) && item.toolCalls.length > 0) {
        const pills = document.createElement('div');
        pills.className = 'tool-pills';
        for (const toolName of item.toolCalls.slice(0, 6)) {
          const pill = document.createElement('span');
          pill.className = 'tool-pill';
          pill.textContent = toolName;
          pills.appendChild(pill);
        }
        card.appendChild(pills);
      }

      frag.appendChild(card);
    }

    timeline.appendChild(frag);
    if (state.stickToBottom) {
      timeline.scrollTop = timeline.scrollHeight;
    }
  }

  function populateSettingsForm(cfg, cacheCount) {
    if (!cfg) return;
    $('cfg-engine').value = cfg.engine || 'google-free';
    $('cfg-openai-base').value = cfg.openai?.baseUrl || '';
    $('cfg-openai-model').value = cfg.openai?.model || '';
    $('cfg-openai-key').value = '';
    $('cfg-openai-prompt').value = cfg.openai?.systemPrompt || '';
    $('key-status').textContent = cfg.openai?.hasApiKey
      ? `已保存密钥：${cfg.openai.apiKeyMasked}`
      : '当前未配置 API Key';
    state.clearKeyPending = false;

    $('cfg-hook-enabled').checked = Boolean(cfg.inlineHook?.enabled);
    $('cfg-hook-mode').value = cfg.inlineHook?.mode || 'zh-only';
    $('cfg-hook-collapsed').checked = Boolean(cfg.inlineHook?.collapsed);

    $('cfg-auto-translate').checked = Boolean(cfg.autoTranslate);
    $('cfg-skip-zh').checked = Boolean(cfg.skipChinese);
    $('cfg-proxy-mode').value = cfg.proxy?.mode || 'auto';
    $('cfg-proxy-url').value = cfg.proxy?.url || '';
    $('cache-count').textContent = String(cacheCount ?? 0);

    syncSettingsVisibility();
  }

  function syncSettingsVisibility() {
    $('openai-fields').classList.toggle('hidden', $('cfg-engine').value !== 'openai');
    $('proxy-url-wrap').classList.toggle('hidden', $('cfg-proxy-mode').value !== 'manual');
  }

  async function pollNow() {
    const conv = getConvId();
    const qs = new URLSearchParams();
    if (conv) qs.set('conversationId', conv);
    if (state.etag) qs.set('etag', state.etag);

    try {
      const snap = await api(`/api/thoughts?${qs.toString()}`);
      if (!snap.unchanged) {
        state.etag = snap.etag || '';
        state.snapshot = snap;
        if (snap.config?.viewMode && !state.userPickedViewMode) {
          state.viewMode = snap.config.viewMode;
        }
        updateHeaderControls(snap);
        renderTimeline();
      }
    } catch (err) {
      $('status-line').textContent = `连接异常：${err.message}`;
    } finally {
      scheduleNextPoll();
    }
  }

  function scheduleNextPoll() {
    clearTimeout(state.pollTimer);
    if (document.hidden) return;
    const translating = (state.snapshot?.stats?.translating || 0) > 0;
    const delay = translating ? 1200 : state.snapshot?.items?.length ? 2000 : 3500;
    state.pollTimer = setTimeout(pollNow, delay);
  }

  // Event wiring
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.onclick = async () => {
      state.viewMode = btn.dataset.mode;
      state.userPickedViewMode = true;
      updateHeaderControls(state.snapshot);
      renderTimeline();
      try {
        await api('/api/config', { method: 'POST', body: { viewMode: state.viewMode } });
      } catch {
        // Non-fatal UI preference sync
      }
    };
  });

  $('search-input').oninput = (e) => {
    state.search = e.target.value;
    renderTimeline();
  };

  $('hook-badge').onclick = async () => {
    const current = Boolean(state.snapshot?.config?.inlineHook?.enabled);
    await api('/api/config', { method: 'POST', body: { inlineHook: { enabled: !current } } });
    state.etag = '';
    await pollNow();
  };

  $('btn-retranslate-all').onclick = async () => {
    await api('/api/retranslate', { method: 'POST', body: { conversationId: getConvId(), all: true } });
    state.etag = '';
    await pollNow();
  };

  $('btn-settings').onclick = async () => {
    const res = await api('/api/config');
    populateSettingsForm(res.config, res.cacheCount);
    $('diagnose-result').classList.add('hidden');
    $('save-toast').textContent = '';
    $('settings-drawer').classList.remove('hidden');
  };

  $('btn-close-settings').onclick = () => {
    $('settings-drawer').classList.add('hidden');
  };

  $('cfg-engine').onchange = syncSettingsVisibility;
  $('cfg-proxy-mode').onchange = syncSettingsVisibility;

  document.querySelectorAll('.preset-chip').forEach((chip) => {
    chip.onclick = () => {
      const preset = OPENAI_PRESETS[chip.dataset.preset];
      if (!preset) return;
      $('cfg-openai-base').value = preset.baseUrl;
      $('cfg-openai-model').value = preset.model;
    };
  });

  $('btn-clear-key').onclick = () => {
    $('cfg-openai-key').value = '';
    state.clearKeyPending = true;
    $('key-status').textContent = '已标记清除（点击“保存设置”后生效）';
  };

  $('btn-save-settings').onclick = async () => {
    const patch = {
      engine: $('cfg-engine').value,
      viewMode: state.viewMode,
      autoTranslate: $('cfg-auto-translate').checked,
      skipChinese: $('cfg-skip-zh').checked,
      inlineHook: {
        enabled: $('cfg-hook-enabled').checked,
        mode: $('cfg-hook-mode').value,
        collapsed: $('cfg-hook-collapsed').checked,
      },
      proxy: {
        mode: $('cfg-proxy-mode').value,
        url: $('cfg-proxy-url').value.trim(),
      },
      openai: {
        baseUrl: $('cfg-openai-base').value.trim(),
        model: $('cfg-openai-model').value.trim(),
        systemPrompt: $('cfg-openai-prompt').value.trim(),
      },
    };
    const keyVal = $('cfg-openai-key').value.trim();
    if (state.clearKeyPending) {
      patch.openai.clearApiKey = true;
    } else if (keyVal) {
      patch.openai.apiKey = keyVal;
    }

    const saved = await api('/api/config', { method: 'POST', body: patch });
    populateSettingsForm(saved.config, saved.cacheCount);
    $('save-toast').textContent = '✓ 已保存并生效';
    state.etag = '';
    await pollNow();
  };

  $('btn-diagnose').onclick = async () => {
    const box = $('diagnose-result');
    box.classList.remove('hidden');
    box.textContent = '正在测试连通性与翻译结果…';
    try {
      const diag = await api('/api/diagnose', { method: 'POST', body: {} });
      box.textContent = diag.ok
        ? `✓ 诊断成功\n引擎：${diag.engine}\n代理：${diag.resolvedProxy || '直连'} (${diag.proxyMode})\n耗时：${diag.latencyMs} ms\n示例译文：${diag.sampleOutput}`
        : `✕ 诊断失败\n引擎：${diag.engine}\n代理：${diag.resolvedProxy || '直连'} (${diag.proxyMode})\n耗时：${diag.latencyMs} ms\n错误：${diag.error}`;
    } catch (err) {
      box.textContent = `✕ 诊断请求异常：${err.message}`;
    }
  };

  $('btn-clear-cache').onclick = async () => {
    const res = await api('/api/cache/clear', { method: 'POST', body: {} });
    $('cache-count').textContent = String(res.cacheCount ?? 0);
    state.etag = '';
    await pollNow();
  };

  const timeline = $('timeline');
  timeline.addEventListener('scroll', () => {
    const distanceFromBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
    state.stickToBottom = distanceFromBottom < 40;
    $('btn-jump-latest').classList.toggle('hidden', state.stickToBottom);
  });

  $('btn-jump-latest').onclick = () => {
    state.stickToBottom = true;
    timeline.scrollTop = timeline.scrollHeight;
    $('btn-jump-latest').classList.add('hidden');
  };

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollNow();
    else clearTimeout(state.pollTimer);
  });

  syncTheme();
  pollNow();
})();
