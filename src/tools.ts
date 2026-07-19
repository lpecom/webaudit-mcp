/**
 * MCP tool registration and report rendering.
 *
 * Every handler follows the same contract:
 *  - validate input (zod at the SDK boundary, url-guard inside)
 *  - never throw: all failures return { isError: true } with an actionable message
 *  - return readable Markdown a model can relay verbatim
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { safeFetch, FetchError } from "./lib/safe-fetch.js";
import { UrlGuardError } from "./lib/url-guard.js";
import {
  detectTracking,
  findDuplicates,
  vendorName,
  type TrackingReport,
  type DuplicateIssue,
} from "./lib/tracking.js";
import { analyzePageWeight, extractResources, type PageWeightReport } from "./lib/page-weight.js";
import { checkHeaders, type HeaderCheck } from "./lib/headers.js";
import { measurePerformance, PerformanceUnavailableError, type LabMetrics } from "./lib/performance.js";
import { fmtBytes, fmtMs, gradeIcon } from "./lib/format.js";

const urlInput = {
  url: z.string().describe("Absolute http(s) URL of the page to audit, e.g. https://example.com"),
};

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

function ok(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function fail(err: unknown): ToolResult {
  const message =
    err instanceof UrlGuardError || err instanceof FetchError || err instanceof PerformanceUnavailableError
      ? err.message
      : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
  return { isError: true, content: [{ type: "text", text: `Error: ${message}` }] };
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

function renderTracking(report: TrackingReport, url: string): string {
  const lines: string[] = [`# Tracking tags on ${url}`, ""];
  if (report.findings.length === 0) {
    lines.push("No known tracking tags detected in the served HTML.");
    lines.push("");
    lines.push(
      "Note: this is a static scan of the HTML document. Tags injected at runtime " +
        "(e.g. by a tag manager or a consent platform after opt-in) are not visible here."
    );
    return lines.join("\n");
  }

  lines.push("| Vendor | ID | Found in | Evidence |");
  lines.push("|---|---|---|---|");
  for (const f of report.findings) {
    const evidence = f.evidence.length > 90 ? f.evidence.slice(0, 90) + "…" : f.evidence;
    lines.push(`| ${f.vendorName} | ${f.id ?? "n/a"} | ${f.location} | \`${evidence.replace(/\|/g, "\\|")}\` |`);
  }

  lines.push("", "## Distinct IDs");
  for (const [vendor, ids] of report.idsByVendor) {
    lines.push(`- ${vendorName(vendor)}: ${ids.join(", ")}`);
  }

  lines.push("", "## Consent signals");
  if (report.consent.length === 0) {
    lines.push(
      "- None detected. If this site serves EU users with these tags firing pre-consent, that is a GDPR/ePrivacy problem."
    );
  } else {
    for (const c of report.consent) lines.push(`- ${c.name} detected`);
  }

  lines.push(
    "",
    `_Static scan: ${report.inlineScriptCount} inline scripts and ${report.scriptSrcs.length} external script tags inspected. ` +
      "Tags added at runtime by GTM or a CMP are not visible to this scan._"
  );
  return lines.join("\n");
}

function renderDuplicates(issues: DuplicateIssue[], report: TrackingReport, url: string): string {
  const lines: string[] = [`# Duplicate-tag check for ${url}`, ""];
  if (issues.length === 0) {
    const total = report.findings.length;
    lines.push(
      total === 0
        ? "No tracking tags found, so nothing to duplicate."
        : `No duplicate IDs or double-fire patterns found across ${total} detected tag reference(s).`
    );
    return lines.join("\n");
  }
  for (const issue of issues) {
    lines.push(`## ${gradeIcon(issue.severity)} ${issue.title}`);
    lines.push(issue.detail);
    lines.push("");
  }
  lines.push("_Severity: HIGH = double-counting almost certain, MEDIUM = likely misconfiguration, INFO = verify manually._");
  return lines.join("\n");
}

function renderHeaders(checks: HeaderCheck[], url: string, status: number): string {
  const lines: string[] = [`# Header check for ${url} (HTTP ${status})`, ""];
  lines.push("| Check | Grade | Value | Note |");
  lines.push("|---|---|---|---|");
  for (const c of checks) {
    const value = c.value ? `\`${c.value.replace(/\|/g, "\\|")}\`` : "n/a";
    lines.push(`| ${c.name} | ${gradeIcon(c.grade)} | ${value} | ${c.note} |`);
  }
  lines.push("", "_Grades are informational statements about header presence, not a security score._");
  return lines.join("\n");
}

function renderPageWeight(report: PageWeightReport, url: string): string {
  const lines: string[] = [`# Page weight for ${url}`, ""];
  lines.push(`- HTML document: ${fmtBytes(report.documentBytes)}${report.documentTruncated ? " (truncated at cap)" : ""}`);
  lines.push(
    `- Resources referenced: ${report.resources.length} ` +
      `(${report.counts.script} scripts, ${report.counts.stylesheet} stylesheets, ` +
      `${report.counts.image} images, ${report.counts.font} fonts, ${report.counts.iframe} iframes)`
  );

  const sized = report.resources.filter((r) => r.bytes !== null);
  const totalBytes = sized.reduce((sum, r) => sum + (r.bytes ?? 0), 0);
  lines.push(`- Measured ${report.measured} of ${report.resources.length} resources: ${fmtBytes(totalBytes)} total`);
  if (report.skipped > 0) lines.push(`- ${report.skipped} resources beyond the measurement cap were counted but not sized`);

  const thirdPartyScripts = sized
    .filter((r) => r.kind === "script" && r.thirdParty)
    .sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0))
    .slice(0, 10);
  if (thirdPartyScripts.length > 0) {
    lines.push("", "## Largest third-party scripts");
    lines.push("| Bytes | URL |");
    lines.push("|---|---|");
    for (const r of thirdPartyScripts) lines.push(`| ${fmtBytes(r.bytes)} | ${r.url} |`);
  }

  const failed = report.resources.filter((r) => r.error && !r.error.includes("cap reached"));
  if (failed.length > 0) {
    lines.push("", "## Resources that could not be measured");
    for (const r of failed.slice(0, 8)) lines.push(`- ${r.url}: ${r.error}`);
  }

  lines.push(
    "",
    "_Sizes are transfer sizes as served to this client (after content-encoding). " +
      "Third-party = different registrable domain than the page (heuristic). " +
      "Resources loaded dynamically by JavaScript are not visible to this static scan; " +
      "use measure_performance for the browser-observed totals._"
  );
  return lines.join("\n");
}

function renderPerformance(m: LabMetrics): string {
  const lines: string[] = [`# Lab performance metrics for ${m.finalUrl}`, ""];
  lines.push("**LAB DATA**: one headless-Chromium load from this machine. Not field data (no CrUX/RUM), no INP.");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| TTFB (time to first byte) | ${fmtMs(m.ttfbMs)} |`);
  lines.push(`| FCP (first contentful paint) | ${fmtMs(m.fcpMs)} |`);
  lines.push(`| LCP (largest contentful paint) | ${fmtMs(m.lcpMs)} |`);
  lines.push(`| CLS (cumulative layout shift) | ${m.cls === null ? "n/a" : m.cls.toFixed(3)} |`);
  lines.push(`| DOMContentLoaded | ${fmtMs(m.domContentLoadedMs)} |`);
  lines.push(`| Load event | ${fmtMs(m.loadEventMs)} |`);
  lines.push(`| Requests | ${m.requestCount} |`);
  lines.push(`| Transferred (compressed) | ${fmtBytes(m.transferKb * 1024)} |`);
  lines.push(`| Decoded (uncompressed) | ${fmtBytes(m.decodedKb * 1024)} |`);

  const types = Object.entries(m.byType).sort((a, b) => b[1].transferKb - a[1].transferKb);
  if (types.length > 0) {
    lines.push("", "## Transfer by initiator");
    lines.push("| Initiator | Requests | Transferred |");
    lines.push("|---|---|---|");
    for (const [kind, v] of types) lines.push(`| ${kind} | ${v.count} | ${fmtBytes(v.transferKb * 1024)} |`);
  }

  lines.push(
    "",
    "_Reference thresholds (Google, 75th percentile field data): LCP good < 2.5 s, CLS good < 0.1. " +
      "A single lab run can differ substantially from what real users experience. " +
      "A transfer of 0 B usually means a cross-origin resource without Timing-Allow-Origin (size hidden from the browser) or a cache hit._"
  );
  return lines.join("\n");
}

function renderTrackingSummary(report: TrackingReport, issues: DuplicateIssue[], url: string): string {
  const lines: string[] = [`# Tracking setup summary for ${url}`, ""];

  const vendors = [...report.idsByVendor.keys()];
  const noIdVendors = [...new Set(report.findings.filter((f) => !f.id).map((f) => f.vendor))].filter(
    (v) => !report.idsByVendor.has(v)
  );

  if (report.findings.length === 0) {
    lines.push(
      "**No tracking detected in the page HTML.** Either this site genuinely runs no analytics, " +
        "or everything is injected at runtime (tag manager / consent platform), which a static scan cannot see. " +
        "If you are buying media for this site, verify with the browser's network tab or GA4 DebugView before trusting any numbers."
    );
    return lines.join("\n");
  }

  lines.push("## What is installed");
  for (const [vendor, ids] of report.idsByVendor) {
    lines.push(`- **${vendorName(vendor)}**: ${ids.length === 1 ? `ID ${ids[0]}` : `IDs ${ids.join(", ")}`}`);
  }
  for (const vendor of noIdVendors) {
    lines.push(`- **${vendorName(vendor)}**: loader present, no ID extractable from the HTML`);
  }

  lines.push("", "## What this means for media buying");
  const has = (v: string) => report.idsByVendor.has(v as never) || noIdVendors.includes(v as never);
  if (has("gtm")) {
    lines.push("- Tags are (at least partly) managed through Google Tag Manager, so changes go through the container, not the site code.");
  }
  if (has("ga4")) lines.push("- GA4 is measuring the site; conversion imports to Google Ads are possible.");
  if (!has("ga4") && !has("gtm")) {
    lines.push("- No Google measurement found. Google Ads conversion tracking would need to be set up before spending.");
  }
  if (has("meta_pixel")) lines.push("- Meta Pixel present, so Meta campaigns can optimize on site events.");
  if (has("server_side")) {
    lines.push("- Signs of server-side/first-party tagging: more resilient to ad blockers, but harder to debug from the browser.");
  }

  lines.push("", "## Consent");
  if (report.consent.length > 0) {
    lines.push(`- Consent tooling detected: ${report.consent.map((c) => c.name).join(", ")}.`);
  } else {
    lines.push(
      "- **No consent management detected.** If tags fire for EU visitors before consent, " +
        "the data is legally risky and Consent Mode modeling is unavailable."
    );
  }

  lines.push("", "## Issues to raise");
  if (issues.length === 0) {
    lines.push("- No duplicate tags or double-fire patterns found in the static scan.");
  } else {
    for (const issue of issues) lines.push(`- ${gradeIcon(issue.severity)} ${issue.title}`);
  }

  lines.push(
    "",
    "_Static HTML scan only; runtime-injected tags are invisible here. " +
      "Cross-check with GA4 DebugView / Meta Pixel Helper before big spend decisions._"
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerTools(server: McpServer): void {
  server.registerTool(
    "audit_page",
    {
      title: "Audit a web page",
      description:
        "One-shot audit of a URL: tracking tags, duplicate-tag risks, response-header hygiene, and resource counts, " +
        "as a single readable report. Fast (no browser). For byte-level page weight use analyze_page_weight; " +
        "for lab Core Web Vitals use measure_performance.",
      inputSchema: urlInput,
    },
    async ({ url }) => {
      try {
        const page = await safeFetch(url, { expect: "html" });
        const tracking = detectTracking(page.body);
        const duplicates = findDuplicates(tracking);
        const headers = checkHeaders(page.headers, page.url);
        const resources = extractResources(page.body, page.url);

        const counts = { script: 0, stylesheet: 0, image: 0, font: 0, iframe: 0 };
        for (const r of resources) counts[r.kind]++;
        const thirdPartyCount = resources.filter((r) => r.thirdParty).length;

        const sections = [
          `# Audit of ${page.url}`,
          "",
          `- HTTP status: ${page.status}${page.redirects.length ? ` (after ${page.redirects.length} redirect(s))` : ""}`,
          `- HTML size: ${fmtBytes(page.bytesRead)}${page.truncated ? " (truncated at 5 MB cap)" : ""}`,
          `- Resources referenced in HTML: ${resources.length} (${counts.script} scripts, ${counts.stylesheet} stylesheets, ${counts.image} images, ${counts.font} fonts, ${counts.iframe} iframes; ${thirdPartyCount} third-party)`,
          "",
          "---",
          "",
          renderTracking(tracking, page.url),
          "",
          "---",
          "",
          renderDuplicates(duplicates, tracking, page.url),
          "",
          "---",
          "",
          renderHeaders(headers, page.url, page.status),
          "",
          "---",
          "",
          "Next steps: `analyze_page_weight` for byte sizes per resource, `measure_performance` for lab Core Web Vitals, " +
            "`tracking_summary` for a plain-language tracking briefing.",
        ];
        return ok(sections.join("\n"));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "detect_tracking_tags",
    {
      title: "Detect tracking tags",
      description:
        "Static scan of a page's HTML for analytics/advertising tags: GA4, Google Tag Manager, Universal Analytics, " +
        "Google Ads, Meta Pixel, TikTok, LinkedIn Insight, Hotjar, Microsoft Clarity, server-side/first-party tagging, " +
        "and consent platforms. Reports IDs and where each was found.",
      inputSchema: urlInput,
    },
    async ({ url }) => {
      try {
        const page = await safeFetch(url, { expect: "html" });
        return ok(renderTracking(detectTracking(page.body), page.url));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "find_duplicate_tags",
    {
      title: "Find duplicate tags",
      description:
        "Flag duplicate GA4/GTM/pixel installations and double-fire patterns: same ID initialized twice, multiple containers, " +
        "hardcoded GA4 next to GTM, multiple pixel IDs, legacy UA leftovers.",
      inputSchema: urlInput,
    },
    async ({ url }) => {
      try {
        const page = await safeFetch(url, { expect: "html" });
        const tracking = detectTracking(page.body);
        return ok(renderDuplicates(findDuplicates(tracking), tracking, page.url));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "measure_performance",
    {
      title: "Measure lab performance",
      description:
        "Load the page in headless Chromium (Playwright) and capture lab metrics: TTFB, FCP, LCP, CLS, load times, " +
        "request count and transfer sizes. Clearly labeled lab data, not field data. Requires the Playwright Chromium " +
        "browser; returns the install command if missing.",
      inputSchema: urlInput,
    },
    async ({ url }) => {
      try {
        return ok(renderPerformance(await measurePerformance(url)));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "analyze_page_weight",
    {
      title: "Analyze page weight",
      description:
        "Static page-weight analysis: counts and byte sizes of scripts, stylesheets, images, fonts and iframes referenced " +
        "in the HTML, plus the largest third-party scripts. Measures up to 30 resources with capped, guarded requests.",
      inputSchema: urlInput,
    },
    async ({ url }) => {
      try {
        const page = await safeFetch(url, { expect: "html" });
        const report = await analyzePageWeight(page.body, page.url, page.bytesRead, page.truncated);
        return ok(renderPageWeight(report, page.url));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "check_headers",
    {
      title: "Check response headers",
      description:
        "Inspect the page's HTTP response headers: caching policy, compression, HSTS, CSP, clickjacking protection, " +
        "referrer policy, CDN presence. Informational grades with explanations, no synthetic scores.",
      inputSchema: urlInput,
    },
    async ({ url }) => {
      try {
        const page = await safeFetch(url);
        return ok(renderHeaders(checkHeaders(page.headers, page.url), page.url, page.status));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "tracking_summary",
    {
      title: "Tracking setup summary",
      description:
        "Plain-language summary of a site's tracking setup written for a media buyer or marketer: what is installed, " +
        "what it means for campaigns, consent posture, and issues to raise with the dev team.",
      inputSchema: urlInput,
    },
    async ({ url }) => {
      try {
        const page = await safeFetch(url, { expect: "html" });
        const tracking = detectTracking(page.body);
        return ok(renderTrackingSummary(tracking, findDuplicates(tracking), page.url));
      } catch (err) {
        return fail(err);
      }
    }
  );
}
