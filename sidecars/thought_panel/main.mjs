import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { ThoughtService } from './service.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const service = new ThoughtService();
const app = new SidecarApp();

function readStatic(filename) {
  return readFileSync(join(__dirname, filename), 'utf8');
}

function resolveConvId(data) {
  return data?.conversationId || app.config.conversationId || '';
}

app.page('/', () => new Response(readStatic('index.html'), { contentType: 'text/html; charset=utf-8' }));
app.page('/styles.css', () => new Response(readStatic('styles.css'), { contentType: 'text/css; charset=utf-8' }));
app.page('/app.js', () => new Response(readStatic('app.js'), { contentType: 'application/javascript; charset=utf-8' }));

app.api(
  '/api/thoughts',
  (data) => service.getThoughtsSnapshot(resolveConvId(data), { clientEtag: data?.etag || '' }),
  'GET'
);

app.api('/api/config', () => service.getConfig(), 'GET');
app.api('/api/config', (data) => service.updateConfig(data), 'POST');

app.api(
  '/api/retranslate',
  (data) =>
    service.retranslate({
      conversationId: resolveConvId(data),
      stepIndex: data?.stepIndex,
      all: Boolean(data?.all),
    }),
  'POST'
);

app.api('/api/diagnose', () => service.diagnose(), 'POST');
app.api('/api/cache/clear', () => service.clearCache(), 'POST');

app.run();
