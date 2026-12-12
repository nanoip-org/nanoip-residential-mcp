#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getAsnCatalog } from './catalog.js';
import { loadConfiguredRoutes, redactRoute } from './routes.js';
import { createResidentialMcpServer, SERVER_NAME, SERVER_VERSION } from './server.js';

function printHelp() {
  console.log(`${SERVER_NAME} v${SERVER_VERSION}
Official MCP server for NanoIP Dynamic Residential Proxies.

Usage:
  npx -y @nanoip/residential-mcp          Start MCP server over stdio
  nanoip-residential-mcp --check          Inspect loaded routes (redacted) and ASN catalog
  nanoip-residential-mcp --version        Print package version
  nanoip-residential-mcp --help           Show this help message

Environment Variables:
  NANOIP_PROXY            Single extracted route: "gateway.nanoip.net:1111:<user>:<pass>"
                          or "http://user:pass@gateway.nanoip.net:1111"
                          or "socks5h://user:pass@gateway.nanoip.net:1111"
  NANOIP_PROXIES          Multiple extracted routes (JSON map/array or newline/semicolon "alias=route")
  NANOIP_PROXY_FILE       Path to a local route file (hot-reloaded on every tool call)
  NANOIP_DEFAULT_PROTOCOL Default transport protocol: "socks5" (default, SOCKS5H remote DNS) or "http"

Zero-Auth Tools (work immediately without any env vars):
  - search_carrier_asns   Search 1,390 hard-filter carrier ASNs across 33 countries
  - check_native_ip       Live 4-layer Native IP & BGP ASN audit
  - compare_proxy_cost    Multi-month bill audit vs 6 major residential proxy providers

Residential Route Tools (use your extracted NanoIP dynamic residential routes):
  - list_configured_routes
  - verify_proxy_exit
  - residential_fetch
  - residential_multi_geo_fetch
  - geo_web_search

Note: @nanoip/residential-mcp handles dynamic residential data-plane web fetching & auditing.
Account management, billing, and dynamic route extraction belong to the NanoIP Dashboard / Platform MCP.
Docs: https://www.nanoip.net/tools/residential-mcp`);
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--version') || args.includes('-v')) {
    console.log(SERVER_VERSION);
    return;
  }

  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }

  if (args.includes('--check')) {
    const catalog = getAsnCatalog();
    const { routes, warnings } = loadConfiguredRoutes(process.env);
    console.log(
      JSON.stringify(
        {
          server: SERVER_NAME,
          version: SERVER_VERSION,
          catalog: {
            snapshotDate: catalog.snapshotDate,
            totalCountries: catalog.totalCountries,
            totalAsns: catalog.totalAsns,
            verifiedFlagshipAsns: catalog.verifiedFlagshipAsns,
          },
          routeCount: routes.length,
          routes: routes.map(redactRoute),
          warnings,
        },
        null,
        2,
      ),
    );
    return;
  }

  const server = createResidentialMcpServer(process.env);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(`[${SERVER_NAME}] Fatal startup error:`, err instanceof Error ? err.message : String(err));
  process.exit(1);
});
