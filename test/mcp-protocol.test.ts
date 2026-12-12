import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(__dirname, '../dist/cli.js');

async function withMcpClient(
  extraEnv: Record<string, string>,
  fn: (client: Client) => Promise<void>,
) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath],
    env: {
      PATH: process.env.PATH ?? '',
      ...extraEnv,
    },
  });
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  await client.connect(transport);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

describe('MCP Stdio Protocol Integration (@nanoip/residential-mcp)', () => {
  it('registers all 8 tools and executes zero-auth L0 tools with no credentials', async () => {
    await withMcpClient({}, async (client) => {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'check_native_ip',
        'compare_proxy_cost',
        'geo_web_search',
        'list_configured_routes',
        'residential_fetch',
        'residential_multi_geo_fetch',
        'search_carrier_asns',
        'verify_proxy_exit',
      ]);

      const asnCall = await client.callTool({
        name: 'search_carrier_asns',
        arguments: { country: 'US', query: '7018' },
      });
      const asnText = (asnCall.content as Array<{ text: string }>)[0].text;
      const asnJson = JSON.parse(asnText);
      assert.equal(asnJson.totalCatalogAsns, 1390);
      assert.equal(asnJson.matches[0].asn, 7018);
      assert.equal(asnJson.matches[0].org, 'AT&T Enterprises, LLC');

      const costCall = await client.callTool({
        name: 'compare_proxy_cost',
        arguments: { monthly_gb: 20, horizon_days: 180, competitors: ['brightdata', 'adspower'] },
      });
      const costText = (costCall.content as Array<{ text: string }>)[0].text;
      const costJson = JSON.parse(costText);
      assert.equal(costJson.comparisons.length, 2);
      assert.ok(costJson.comparisons[0].savingsWithNanoIpUsd > 0);
    });
  });

  it('lists configured routes with strict credential redaction and enforces SSRF guard', async () => {
    const fakeSecret = 'SuperSecretTestPass98765';
    const fakeProxy = `gateway.nanoip.net:1111:demo5-secretacct_g-US_r-7018_f-arn_sid-111222333_l-30:${fakeSecret}`;

    await withMcpClient({ NANOIP_PROXY: fakeProxy }, async (client) => {
      const listCall = await client.callTool({
        name: 'list_configured_routes',
        arguments: {},
      });
      const listText = (listCall.content as Array<{ text: string }>)[0].text;
      assert.ok(!listText.includes(fakeSecret), 'Password must never appear in tool output');
      assert.ok(!listText.includes('secretacct'), 'Account prefix must be masked');

      const listJson = JSON.parse(listText);
      assert.equal(listJson.routeCount, 1);
      assert.equal(listJson.routes[0].metadata.countryCode, 'US');
      assert.equal(listJson.routes[0].metadata.asn, 7018);
      assert.equal(listJson.routes[0].metadata.asnOrg, 'AT&T Enterprises, LLC');
      assert.equal(listJson.routes[0].metadata.stickyMinutes, 30);

      const ssrfCall = await client.callTool({
        name: 'residential_fetch',
        arguments: { url: 'http://169.254.169.254/latest/meta-data/' },
      });
      assert.equal(ssrfCall.isError, true);
      const ssrfText = (ssrfCall.content as Array<{ text: string }>)[0].text;
      assert.match(ssrfText, /Blocked private\/reserved IPv4/i);
      assert.ok(!ssrfText.includes(fakeSecret));
    });
  });
});
