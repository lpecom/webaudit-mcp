/**
 * URL validation and SSRF hygiene.
 *
 * Every outbound request this server makes goes through these checks:
 *  - http/https schemes only
 *  - no localhost / .localhost / .local / .internal hostnames
 *  - no private, loopback, link-local, or otherwise non-public IP literals
 *  - DNS resolution is checked too, so `evil.example` pointing at 10.0.0.1
 *    is rejected even though the hostname looks harmless
 */
import { isIP } from "node:net";
import dns from "node:dns/promises";

export class UrlGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UrlGuardError";
  }
}

const BLOCKED_HOSTNAME_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];
const BLOCKED_HOSTNAMES = new Set(["localhost", "broadcasthost", "0.0.0.0", "metadata.google.internal"]);

/** Returns true when an IPv4 address (as 4 octets) is not publicly routable. */
function isPrivateIPv4(octets: number[]): boolean {
  const [a, b] = octets as [number, number];
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true; // link-local (incl. cloud metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

/** Returns true when an IP address string (v4 or v6) is not publicly routable. */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const octets = address.split(".").map(Number);
    return isPrivateIPv4(octets);
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    // IPv4-mapped (::ffff:10.0.0.1) — validate the embedded IPv4
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]!);
    // Same, but hex-normalized by the URL parser (::ffff:a00:1 === ::ffff:10.0.0.1)
    const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16);
      const lo = parseInt(mappedHex[2]!, 16);
      return isPrivateIPv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
    }
    if (lower === "::" || lower === "::1") return true; // unspecified + loopback
    if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
      return true; // fe80::/10 link-local
    }
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7 unique-local
    if (lower.startsWith("ff")) return true; // multicast
    return false;
  }
  // Not a recognizable IP literal — caller decides (treated as hostname)
  return false;
}

/**
 * Synchronous checks: scheme, hostname denylist, IP-literal ranges.
 * Throws UrlGuardError with a human-readable reason.
 */
export function assertSafeUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UrlGuardError(
      `"${rawUrl}" is not a valid URL. Provide an absolute URL like https://example.com`
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UrlGuardError(
      `Unsupported scheme "${url.protocol}" — only http:// and https:// URLs are audited.`
    );
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new UrlGuardError(`Refusing to fetch "${hostname}" — local targets are blocked (SSRF protection).`);
  }
  if (BLOCKED_HOSTNAME_SUFFIXES.some((s) => hostname.endsWith(s))) {
    throw new UrlGuardError(
      `Refusing to fetch "${hostname}" — internal-network hostnames are blocked (SSRF protection).`
    );
  }
  if (isIP(hostname) && isPrivateAddress(hostname)) {
    throw new UrlGuardError(
      `Refusing to fetch "${hostname}" — private/loopback/link-local addresses are blocked (SSRF protection).`
    );
  }
  return url;
}

/**
 * Asynchronous check: resolve the hostname and verify every returned address
 * is publicly routable. Catches DNS-rebinding-style targets such as a public
 * hostname that resolves to 192.168.x.x.
 */
export async function assertResolvesPublic(url: URL): Promise<void> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) return; // already validated as an IP literal
  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new UrlGuardError(
      `DNS lookup failed for "${hostname}". Check the domain spelling — the host does not resolve.`
    );
  }
  if (addresses.length === 0) {
    throw new UrlGuardError(`DNS lookup for "${hostname}" returned no addresses.`);
  }
  for (const { address } of addresses) {
    if (isPrivateAddress(address)) {
      throw new UrlGuardError(
        `Refusing to fetch "${hostname}" — it resolves to a private address (${address}), which is blocked (SSRF protection).`
      );
    }
  }
}
