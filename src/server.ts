import { isIP } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  compareResidentialProxyCosts,
  getAsnCatalog,
  lookupAsn,
  RESIDENTIAL_COMPETITOR_IDS,
  searchCarrierAsns,
  type ResidentialCompetitorId,
} from './catalog.js';
import { detectAccessChallenge, extractHtmlContent } from './markdown.js';
import { fetchDirectJson, fetchThroughProxy } from './proxy-client.js';
import {
  buildRedactedProxySnippet,
  loadConfiguredRoutes,
  redactRoute,
  resolveRoute,
  type ConfiguredProxyRoute,
  type ProxyProtocol,
} from './routes.js';
import { buildGeoSearchUrl, parseBingResults, parseDuckDuckGoResults, type SearchEngine } from './search.js';
import { isPrivateOrReservedIp } from './ssrf.js';

export const SERVER_NAME = 'nanoip-residential-mcp';
export const SERVER_VERSION = '0.1.0';

function jsonToolResponse(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    isError,
  };
}

interface RipeStatPrefixOverview {
  data?: {
    resource?: string;
    announced?: boolean;
    asns?: Array<{ asn?: number | string; holder?: string }>;
  };
}

async function lookupExitBgp(ip: string): Promise<{
  ok: boolean;
  asn?: number;
  asnLabel?: string;
  holder?: string;
  prefix?: string;
  announced?: boolean;
  catalogOrg?: string;
}> {
  try {
    const ripe = await fetchDirectJson<RipeStatPrefixOverview>(
      `https://stat.ripe.net/data/prefix-overview/data.json?resource=${encodeURIComponent(ip)}`,
      8000,
    );
    const firstAsn = ripe.data?.asns?.[0];
    const asnNum =
      firstAsn?.asn !== undefined ? Number.parseInt(String(firstAsn.asn).replace(/^AS/i, ''), 10) : undefined;
    const validAsn = asnNum && Number.isInteger(asnNum) ? asnNum : undefined;
    const catalogMatch = validAsn ? lookupAsn(validAsn) : undefined;
    return {
      ok: Boolean(validAsn || ripe.data?.resource),
      asn: validAsn,
      asnLabel: validAsn ? `AS${validAsn}` : undefined,
      holder: firstAsn?.holder,
      prefix: ripe.data?.resource,
      announced: Boolean(ripe.data?.announced),
      catalogOrg: catalogMatch?.org,
    };
  } catch {
    return { ok: false };
  }
}

async function discoverExitIp(
  route: ConfiguredProxyRoute,
  protocol: ProxyProtocol,
  timeoutMs: number,
  allRoutes: readonly ConfiguredProxyRoute[],
): Promise<{
  ok: boolean;
  protocol: ProxyProtocol;
  exitIp?: string;
  latencyMs: number;
  bytesReceived: number;
  error?: string;
}> {
  const started = Date.now();
  try {
    const res = await fetchThroughProxy({
      url: 'https://api.ipify.org?format=json',
      route,
      protocol,
      timeoutMs,
      maxRedirects: 2,
      maxBytes: 16384,
      allRoutesForScrubbing: allRoutes,
    });
    if (res.statusCode === 200) {
      const parsed = JSON.parse(res.body) as { ip?: string };
      if (parsed.ip && isIP(parsed.ip.trim())) {
        return {
          ok: true,
          protocol,
          exitIp: parsed.ip.trim(),
          latencyMs: res.latencyMs,
          bytesReceived: res.bytesReceived,
        };
      }
    }
    throw new Error(`Unexpected response from ipify (HTTP ${res.statusCode})`);
  } catch (primaryErr) {
    // Fallback to ifconfig.me/ip if ipify is unreachable from exit
    try {
      const fallbackRes = await fetchThroughProxy({
        url: 'https://ifconfig.me/ip',
        route,
        protocol,
        timeoutMs,
        maxRedirects: 2,
        maxBytes: 16384,
        allRoutesForScrubbing: allRoutes,
      });
      const trimmed = fallbackRes.body.trim();
      if (fallbackRes.statusCode === 200 && isIP(trimmed)) {
        return {
          ok: true,
          protocol,
          exitIp: trimmed,
          latencyMs: fallbackRes.latencyMs,
          bytesReceived: fallbackRes.bytesReceived,
        };
      }
      return {
        ok: false,
        protocol,
        latencyMs: Date.now() - started,
        bytesReceived: fallbackRes.bytesReceived,
        error: `${(primaryErr as Error).message}; fallback HTTP ${fallbackRes.statusCode}`,
      };
    } catch {
      return {
        ok: false,
        protocol,
        latencyMs: Date.now() - started,
        bytesReceived: 0,
        error: (primaryErr as Error).message,
      };
    }
  }
}

export function createResidentialMcpServer(env: NodeJS.ProcessEnv = process.env): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // ─── Tool 1: search_carrier_asns (L0 Free) ──────────────────────────────────
  server.registerTool(
    'search_carrier_asns',
    {
      title: 'Search NanoIP Residential Carrier ASNs',
      description:
        'Search NanoIP’s bundled 33-country / 1,390-ASN hard-filter residential carrier directory (no credentials required). Filter by country (ISO2 or name, e.g. US, GB, DE, BR, JP), carrier name or ASN number (e.g. "Comcast", "AT&T", "T-Mobile", "7018"), verified BGP flagship status, or cellular status.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        country: z
          .string()
          .optional()
          .describe('ISO2 country code or name (e.g. "US", "GB", "DE", "BR", "JP", "united-states").'),
        query: z
          .string()
          .optional()
          .describe('ASN number (e.g. "7018" or "AS7018") or carrier name keyword (e.g. "Comcast", "T-Mobile", "Claro").'),
        verified_only: z
          .boolean()
          .optional()
          .describe('When true, returns only the 8 RIPEstat BGP-audited flagship ASNs.'),
        cellular_only: z
          .boolean()
          .optional()
          .describe('When true, returns only verified cellular/5G carrier ASNs (e.g. US T-Mobile AS21928).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum number of ASN rows to return (default 25, max 100).'),
      },
    },
    async ({ country, query, verified_only, cellular_only, limit }) => {
      const result = searchCarrierAsns({
        country,
        query,
        verifiedOnly: verified_only,
        cellularOnly: cellular_only,
        limit,
      });
      return jsonToolResponse({
        ...result,
        note: 'Hard-filter ASN targeting is available on NanoIP Dynamic Residential routes extracted in the NanoIP Dashboard (or NanoIP Platform MCP) at $0 extra fee ($4.50 -> $1.50/GB, 30-360d validity).',
        directoryUrl: 'https://www.nanoip.net/tools/residential-asn-directory',
      });
    },
  );

  // ─── Tool 2: check_native_ip (L0 Free) ──────────────────────────────────────
  server.registerTool(
    'check_native_ip',
    {
      title: 'Check Native IP & BGP ASN (4-Layer Audit)',
      description:
        'Run NanoIP’s live 4-layer Native IP & ASN audit on any public IPv4 or IPv6 address (no proxy credentials required): RIR RDAP registration country, RIPEstat BGP origin ASN/prefix, IP geolocation consensus, and PTR/rDNS record.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        ip: z.string().min(3).max(64).describe('Public IPv4 or IPv6 address to audit (e.g. "104.5.234.98").'),
      },
    },
    async ({ ip }) => {
      const cleaned = ip.trim();
      if (!isIP(cleaned) || isPrivateOrReservedIp(cleaned)) {
        return jsonToolResponse(
          {
            error: 'invalid_ip',
            message: 'Please provide a valid public IPv4 or IPv6 address. Private/loopback/reserved IPs cannot be audited.',
          },
          true,
        );
      }

      try {
        const audit = await fetchDirectJson<Record<string, unknown>>(
          `https://www.nanoip.net/api/tools/ip-check?ip=${encodeURIComponent(cleaned)}`,
          12000,
        );
        return jsonToolResponse({
          ...audit,
          toolUrl: `https://www.nanoip.net/tools/ip-native-checker`,
        });
      } catch (err) {
        return jsonToolResponse(
          {
            error: 'audit_failed',
            message: `Failed to reach NanoIP Native IP Checker API: ${(err as Error).message}`,
          },
          true,
        );
      }
    },
  );

  // ─── Tool 3: compare_proxy_cost (L0 Free) ───────────────────────────────────
  server.registerTool(
    'compare_proxy_cost',
    {
      title: 'Compare Dynamic Residential Proxy Costs',
      description:
        'Calculate and compare real multi-month dynamic residential proxy spend between NanoIP ($4.50 -> $1.50/GB, 30-360d validity, $0 payment fee, no KYC) and up to 6 major providers (IPFoxy, AdsPower Built-In, Decodo, Oxylabs, Bright Data, IPRoyal). No credentials required.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        monthly_gb: z.number().min(0.5).max(50000).describe('Average monthly residential proxy traffic in GB (e.g. 20, 100, 500).'),
        horizon_days: z
          .number()
          .int()
          .min(30)
          .max(360)
          .optional()
          .describe('Budget window in days (30 to 360; default 180). Captures 30-day resets and package expiries.'),
        competitors: z
          .array(z.enum(['ipfoxy', 'adspower', 'decodo', 'oxylabs', 'brightdata', 'iproyal']))
          .optional()
          .describe('Optional subset of competitors to compare. Defaults to all 6 providers.'),
      },
    },
    async ({ monthly_gb, horizon_days, competitors }) => {
      const validCompetitors = competitors as ResidentialCompetitorId[] | undefined;
      const report = compareResidentialProxyCosts({
        monthlyGb: monthly_gb,
        horizonDays: horizon_days ?? 180,
        competitors: validCompetitors?.length ? validCompetitors : [...RESIDENTIAL_COMPETITOR_IDS],
      });
      return jsonToolResponse(report);
    },
  );

  // ─── Tool 4: list_configured_routes (L1) ────────────────────────────────────
  server.registerTool(
    'list_configured_routes',
    {
      title: 'List Configured NanoIP Residential Routes',
      description:
        'Inspect all pre-extracted NanoIP dynamic residential routes loaded from NANOIP_PROXY, NANOIP_PROXIES, or NANOIP_PROXY_FILE (hot-reloaded). Shows redacted credentials, endpoint dual-protocol capability, and auto-parsed country/ASN/sticky-session metadata.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {},
    },
    async () => {
      const { routes, warnings } = loadConfiguredRoutes(env);
      const catalog = getAsnCatalog();
      return jsonToolResponse({
        server: SERVER_NAME,
        version: SERVER_VERSION,
        routeCount: routes.length,
        routes: routes.map(redactRoute),
        warnings,
        architectureNote:
          'NanoIP dynamic residential routes are extracted via the NanoIP Dashboard (or NanoIP Platform MCP) rather than locally mutating usernames. To add a new country or carrier ASN, extract a route and add it to NANOIP_PROXIES or NANOIP_PROXY_FILE.',
        supportedCatalog: {
          countries: catalog.totalCountries,
          asns: catalog.totalAsns,
          gateway: catalog.gateway,
          protocols: catalog.protocols,
        },
      });
    },
  );

  // ─── Tool 5: verify_proxy_exit (L1) ─────────────────────────────────────────
  server.registerTool(
    'verify_proxy_exit',
    {
      title: 'Verify Residential Proxy Exit IP & BGP ASN',
      description:
        'Live-test a configured NanoIP residential route over HTTP, SOCKS5H, or both protocols. Verifies the real exit IP, checks live RIPEstat BGP Origin ASN against the route’s hard-filtered _r-<ASN> tag, optionally runs a 4-layer Native IP audit, and outputs redacted curl/httpx/Playwright snippets.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        route: z.string().optional().describe('Configured route alias (see list_configured_routes).'),
        country: z.string().optional().describe('Select a configured route matching this ISO2 country code (e.g. "US").'),
        asn: z.union([z.number().int().positive(), z.string()]).optional().describe('Select a configured route matching this ASN (e.g. 7018 or "AS7018").'),
        protocol: z
          .enum(['http', 'socks5', 'both'])
          .optional()
          .describe('Protocol to verify: "http", "socks5" (SOCKS5H remote DNS), or "both" (tests dual-protocol support on gateway.nanoip.net:1111). Default: route default.'),
        deep_audit: z
          .boolean()
          .optional()
          .describe('When true, also calls NanoIP 4-layer Native IP audit (RDAP + BGP + Geo + rDNS) on the discovered exit IP.'),
        timeout_ms: z.number().int().min(3000).max(45000).optional().describe('Timeout per check in milliseconds (default 15000).'),
      },
    },
    async ({ route, country, asn, protocol, deep_audit, timeout_ms }) => {
      const { routes } = loadConfiguredRoutes(env);
      const resolved = resolveRoute(routes, { route, country, asn });
      if (!resolved.ok) {
        return jsonToolResponse({ error: 'route_not_found', message: resolved.error }, true);
      }

      const selected = resolved.route;
      const timeout = timeout_ms ?? 15000;
      const protocolsToTest: ProxyProtocol[] =
        protocol === 'both'
          ? ['http', 'socks5']
          : protocol === 'socks5'
            ? ['socks5']
            : protocol === 'http'
              ? ['http']
              : [selected.preferredProtocol];

      const checks = await Promise.all(
        protocolsToTest.map(async (proto) => {
          const probe = await discoverExitIp(selected, proto, timeout, routes);
          if (!probe.ok || !probe.exitIp) {
            return {
              ...probe,
              bgp: null,
              hardFilterAsnMatch: null,
            };
          }
          const bgp = await lookupExitBgp(probe.exitIp);
          const expectedAsn = selected.metadata.asn;
          const hardFilterAsnMatch =
            expectedAsn !== undefined && bgp.asn !== undefined ? bgp.asn === expectedAsn : null;

          return {
            ...probe,
            bgp,
            expectedAsn: expectedAsn ? `AS${expectedAsn}` : null,
            hardFilterAsnMatch,
          };
        }),
      );

      let nativeAudit: Record<string, unknown> | null = null;
      const firstExitIp = checks.find((c) => c.ok && c.exitIp)?.exitIp;
      if (deep_audit && firstExitIp) {
        try {
          nativeAudit = await fetchDirectJson<Record<string, unknown>>(
            `https://www.nanoip.net/api/tools/ip-check?ip=${encodeURIComponent(firstExitIp)}`,
            12000,
          );
        } catch (err) {
          nativeAudit = { error: (err as Error).message };
        }
      }

      const anySuccess = checks.some((c) => c.ok);
      return jsonToolResponse(
        {
          route: redactRoute(selected),
          checks,
          nativeAudit,
          snippets: protocolsToTest.map((proto) => buildRedactedProxySnippet(selected, proto)),
        },
        !anySuccess,
      );
    },
  );

  // ─── Tool 6: residential_fetch (L1) ─────────────────────────────────────────
  server.registerTool(
    'residential_fetch',
    {
      title: 'Fetch Web Page via Residential Proxy',
      description:
        'Fetch any public HTTP(S) URL through a configured NanoIP Dynamic Residential route (HTTP or SOCKS5H remote DNS). Returns clean LLM-ready Markdown (or text/html/json), exact wire bytes consumed, latency, and transparent anti-bot challenge reporting. Enforces SSRF guards on every redirect hop.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        url: z.string().url().describe('Public HTTP or HTTPS URL to fetch.'),
        route: z.string().optional().describe('Configured route alias (see list_configured_routes).'),
        country: z.string().optional().describe('Select a configured route matching this ISO2 country code (e.g. "US").'),
        asn: z.union([z.number().int().positive(), z.string()]).optional().describe('Select a configured route matching this carrier ASN (e.g. 7018 or "AS7018").'),
        protocol: z.enum(['http', 'socks5']).optional().describe('Override transport protocol ("http" or "socks5" remote-DNS SOCKS5H).'),
        format: z
          .enum(['markdown', 'text', 'html', 'json'])
          .optional()
          .describe('Output extraction format: "markdown" (default, best for LLMs), "text", "html", or "json".'),
        selector: z
          .string()
          .optional()
          .describe('Optional CSS selector to extract a specific page region (e.g. "main", "#priceblock", "table.pricing").'),
        main_content_only: z
          .boolean()
          .optional()
          .describe('When true (default), removes nav/footer/aside clutter before Markdown conversion.'),
        max_chars: z
          .number()
          .int()
          .min(500)
          .max(80000)
          .optional()
          .describe('Maximum characters of extracted content to return (default 12000, max 80000).'),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe('Optional custom HTTP request headers (e.g. Accept-Language).'),
        timeout_ms: z.number().int().min(2000).max(60000).optional().describe('Request timeout in milliseconds (default 20000).'),
      },
    },
    async ({
      url,
      route,
      country,
      asn,
      protocol,
      format,
      selector,
      main_content_only,
      max_chars,
      headers,
      timeout_ms,
    }) => {
      const { routes } = loadConfiguredRoutes(env);
      const resolved = resolveRoute(routes, { route, country, asn });
      if (!resolved.ok) {
        return jsonToolResponse({ error: 'route_not_found', message: resolved.error }, true);
      }

      const outputFormat = format ?? 'markdown';
      const maxChars = max_chars ?? 12000;

      try {
        const res = await fetchThroughProxy({
          url,
          route: resolved.route,
          protocol,
          allowDualProtocolFallback: true,
          headers,
          timeoutMs: timeout_ms ?? 20000,
          allRoutesForScrubbing: routes,
        });

        const isJsonContent =
          outputFormat === 'json' || res.contentType.toLowerCase().includes('application/json');

        if (isJsonContent) {
          let parsedJson: unknown = null;
          let jsonParseError: string | undefined;
          try {
            parsedJson = JSON.parse(res.body);
          } catch (e) {
            jsonParseError = (e as Error).message;
          }
          const rawTruncated = res.body.length > maxChars;
          return jsonToolResponse({
            route: redactRoute(resolved.route),
            protocolUsed: res.protocolUsed,
            protocolFallbackFrom: res.protocolFallbackFrom,
            requestedUrl: res.requestedUrl,
            finalUrl: res.finalUrl,
            redirects: res.redirects,
            statusCode: res.statusCode,
            contentType: res.contentType,
            latencyMs: res.latencyMs,
            bytesReceived: res.bytesReceived,
            decompressedBytes: res.decompressedBytes,
            truncatedByByteLimit: res.truncatedByByteLimit,
            json: jsonParseError ? undefined : parsedJson,
            content: jsonParseError ? res.body.slice(0, maxChars) : undefined,
            jsonParseError,
            truncated: rawTruncated,
          });
        }

        const isHtml =
          res.contentType.toLowerCase().includes('text/html') ||
          res.contentType.toLowerCase().includes('application/xhtml') ||
          res.body.trimStart().slice(0, 200).toLowerCase().includes('<html');

        if (isHtml) {
          const extracted = extractHtmlContent({
            html: res.body,
            statusCode: res.statusCode,
            headers: res.headers,
            format: outputFormat === 'html' ? 'html' : outputFormat === 'text' ? 'text' : 'markdown',
            selector,
            mainContentOnly: main_content_only ?? true,
            maxChars,
          });
          return jsonToolResponse({
            route: redactRoute(resolved.route),
            protocolUsed: res.protocolUsed,
            protocolFallbackFrom: res.protocolFallbackFrom,
            requestedUrl: res.requestedUrl,
            finalUrl: res.finalUrl,
            redirects: res.redirects,
            statusCode: res.statusCode,
            contentType: res.contentType,
            latencyMs: res.latencyMs,
            bytesReceived: res.bytesReceived,
            decompressedBytes: res.decompressedBytes,
            truncatedByByteLimit: res.truncatedByByteLimit,
            title: extracted.title,
            description: extracted.description,
            canonicalUrl: extracted.canonicalUrl,
            lang: extracted.lang,
            challenge: extracted.challenge,
            originalChars: extracted.originalChars,
            truncated: extracted.truncated,
            content: extracted.content,
          });
        }

        // Plain text / XML / CSS / other non-HTML body
        const truncated = res.body.length > maxChars;
        return jsonToolResponse({
          route: redactRoute(resolved.route),
          protocolUsed: res.protocolUsed,
          requestedUrl: res.requestedUrl,
          finalUrl: res.finalUrl,
          redirects: res.redirects,
          statusCode: res.statusCode,
          contentType: res.contentType,
          latencyMs: res.latencyMs,
          bytesReceived: res.bytesReceived,
          decompressedBytes: res.decompressedBytes,
          truncatedByByteLimit: res.truncatedByByteLimit,
          challenge: detectAccessChallenge(res.statusCode, res.headers, res.body, null),
          originalChars: res.body.length,
          truncated,
          content: truncated ? `${res.body.slice(0, maxChars)}\n\n...[truncated]` : res.body,
        });
      } catch (err) {
        return jsonToolResponse(
          {
            error: 'fetch_failed',
            route: redactRoute(resolved.route),
            url,
            message: (err as Error).message,
          },
          true,
        );
      }
    },
  );

  // ─── Tool 7: residential_multi_geo_fetch (L1) ───────────────────────────────
  server.registerTool(
    'residential_multi_geo_fetch',
    {
      title: 'Compare URL Across Multiple Residential Routes',
      description:
        'Concurrently fetch the same public URL across 1 to 6 configured NanoIP residential routes (e.g. compare localized pricing, currency, inventory, or content across US/UK/DE/JP routes in one call).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        url: z.string().url().describe('Public HTTP or HTTPS URL to fetch across multiple routes.'),
        routes: z
          .array(z.string())
          .min(1)
          .max(6)
          .optional()
          .describe('List of configured route aliases to compare. If omitted, uses up to the first 4 configured routes.'),
        protocol: z.enum(['http', 'socks5']).optional().describe('Optional transport protocol override.'),
        format: z.enum(['markdown', 'text']).optional().describe('Extraction format per route (default "markdown").'),
        selector: z.string().optional().describe('Optional CSS selector to extract from each page.'),
        max_chars_per_route: z
          .number()
          .int()
          .min(300)
          .max(20000)
          .optional()
          .describe('Maximum extracted characters per route (default 4000).'),
        timeout_ms: z.number().int().min(2000).max(60000).optional().describe('Timeout per route in milliseconds (default 20000).'),
      },
    },
    async ({ url, routes: requestedAliases, protocol, format, selector, max_chars_per_route, timeout_ms }) => {
      const { routes: allRoutes } = loadConfiguredRoutes(env);
      if (allRoutes.length === 0) {
        const missing = resolveRoute(allRoutes);
        return jsonToolResponse({ error: 'no_routes_configured', message: !missing.ok ? missing.error : '' }, true);
      }

      const targets: ConfiguredProxyRoute[] = [];
      const unresolvedAliases: string[] = [];

      if (requestedAliases && requestedAliases.length > 0) {
        for (const alias of requestedAliases) {
          const found = allRoutes.find((r) => r.alias.toLowerCase() === alias.trim().toLowerCase());
          if (found) targets.push(found);
          else unresolvedAliases.push(alias);
        }
      } else {
        targets.push(...allRoutes.slice(0, 4));
      }

      if (targets.length === 0) {
        return jsonToolResponse(
          {
            error: 'routes_not_found',
            unresolvedAliases,
            availableRoutes: allRoutes.map((r) => r.alias),
          },
          true,
        );
      }

      const maxChars = max_chars_per_route ?? 4000;
      const outputFormat = format ?? 'markdown';
      const timeout = timeout_ms ?? 20000;

      const results = await Promise.all(
        targets.map(async (targetRoute) => {
          try {
            const res = await fetchThroughProxy({
              url,
              route: targetRoute,
              protocol,
              allowDualProtocolFallback: true,
              timeoutMs: timeout,
              allRoutesForScrubbing: allRoutes,
            });
            const extracted = extractHtmlContent({
              html: res.body,
              statusCode: res.statusCode,
              headers: res.headers,
              format: outputFormat,
              selector,
              mainContentOnly: true,
              maxChars,
            });
            return {
              ok: true,
              route: redactRoute(targetRoute),
              protocolUsed: res.protocolUsed,
              finalUrl: res.finalUrl,
              statusCode: res.statusCode,
              latencyMs: res.latencyMs,
              bytesReceived: res.bytesReceived,
              title: extracted.title,
              lang: extracted.lang,
              challenge: extracted.challenge,
              truncated: extracted.truncated,
              content: extracted.content,
            };
          } catch (err) {
            return {
              ok: false,
              route: redactRoute(targetRoute),
              error: (err as Error).message,
            };
          }
        }),
      );

      const totalBytesReceived = results.reduce((sum, item) => sum + ('bytesReceived' in item && item.bytesReceived ? item.bytesReceived : 0), 0);

      return jsonToolResponse({
        url,
        routesTested: targets.length,
        unresolvedAliases,
        totalBytesReceived,
        results,
      });
    },
  );

  // ─── Tool 8: geo_web_search (L1) ────────────────────────────────────────────
  server.registerTool(
    'geo_web_search',
    {
      title: 'Localized Web Search via Residential Proxy',
      description:
        'Run a geo-localized web search (Bing or DuckDuckGo HTML) through a configured NanoIP Dynamic Residential exit IP. Returns structured organic results with direct unwrapped URLs, exact wire bytes consumed, latency, and honest anti-bot reporting if throttled.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        query: z.string().min(1).max(300).describe('Search query text.'),
        route: z.string().optional().describe('Configured route alias (see list_configured_routes).'),
        country: z.string().optional().describe('Select a configured route matching this ISO2 country code (e.g. "US", "GB", "DE").'),
        asn: z.union([z.number().int().positive(), z.string()]).optional().describe('Select a configured route matching this ASN.'),
        engine: z
          .enum(['bing', 'duckduckgo'])
          .optional()
          .describe('Search engine backend: "bing" (default, native country cc= targeting) or "duckduckgo".'),
        language: z.string().optional().describe('Optional language tag (e.g. "en-US", "de-DE", "ja-JP").'),
        max_results: z.number().int().min(1).max(20).optional().describe('Maximum number of search results to return (default 10, max 20).'),
        protocol: z.enum(['http', 'socks5']).optional().describe('Optional transport protocol override.'),
        timeout_ms: z.number().int().min(3000).max(45000).optional().describe('Timeout in milliseconds (default 20000).'),
      },
    },
    async ({ query, route, country, asn, engine, language, max_results, protocol, timeout_ms }) => {
      const { routes } = loadConfiguredRoutes(env);
      const resolved = resolveRoute(routes, { route, country, asn });
      if (!resolved.ok) {
        return jsonToolResponse({ error: 'route_not_found', message: resolved.error }, true);
      }

      const selectedEngine: SearchEngine = engine ?? 'bing';
      const maxResults = max_results ?? 10;
      const effectiveCountry = country ?? resolved.route.metadata.countryCode;
      const searchUrl = buildGeoSearchUrl({
        query,
        engine: selectedEngine,
        countryCode: effectiveCountry,
        language,
      });

      try {
        const res = await fetchThroughProxy({
          url: searchUrl,
          route: resolved.route,
          protocol,
          allowDualProtocolFallback: true,
          headers: language ? { 'Accept-Language': `${language},en;q=0.7` } : undefined,
          timeoutMs: timeout_ms ?? 20000,
          allRoutesForScrubbing: routes,
        });

        const results =
          selectedEngine === 'bing'
            ? parseBingResults(res.body, maxResults)
            : parseDuckDuckGoResults(res.body, maxResults);

        const titleMatch = /<title[^>]*>([^<]*)<\/title>/i.exec(res.body);
        const pageTitle = titleMatch ? titleMatch[1].trim() : null;
        const challenge = detectAccessChallenge(res.statusCode, res.headers, res.body, pageTitle);

        return jsonToolResponse({
          query,
          engine: selectedEngine,
          searchUrl,
          route: redactRoute(resolved.route),
          protocolUsed: res.protocolUsed,
          statusCode: res.statusCode,
          latencyMs: res.latencyMs,
          bytesReceived: res.bytesReceived,
          resultCount: results.length,
          challenge,
          results,
        });
      } catch (err) {
        return jsonToolResponse(
          {
            error: 'search_failed',
            query,
            engine: selectedEngine,
            route: redactRoute(resolved.route),
            message: (err as Error).message,
          },
          true,
        );
      }
    },
  );

  return server;
}
