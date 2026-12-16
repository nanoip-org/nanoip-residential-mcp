# @nanoip/residential-mcp

[![npm version](https://img.shields.io/npm/v/@nanoip/residential-mcp.svg)](https://www.npmjs.com/package/@nanoip/residential-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >= 18.18](https://img.shields.io/badge/node-%3E%3D18.18.0-brightgreen.svg)](https://nodejs.org)
[![MCP Compatible](https://img.shields.io/badge/MCP-Stdio%20Server-purple.svg)](https://modelcontextprotocol.io)
[![MCP Badge](https://lobehub.com/badge/mcp/nanoip-org-nanoip-residential-mcp)](https://lobehub.com/mcp/nanoip-org-nanoip-residential-mcp)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-nanoip-org-nanoip-residential-mcp-62d93b4d/badge.svg)](https://www.tensorblock.co/mcp/servers/github-nanoip-org-nanoip-residential-mcp-62d93b4d)

<a href="https://glama.ai/mcp/servers/nanoip-org/nanoip-residential-mcp">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/nanoip-org/nanoip-residential-mcp/badge" alt="@nanoip/residential-mcp MCP server" />
</a>

Official **Model Context Protocol (MCP)** server for **[NanoIP Dynamic Residential Proxies](https://www.nanoip.net/products/residential)** ([Interactive Setup & Docs](https://www.nanoip.net/tools/residential-mcp)).

Give Claude Desktop, Claude Code, Cursor, Windsurf, Cline, and any MCP-compatible AI agent direct access to:

1. **Zero-Auth L0 Tools (work immediately with `npx -y @nanoip/residential-mcp` — no account or API key required)**:
   - Search **1,390 hard-filter carrier ASNs across 33 countries** (including 8 RIPEstat BGP-audited US/UK/DE flagship ISPs & T-Mobile 5G cellular `AS21928`)
   - Run a live **4-layer Native IP & BGP ASN audit** (RIR RDAP + RIPEstat BGP + Geolocation + PTR/rDNS)
   - Run a **multi-month dynamic residential cost audit** comparing NanoIP against IPFoxy, AdsPower Built-In, Decodo, Oxylabs, Bright Data, and IPRoyal
2. **Residential Data-Plane Tools (connect locally to `gateway.nanoip.net:1111` over HTTP/HTTPS or SOCKS5H using your extracted NanoIP routes)**:
   - Fetch public web pages as clean **LLM-ready Markdown**, text, HTML, or JSON with exact wire-byte metering
   - Compare localized pricing/content concurrently across **multiple extracted country/ASN routes**
   - Run **geo-localized web searches** (DuckDuckGo HTML / Bing)
   - Live-verify exit IP, dual-protocol connectivity (`HTTP` + `SOCKS5H`), and **RIPEstat BGP Origin ASN** matching against your route's hard-filtered `_r-<ASN>` carrier tag

> **NanoIP MCP Ecosystem Note**
>
> - **`@nanoip/residential-mcp` (this package)**: Data-plane MCP for **Dynamic Residential Proxy** web fetching, multi-geo comparison, geo search, BGP exit verification, ASN discovery, and cost auditing.
> - **NanoIP Platform MCP (separate control-plane MCP)**: Account auth, wallet balance/top-up, order purchases/renewals, and dynamic route extraction API.
>
> NanoIP dynamic residential routes are issued per extracted line via the [NanoIP Dashboard](https://app.nanoip.net/dashboard/purchase) (or Platform MCP) rather than locally mutating proxy usernames. Extract one or more routes, pass them via `NANOIP_PROXY`, `NANOIP_PROXIES`, or a hot-reloaded `NANOIP_PROXY_FILE`, and `@nanoip/residential-mcp` automatically indexes them by alias, country, and carrier ASN.

---

## Why `@nanoip/residential-mcp`?

| Capability | `@nanoip/residential-mcp` | Enterprise Scraping MCPs (Bright Data / Oxylabs / Decodo) |
| --- | --- | --- |
| **Try without credentials / KYC** | **Yes** — 3 free L0 tools work immediately | No — API key & paid account (plus KYC for Bright Data residential) required upfront |
| **Pricing & API markup** | **$0 MCP/API markup** — consumes standard residential GB (`$4.50 → $1.50/GB`, 30–360d validity, `$0` payment fees) | High Scraping API or `$4–$8/GB` PAYG tiers + 30-day monthly resets |
| **Hard-filter carrier ASN visibility** | **1,390 ASNs across 33 countries** bundled + live RIPEstat BGP exit verification | Not exposed for local BGP verification in MCP |
| **Dual-protocol single gateway** | **`gateway.nanoip.net:1111`** supports both **HTTP/HTTPS** and **SOCKS5H** (remote DNS) | Often separate ports or proprietary HTTP APIs |
| **Security & transparency** | Local stdio execution, credential & token masking, per-hop SSRF guard, honest anti-bot reporting | Cloud-hosted scraping proxies |

---

## Quick Start

### 1. Zero-Auth Mode (Try immediately with no credentials)

You can test `search_carrier_asns`, `check_native_ip`, and `compare_proxy_cost` right away without configuring any proxy route:

```bash
npx -y @nanoip/residential-mcp --check
```

### 2. Configure with Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "nanoip-residential": {
      "command": "npx",
      "args": ["-y", "@nanoip/residential-mcp"],
      "env": {
        "NANOIP_PROXY": "gateway.nanoip.net:1111:demo1-yourtoken_g-US_r-7018_f-arn_sid-123456789_l-30:YOUR_PASSWORD"
      }
    }
  }
}
```

### 3. Configure with Claude Code

```bash
claude mcp add nanoip-residential \
  -e NANOIP_PROXY="gateway.nanoip.net:1111:demo1-yourtoken_g-US_r-7018_f-arn_sid-123456789_l-30:YOUR_PASSWORD" \
  -- npx -y @nanoip/residential-mcp
```

### 4. Configure with Cursor / Windsurf / Cline

Add to `.cursor/mcp.json` (or your editor's MCP config):

```json
{
  "mcpServers": {
    "nanoip-residential": {
      "command": "npx",
      "args": ["-y", "@nanoip/residential-mcp"],
      "env": {
        "NANOIP_PROXIES": "{\"us-att\":\"gateway.nanoip.net:1111:demo1-token_g-US_r-7018_f-arn_sid-123456_l-30:PASS1\",\"uk-bt\":\"gateway.nanoip.net:1111:demo1-token_g-GB_r-2856_f-lon:PASS2\"}",
        "NANOIP_DEFAULT_PROTOCOL": "socks5"
      }
    }
  }
}
```

---

## Configuring Extracted Routes

`@nanoip/residential-mcp` accepts any standard NanoIP console export format:

- `gateway.nanoip.net:1111:<username>:<password>` (NanoIP Console 4-part export)
- `http://<username>:<password>@gateway.nanoip.net:1111`
- `socks5h://<username>:<password>@gateway.nanoip.net:1111` (remote DNS over SOCKS5)
- `<username>:<password>@gateway.nanoip.net:1111`

### Environment Variables

| Variable | Description |
| --- | --- |
| `NANOIP_PROXY` (or `NANOIP_PROXY_URL`) | Single extracted dynamic residential route (default alias: `default`). |
| `NANOIP_PROXIES` | Multiple extracted routes as a JSON map (`{"us-att":"...","de-dt":"..."}`), JSON array, or newline/semicolon-separated `alias=route` lines. |
| `NANOIP_PROXY_FILE` | Path to a local `.txt` or `.json` file of extracted routes. **Hot-reloaded on every tool call**, so newly extracted routes work immediately without restarting your AI client. |
| `NANOIP_DEFAULT_PROTOCOL` | Default transport protocol: `socks5` (default — SOCKS5H with remote DNS, zero local DNS leaks) or `http`. Individual tool calls can override via `protocol`. |

### Automatic Route Metadata Parsing (Read-Only)

When you provide an extracted NanoIP route such as:

```text
gateway.nanoip.net:1111:<account>_g-US_r-7018_f-arn_sid-495201746_l-30:<password>
```

`@nanoip/residential-mcp` automatically parses read-only metadata without ever modifying your credentials:
- `_g-US` → Country `US`
- `_r-7018` → Hard-filtered carrier `AS7018` (**AT&T Enterprises, LLC**, RIPEstat BGP verified)
- `_f-arn` → Gateway node `arn`
- `_sid-...` & `_l-30` → Sticky session (`30` min TTL)

AI agents can then select routes naturally using `route: "us-att"`, `country: "US"`, or `asn: 7018`.

---

## Tools Reference (8 Tools)

### Zero-Auth L0 Tools (No Credentials Required)

| Tool | Description |
| --- | --- |
| `search_carrier_asns` | Search NanoIP's bundled 33-country / 1,390-ASN carrier directory by country, ASN number, carrier name, BGP-verified flagship status, or cellular status. |
| `check_native_ip` | Run a live 4-layer Native IP & BGP ASN audit (RIR RDAP, RIPEstat BGP, Geolocation consensus, PTR/rDNS) on any public IPv4/IPv6 address. |
| `compare_proxy_cost` | Model multi-month dynamic residential bills (30–360 days) comparing NanoIP against IPFoxy, AdsPower Built-In, Decodo, Oxylabs, Bright Data, and IPRoyal. |

### Residential Route L1 Tools (Use Extracted NanoIP Routes)

| Tool | Description |
| --- | --- |
| `list_configured_routes` | List all configured/hot-reloaded routes with masked credentials and parsed country/ASN/sticky metadata. |
| `verify_proxy_exit` | Live-test a route over `http`, `socks5`, or `both`, verify the exit IP & RIPEstat BGP Origin ASN against the route's `_r-<ASN>` tag, optionally run a full 4-layer audit, and generate redacted `curl`/`httpx`/`Playwright` snippets. |
| `residential_fetch` | Fetch any public HTTP(S) URL through a residential route and return clean Markdown, text, HTML, or JSON with exact wire `bytesReceived` and latency. |
| `residential_multi_geo_fetch` | Concurrently fetch the same URL across up to 6 extracted routes for side-by-side multi-country/multi-carrier comparison. |
| `geo_web_search` | Run a geo-localized search (`bing` default or `duckduckgo`) through a residential route and return structured organic results with direct unwrapped URLs. |

---

## Security & Ethical Guardrails

- **Credential Redaction**: Passwords and account-identifier username prefixes are scrubbed from all tool responses, code snippets, and error messages so credentials do not leak into LLM cloud transcripts.
- **Per-Hop SSRF Protection**: Strictly allows public `http:`/`https:` targets only and blocks `localhost`, `.local`, RFC1918 private networks, CGNAT, link-local / cloud metadata (`169.254.169.254`), `198.18.0.0/15`, private IPv6, obfuscated integer hosts, and sensitive internal ports — re-validated on every HTTP redirect hop.
- **Bandwidth Guardrails**: Caps single response wire reads (default 2 MB) and reports exact `bytesReceived` so agents never burn unexpected residential GB.
- **No Anti-Bot / CAPTCHA Bypass**: If a target website serves Cloudflare Turnstile, reCAPTCHA, hCaptcha, or HTTP 429/403 walls, `@nanoip/residential-mcp` reports `challenge.challenged: true` honestly without attempting to bypass it.

---

## Example Prompts

- *"Search NanoIP's US and UK residential carrier ASNs and find verified fiber/cellular options."*
- *"Compare our real 180-day residential proxy spend at 50 GB/month across NanoIP, Bright Data, Oxylabs, Decodo, IPFoxy, and AdsPower."*
- *"Verify my configured US AT&T route on both HTTP and SOCKS5H and confirm the exit BGP ASN matches AS7018."*
- *"Fetch `https://example.com` through my `us-att` and `uk-bt` routes side-by-side and compare the localized pricing."*
- *"Audit public IP `104.5.234.98` using the 4-layer Native IP checker."*

---

## Try & Inspect on Glama

View the official [NanoIP Residential MCP listing on Glama](https://glama.ai/mcp/servers/nanoip-org/nanoip-residential-mcp) before installing locally to:

- browse the server's 8 tools, environment schema, and quality/maintenance scores
- test the zero-auth L0 tools online using [Glama MCP Inspector](https://glama.ai/mcp/inspector)

---

## Development

```bash
npm install
npm run build
npm test
```

Need a 1 GB test pack (`$4.50`, `$0` payment fee, 30-day validity, no KYC) to try residential routing? Get started at [app.nanoip.net/dashboard/purchase](https://app.nanoip.net/dashboard/purchase).

## License

MIT © [NanoIP](https://www.nanoip.net)
