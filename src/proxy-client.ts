import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import {
  buildProxyUrl,
  scrubSecretsFromText,
  type ConfiguredProxyRoute,
  type ProxyProtocol,
} from './routes.js';
import { assertSafePublicUrl } from './ssrf.js';

export interface ProxyFetchOptions {
  url: string;
  route: ConfiguredProxyRoute;
  protocol?: ProxyProtocol;
  allowDualProtocolFallback?: boolean;
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  allRoutesForScrubbing?: readonly ConfiguredProxyRoute[];
}

export interface ProxyFetchResponse {
  requestedUrl: string;
  finalUrl: string;
  redirects: number;
  statusCode: number;
  contentType: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  bytesReceived: number;
  decompressedBytes: number;
  truncatedByByteLimit: boolean;
  latencyMs: number;
  protocolUsed: ProxyProtocol;
  protocolFallbackFrom?: ProxyProtocol;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const COUNTRY_ACCEPT_LANGUAGE: Record<string, string> = {
  US: 'en-US,en;q=0.9',
  GB: 'en-GB,en;q=0.9',
  CA: 'en-CA,en;q=0.9,fr-CA;q=0.7',
  AU: 'en-AU,en;q=0.9',
  DE: 'de-DE,de;q=0.9,en;q=0.8',
  FR: 'fr-FR,fr;q=0.9,en;q=0.8',
  JP: 'ja-JP,ja;q=0.9,en;q=0.8',
  KR: 'ko-KR,ko;q=0.9,en;q=0.8',
  BR: 'pt-BR,pt;q=0.9,en;q=0.8',
  ES: 'es-ES,es;q=0.9,en;q=0.8',
  IT: 'it-IT,it;q=0.9,en;q=0.8',
  NL: 'nl-NL,nl;q=0.9,en;q=0.8',
  SG: 'en-SG,en;q=0.9,zh-SG;q=0.7',
  HK: 'zh-HK,zh;q=0.9,en;q=0.8',
  TW: 'zh-TW,zh;q=0.9,en;q=0.8',
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function decompressBody(buffer: Buffer, contentEncoding?: string): Buffer {
  const enc = (contentEncoding ?? '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buffer;
  try {
    if (enc.includes('br')) return zlib.brotliDecompressSync(buffer);
    if (enc.includes('gzip')) return zlib.gunzipSync(buffer);
    if (enc.includes('deflate')) return zlib.inflateSync(buffer);
  } catch {
    return buffer;
  }
  return buffer;
}

function buildRequestHeaders(
  route: ConfiguredProxyRoute,
  customHeaders?: Record<string, string>,
): Record<string, string> {
  const country = route.metadata.countryCode;
  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': (country && COUNTRY_ACCEPT_LANGUAGE[country]) || 'en-US,en;q=0.9',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    Connection: 'close',
  };

  if (customHeaders) {
    for (const [k, v] of Object.entries(customHeaders)) {
      const lower = k.toLowerCase();
      if (lower === 'proxy-authorization' || lower === 'host' || lower === 'connection') continue;
      headers[k] = v;
    }
  }

  return headers;
}

function singleHopRequest(params: {
  targetUrl: URL;
  route: ConfiguredProxyRoute;
  protocol: ProxyProtocol;
  method: 'GET' | 'HEAD';
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
}): Promise<{
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  rawBuffer: Buffer;
  bytesReceived: number;
  truncatedByByteLimit: boolean;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const { targetUrl, route, protocol, method, headers, timeoutMs, maxBytes } = params;
    const isHttpsTarget = targetUrl.protocol === 'https:';
    const proxyUrl = buildProxyUrl(route, protocol);

    let req: http.ClientRequest;

    if (protocol === 'socks5') {
      const agent = new SocksProxyAgent(proxyUrl, { timeout: timeoutMs });
      const transport = isHttpsTarget ? https : http;
      req = transport.request(targetUrl, { method, headers, agent, timeout: timeoutMs });
    } else if (isHttpsTarget) {
      const agent = new HttpsProxyAgent(proxyUrl);
      req = https.request(targetUrl, { method, headers, agent, timeout: timeoutMs });
    } else {
      // Plain HTTP target via HTTP proxy: send absolute-URI request directly to proxy host:port
      const basicAuth = Buffer.from(`${route.username}:${route.password}`).toString('base64');
      req = http.request({
        host: route.host,
        port: route.port,
        method,
        path: targetUrl.toString(),
        headers: {
          ...headers,
          Host: targetUrl.host,
          'Proxy-Authorization': `Basic ${basicAuth}`,
        },
        timeout: timeoutMs,
      });
    }

    let settled = false;
    const finish = (err?: Error, value?: {
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      rawBuffer: Buffer;
      bytesReceived: number;
      truncatedByByteLimit: boolean;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (err) rejectPromise(err);
      else resolvePromise(value!);
    };

    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`Proxy request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    req.on('timeout', () => {
      req.destroy(new Error(`Proxy socket timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      finish(err);
    });

    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let bytesReceived = 0;
      let truncatedByByteLimit = false;

      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (bytesReceived + buf.length > maxBytes) {
          const remaining = Math.max(0, maxBytes - bytesReceived);
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
            bytesReceived += remaining;
          }
          truncatedByByteLimit = true;
          res.destroy();
          finish(undefined, {
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            rawBuffer: Buffer.concat(chunks),
            bytesReceived,
            truncatedByByteLimit,
          });
          return;
        }
        chunks.push(buf);
        bytesReceived += buf.length;
      });

      res.on('end', () => {
        finish(undefined, {
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          rawBuffer: Buffer.concat(chunks),
          bytesReceived,
          truncatedByByteLimit,
        });
      });

      res.on('error', (err) => {
        if (truncatedByByteLimit) return;
        finish(err);
      });
    });

    req.end();
  });
}

function isRetryableProxyHandshakeError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('connect response') ||
    lower.includes('econnreset') ||
    lower.includes('socket hang up') ||
    lower.includes('epipe') ||
    lower.includes('socks')
  );
}

/**
 * Performs an HTTP(S) request through a configured NanoIP residential proxy route,
 * supporting both SOCKS5H (remote DNS) and HTTP CONNECT with per-hop SSRF validation
 * and exact wire-byte metering.
 */
export async function fetchThroughProxy(options: ProxyFetchOptions): Promise<ProxyFetchResponse> {
  const primaryProtocol: ProxyProtocol = options.protocol ?? options.route.preferredProtocol;
  const canFallback =
    Boolean(options.allowDualProtocolFallback) &&
    !options.protocol &&
    options.route.supportsDualProtocol;

  try {
    return await executeProxyFetch(options, primaryProtocol);
  } catch (err) {
    const msg = (err as Error).message || String(err);
    if (canFallback && isRetryableProxyHandshakeError(msg)) {
      const fallbackProtocol: ProxyProtocol = primaryProtocol === 'socks5' ? 'http' : 'socks5';
      const fallbackRes = await executeProxyFetch(options, fallbackProtocol);
      return {
        ...fallbackRes,
        protocolFallbackFrom: primaryProtocol,
      };
    }
    throw err;
  }
}

async function executeProxyFetch(
  options: ProxyFetchOptions,
  protocol: ProxyProtocol,
): Promise<ProxyFetchResponse> {
  const method = options.method ?? 'GET';
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20000, 2000), 60000);
  const maxRedirects = Math.min(Math.max(options.maxRedirects ?? 5, 0), 10);
  const maxBytes = Math.min(Math.max(options.maxBytes ?? 2 * 1024 * 1024, 16384), 8 * 1024 * 1024);
  const routesToScrub = options.allRoutesForScrubbing ?? [options.route];

  let currentUrl = assertSafePublicUrl(options.url);
  const headers = buildRequestHeaders(options.route, options.headers);

  const startedAt = Date.now();
  let redirects = 0;
  let totalWireBytes = 0;

  try {
    while (true) {
      const hop = await singleHopRequest({
        targetUrl: currentUrl,
        route: options.route,
        protocol,
        method,
        headers,
        timeoutMs,
        maxBytes,
      });

      totalWireBytes += hop.bytesReceived;

      const locationHeader = hop.headers.location;
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
      if (REDIRECT_STATUSES.has(hop.statusCode) && location && redirects < maxRedirects) {
        const nextUrl = new URL(location, currentUrl);
        currentUrl = assertSafePublicUrl(nextUrl.toString());
        redirects += 1;
        continue;
      }

      const contentEncoding = Array.isArray(hop.headers['content-encoding'])
        ? hop.headers['content-encoding'][0]
        : hop.headers['content-encoding'];
      const decompressed = hop.truncatedByByteLimit
        ? hop.rawBuffer
        : decompressBody(hop.rawBuffer, contentEncoding);
      const rawContentType = Array.isArray(hop.headers['content-type'])
        ? hop.headers['content-type'][0]
        : hop.headers['content-type'];

      return {
        requestedUrl: options.url,
        finalUrl: currentUrl.toString(),
        redirects,
        statusCode: hop.statusCode,
        contentType: rawContentType ?? 'application/octet-stream',
        headers: hop.headers,
        body: decompressed.toString('utf8'),
        bytesReceived: totalWireBytes,
        decompressedBytes: decompressed.length,
        truncatedByByteLimit: hop.truncatedByByteLimit,
        latencyMs: Date.now() - startedAt,
        protocolUsed: protocol,
      };
    }
  } catch (err) {
    const safeMessage = scrubSecretsFromText((err as Error).message || String(err), routesToScrub);
    throw new Error(safeMessage);
  }
}

export async function fetchDirectJson<T>(url: string, timeoutMs = 10000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'nanoip-residential-mcp/0.1.0 (+https://www.nanoip.net)',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}
