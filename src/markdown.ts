import * as cheerio from 'cheerio';
import TurndownService from 'turndown';

export interface ChallengeAssessment {
  challenged: boolean;
  challengeType?: 'cloudflare' | 'captcha' | 'rate_limit' | 'access_denied';
  notice?: string;
}

export interface ExtractedDocument {
  title: string | null;
  description: string | null;
  canonicalUrl: string | null;
  lang: string | null;
  content: string;
  originalChars: number;
  truncated: boolean;
  challenge: ChallengeAssessment;
}

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});

turndown.remove(['script', 'style', 'noscript', 'iframe', 'svg', 'canvas', 'template']);

/**
 * Transparently detects anti-bot walls, CAPTCHAs, and rate limits.
 * Never attempts to solve, click through, or bypass challenges.
 */
export function detectAccessChallenge(
  statusCode: number,
  headers: Record<string, string | string[] | undefined>,
  html: string,
  title: string | null,
): ChallengeAssessment {
  const lowerTitle = (title ?? '').toLowerCase();
  const sample = html.slice(0, 12000).toLowerCase();
  const cfMitigated = String(headers['cf-mitigated'] ?? '').toLowerCase();

  if (
    cfMitigated === 'challenge' ||
    lowerTitle.includes('just a moment') ||
    lowerTitle.includes('attention required! | cloudflare') ||
    sample.includes('cf-turnstile') ||
    sample.includes('/cdn-cgi/challenge-platform/')
  ) {
    return {
      challenged: true,
      challengeType: 'cloudflare',
      notice:
        'Target site returned a Cloudflare browser verification or Turnstile challenge. @nanoip/residential-mcp does not bypass anti-bot challenges.',
    };
  }

  if (
    sample.includes('g-recaptcha') ||
    sample.includes('h-captcha') ||
    sample.includes('arkoselabs') ||
    sample.includes('geo.captcha-delivery.com') ||
    sample.includes('perimeterx') ||
    sample.includes('anomaly-modal') ||
    sample.includes('bots use duckduckgo') ||
    (statusCode === 202 && sample.includes('duckduckgo')) ||
    lowerTitle.includes('are you a human') ||
    lowerTitle.includes('robot or human') ||
    lowerTitle.includes('verify you are human')
  ) {
    return {
      challenged: true,
      challengeType: 'captcha',
      notice:
        'Target site returned a CAPTCHA or human-verification gate. @nanoip/residential-mcp reports this transparently and does not bypass CAPTCHAs.',
    };
  }

  if (statusCode === 429) {
    return {
      challenged: true,
      challengeType: 'rate_limit',
      notice: 'Target site returned HTTP 429 Too Many Requests.',
    };
  }

  if (statusCode === 403 && sample.length < 15000 && (sample.includes('access denied') || sample.includes('blocked'))) {
    return {
      challenged: true,
      challengeType: 'access_denied',
      notice: 'Target site returned HTTP 403 Access Denied.',
    };
  }

  return { challenged: false };
}

export function extractHtmlContent(params: {
  html: string;
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  format: 'markdown' | 'text' | 'html';
  selector?: string;
  mainContentOnly?: boolean;
  maxChars: number;
}): ExtractedDocument {
  const $ = cheerio.load(params.html);

  const title = $('title').first().text().trim() || null;
  const description = $('meta[name="description"]').attr('content')?.trim() || null;
  const canonicalUrl = $('link[rel="canonical"]').attr('href')?.trim() || null;
  const lang = $('html').attr('lang')?.trim() || null;
  const challenge = detectAccessChallenge(params.statusCode, params.headers, params.html, title);

  let rawOutput: string;

  if (params.format === 'html') {
    rawOutput = params.selector ? $(params.selector).html() ?? '' : params.html;
  } else {
    $('script, style, noscript, svg, canvas, iframe, template').remove();
    if (params.mainContentOnly !== false && !params.selector) {
      $('nav, footer, aside, [role="navigation"], [aria-hidden="true"]').remove();
    }

    let root = params.selector ? $(params.selector) : $('main, article, [role="main"]').first();
    if (!root || root.length === 0 || root.text().trim().length < 80) {
      root = params.selector ? $(params.selector) : $('body');
    }

    if (params.format === 'text') {
      rawOutput = root
        .text()
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
    } else {
      const htmlFragment = root.html() ?? '';
      rawOutput = turndown
        .turndown(htmlFragment)
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }
  }

  const originalChars = rawOutput.length;
  const truncated = originalChars > params.maxChars;
  const content = truncated
    ? `${rawOutput.slice(0, params.maxChars)}\n\n...[truncated ${originalChars - params.maxChars} chars]`
    : rawOutput;

  return {
    title,
    description,
    canonicalUrl,
    lang,
    content,
    originalChars,
    truncated,
    challenge,
  };
}
