import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  compareResidentialProxyCosts,
  getAsnCatalog,
  lookupAsn,
  searchCarrierAsns,
} from '../src/catalog.js';
import { detectAccessChallenge, extractHtmlContent } from '../src/markdown.js';
import {
  buildRedactedProxySnippet,
  loadConfiguredRoutes,
  parseNanoIpUsername,
  parseProxyRouteString,
  redactRoute,
  resolveRoute,
  scrubSecretsFromText,
} from '../src/routes.js';
import { buildGeoSearchUrl, parseBingResults, parseDuckDuckGoResults } from '../src/search.js';
import { assertSafePublicUrl } from '../src/ssrf.js';

describe('ASN Catalog & Competitor Cost Model', () => {
  it('loads the bundled 33-country / 1,390-ASN catalog', () => {
    const catalog = getAsnCatalog();
    assert.equal(catalog.totalCountries, 33);
    assert.equal(catalog.totalAsns, 1390);
    assert.equal(catalog.verifiedFlagshipAsns, 8);
    assert.equal(catalog.gateway, 'gateway.nanoip.net:1111');
  });

  it('searches ASNs by country alias, ASN number, carrier keyword, verified & cellular flags', () => {
    const uk = searchCarrierAsns({ country: 'UK', query: 'British Telecom' });
    assert.ok(uk.matches.some((m) => m.asn === 2856 && m.countryCode === 'GB' && m.verified));

    const att = lookupAsn('AS7018', 'US');
    assert.equal(att?.org, 'AT&T Enterprises, LLC');
    assert.equal(att?.verified, true);

    const cellular = searchCarrierAsns({ cellularOnly: true });
    assert.ok(cellular.matches.some((m) => m.asn === 21928 && m.countryCode === 'US'));

    const verified = searchCarrierAsns({ verifiedOnly: true, limit: 20 });
    assert.equal(verified.matchedCount, 8);
  });

  it('computes accurate multi-month dynamic residential savings vs 6 competitors', () => {
    const entry = compareResidentialProxyCosts({ monthlyGb: 1, horizonDays: 30 });
    assert.equal(entry.nanoip.estimatedBill.totalCostUsd, 4.5);

    const adspower = entry.comparisons.find((c) => c.id === 'adspower');
    assert.equal(adspower?.estimatedBill.totalCostUsd, 5.06);
    assert.equal(adspower?.externalCredentials, false);
    assert.equal(adspower?.estimatedBill.feeTotalUsd, 1.07);

    const bright = entry.comparisons.find((c) => c.id === 'brightdata');
    assert.equal(bright?.estimatedBill.totalCostUsd, 8.0);
    assert.equal(bright?.requiresKyc, true);

    const annual = compareResidentialProxyCosts({ monthlyGb: 80, horizonDays: 360 });
    assert.equal(annual.nanoip.estimatedBill.totalCostUsd, 1500);
    const decodoAnnual = annual.comparisons.find((c) => c.id === 'decodo');
    assert.ok((decodoAnnual?.savingsWithNanoIpUsd ?? 0) > 1000);
    const oxylabsAnnual = annual.comparisons.find((c) => c.id === 'oxylabs');
    assert.ok((oxylabsAnnual?.savingsWithNanoIpUsd ?? 0) > 3000);
  });
});

describe('Route Parsing, Metadata & Secret Redaction', () => {
  const sampleSecretPass = 'SyntheticPass:WithColon999';
  const sampleUser = 'demo9-abcdef123456_g-US_r-7018_f-arn_sid-987654321_l-30';
  const sampleFourPart = `gateway.nanoip.net:1111:${sampleUser}:${sampleSecretPass}`;

  it('parses NanoIP 4-part route export and enriches carrier metadata without mutating credentials', () => {
    const route = parseProxyRouteString(sampleFourPart, {
      alias: 'us-att',
      source: 'NANOIP_PROXY',
    });

    assert.equal(route.host, 'gateway.nanoip.net');
    assert.equal(route.port, 1111);
    assert.equal(route.username, sampleUser);
    assert.equal(route.password, sampleSecretPass);
    assert.equal(route.supportsDualProtocol, true);
    assert.equal(route.metadata.countryCode, 'US');
    assert.equal(route.metadata.asn, 7018);
    assert.equal(route.metadata.asnLabel, 'AS7018');
    assert.equal(route.metadata.asnOrg, 'AT&T Enterprises, LLC');
    assert.equal(route.metadata.asnVerified, true);
    assert.equal(route.metadata.gatewayNode, 'arn');
    assert.equal(route.metadata.sessionId, '987654321');
    assert.equal(route.metadata.stickyMinutes, 30);
    assert.equal(route.metadata.sessionMode, 'sticky');
  });

  it('parses URL forms (http, socks5h) and never leaks secrets in redacted outputs', () => {
    const socksRoute = parseProxyRouteString(
      `socks5h://${sampleUser}:${encodeURIComponent(sampleSecretPass)}@gateway.nanoip.net:1111`,
      { source: 'NANOIP_PROXY' },
    );
    assert.equal(socksRoute.preferredProtocol, 'socks5');
    assert.equal(socksRoute.alias, 'us-as7018-30m');

    const redacted = redactRoute(socksRoute);
    assert.equal(redacted.usernameMasked, 'dem***_g-US_r-7018_f-arn_sid-987654321_l-30');
    assert.ok(!JSON.stringify(redacted).includes(sampleSecretPass));
    assert.ok(!JSON.stringify(redacted).includes('abcdef123456'));

    const snippet = buildRedactedProxySnippet(socksRoute, 'socks5');
    assert.ok(!JSON.stringify(snippet).includes(sampleSecretPass));
    assert.ok(!JSON.stringify(snippet).includes('abcdef123456'));
    assert.ok(snippet.curl.includes('socks5h://'));

    const scrubbed = scrubSecretsFromText(
      `Connection failed for ${sampleUser}:${sampleSecretPass}`,
      [socksRoute],
    );
    assert.ok(!scrubbed.includes(sampleSecretPass));
    assert.ok(!scrubbed.includes('abcdef123456'));
  });

  it('loads multi-route configs and hot-reloads NANOIP_PROXY_FILE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nanoip-mcp-test-'));
    try {
      const filePath = join(dir, 'routes.txt');
      writeFileSync(
        filePath,
        [
          '# Comment line',
          `uk-bt=gateway.nanoip.net:1111:demo1-uktok_g-GB_r-2856_f-lon:passUk123`,
          `de-dt=socks5h://demo2-detok_g-DE_r-3320_f-fra:passDe456@gateway.nanoip.net:1111`,
        ].join('\n'),
        'utf8',
      );

      const loaded = loadConfiguredRoutes({
        NANOIP_PROXY: sampleFourPart,
        NANOIP_PROXY_FILE: filePath,
      });

      assert.equal(loaded.warnings.length, 0);
      assert.equal(loaded.routes.length, 3);

      const byCountry = resolveRoute(loaded.routes, { country: 'UK' });
      assert.equal(byCountry.ok, true);
      if (byCountry.ok) assert.equal(byCountry.route.alias, 'uk-bt');

      const byAsn = resolveRoute(loaded.routes, { asn: 'AS3320' });
      assert.equal(byAsn.ok, true);
      if (byAsn.ok) assert.equal(byAsn.route.alias, 'de-dt');

      const missing = resolveRoute(loaded.routes, { country: 'JP' });
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.match(missing.error, /cannot be locally rewritten/i);
      }

      // Append JP route to file and verify hot reload picks it up immediately
      writeFileSync(
        filePath,
        [
          `uk-bt=gateway.nanoip.net:1111:demo1-uktok_g-GB_r-2856_f-lon:passUk123`,
          `jp-ntt=gateway.nanoip.net:1111:demo3-jptok_g-JP_r-4713:passJp789`,
        ].join('\n'),
        'utf8',
      );
      const reloaded = loadConfiguredRoutes({ NANOIP_PROXY_FILE: filePath });
      const jp = resolveRoute(reloaded.routes, { country: 'JP' });
      assert.equal(jp.ok, true);
      if (jp.ok) assert.equal(jp.route.alias, 'jp-ntt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects rotating vs sticky session metadata accurately', () => {
    const rotating = parseNanoIpUsername('demo1-tok_g-US_f-1001');
    assert.equal(rotating.sessionMode, 'rotating');
    assert.equal(rotating.countryCode, 'US');
    assert.equal(rotating.asn, undefined);
  });
});

describe('SSRF Protection', () => {
  it('allows public HTTP/HTTPS URLs', () => {
    const parsed = assertSafePublicUrl('https://www.nanoip.net/pricing');
    assert.equal(parsed.hostname, 'www.nanoip.net');
  });

  it('blocks localhost, RFC1918, cloud metadata, fake-ip, non-http, and sensitive ports', () => {
    const blocked = [
      'http://127.0.0.1/',
      'http://localhost:3002/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.5/admin',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://198.18.0.1/',
      'http://[::1]/',
      'http://[fc00::1]/',
      'http://2130706433/',
      'file:///etc/passwd',
      'https://user:pass@example.com/',
      'https://example.com:6379/',
    ];
    for (const url of blocked) {
      assert.throws(() => assertSafePublicUrl(url), `Expected SSRF guard to block ${url}`);
    }
  });
});

describe('HTML Extraction, Challenge Detection & Geo Search Parsing', () => {
  it('converts HTML to clean Markdown while stripping noise', () => {
    const html = `
      <html lang="en">
        <head><title>Demo Shop</title><meta name="description" content="Best prices"></head>
        <body>
          <nav>Home | Cart</nav>
          <main>
            <h1>Widget Pro</h1>
            <p>Price: <strong>$29.99</strong></p>
            <script>window.evil = true;</script>
          </main>
          <footer>Copyright 2026</footer>
        </body>
      </html>`;
    const doc = extractHtmlContent({
      html,
      statusCode: 200,
      headers: {},
      format: 'markdown',
      maxChars: 5000,
    });
    assert.equal(doc.title, 'Demo Shop');
    assert.equal(doc.lang, 'en');
    assert.equal(doc.challenge.challenged, false);
    assert.match(doc.content, /Widget Pro/);
    assert.match(doc.content, /\$29\.99/);
    assert.ok(!doc.content.includes('window.evil'));
    assert.ok(!doc.content.includes('Copyright 2026'));
  });

  it('transparently detects Cloudflare & CAPTCHA challenges without bypass', () => {
    const cf = detectAccessChallenge(403, { 'cf-mitigated': 'challenge' }, '<html><title>Just a moment...</title></html>', 'Just a moment...');
    assert.equal(cf.challenged, true);
    assert.equal(cf.challengeType, 'cloudflare');

    const cap = detectAccessChallenge(200, {}, '<div class="g-recaptcha"></div>', 'Verify');
    assert.equal(cap.challenged, true);
    assert.equal(cap.challengeType, 'captcha');

    const ddg202 = detectAccessChallenge(202, {}, '<html><title>DuckDuckGo</title></html>', 'DuckDuckGo');
    assert.equal(ddg202.challenged, true);
    assert.equal(ddg202.challengeType, 'captcha');
  });

  it('parses DuckDuckGo and Bing organic search HTML cleanly (unwrapping redirect URLs)', () => {
    const ddgHtml = `
      <div class="result result--ad"><a class="result__a" href="https://ad.example">Ad</a></div>
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.nanoip.net%2Fpricing">NanoIP Pricing</a>
        <a class="result__snippet">Dynamic residential proxies starting at $1.50/GB.</a>
      </div>`;
    const ddg = parseDuckDuckGoResults(ddgHtml, 5);
    assert.equal(ddg.length, 1);
    assert.equal(ddg[0].url, 'https://www.nanoip.net/pricing');
    assert.equal(ddg[0].title, 'NanoIP Pricing');

    const encodedTarget = 'a1' + Buffer.from('https://example.org/item').toString('base64url');
    const bingHtml = `
      <ol id="b_results">
        <li class="b_algo">
          <h2><a href="https://www.bing.com/ck/a?!&&p=abc&u=${encodedTarget}&ntb=1">Example Result</a></h2>
          <div class="b_caption"><p>Sample snippet text.</p></div>
        </li>
      </ol>`;
    const bing = parseBingResults(bingHtml, 5);
    assert.equal(bing.length, 1);
    assert.equal(bing[0].url, 'https://example.org/item');
    assert.equal(bing[0].snippet, 'Sample snippet text.');

    const searchUrl = buildGeoSearchUrl({ query: 'proxy', engine: 'bing', countryCode: 'GB', language: 'en-GB' });
    assert.match(searchUrl, /cc=GB/);
    assert.match(searchUrl, /setlang=en-GB/);
  });
});
