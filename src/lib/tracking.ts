/**
 * Static tracking-tag detection.
 *
 * Scans the raw HTML document (inline scripts, script src URLs, noscript
 * iframes, img pixels) for well-known analytics and advertising tags.
 * No JavaScript is executed — tags injected at runtime by a tag manager
 * are out of scope and reported as such.
 */
import { parse, type HTMLElement } from "node-html-parser";

export type VendorKey =
  | "ga4"
  | "ua"
  | "gtm"
  | "meta_pixel"
  | "google_ads"
  | "tiktok"
  | "linkedin"
  | "hotjar"
  | "clarity"
  | "server_side";

export interface TagFinding {
  vendor: VendorKey;
  vendorName: string;
  /** Measurement ID / container ID / pixel ID when one could be extracted */
  id: string | null;
  /** Where in the document the evidence was found */
  location: "inline script" | "external script src" | "noscript iframe" | "img pixel" | "html";
  /** Short snippet or URL that triggered the detection */
  evidence: string;
}

export interface ConsentFinding {
  name: string;
  evidence: string;
}

export interface TrackingReport {
  findings: TagFinding[];
  consent: ConsentFinding[];
  /** Distinct IDs per vendor */
  idsByVendor: Map<VendorKey, string[]>;
  scriptSrcs: string[];
  inlineScriptCount: number;
}

const VENDOR_NAMES: Record<VendorKey, string> = {
  ga4: "Google Analytics 4",
  ua: "Universal Analytics (legacy)",
  gtm: "Google Tag Manager",
  meta_pixel: "Meta (Facebook) Pixel",
  google_ads: "Google Ads",
  tiktok: "TikTok Pixel",
  linkedin: "LinkedIn Insight Tag",
  hotjar: "Hotjar",
  clarity: "Microsoft Clarity",
  server_side: "Server-side / first-party tagging",
};

export function vendorName(key: VendorKey): string {
  return VENDOR_NAMES[key];
}

function snippet(text: string, index: number, length = 80): string {
  const start = Math.max(0, index - 20);
  return text.slice(start, start + length).replace(/\s+/g, " ").trim();
}

function addFinding(
  report: TrackingReport,
  vendor: VendorKey,
  id: string | null,
  location: TagFinding["location"],
  evidence: string
): void {
  report.findings.push({ vendor, vendorName: VENDOR_NAMES[vendor], id, location, evidence });
  if (id) {
    const list = report.idsByVendor.get(vendor) ?? [];
    if (!list.includes(id)) list.push(id);
    report.idsByVendor.set(vendor, list);
  }
}

/** Inline-script patterns: [vendor, regex with ID capture group (or null)] */
const INLINE_PATTERNS: Array<{ vendor: VendorKey; re: RegExp }> = [
  { vendor: "ga4", re: /gtag\s*\(\s*['"]config['"]\s*,\s*['"](G-[A-Z0-9]{4,})['"]/g },
  { vendor: "ua", re: /gtag\s*\(\s*['"]config['"]\s*,\s*['"](UA-\d{4,}-\d+)['"]/g },
  { vendor: "ua", re: /ga\s*\(\s*['"]create['"]\s*,\s*['"](UA-\d{4,}-\d+)['"]/g },
  { vendor: "google_ads", re: /gtag\s*\(\s*['"]config['"]\s*,\s*['"](AW-\d{6,})['"]/g },
  { vendor: "gtm", re: /['"(](GTM-[A-Z0-9]{4,})['")]/g },
  { vendor: "meta_pixel", re: /fbq\s*\(\s*['"]init['"]\s*,\s*['"](\d{8,20})['"]/g },
  { vendor: "tiktok", re: /ttq\.load\s*\(\s*['"]([A-Z0-9]{10,})['"]/g },
  { vendor: "linkedin", re: /_linkedin_partner_id\s*=\s*['"](\d+)['"]/g },
  { vendor: "hotjar", re: /hjid\s*:\s*(\d+)/g },
  { vendor: "clarity", re: /clarity['"]?\s*[,(]\s*['"]?script['"]?\s*,[\s\S]{0,120}?['"]([a-z0-9]{8,})['"]/g },
];

/** Script-src patterns: matched against external script URLs */
const SRC_PATTERNS: Array<{ vendor: VendorKey; re: RegExp; idFrom?: (m: RegExpMatchArray) => string | null }> = [
  { vendor: "ga4", re: /googletagmanager\.com\/gtag\/js\?.*\bid=(G-[A-Z0-9]{4,})/i, idFrom: (m) => m[1] ?? null },
  { vendor: "google_ads", re: /googletagmanager\.com\/gtag\/js\?.*\bid=(AW-\d{6,})/i, idFrom: (m) => m[1] ?? null },
  { vendor: "gtm", re: /googletagmanager\.com\/gtm\.js\?.*\bid=(GTM-[A-Z0-9]{4,})/i, idFrom: (m) => m[1] ?? null },
  { vendor: "ua", re: /google-analytics\.com\/analytics\.js/i },
  { vendor: "meta_pixel", re: /connect\.facebook\.net\/[^/]+\/fbevents\.js/i },
  { vendor: "tiktok", re: /analytics\.tiktok\.com\/i18n\/pixel/i },
  { vendor: "linkedin", re: /snap\.licdn\.com\/li\.lms-analytics\/insight\.min\.js/i },
  { vendor: "hotjar", re: /static\.hotjar\.com\/c\/hotjar-(\d+)\.js/i, idFrom: (m) => m[1] ?? null },
  { vendor: "clarity", re: /clarity\.ms\/tag\/([a-z0-9]+)/i, idFrom: (m) => m[1] ?? null },
];

const CONSENT_SIGNALS: Array<{ name: string; re: RegExp }> = [
  { name: "Google Consent Mode", re: /gtag\s*\(\s*['"]consent['"]/ },
  { name: "OneTrust", re: /cdn\.cookielaw\.org|onetrust/i },
  { name: "Cookiebot", re: /consent\.cookiebot\.com|cookiebot/i },
  { name: "Didomi", re: /sdk\.privacy-center\.org|didomi/i },
  { name: "Usercentrics", re: /usercentrics\.eu|usercentrics/i },
  { name: "Sourcepoint", re: /sourcepoint|sp-prod\.net/i },
  { name: "Quantcast Choice", re: /quantcast\.mgr\.consensu\.org|__tcfapi/i },
];

/** Hosts that legitimately serve gtag.js / gtm.js */
const GOOGLE_TAG_HOSTS = /(^|\.)googletagmanager\.com$/i;

/**
 * Detect first-party / server-side tagging: gtag.js or gtm.js served from a
 * custom domain, or Measurement Protocol-style /g/collect endpoints.
 */
function detectServerSide(report: TrackingReport, src: string): void {
  try {
    const url = new URL(src, "https://placeholder.invalid");
    const isTagScript = /\/(gtag\/js|gtm\.js)/.test(url.pathname);
    if (isTagScript && url.hostname !== "placeholder.invalid" && !GOOGLE_TAG_HOSTS.test(url.hostname)) {
      addFinding(report, "server_side", null, "external script src", src);
    }
  } catch {
    /* relative or malformed src — ignore */
  }
}

/**
 * Run all detections against an HTML document.
 */
export function detectTracking(html: string): TrackingReport {
  const report: TrackingReport = {
    findings: [],
    consent: [],
    idsByVendor: new Map(),
    scriptSrcs: [],
    inlineScriptCount: 0,
  };

  // node-html-parser is lenient: it parses malformed/partial HTML without throwing
  const root: HTMLElement = parse(html, {
    blockTextElements: { script: true, noscript: true, style: false },
  });

  // --- external scripts ---
  for (const script of root.querySelectorAll("script[src]")) {
    const src = script.getAttribute("src") ?? "";
    if (!src) continue;
    report.scriptSrcs.push(src);
    for (const { vendor, re, idFrom } of SRC_PATTERNS) {
      const m = src.match(re);
      if (m) addFinding(report, vendor, idFrom ? idFrom(m) : null, "external script src", src);
    }
    detectServerSide(report, src);
  }

  // --- inline scripts ---
  const inlineScripts = root.querySelectorAll("script:not([src])");
  report.inlineScriptCount = inlineScripts.length;
  const inlineText = inlineScripts.map((s) => s.textContent ?? "").join("\n/*__script_boundary__*/\n");
  for (const { vendor, re } of INLINE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(inlineText)) !== null) {
      addFinding(report, vendor, m[1] ?? null, "inline script", snippet(inlineText, m.index));
    }
  }
  // Meta pixel loader without fbq('init') — flag the loader itself
  if (/fbevents\.js/.test(inlineText) && !report.findings.some((f) => f.vendor === "meta_pixel")) {
    addFinding(report, "meta_pixel", null, "inline script", "fbevents.js loader (no fbq('init', ...) found)");
  }
  // Measurement Protocol / server-side collect endpoints in inline code
  const collectRe = /['"](https?:\/\/[^'"]*\/(?:g\/collect|mp\/collect)[^'"]*)['"]/g;
  let cm: RegExpExecArray | null;
  while ((cm = collectRe.exec(inlineText)) !== null) {
    addFinding(report, "server_side", null, "inline script", cm[1] ?? "");
  }

  // --- noscript iframes (GTM) and img pixels (Meta, UA) ---
  for (const iframe of root.querySelectorAll("iframe")) {
    const src = iframe.getAttribute("src") ?? "";
    const m = src.match(/googletagmanager\.com\/ns\.html\?.*\bid=(GTM-[A-Z0-9]{4,})/i);
    if (m) addFinding(report, "gtm", m[1] ?? null, "noscript iframe", src);
  }
  // node-html-parser keeps noscript content as raw text; scan it too
  for (const nos of root.querySelectorAll("noscript")) {
    const text = nos.innerHTML ?? "";
    const gtmM = text.match(/googletagmanager\.com\/ns\.html\?[^"']*\bid=(GTM-[A-Z0-9]{4,})/i);
    if (gtmM && !report.findings.some((f) => f.vendor === "gtm" && f.location === "noscript iframe")) {
      addFinding(report, "gtm", gtmM[1] ?? null, "noscript iframe", snippet(text, gtmM.index ?? 0));
    }
    const fbM = text.match(/facebook\.com\/tr\?[^"']*\bid=(\d{8,20})/i);
    if (fbM) addFinding(report, "meta_pixel", fbM[1] ?? null, "img pixel", snippet(text, fbM.index ?? 0));
  }
  for (const img of root.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    const m = src.match(/facebook\.com\/tr\?.*\bid=(\d{8,20})/i);
    if (m) addFinding(report, "meta_pixel", m[1] ?? null, "img pixel", src);
  }

  // --- consent / CMP signals (scan whole document once) ---
  for (const { name, re } of CONSENT_SIGNALS) {
    const m = html.match(re);
    if (m) report.consent.push({ name, evidence: snippet(html, m.index ?? 0, 60) });
  }

  return report;
}

// ---------------------------------------------------------------------------
// Duplicate analysis
// ---------------------------------------------------------------------------

export interface DuplicateIssue {
  severity: "high" | "medium" | "info";
  title: string;
  detail: string;
}

/**
 * Analyze a TrackingReport for duplicate tags and double-fire patterns.
 */
export function findDuplicates(report: TrackingReport): DuplicateIssue[] {
  const issues: DuplicateIssue[] = [];

  // Same ID *initialized* multiple times. GTM is excluded here: its inline
  // pattern matches ID mentions (which legitimately repeat in config JSON),
  // not initializations — duplicate GTM is caught by the container check below.
  const seen = new Map<string, TagFinding[]>();
  for (const f of report.findings) {
    if (!f.id || f.vendor === "gtm") continue;
    const key = `${f.vendor}:${f.id}`;
    const list = seen.get(key) ?? [];
    list.push(f);
    seen.set(key, list);
  }
  for (const [key, list] of seen) {
    const [, id] = key.split(":");
    const inlineConfigs = list.filter((f) => f.location === "inline script");
    if (inlineConfigs.length > 1) {
      issues.push({
        severity: "high",
        title: `${list[0]!.vendorName} ID ${id} is initialized ${inlineConfigs.length} times`,
        detail:
          `The same ID appears in ${inlineConfigs.length} separate inline snippets. ` +
          `Every page view and event is likely being sent ${inlineConfigs.length}x, inflating all metrics.`,
      });
    }
  }

  // Multiple GTM containers
  const gtmIds = report.idsByVendor.get("gtm") ?? [];
  if (gtmIds.length > 1) {
    issues.push({
      severity: "medium",
      title: `${gtmIds.length} Google Tag Manager containers on one page (${gtmIds.join(", ")})`,
      detail:
        "Multiple containers usually means an old container was never removed. " +
        "If both fire the same tags, conversions and pageviews double-count.",
    });
  }

  // Multiple GA4 properties
  const ga4Ids = report.idsByVendor.get("ga4") ?? [];
  if (ga4Ids.length > 1) {
    issues.push({
      severity: "medium",
      title: `${ga4Ids.length} different GA4 measurement IDs (${ga4Ids.join(", ")})`,
      detail:
        "Two GA4 properties can be intentional (rollup + local property) but is more often a leftover. " +
        "Verify both properties are wanted; otherwise sessions split across properties.",
    });
  }

  // Multiple Meta pixel IDs
  const metaIds = report.idsByVendor.get("meta_pixel") ?? [];
  if (metaIds.length > 1) {
    issues.push({
      severity: "medium",
      title: `${metaIds.length} different Meta Pixel IDs (${metaIds.join(", ")})`,
      detail: "Multiple pixels re-fire the same PageView events; Meta may also dedupe unpredictably.",
    });
  }

  // gtag.js loaded more than once
  const gtagLoads = report.scriptSrcs.filter((s) => /googletagmanager\.com\/gtag\/js/i.test(s));
  if (gtagLoads.length > 1) {
    issues.push({
      severity: "medium",
      title: `gtag.js loader included ${gtagLoads.length} times`,
      detail: "The gtag library only needs to load once; extra copies waste bandwidth and can double-register configs.",
    });
  }

  // GTM + standalone gtag for the same GA4 ID → classic double-fire pattern
  const hasGtm = gtmIds.length > 0;
  const ga4Standalone = report.findings.some(
    (f) => f.vendor === "ga4" && (f.location === "inline script" || f.location === "external script src")
  );
  if (hasGtm && ga4Standalone && ga4Ids.length > 0) {
    issues.push({
      severity: "info",
      title: "GTM container AND hardcoded GA4 tag on the same page",
      detail:
        `GA4 (${ga4Ids.join(", ")}) is loaded directly in the HTML while GTM (${gtmIds.join(", ")}) is also present. ` +
        "If the GTM container also has a GA4 configuration tag, every event fires twice. " +
        "This static scan cannot see inside the container — verify in GTM or with GA4 DebugView.",
    });
  }

  // Legacy UA still present
  if ((report.idsByVendor.get("ua") ?? []).length > 0) {
    issues.push({
      severity: "info",
      title: "Legacy Universal Analytics tag still on the page",
      detail: "UA stopped processing data in July 2023. The tag is dead weight and should be removed.",
    });
  }

  return issues;
}
