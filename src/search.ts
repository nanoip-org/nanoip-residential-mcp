import * as cheerio from 'cheerio';

export type SearchEngine = 'duckduckgo' | 'bing';

export interface GeoSearchResultItem {
  rank: number;
  title: string;
  url: string;
  snippet: string;
}

const COUNTRY_TO_DDG_KL: Record<string, string> = {
  US: 'us-en',
  GB: 'uk-en',
  CA: 'ca-en',
  AU: 'au-en',
  DE: 'de-de',
  FR: 'fr-fr',
  JP: 'jp-jp',
  KR: 'kr-kr',
  BR: 'br-pt',
  ES: 'es-es',
  IT: 'it-it',
  NL: 'nl-nl',
  SG: 'sg-en',
  HK: 'hk-tzh',
  TW: 'tw-tzh',
  IN: 'in-en',
  MX: 'mx-es',
  PL: 'pl-pl',
  SE: 'se-sv',
};

export function buildGeoSearchUrl(params: {
  query: string;
  engine: SearchEngine;
  countryCode?: string;
  language?: string;
}): string {
  const cc = params.countryCode?.toUpperCase();
  if (params.engine === 'bing') {
    const url = new URL('https://www.bing.com/search');
    url.searchParams.set('q', params.query);
    if (cc) url.searchParams.set('cc', cc);
    if (params.language) url.searchParams.set('setlang', params.language);
    return url.toString();
  }

  const url = new URL('https://html.duckduckgo.com/html/');
  url.searchParams.set('q', params.query);
  const kl = cc ? COUNTRY_TO_DDG_KL[cc] : undefined;
  if (kl) url.searchParams.set('kl', kl);
  return url.toString();
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const trimmed = rawHref.trim();
  if (!trimmed) return '';
  try {
    const full = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed.startsWith('/') ? `https://duckduckgo.com${trimmed}` : trimmed;
    const parsed = new URL(full);
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return uddg;
    return full;
  } catch {
    return trimmed;
  }
}

export function parseDuckDuckGoResults(html: string, maxResults: number): GeoSearchResultItem[] {
  const $ = cheerio.load(html);
  const items: GeoSearchResultItem[] = [];

  $('.result').each((_, el) => {
    if (items.length >= maxResults) return false;
    const node = $(el);
    // Skip ads
    if (node.hasClass('result--ad') || node.find('.badge--ad').length > 0) return;

    const anchor = node.find('a.result__a').first();
    const title = anchor.text().replace(/\s+/g, ' ').trim();
    const href = anchor.attr('href') ?? '';
    const url = unwrapDuckDuckGoUrl(href);
    const snippet = node.find('.result__snippet').first().text().replace(/\s+/g, ' ').trim();

    if (!title || !url || !/^https?:\/\//i.test(url)) return;
    items.push({
      rank: items.length + 1,
      title,
      url,
      snippet,
    });
  });

  return items;
}

export function unwrapBingRedirectUrl(rawHref: string): string {
  const trimmed = rawHref.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/a')) {
      const encoded = parsed.searchParams.get('u');
      if (encoded && encoded.startsWith('a1') && encoded.length > 2) {
        const b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
        const decoded = Buffer.from(padded, 'base64').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) {
          return decoded;
        }
      }
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

export function parseBingResults(html: string, maxResults: number): GeoSearchResultItem[] {
  const $ = cheerio.load(html);
  const items: GeoSearchResultItem[] = [];

  $('li.b_algo').each((_, el) => {
    if (items.length >= maxResults) return false;
    const node = $(el);
    const anchor = node.find('h2 a').first();
    const title = anchor.text().replace(/\s+/g, ' ').trim();
    const url = unwrapBingRedirectUrl(anchor.attr('href') ?? '');
    const snippet = (
      node.find('.b_caption p').first().text() ||
      node.find('.b_lineclamp2').first().text() ||
      node.find('.b_algoSlug').first().text()
    )
      .replace(/\s+/g, ' ')
      .trim();

    if (!title || !url || !/^https?:\/\//i.test(url)) return;
    items.push({
      rank: items.length + 1,
      title,
      url,
      snippet,
    });
  });

  return items;
}
