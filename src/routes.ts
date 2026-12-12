import { existsSync, readFileSync } from 'node:fs';
import { lookupAsn, normalizeAsnNumber, normalizeCountryCode } from './catalog.js';

export type ProxyProtocol = 'http' | 'socks5';

export interface ParsedRouteMetadata {
  countryCode?: string;
  asn?: number;
  asnLabel?: string;
  asnOrg?: string;
  asnVerified?: boolean;
  asnCellular?: boolean;
  gatewayNode?: string;
  sessionId?: string;
  stickyMinutes?: number;
  sessionMode: 'sticky' | 'rotating' | 'unknown';
}

export interface ConfiguredProxyRoute {
  alias: string;
  source: 'NANOIP_PROXY' | 'NANOIP_PROXIES' | 'NANOIP_PROXY_FILE';
  host: string;
  port: number;
  username: string;
  password: string;
  preferredProtocol: ProxyProtocol;
  supportsDualProtocol: boolean;
  metadata: ParsedRouteMetadata;
}

export interface RedactedProxyRoute {
  alias: string;
  source: ConfiguredProxyRoute['source'];
  endpoint: string;
  usernameMasked: string;
  preferredProtocol: ProxyProtocol;
  supportsDualProtocol: boolean;
  metadata: ParsedRouteMetadata;
}

export interface RouteSelector {
  route?: string;
  country?: string;
  asn?: number | string;
}

/**
 * Parses read-only routing tags embedded in NanoIP extracted dynamic residential usernames.
 * Example pattern: `<accountId>_g-US_r-7018_f-arn_sid-495201746_l-30`
 *
 * IMPORTANT: NanoIP routes are issued by the NanoIP backend/dashboard extraction API.
 * This parser NEVER mutates credentials; it only reads tags for route indexing & transparency.
 */
export function parseNanoIpUsername(username: string): ParsedRouteMetadata {
  const countryMatch = /(?:^|_)g-([A-Za-z]{2})(?=_|$)/i.exec(username);
  const asnMatch = /(?:^|_)r-(\d+)(?=_|$)/i.exec(username);
  const nodeMatch = /(?:^|_)f-([A-Za-z0-9-]+)(?=_|$)/i.exec(username);
  const sidMatch = /(?:^|_)sid-([A-Za-z0-9-]+)(?=_|$)/i.exec(username);
  const ttlMatch = /(?:^|_)l-(\d+)(?=_|$)/i.exec(username);

  const countryCode = countryMatch ? countryMatch[1].toUpperCase() : undefined;
  const asn = asnMatch ? Number.parseInt(asnMatch[1], 10) : undefined;
  const catalogMatch = asn ? lookupAsn(asn, countryCode) : undefined;
  const gatewayNode = nodeMatch ? nodeMatch[1] : undefined;
  const sessionId = sidMatch ? sidMatch[1] : undefined;
  const stickyMinutes = ttlMatch ? Number.parseInt(ttlMatch[1], 10) : undefined;

  let sessionMode: ParsedRouteMetadata['sessionMode'] = 'unknown';
  if (sessionId || (stickyMinutes !== undefined && stickyMinutes > 0)) {
    sessionMode = 'sticky';
  } else if (countryCode || asn || gatewayNode) {
    sessionMode = 'rotating';
  }

  return {
    countryCode,
    asn,
    asnLabel: asn ? `AS${asn}` : undefined,
    asnOrg: catalogMatch?.org,
    asnVerified: catalogMatch?.verified,
    asnCellular: catalogMatch?.cellular,
    gatewayNode,
    sessionId,
    stickyMinutes,
    sessionMode,
  };
}

/**
 * Masks the account-identifier prefix while preserving routing metadata tags (`_g-`, `_r-`, `_l-`, etc.)
 * so credentials are never exposed verbatim in LLM context or logs.
 */
export function maskUsername(username: string): string {
  const tagStart = username.search(/_(g|r|f|sid|l)-/i);
  if (tagStart > 0) {
    const prefix = username.slice(0, tagStart);
    const suffix = username.slice(tagStart);
    const visible = prefix.length > 3 ? prefix.slice(0, 3) : prefix.slice(0, 1);
    return `${visible}***${suffix}`;
  }
  if (username.length <= 4) return '***';
  return `${username.slice(0, 2)}***${username.slice(-2)}`;
}

export function scrubSecretsFromText(text: string, routes: readonly ConfiguredProxyRoute[]): string {
  let scrubbed = text;
  for (const route of routes) {
    if (route.password) {
      scrubbed = scrubbed.split(route.password).join('***');
      const encodedPass = encodeURIComponent(route.password);
      if (encodedPass !== route.password) {
        scrubbed = scrubbed.split(encodedPass).join('***');
      }
    }
    if (route.username) {
      const masked = maskUsername(route.username);
      scrubbed = scrubbed.split(route.username).join(masked);
      const encodedUser = encodeURIComponent(route.username);
      if (encodedUser !== route.username) {
        scrubbed = scrubbed.split(encodedUser).join(masked);
      }
    }
  }
  return scrubbed;
}

export function redactRoute(route: ConfiguredProxyRoute): RedactedProxyRoute {
  return {
    alias: route.alias,
    source: route.source,
    endpoint: `${route.host}:${route.port}`,
    usernameMasked: maskUsername(route.username),
    preferredProtocol: route.preferredProtocol,
    supportsDualProtocol: route.supportsDualProtocol,
    metadata: route.metadata,
  };
}

export function buildProxyUrl(route: ConfiguredProxyRoute, protocol?: ProxyProtocol): string {
  const proto = protocol ?? route.preferredProtocol;
  const scheme = proto === 'socks5' ? 'socks5h' : 'http';
  const auth = `${encodeURIComponent(route.username)}:${encodeURIComponent(route.password)}`;
  return `${scheme}://${auth}@${route.host}:${route.port}`;
}

export function buildRedactedProxySnippet(route: ConfiguredProxyRoute, protocol?: ProxyProtocol) {
  const proto = protocol ?? route.preferredProtocol;
  const scheme = proto === 'socks5' ? 'socks5h' : 'http';
  const maskedUser = maskUsername(route.username);
  const redactedUrl = `${scheme}://${maskedUser}:<YOUR_PASSWORD>@${route.host}:${route.port}`;
  return {
    protocol: proto,
    proxyUrlRedacted: redactedUrl,
    curl: `curl -x "${redactedUrl}" https://api.ipify.org?format=json`,
    pythonHttpx: `httpx.get("https://api.ipify.org?format=json", proxy="${redactedUrl}")`,
    playwright: `{ server: "${proto === 'socks5' ? 'socks5' : 'http'}://${route.host}:${route.port}", username: "${maskedUser}", password: "<YOUR_PASSWORD>" }`,
  };
}

function normalizeDefaultProtocol(raw?: string): ProxyProtocol {
  if (raw && raw.trim().toLowerCase().startsWith('http')) return 'http';
  return 'socks5';
}

function isNanoIpDualProtocolGateway(host: string, port: number): boolean {
  const lower = host.toLowerCase();
  return (lower === 'gateway.nanoip.net' || lower.endsWith('.nanoip.net')) && port === 1111;
}

/**
 * Parses a single proxy route string in any common NanoIP / standard export format:
 * - `gateway.nanoip.net:1111:username:password`
 * - `http://username:password@gateway.nanoip.net:1111`
 * - `socks5://username:password@gateway.nanoip.net:1111`
 * - `socks5h://username:password@gateway.nanoip.net:1111`
 * - `username:password@gateway.nanoip.net:1111`
 */
export function parseProxyRouteString(
  rawInput: string,
  options: {
    alias?: string;
    source: ConfiguredProxyRoute['source'];
    defaultProtocol?: ProxyProtocol;
  },
): ConfiguredProxyRoute {
  const raw = rawInput.trim();
  if (!raw) {
    throw new Error('Proxy route string is empty.');
  }

  const defaultProtocol = options.defaultProtocol ?? 'socks5';
  let host: string;
  let port: number;
  let username: string;
  let password: string;
  let preferredProtocol: ProxyProtocol = defaultProtocol;

  const schemeMatch = /^(https?|socks5h?):\/\//i.exec(raw);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    preferredProtocol = scheme.startsWith('socks') ? 'socks5' : 'http';
    // Node's URL parser handles http/https/socks5/socks5h URLs reliably
    const parsed = new URL(raw);
    if (!parsed.hostname || !parsed.port) {
      throw new Error(`Invalid proxy URL: missing host or port.`);
    }
    host = parsed.hostname;
    port = Number.parseInt(parsed.port, 10);
    username = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
  } else if (raw.includes('@')) {
    const atIdx = raw.lastIndexOf('@');
    const authPart = raw.slice(0, atIdx);
    const hostPortPart = raw.slice(atIdx + 1);
    const authColon = authPart.indexOf(':');
    const hostColon = hostPortPart.lastIndexOf(':');
    if (authColon <= 0 || hostColon <= 0) {
      throw new Error('Invalid user:pass@host:port proxy format.');
    }
    username = authPart.slice(0, authColon);
    password = authPart.slice(authColon + 1);
    host = hostPortPart.slice(0, hostColon);
    port = Number.parseInt(hostPortPart.slice(hostColon + 1), 10);
  } else {
    // NanoIP Console 4-part export: host:port:username:password
    // Split at the first 3 colons so passwords containing ':' are preserved intact.
    const c1 = raw.indexOf(':');
    const c2 = c1 >= 0 ? raw.indexOf(':', c1 + 1) : -1;
    const c3 = c2 >= 0 ? raw.indexOf(':', c2 + 1) : -1;
    if (c1 <= 0 || c2 <= c1 + 1 || c3 <= c2 + 1) {
      throw new Error(
        'Unrecognized proxy route format. Expected "host:port:username:password", "http://user:pass@host:port", or "socks5h://user:pass@host:port".',
      );
    }
    host = raw.slice(0, c1).trim();
    port = Number.parseInt(raw.slice(c1 + 1, c2).trim(), 10);
    username = raw.slice(c2 + 1, c3).trim();
    password = raw.slice(c3 + 1).trim();
  }

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid proxy host or port number.');
  }
  if (!username || !password) {
    throw new Error('Proxy route must include both username and password.');
  }

  const metadata = parseNanoIpUsername(username);
  const autoAlias = buildAutoAlias(metadata);
  const alias = options.alias?.trim() || autoAlias;

  return {
    alias,
    source: options.source,
    host,
    port,
    username,
    password,
    preferredProtocol,
    supportsDualProtocol: isNanoIpDualProtocolGateway(host, port),
    metadata,
  };
}

function buildAutoAlias(metadata: ParsedRouteMetadata): string {
  const parts: string[] = [];
  if (metadata.countryCode) parts.push(metadata.countryCode.toLowerCase());
  if (metadata.asn) parts.push(`as${metadata.asn}`);
  if (metadata.stickyMinutes) parts.push(`${metadata.stickyMinutes}m`);
  return parts.length > 0 ? parts.join('-') : 'route';
}

function deduplicateAlias(desired: string, used: Set<string>): string {
  const base = desired.toLowerCase();
  if (!used.has(base)) {
    used.add(base);
    return desired;
  }
  let idx = 2;
  while (used.has(`${base}-${idx}`)) {
    idx += 1;
  }
  const unique = `${desired}-${idx}`;
  used.add(unique.toLowerCase());
  return unique;
}

function parseRouteListText(
  content: string,
  source: ConfiguredProxyRoute['source'],
  defaultProtocol: ProxyProtocol,
  usedAliases: Set<string>,
): ConfiguredProxyRoute[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  // JSON object or array
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    const routes: ConfiguredProxyRoute[] = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && item.trim()) {
          const r = parseProxyRouteString(item, { source, defaultProtocol });
          r.alias = deduplicateAlias(r.alias, usedAliases);
          routes.push(r);
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const rawProxy = String(rec.proxy ?? rec.url ?? rec.route ?? '');
          if (!rawProxy.trim()) continue;
          const explicitAlias = typeof rec.alias === 'string' ? rec.alias : typeof rec.name === 'string' ? rec.name : undefined;
          const r = parseProxyRouteString(rawProxy, { alias: explicitAlias, source, defaultProtocol });
          r.alias = deduplicateAlias(r.alias, usedAliases);
          routes.push(r);
        }
      }
      return routes;
    }
    if (parsed && typeof parsed === 'object') {
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof val !== 'string' || !val.trim()) continue;
        const r = parseProxyRouteString(val, { alias: key, source, defaultProtocol });
        r.alias = deduplicateAlias(r.alias, usedAliases);
        routes.push(r);
      }
      return routes;
    }
  }

  // Delimited text lines (newline or semicolon separated), supporting optional `alias=route`
  const entries = trimmed
    .split(/\r?\n|;/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  const routes: ConfiguredProxyRoute[] = [];
  for (const entry of entries) {
    // Detect `alias=...` only when `=` appears before any `://` and before `:`
    const eqIdx = entry.indexOf('=');
    const colonIdx = entry.indexOf(':');
    let explicitAlias: string | undefined;
    let routePart = entry;
    if (eqIdx > 0 && (colonIdx === -1 || eqIdx < colonIdx)) {
      explicitAlias = entry.slice(0, eqIdx).trim();
      routePart = entry.slice(eqIdx + 1).trim();
    }
    if (!routePart) continue;
    const r = parseProxyRouteString(routePart, { alias: explicitAlias, source, defaultProtocol });
    r.alias = deduplicateAlias(r.alias, usedAliases);
    routes.push(r);
  }
  return routes;
}

export interface RouteLoadResult {
  routes: ConfiguredProxyRoute[];
  warnings: string[];
}

/**
 * Loads all configured NanoIP dynamic residential routes from environment variables
 * and (if configured) hot-reloads `NANOIP_PROXY_FILE`.
 */
export function loadConfiguredRoutes(env: NodeJS.ProcessEnv = process.env): RouteLoadResult {
  const defaultProtocol = normalizeDefaultProtocol(env.NANOIP_DEFAULT_PROTOCOL);
  const routes: ConfiguredProxyRoute[] = [];
  const warnings: string[] = [];
  const usedAliases = new Set<string>();

  const singleRaw = env.NANOIP_PROXY?.trim() || env.NANOIP_PROXY_URL?.trim();
  if (singleRaw) {
    try {
      const route = parseProxyRouteString(singleRaw, {
        alias: env.NANOIP_PROXY_ALIAS?.trim() || 'default',
        source: 'NANOIP_PROXY',
        defaultProtocol,
      });
      route.alias = deduplicateAlias(route.alias, usedAliases);
      routes.push(route);
    } catch (err) {
      warnings.push(`Failed to parse NANOIP_PROXY: ${(err as Error).message}`);
    }
  }

  const multiRaw = env.NANOIP_PROXIES?.trim();
  if (multiRaw) {
    try {
      const parsed = parseRouteListText(multiRaw, 'NANOIP_PROXIES', defaultProtocol, usedAliases);
      routes.push(...parsed);
    } catch (err) {
      warnings.push(`Failed to parse NANOIP_PROXIES: ${(err as Error).message}`);
    }
  }

  const filePath = env.NANOIP_PROXY_FILE?.trim();
  if (filePath) {
    if (!existsSync(filePath)) {
      warnings.push(`NANOIP_PROXY_FILE does not exist: ${filePath}`);
    } else {
      try {
        const content = readFileSync(filePath, 'utf8');
        const parsed = parseRouteListText(content, 'NANOIP_PROXY_FILE', defaultProtocol, usedAliases);
        routes.push(...parsed);
      } catch (err) {
        warnings.push(`Failed to load NANOIP_PROXY_FILE (${filePath}): ${(err as Error).message}`);
      }
    }
  }

  return { routes, warnings };
}

export function resolveRoute(
  routes: readonly ConfiguredProxyRoute[],
  selector: RouteSelector = {},
): { ok: true; route: ConfiguredProxyRoute } | { ok: false; error: string } {
  if (routes.length === 0) {
    return {
      ok: false,
      error: [
        'No NanoIP Dynamic Residential routes are configured in this MCP session.',
        'NanoIP dynamic routes must be extracted in the NanoIP Dashboard (or via NanoIP Platform MCP) and provided via one of:',
        '  1) NANOIP_PROXY="gateway.nanoip.net:1111:<extracted_username>:<password>"',
        '  2) NANOIP_PROXIES=\'{"us-att":"gateway.nanoip.net:1111:...","uk-bt":"gateway.nanoip.net:1111:..."}\'',
        '  3) NANOIP_PROXY_FILE="/path/to/nanoip-routes.txt" (hot-reloaded on every call)',
        'Need a test route? Start with 1 GB ($4.50, $0 fee, no KYC): https://app.nanoip.net/dashboard/purchase',
      ].join('\n'),
    };
  }

  const requestedAlias = selector.route?.trim().toLowerCase();
  const requestedCountry = normalizeCountryCode(selector.country);
  const requestedAsn = normalizeAsnNumber(selector.asn);

  if (requestedAlias) {
    const byAlias = routes.find((r) => r.alias.toLowerCase() === requestedAlias);
    if (byAlias) return { ok: true, route: byAlias };
    const available = routes
      .map((r) => `${r.alias} (${r.metadata.countryCode ?? '?'}${r.metadata.asnLabel ? `/${r.metadata.asnLabel}` : ''})`)
      .join(', ');
    return {
      ok: false,
      error: `Route alias "${selector.route}" was not found. Configured routes: ${available}.`,
    };
  }

  if (requestedCountry || requestedAsn) {
    const matched = routes.find((r) => {
      const countryOk = !requestedCountry || r.metadata.countryCode === requestedCountry;
      const asnOk = !requestedAsn || r.metadata.asn === requestedAsn;
      return countryOk && asnOk;
    });
    if (matched) return { ok: true, route: matched };

    const targetDesc = [
      requestedCountry ? `country=${requestedCountry}` : null,
      requestedAsn ? `asn=AS${requestedAsn}` : null,
    ]
      .filter(Boolean)
      .join(', ');
    const available = routes
      .map((r) => `${r.alias} (${r.metadata.countryCode ?? '?'}${r.metadata.asnLabel ? `/${r.metadata.asnLabel}` : ''})`)
      .join(', ');
    return {
      ok: false,
      error: [
        `No extracted route matches (${targetDesc}).`,
        `Currently configured routes: ${available}.`,
        'Note: NanoIP routes are issued per extracted line and cannot be locally rewritten to another country/ASN.',
        'Extract a route for that country/ASN in the NanoIP Dashboard (or NanoIP Platform MCP) and add it to NANOIP_PROXIES or NANOIP_PROXY_FILE.',
      ].join('\n'),
    };
  }

  return { ok: true, route: routes[0] };
}
