import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const SYSTEM_PROXY_TTL_MS = 30_000;

let cachedSystemProxy = { value: null, at: 0 };

/**
 * Normalizes a raw proxy setting string (e.g. `127.0.0.1:7890` or
 * `http=127.0.0.1:7890;https=127.0.0.1:7890`) into an `http(s)://...` URL.
 */
export function normalizeProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!candidate) return null;

  // Handle Windows WinINET multi-scheme syntax (`http=...;https=...`).
  if (candidate.includes('=') && !candidate.includes('://')) {
    const parts = candidate.split(';').map((s) => s.trim()).filter(Boolean);
    const kv = {};
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        kv[part.slice(0, idx).toLowerCase()] = part.slice(idx + 1).trim();
      }
    }
    candidate = kv.https || kv.http || kv.socks || '';
    if (!candidate) return null;
  }

  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `http://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Detects an active system HTTP/HTTPS proxy from environment variables or
 * (on Windows) HKCU Internet Settings. Cached for 30s and never throws.
 */
export function detectSystemProxy() {
  const now = Date.now();
  if (now - cachedSystemProxy.at < SYSTEM_PROXY_TTL_MS) {
    return cachedSystemProxy.value;
  }

  let detected = null;
  const envKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  for (const key of envKeys) {
    const val = normalizeProxyUrl(process.env[key]);
    if (val) {
      detected = val;
      break;
    }
  }

  if (!detected && process.platform === 'win32') {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: 1500, windowsHide: true }
      );
      const enableMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(out);
      const enabled = enableMatch ? parseInt(enableMatch[1], 16) === 1 : false;
      if (enabled) {
        const serverMatch = /ProxyServer\s+REG_SZ\s+(.+)/.exec(out);
        if (serverMatch) {
          detected = normalizeProxyUrl(serverMatch[1]);
        }
      }
    } catch {
      // Ignore registry read failures
    }
  }

  cachedSystemProxy = { value: detected, at: now };
  return detected;
}

/**
 * Resolves the effective proxy URL for a given target URL and proxy config.
 * Loopback targets always bypass proxies.
 */
export function resolveProxyUrl(proxyConfig, targetUrl) {
  try {
    const parsedTarget = new URL(targetUrl);
    if (LOOPBACK_HOSTS.has(parsedTarget.hostname.toLowerCase())) {
      return null;
    }
  } catch {
    return null;
  }

  const mode = proxyConfig?.mode || 'auto';
  if (mode === 'off') return null;
  if (mode === 'manual') return normalizeProxyUrl(proxyConfig?.url);
  return detectSystemProxy();
}

function readResponse(res, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    res.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy(new Error('Response exceeded size limit'));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => {
      resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    });
    res.on('error', reject);
  });
}

function openConnectTunnel(proxyUrl, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const transport = proxy.protocol === 'https:' ? https : http;
    const req = transport.request({
      host: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: {
        Host: `${targetHost}:${targetPort}`,
      },
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Proxy CONNECT timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    req.on('connect', (res, socket) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    req.end();
  });
}

/**
 * Zero-dependency HTTP/HTTPS client with optional HTTP CONNECT proxy support.
 * Redirects are never followed automatically for security.
 */
export async function httpRequest(
  targetUrl,
  { method = 'GET', headers = {}, body = null, timeoutMs = 8000, proxyConfig = { mode: 'auto' } } = {}
) {
  const url = new URL(targetUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${url.protocol}`);
  }

  const proxyUrl = resolveProxyUrl(proxyConfig, targetUrl);
  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const reqHeaders = {
    'User-Agent': 'Antigravity-ThoughtCN/1.0',
    ...headers,
  };
  if (payload && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
    reqHeaders['Content-Length'] = String(payload.length);
  }

  // Direct HTTP/HTTPS request when no proxy applies
  if (!proxyUrl) {
    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const req = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method,
          headers: reqHeaders,
        },
        (res) => readResponse(res).then(resolve, reject)
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  // Proxied plain HTTP request using absolute-form URI
  if (url.protocol === 'http:') {
    const proxy = new URL(proxyUrl);
    return new Promise((resolve, reject) => {
      const transport = proxy.protocol === 'https:' ? https : http;
      const req = transport.request(
        {
          hostname: proxy.hostname,
          port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
          method,
          path: targetUrl,
          headers: {
            ...reqHeaders,
            Host: url.host,
          },
        },
        (res) => readResponse(res).then(resolve, reject)
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Proxy request timeout after ${timeoutMs}ms`));
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  // Proxied HTTPS request via HTTP CONNECT + TLS upgrade
  const targetPort = Number(url.port) || 443;
  const socket = await openConnectTunnel(proxyUrl, url.hostname, targetPort, timeoutMs);
  const tlsSocket = tls.connect({
    socket,
    servername: url.hostname,
  });

  return new Promise((resolve, reject) => {
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = () => tlsSocket;

    const req = https.request(
      {
        hostname: url.hostname,
        port: targetPort,
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        agent,
      },
      (res) => readResponse(res).then(resolve, reject)
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Tunneled HTTPS request timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
