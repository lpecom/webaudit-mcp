/**
 * Static page-weight analysis.
 *
 * Parses the HTML, enumerates referenced resources (scripts, stylesheets,
 * images, fonts), then measures each one with capped, SSRF-guarded requests.
 * Sizes are transfer sizes as served to this client (after content-encoding).
 */
import { parse } from "node-html-parser";
import { safeFetch } from "./safe-fetch.js";

export interface ResourceInfo {
  url: string;
  kind: "script" | "stylesheet" | "image" | "font" | "iframe";
  thirdParty: boolean;
  bytes: number | null; // null = could not be measured
  error?: string;
}

export interface PageWeightReport {
  documentBytes: number;
  documentTruncated: boolean;
  resources: ResourceInfo[];
  counts: Record<ResourceInfo["kind"], number>;
  measured: number;
  skipped: number;
}

const MAX_RESOURCES_MEASURED = 30;
const RESOURCE_TIMEOUT_MS = 10_000;
const RESOURCE_MAX_BYTES = 15 * 1024 * 1024;
const CONCURRENCY = 6;

/**
 * Registrable-domain heuristic: compare the last two labels of each hostname
 * (last three when the TLD looks like a two-part suffix such as co.uk).
 * Good enough for third-party classification; documented as a heuristic.
 */
export function isThirdParty(resourceUrl: string, pageUrl: string): boolean {
  try {
    const r = new URL(resourceUrl);
    const p = new URL(pageUrl);
    return registrableDomain(r.hostname) !== registrableDomain(p.hostname);
  } catch {
    return false;
  }
}

const TWO_PART_TLDS = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);

function registrableDomain(hostname: string): string {
  const labels = hostname.toLowerCase().split(".");
  if (labels.length <= 2) return hostname.toLowerCase();
  const secondLevel = labels[labels.length - 2]!;
  const take = labels[labels.length - 1]!.length === 2 && TWO_PART_TLDS.has(secondLevel) ? 3 : 2;
  return labels.slice(-take).join(".");
}

/** Extract all measurable resource references from an HTML document. */
export function extractResources(html: string, pageUrl: string): Omit<ResourceInfo, "bytes">[] {
  const root = parse(html);
  const out: Omit<ResourceInfo, "bytes">[] = [];
  const seen = new Set<string>();

  const push = (raw: string | undefined, kind: ResourceInfo["kind"]) => {
    if (!raw) return;
    let abs: string;
    try {
      abs = new URL(raw, pageUrl).toString();
    } catch {
      return;
    }
    if (!abs.startsWith("http")) return; // skip data:, blob:, etc.
    if (seen.has(abs)) return;
    seen.add(abs);
    out.push({ url: abs, kind, thirdParty: isThirdParty(abs, pageUrl) });
  };

  for (const el of root.querySelectorAll("script[src]")) push(el.getAttribute("src"), "script");
  for (const el of root.querySelectorAll("link[rel=stylesheet]")) push(el.getAttribute("href"), "stylesheet");
  for (const el of root.querySelectorAll("img[src]")) push(el.getAttribute("src"), "image");
  for (const el of root.querySelectorAll("link[rel=preload]")) {
    const as = el.getAttribute("as");
    if (as === "font") push(el.getAttribute("href"), "font");
    if (as === "style") push(el.getAttribute("href"), "stylesheet");
    if (as === "script") push(el.getAttribute("src") ?? el.getAttribute("href"), "script");
  }
  for (const el of root.querySelectorAll("iframe[src]")) push(el.getAttribute("src"), "iframe");

  return out;
}

/** Measure one resource: HEAD first (content-length), GET fallback with byte cap. */
async function measureResource(res: Omit<ResourceInfo, "bytes">): Promise<ResourceInfo> {
  try {
    const head = await safeFetch(res.url, { method: "HEAD", timeoutMs: RESOURCE_TIMEOUT_MS });
    const len = head.headers.get("content-length");
    if (head.status < 400 && len && Number.isFinite(Number(len))) {
      return { ...res, bytes: Number(len) };
    }
    // HEAD unsupported or no content-length — GET with cap
    const get = await safeFetch(res.url, { timeoutMs: RESOURCE_TIMEOUT_MS, maxBytes: RESOURCE_MAX_BYTES });
    if (get.status >= 400) {
      return { ...res, bytes: null, error: `HTTP ${get.status}` };
    }
    return { ...res, bytes: get.bytesRead };
  } catch (err) {
    return { ...res, bytes: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Run measurements with bounded concurrency. */
async function measureAll(resources: Omit<ResourceInfo, "bytes">[]): Promise<ResourceInfo[]> {
  const queue = [...resources];
  const results: ResourceInfo[] = [];
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    for (;;) {
      const next = queue.shift();
      if (!next) return;
      results.push(await measureResource(next));
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Full page-weight analysis for an already-fetched document.
 */
export async function analyzePageWeight(
  html: string,
  pageUrl: string,
  documentBytes: number,
  documentTruncated: boolean
): Promise<PageWeightReport> {
  const all = extractResources(html, pageUrl);
  const toMeasure = all.slice(0, MAX_RESOURCES_MEASURED);
  const measured = await measureAll(toMeasure);
  const unmeasured: ResourceInfo[] = all
    .slice(MAX_RESOURCES_MEASURED)
    .map((r) => ({ ...r, bytes: null, error: "not measured (resource cap reached)" }));

  const resources = [...measured, ...unmeasured];
  const counts: PageWeightReport["counts"] = { script: 0, stylesheet: 0, image: 0, font: 0, iframe: 0 };
  for (const r of resources) counts[r.kind]++;

  return {
    documentBytes,
    documentTruncated,
    resources,
    counts,
    measured: measured.filter((r) => r.bytes !== null).length,
    skipped: all.length - toMeasure.length,
  };
}
