import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AsnEntry {
  asn: number;
  org: string;
  verified?: boolean;
  bgpMatchRate?: string;
  cellular?: boolean;
}

export interface CountryAsnGroup {
  countryCode: string;
  countrySlug: string;
  count: number;
  verifiedCount: number;
  topExamples: string[];
  asns: AsnEntry[];
}

export interface ResidentialAsnCatalog {
  snapshotDate: string;
  gateway: string;
  protocols: string[];
  targetingScope: string;
  totalCountries: number;
  totalAsns: number;
  verifiedFlagshipAsns: number;
  countries: CountryAsnGroup[];
}

export interface AsnLookupMatch {
  countryCode: string;
  countrySlug: string;
  asn: number;
  org: string;
  verified: boolean;
  bgpMatchRate?: string;
  cellular: boolean;
}

export interface AsnSearchResult {
  snapshotDate: string;
  gateway: string;
  totalCatalogCountries: number;
  totalCatalogAsns: number;
  verifiedFlagshipAsns: number;
  matchedCount: number;
  returnedCount: number;
  countriesSummary: Array<{
    countryCode: string;
    countrySlug: string;
    asnCount: number;
    verifiedCount: number;
  }>;
  matches: AsnLookupMatch[];
}

const COUNTRY_ALIASES: Record<string, string> = {
  uk: 'GB',
  britain: 'GB',
  'great-britain': 'GB',
  'united-kingdom': 'GB',
  usa: 'US',
  america: 'US',
  'united-states': 'US',
  holland: 'NL',
  'south-korea': 'KR',
  korea: 'KR',
  uae: 'AE',
  'hong-kong': 'HK',
};

let cachedCatalog: ResidentialAsnCatalog | null = null;
let cachedAsnIndex: Map<number, AsnLookupMatch[]> | null = null;

function resolveCatalogPath(): string {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  return resolve(__dirname, '../data/residential-asn-catalog.json');
}

export function getAsnCatalog(): ResidentialAsnCatalog {
  if (cachedCatalog) return cachedCatalog;
  const raw = readFileSync(resolveCatalogPath(), 'utf8');
  cachedCatalog = JSON.parse(raw) as ResidentialAsnCatalog;
  return cachedCatalog;
}

function getAsnIndex(): Map<number, AsnLookupMatch[]> {
  if (cachedAsnIndex) return cachedAsnIndex;
  const catalog = getAsnCatalog();
  const map = new Map<number, AsnLookupMatch[]>();
  for (const group of catalog.countries) {
    for (const entry of group.asns) {
      const list = map.get(entry.asn) ?? [];
      list.push({
        countryCode: group.countryCode,
        countrySlug: group.countrySlug,
        asn: entry.asn,
        org: entry.org,
        verified: Boolean(entry.verified),
        bgpMatchRate: entry.bgpMatchRate,
        cellular: Boolean(entry.cellular),
      });
      map.set(entry.asn, list);
    }
  }
  cachedAsnIndex = map;
  return map;
}

export function normalizeCountryCode(input?: string | null): string | undefined {
  if (!input) return undefined;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const slugified = trimmed.toLowerCase().replace(/\s+/g, '-');
  if (COUNTRY_ALIASES[slugified]) return COUNTRY_ALIASES[slugified];
  if (/^[a-z]{2}$/i.test(trimmed)) return trimmed.toUpperCase();
  const catalog = getAsnCatalog();
  const matched = catalog.countries.find(
    (c) =>
      c.countrySlug.toLowerCase() === slugified ||
      c.countrySlug.replace(/-/g, ' ').toLowerCase() === trimmed.toLowerCase(),
  );
  return matched?.countryCode;
}

export function normalizeAsnNumber(input?: number | string | null): number | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'number') {
    return Number.isInteger(input) && input > 0 ? input : undefined;
  }
  const cleaned = input.trim().replace(/^AS/i, '');
  if (!/^\d+$/.test(cleaned)) return undefined;
  const num = Number.parseInt(cleaned, 10);
  return num > 0 ? num : undefined;
}

export function lookupAsn(asnInput: number | string, countryInput?: string): AsnLookupMatch | undefined {
  const asn = normalizeAsnNumber(asnInput);
  if (!asn) return undefined;
  const entries = getAsnIndex().get(asn);
  if (!entries || entries.length === 0) return undefined;
  const normalizedCountry = normalizeCountryCode(countryInput);
  if (normalizedCountry) {
    const exact = entries.find((item) => item.countryCode === normalizedCountry);
    if (exact) return exact;
  }
  return entries[0];
}

export function searchCarrierAsns(params: {
  country?: string;
  query?: string;
  verifiedOnly?: boolean;
  cellularOnly?: boolean;
  limit?: number;
}): AsnSearchResult {
  const catalog = getAsnCatalog();
  const limit = Math.min(Math.max(params.limit ?? 25, 1), 100);
  const normalizedCountry = normalizeCountryCode(params.country);
  const rawCountryLower = params.country?.trim().toLowerCase();

  let targetCountries = catalog.countries;
  if (normalizedCountry) {
    targetCountries = catalog.countries.filter((c) => c.countryCode === normalizedCountry);
  } else if (rawCountryLower) {
    targetCountries = catalog.countries.filter(
      (c) =>
        c.countryCode.toLowerCase() === rawCountryLower ||
        c.countrySlug.toLowerCase().includes(rawCountryLower.replace(/\s+/g, '-')),
    );
  }

  const rawQuery = params.query?.trim() ?? '';
  const queryAsn = normalizeAsnNumber(rawQuery);
  const queryLower = rawQuery.toLowerCase();

  const matches: AsnLookupMatch[] = [];
  for (const group of targetCountries) {
    for (const entry of group.asns) {
      if (params.verifiedOnly && !entry.verified) continue;
      if (params.cellularOnly && !entry.cellular) continue;
      if (rawQuery) {
        const asnMatches = queryAsn !== undefined && entry.asn === queryAsn;
        const asnPrefixMatches = String(entry.asn).includes(rawQuery.replace(/^as/i, ''));
        const orgMatches = entry.org.toLowerCase().includes(queryLower);
        if (!asnMatches && !asnPrefixMatches && !orgMatches) continue;
      }
      matches.push({
        countryCode: group.countryCode,
        countrySlug: group.countrySlug,
        asn: entry.asn,
        org: entry.org,
        verified: Boolean(entry.verified),
        bgpMatchRate: entry.bgpMatchRate,
        cellular: Boolean(entry.cellular),
      });
    }
  }

  matches.sort((a, b) => {
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    if (queryAsn !== undefined) {
      if (a.asn === queryAsn && b.asn !== queryAsn) return -1;
      if (b.asn === queryAsn && a.asn !== queryAsn) return 1;
    }
    return 0;
  });

  const countriesSummary = targetCountries.map((c) => ({
    countryCode: c.countryCode,
    countrySlug: c.countrySlug,
    asnCount: c.count,
    verifiedCount: c.verifiedCount,
  }));

  return {
    snapshotDate: catalog.snapshotDate,
    gateway: catalog.gateway,
    totalCatalogCountries: catalog.totalCountries,
    totalCatalogAsns: catalog.totalAsns,
    verifiedFlagshipAsns: catalog.verifiedFlagshipAsns,
    matchedCount: matches.length,
    returnedCount: Math.min(matches.length, limit),
    countriesSummary,
    matches: matches.slice(0, limit),
  };
}

// ─── 2026 Dynamic Residential Pricing & 6-Competitor Bill Model ──────────────
// Synced with NanoIP's verified December 2026 pricing registry (src/data/pricing.ts & competitors.ts).

export type ResidentialCompetitorId =
  | 'ipfoxy'
  | 'adspower'
  | 'decodo'
  | 'oxylabs'
  | 'brightdata'
  | 'iproyal';

export const RESIDENTIAL_COMPETITOR_IDS: readonly ResidentialCompetitorId[] = [
  'ipfoxy',
  'adspower',
  'decodo',
  'oxylabs',
  'brightdata',
  'iproyal',
];

export interface ResidentialTier {
  traffic: string;
  gb: number;
  unitPriceUsd: number;
  totalPriceUsd: number;
  validityDays: number | null;
}

export interface CompetitorConfig {
  id: ResidentialCompetitorId;
  name: string;
  host: string;
  checkedAt: string;
  entry1GbCheckoutUsd: number;
  maxSelfServeValidityDays: number | null;
  externalCredentials: boolean;
  requiresKyc: boolean;
  paymentFee?: { percent: number; fixed: number; label: string };
  tiers: ResidentialTier[];
  keyDifference: string;
}

export const NANOIP_RESIDENTIAL_TIERS: readonly ResidentialTier[] = [
  { traffic: '1GB', gb: 1, unitPriceUsd: 4.5, totalPriceUsd: 4.5, validityDays: 30 },
  { traffic: '5GB', gb: 5, unitPriceUsd: 3.9, totalPriceUsd: 19.5, validityDays: 60 },
  { traffic: '20GB', gb: 20, unitPriceUsd: 3.4, totalPriceUsd: 68, validityDays: 90 },
  { traffic: '100GB', gb: 100, unitPriceUsd: 2.5, totalPriceUsd: 250, validityDays: 180 },
  { traffic: '500GB', gb: 500, unitPriceUsd: 1.9, totalPriceUsd: 950, validityDays: 360 },
  { traffic: '1000GB', gb: 1000, unitPriceUsd: 1.5, totalPriceUsd: 1500, validityDays: 360 },
];

export const COMPETITOR_CONFIGS: Record<ResidentialCompetitorId, CompetitorConfig> = {
  ipfoxy: {
    id: 'ipfoxy',
    name: 'IPFoxy',
    host: 'ipfoxy.com',
    checkedAt: '2026-12-01',
    entry1GbCheckoutUsd: 5.99,
    maxSelfServeValidityDays: 180,
    externalCredentials: true,
    requiresKyc: false,
    tiers: [
      { traffic: '1GB', gb: 1, unitPriceUsd: 5.99, totalPriceUsd: 5.99, validityDays: 30 },
      { traffic: '10GB', gb: 10, unitPriceUsd: 4.99, totalPriceUsd: 49.9, validityDays: 30 },
      { traffic: '50GB', gb: 50, unitPriceUsd: 3.99, totalPriceUsd: 199, validityDays: 30 },
      { traffic: '100GB', gb: 100, unitPriceUsd: 2.99, totalPriceUsd: 299, validityDays: 60 },
      { traffic: '500GB', gb: 500, unitPriceUsd: 2.39, totalPriceUsd: 1199, validityDays: 90 },
      { traffic: '1000GB', gb: 1000, unitPriceUsd: 1.99, totalPriceUsd: 1999, validityDays: 180 },
    ],
    keyDifference: 'NanoIP is 16%-25% cheaper across matched tiers with 2x-4x longer validity (up to 360d vs 60d-180d) and 24h quality refund.',
  },
  adspower: {
    id: 'adspower',
    name: 'AdsPower Built-In',
    host: 'adspower.com',
    checkedAt: '2026-12-11',
    entry1GbCheckoutUsd: 5.06,
    maxSelfServeValidityDays: 180,
    externalCredentials: false,
    requiresKyc: false,
    paymentFee: { percent: 2, fixed: 1, label: '2% + $1.00 Alipay fee' },
    tiers: [
      { traffic: '1GB', gb: 1, unitPriceUsd: 3.99, totalPriceUsd: 3.99, validityDays: 30 },
      { traffic: '5GB', gb: 5, unitPriceUsd: 3.4, totalPriceUsd: 16.99, validityDays: 30 },
      { traffic: '10GB', gb: 10, unitPriceUsd: 3.0, totalPriceUsd: 29.99, validityDays: 90 },
      { traffic: '50GB', gb: 50, unitPriceUsd: 2.39, totalPriceUsd: 119.4, validityDays: 90 },
      { traffic: '100GB', gb: 100, unitPriceUsd: 2.0, totalPriceUsd: 199.5, validityDays: 180 },
    ],
    keyDifference: 'AdsPower built-in proxies are locked inside AdsPower (no host:port or user:pass for MCP/Python/Playwright) and add 2% + $1.00 checkout fee; self-serve stops at 100GB.',
  },
  decodo: {
    id: 'decodo',
    name: 'Decodo (Smartproxy)',
    host: 'decodo.com',
    checkedAt: '2026-12-11',
    entry1GbCheckoutUsd: 4.0,
    maxSelfServeValidityDays: 30,
    externalCredentials: true,
    requiresKyc: false,
    tiers: [
      { traffic: '1GB', gb: 1, unitPriceUsd: 4.0, totalPriceUsd: 4.0, validityDays: 30 },
      { traffic: '100GB', gb: 100, unitPriceUsd: 2.75, totalPriceUsd: 275, validityDays: 30 },
      { traffic: '1000GB', gb: 1000, unitPriceUsd: 2.0, totalPriceUsd: 2000, validityDays: 30 },
    ],
    keyDifference: 'Monthly 30-day reset vs NanoIP 180d-360d validity; NanoIP is cheaper on 100GB ($2.50 vs $2.75) and 1TB ($1.50 vs $2.00) with 1,390 BGP-audited ASNs.',
  },
  oxylabs: {
    id: 'oxylabs',
    name: 'Oxylabs',
    host: 'oxylabs.io',
    checkedAt: '2026-12-11',
    entry1GbCheckoutUsd: 8.0,
    maxSelfServeValidityDays: 30,
    externalCredentials: true,
    requiresKyc: false,
    tiers: [
      { traffic: '1GB', gb: 1, unitPriceUsd: 8.0, totalPriceUsd: 8.0, validityDays: 30 },
      { traffic: '20GB', gb: 20, unitPriceUsd: 5.0, totalPriceUsd: 100, validityDays: 30 },
      { traffic: '1000GB', gb: 1000, unitPriceUsd: 2.5, totalPriceUsd: 2500, validityDays: 30 },
    ],
    keyDifference: 'NanoIP self-serve rates are 32%-44% lower ($4.50 vs $8.00 PAYG; $1.50 vs $2.50 at 1TB) with 30-360d validity instead of 30-day reset.',
  },
  brightdata: {
    id: 'brightdata',
    name: 'Bright Data',
    host: 'brightdata.com',
    checkedAt: '2026-12-11',
    entry1GbCheckoutUsd: 8.0,
    maxSelfServeValidityDays: 30,
    externalCredentials: true,
    requiresKyc: true,
    tiers: [
      { traffic: '1GB', gb: 1, unitPriceUsd: 8.0, totalPriceUsd: 8.0, validityDays: 30 },
      { traffic: '1000GB', gb: 1000, unitPriceUsd: 2.5, totalPriceUsd: 2500, validityDays: 30 },
    ],
    keyDifference: 'NanoIP requires $0 KYC for instant 1GB start at $4.50/GB (vs $8.00/GB PAYG + mandatory residential KYC) and scales to $1.50/GB (360d) with 0 API markup.',
  },
  iproyal: {
    id: 'iproyal',
    name: 'IPRoyal',
    host: 'iproyal.com',
    checkedAt: '2026-12-11',
    entry1GbCheckoutUsd: 7.0,
    maxSelfServeValidityDays: null,
    externalCredentials: true,
    requiresKyc: false,
    tiers: [{ traffic: '1GB', gb: 1, unitPriceUsd: 7.0, totalPriceUsd: 7.0, validityDays: null }],
    keyDifference: 'NanoIP is 35.7% cheaper at 1GB ($4.50 vs $7.00), publishes all 6 tiers transparently, and hits $1.50/GB at 1TB (vs IPRoyal $1.75/GB requiring 10TB).',
  },
};

export interface BillEstimate {
  totalCostUsd: number;
  effectivePerGbUsd: number;
  planLabel: string;
  cycles: number;
  feeTotalUsd: number;
  isMonthlyReset: boolean;
}

function addFee(baseTotal: number, fee?: { percent: number; fixed: number }) {
  if (!fee) return { feeAmt: 0, total: baseTotal };
  const feeAmt = Math.floor((baseTotal * (fee.percent / 100) + fee.fixed) * 100) / 100;
  return { feeAmt, total: Math.round((baseTotal + feeAmt) * 100) / 100 };
}

export function estimateNanoIpResidentialBill(monthlyGb: number, horizonDays: number): BillEstimate {
  const totalGbNeeded = Math.max(1, (monthlyGb * horizonDays) / 30);
  let best: BillEstimate | null = null;

  for (const plan of NANOIP_RESIDENTIAL_TIERS) {
    const validity = plan.validityDays ?? 3650;
    const timeCycles = Math.max(1, Math.ceil(horizonDays / validity));
    const gbPerCycle = totalGbNeeded / timeCycles;
    const packsPerCycle = Math.max(1, Math.ceil(gbPerCycle / plan.gb));
    const totalPacks = packsPerCycle * timeCycles;
    const totalCost = Math.round(totalPacks * plan.totalPriceUsd * 100) / 100;

    if (!best || totalCost < best.totalCostUsd) {
      best = {
        totalCostUsd: totalCost,
        effectivePerGbUsd: Math.round((totalCost / totalGbNeeded) * 100) / 100,
        planLabel: totalPacks > 1 ? `${totalPacks} x ${plan.traffic} (${validity}d)` : `${plan.traffic} (${validity}d)`,
        cycles: timeCycles,
        feeTotalUsd: 0,
        isMonthlyReset: false,
      };
    }
  }

  return best!;
}

export function estimateCompetitorResidentialBill(
  id: ResidentialCompetitorId,
  monthlyGb: number,
  horizonDays: number,
): BillEstimate {
  const comp = COMPETITOR_CONFIGS[id];
  const totalGbNeeded = Math.max(1, (monthlyGb * horizonDays) / 30);

  if (id === 'iproyal') {
    const unit =
      monthlyGb >= 1000 ? 2.5 : monthlyGb >= 500 ? 3.2 : monthlyGb >= 100 ? 4.2 : monthlyGb >= 20 ? 5.5 : 7.0;
    const totalCost = Math.round(totalGbNeeded * unit * 100) / 100;
    return {
      totalCostUsd: totalCost,
      effectivePerGbUsd: unit,
      planLabel: monthlyGb <= 1 ? '1GB ($7.00/GB)' : `~${Math.round(totalGbNeeded)}GB est. (~$${unit.toFixed(2)}/GB)`,
      cycles: 1,
      feeTotalUsd: 0,
      isMonthlyReset: false,
    };
  }

  let best: BillEstimate | null = null;
  for (const plan of comp.tiers) {
    const validity = plan.validityDays ?? 3650;
    const timeCycles = Math.max(1, Math.ceil(horizonDays / validity));
    const gbPerCycle = totalGbNeeded / timeCycles;
    const isPayg = plan.gb === 1 && (id === 'decodo' || id === 'oxylabs' || id === 'brightdata');

    let cycleBaseCost: number;
    let label: string;
    const orderCount = timeCycles;

    if (isPayg) {
      const cycleGb = Math.ceil(gbPerCycle);
      cycleBaseCost = cycleGb * plan.unitPriceUsd;
      label = `${cycleGb}GB PAYG x ${timeCycles} (${validity}d)`;
    } else {
      const packsPerCycle = Math.max(1, Math.ceil(gbPerCycle / plan.gb));
      cycleBaseCost = packsPerCycle * plan.totalPriceUsd;
      const totalPacks = packsPerCycle * timeCycles;
      label = totalPacks > 1 ? `${totalPacks} x ${plan.traffic} (${validity}d)` : `${plan.traffic} (${validity}d)`;
    }

    const perOrder = addFee(cycleBaseCost, comp.paymentFee);
    const totalCost = Math.round(perOrder.total * orderCount * 100) / 100;
    const feeTotal = Math.round(perOrder.feeAmt * orderCount * 100) / 100;

    if (!best || totalCost < best.totalCostUsd) {
      best = {
        totalCostUsd: totalCost,
        effectivePerGbUsd: Math.round((totalCost / totalGbNeeded) * 100) / 100,
        planLabel: label,
        cycles: timeCycles,
        feeTotalUsd: feeTotal,
        isMonthlyReset: validity <= 30,
      };
    }
  }

  return best!;
}

export interface CompetitorComparisonRow {
  id: ResidentialCompetitorId;
  name: string;
  host: string;
  checkedAt: string;
  estimatedBill: BillEstimate;
  savingsWithNanoIpUsd: number;
  savingsPercent: number;
  externalCredentials: boolean;
  requiresKyc: boolean;
  paymentFeeLabel: string | null;
  keyDifference: string;
}

export function compareResidentialProxyCosts(params: {
  monthlyGb: number;
  horizonDays: number;
  competitors?: ResidentialCompetitorId[];
}) {
  const monthlyGb = Math.max(0.5, Math.min(params.monthlyGb, 50000));
  const horizonDays = Math.max(30, Math.min(params.horizonDays, 360));
  const totalGbNeeded = Math.round(((monthlyGb * horizonDays) / 30) * 100) / 100;
  const nanoip = estimateNanoIpResidentialBill(monthlyGb, horizonDays);

  const selected =
    params.competitors && params.competitors.length > 0 ? params.competitors : [...RESIDENTIAL_COMPETITOR_IDS];

  const comparisons: CompetitorComparisonRow[] = selected.map((id) => {
    const cfg = COMPETITOR_CONFIGS[id];
    const est = estimateCompetitorResidentialBill(id, monthlyGb, horizonDays);
    const savingsUsd = Math.round((est.totalCostUsd - nanoip.totalCostUsd) * 100) / 100;
    const savingsPct =
      est.totalCostUsd > 0 ? Math.round(((est.totalCostUsd - nanoip.totalCostUsd) / est.totalCostUsd) * 1000) / 10 : 0;

    return {
      id,
      name: cfg.name,
      host: cfg.host,
      checkedAt: cfg.checkedAt,
      estimatedBill: est,
      savingsWithNanoIpUsd: savingsUsd,
      savingsPercent: savingsPct,
      externalCredentials: cfg.externalCredentials,
      requiresKyc: cfg.requiresKyc,
      paymentFeeLabel: cfg.paymentFee?.label ?? null,
      keyDifference: cfg.keyDifference,
    };
  });

  return {
    inputs: {
      monthlyGb,
      horizonDays,
      totalGbNeeded,
    },
    nanoip: {
      provider: 'NanoIP Dynamic Residential',
      gateway: 'gateway.nanoip.net:1111',
      protocols: ['HTTP/HTTPS', 'SOCKS5H'],
      paymentFeeUsd: 0,
      requiresKyc: false,
      selectableAsns: getAsnCatalog().totalAsns,
      selectableCountries: getAsnCatalog().totalCountries,
      estimatedBill: nanoip,
      purchaseUrl: 'https://app.nanoip.net/dashboard/purchase',
      calculatorUrl: 'https://www.nanoip.net/tools/proxy-cost-calculator',
    },
    comparisons,
    methodology:
      'Verified Dec 2026 published list/checkout prices without temporary promo coupons. Models 30-day resets, package validity expiries, and mandatory payment fees (e.g. AdsPower 2% + $1.00 Alipay fee).',
  };
}
