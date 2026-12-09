import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';

/**
 * Checks whether an IPv4 or IPv6 address belongs to loopback, private,
 * link-local, carrier-grade NAT, or reserved ranges that must not be reached
 * from user-supplied URLs.
 */
export function isRestrictedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();

  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    // 0.0.0.0/8 (this network)
    if (a === 0) return true;
    // 10.0.0.0/8 (RFC1918 private)
    if (a === 10) return true;
    // 100.64.0.0/10 (CGNAT)
    if (a === 100 && b >= 64 && b <= 127) return true;
    // 127.0.0.0/8 (loopback)
    if (a === 127) return true;
    // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
    if (a === 169 && b === 254) return true;
    // 172.16.0.0/12 (RFC1918 private)
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.0.0.0/24 & 192.0.2.0/24
    if (a === 192 && b === 0) return true;
    // 192.168.0.0/16 (RFC1918 private)
    if (a === 192 && b === 168) return true;
    // 198.18.0.0/15 (benchmarking)
    if (a === 198 && (b === 18 || b === 19)) return true;
    // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved)
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(normalized)) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice(7);
      return isRestrictedIp(mapped);
    }
    // Unique local fc00::/7
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
    // Link-local fe80::/10
    if (/^fe[89ab]/.test(normalized)) return true;
    // Multicast ff00::/8
    if (normalized.startsWith('ff')) return true;
    return false;
  }

  return true;
}

/**
 * Validates that a user-supplied URL uses http: or https:, has a valid hostname,
 * and resolves only to public non-restricted IP addresses.
 */
export async function validateOutboundUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs are permitted.');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('Local or internal hostnames are not permitted.');
  }

  if (net.isIP(hostname)) {
    if (isRestrictedIp(hostname)) {
      throw new Error('Target IP address is in a restricted or private range.');
    }
    return parsed;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error(`Unable to resolve host "${hostname}".`);
  }

  if (!records || records.length === 0) {
    throw new Error(`Host "${hostname}" returned no DNS records.`);
  }

  for (const record of records) {
    if (isRestrictedIp(record.address)) {
      throw new Error(`Host "${hostname}" resolved to a restricted network address.`);
    }
  }

  return parsed;
}

/**
 * Sanitizes a cache key to strict hex/alphanumeric characters and resolves
 * a file path confined strictly inside baseDir.
 */
export function resolveConfinedCachePath(baseDir: string, key: string, ext: string): string {
  const safeKey = key.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!safeKey || safeKey.length < 6 || safeKey.length > 96) {
    throw new Error('Invalid cache key.');
  }
  const safeExt = ext.replace(/[^a-z0-9.]/gi, '');
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, `${safeKey}${safeExt}`);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Resolved path escapes cache directory boundary.');
  }
  return resolvedTarget;
}

/**
 * Sanitizes a Content-Disposition download filename to prevent header injection
 * or path separator leakage.
 */
export function sanitizeDownloadFilename(name: string): string {
  const base = path.basename(name || 'download.bin').replace(/[\r\n"\\/:*?<>|]+/g, '_').trim();
  return base || 'download.bin';
}

/**
 * Resolves a relative file or multi-file torrent path strictly inside baseDir,
 * stripping traversal segments and OS-unsafe filename characters.
 */
export function resolveConfinedRelativePath(baseDir: string, relPath: string): string {
  const segments = (relPath || 'download.bin')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.replace(/[\r\n\0"<>:|?*]+/g, '_').trim())
    .filter((s) => s && s !== '.' && s !== '..');
  if (segments.length === 0) {
    segments.push('download.bin');
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Resolved download path escapes destination boundary.');
  }
  return resolvedTarget;
}

