import { isIP } from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.arpa',
];

const BLOCKED_PORTS = new Set([
  22, 23, 25, 110, 135, 137, 138, 139, 143, 445, 3306, 3389, 5432, 6379, 11211, 27017,
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / AWS IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark / fake-ip
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '');
  if (ip === '::' || ip === '::1') return true;
  // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1
  const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4Mapped) return isPrivateIpv4(v4Mapped[1]);
  if (ip.startsWith('::ffff:')) return true;
  // Unique Local fc00::/7 (fc.. or fd..)
  if (/^f[cd][0-9a-f]{0,2}:/i.test(ip)) return true;
  // Link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  // Multicast ff00::/8
  if (/^ff[0-9a-f]{2}:/i.test(ip)) return true;
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.replace(/^\[|\]$/g, '');
  const version = isIP(cleaned);
  if (version === 4) return isPrivateIpv4(cleaned);
  if (version === 6) return isPrivateIpv6(cleaned);
  return true;
}

/**
 * Validates that a target URL is a safe, public HTTP(S) endpoint.
 * Enforced on both initial requests and every HTTP 3xx redirect hop.
 */
export function assertSafePublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http: and https: are allowed.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('Target URLs with embedded username/password credentials are not allowed.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new Error('Target URL is missing a hostname.');
  }

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error(`Blocked target hostname "${host}": private or local addresses are not allowed.`);
  }

  // Reject decimal/octal/hex obfuscated IPv4 literals (e.g. http://2130706433 or http://0x7f000001)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    throw new Error(`Blocked obfuscated numeric host "${host}".`);
  }

  const ipVersion = isIP(host);
  if (ipVersion === 4 && isPrivateIpv4(host)) {
    throw new Error(`Blocked private/reserved IPv4 target "${host}".`);
  }
  if (ipVersion === 6 && isPrivateIpv6(host)) {
    throw new Error(`Blocked private/reserved IPv6 target "${host}".`);
  }

  if (parsed.port) {
    const portNum = Number.parseInt(parsed.port, 10);
    if (Number.isNaN(portNum) || portNum < 1 || portNum > 65535 || BLOCKED_PORTS.has(portNum)) {
      throw new Error(`Blocked target port "${parsed.port}".`);
    }
  }

  return parsed;
}
