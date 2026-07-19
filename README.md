# webaudit-mcp

**MCP server that audits any public web page for tracking tags, duplicate pixels, page weight, header hygiene, and lab performance — from inside Claude Code or Claude Desktop.**

Real session, captured 2026-07-19 (`npm run smoke -- https://web.dev`):

```
# tools/list -> audit_page, detect_tracking_tags, find_duplicate_tags,
#               measure_performance, analyze_page_weight, check_headers, tracking_summary

=== tracking_summary(https://web.dev) ===

# Tracking setup summary — https://web.dev/

## What is installed
- **Google Tag Manager** — ID GTM-MZWCJPP

## What this means for media buying
- Tags are (at least partly) managed through Google Tag Manager — changes go through
  the container, not the site code.

## Consent
- **No consent management detected.** If tags fire for EU visitors before consent, the
  data is legally risky and Consent Mode modeling is unavailable.

## Issues to raise
- No duplicate tags or double-fire patterns found in the static scan.

_Static HTML scan only — runtime-injected tags are invisible here. Cross-check with
GA4 DebugView / Meta Pixel Helper before big spend decisions._

=== audit_page(http://169.254.169.254/latest/meta-data/) ===

Error: Refusing to fetch "169.254.169.254" — private/loopback/link-local addresses
are blocked (SSRF protection).
```

That last call is deliberate: point any tool at a broken, private, or non-HTML URL and you get a structured, actionable error — never a crash or a hang.

## Quick start (under 60 seconds)

```bash
git clone <this-repo> webaudit-mcp
cd webaudit-mcp
npm install
npm run build
```

**Claude Code:**

```bash
claude mcp add webaudit -- node /absolute/path/to/webaudit-mcp/dist/index.js
```

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "webaudit": {
      "command": "node",
      "args": ["/absolute/path/to/webaudit-mcp/dist/index.js"]
    }
  }
}
```

Then ask: *"Audit https://example.com"* or *"What tracking is installed on web.dev?"*

Optional — only needed for `measure_performance` (lab Core Web Vitals):

```bash
npx playwright install chromium
```

No API keys, no environment variables, no configuration files.

## Why I built this

I have spent years on both sides of this problem: running Google Ads, Meta, and Taboola campaigns, and building the tracking under them myself — GA4, GTM, server-side events. Broken tracking silently burns ad budgets: a duplicate GA4 config doubles every metric, a leftover GTM container re-fires conversions, and nobody notices until the numbers stop making sense. The tools to check for it are scattered across browser extensions, PageSpeed, and manual view-source archaeology.

This server puts the whole check behind one conversational interface, built the way I think an MCP server should be: strict input validation, SSRF-guarded fetching, structured errors instead of crashes, and honest labels on every number (lab vs field, measured vs estimated). The report is written for a developer **and** a media buyer: which analytics/pixel IDs are installed and where, whether anything double-fires, what the page weighs, and how the response headers look.

## Tools

| Tool | What it does |
|---|---|
| `audit_page` | One-shot report: tracking tags + duplicate risks + header hygiene + resource counts. Fast, no browser. |
| `detect_tracking_tags` | Static HTML scan for GA4, GTM, legacy UA, Google Ads, Meta Pixel, TikTok, LinkedIn Insight, Hotjar, Microsoft Clarity, server-side/first-party tagging, and consent platforms. Reports IDs and where each was found. |
| `find_duplicate_tags` | Flags double-initialized IDs, multiple GTM containers, GTM + hardcoded GA4 double-fire patterns, duplicate pixel IDs, dead UA tags. |
| `measure_performance` | Headless-Chromium lab metrics: TTFB, FCP, LCP, CLS, load times, request count, transfer sizes. Clearly labeled lab data. |
| `analyze_page_weight` | Counts and byte sizes of scripts/styles/images/fonts/iframes referenced in the HTML; largest third-party scripts. |
| `check_headers` | Caching, compression, HSTS, CSP, clickjacking, referrer policy — informational grades with explanations, no synthetic scores. |
| `tracking_summary` | Plain-language briefing on the tracking setup, written for a media buyer: what is installed, what it means for campaigns, consent posture, issues to raise. |

## Example: lab performance (same captured session)

```
=== measure_performance(https://web.dev) ===

# Lab performance metrics for https://web.dev/

**LAB DATA** — one headless-Chromium load from this machine. Not field data (no CrUX/RUM), no INP.

| Metric | Value |
|---|---|
| TTFB (time to first byte) | 378 ms |
| FCP (first contentful paint) | 632 ms |
| LCP (largest contentful paint) | 892 ms |
| CLS (cumulative layout shift) | 0.088 |
| DOMContentLoaded | 626 ms |
| Load event | 1.43 s |
| Requests | 60 |
| Transferred (compressed) | 152.9 KB |
| Decoded (uncompressed) | 318.0 KB |
```

## Design decisions

- **SSRF hygiene** — http/https only; `localhost`, `.local`/`.internal` hostnames, and private/loopback/link-local/CGNAT IP ranges (v4 and v6, including IPv4-mapped forms) are refused. Hostnames are DNS-resolved before fetching so a public name pointing at `192.168.x.x` is also refused. Redirects are followed manually (max 5) and every hop is re-validated.
- **Bounded everything** — 15 s request timeout, 5 MiB response cap, 30-resource measurement cap with concurrency limit 6, content-type enforcement for HTML tools.
- **Structured errors** — every failure path returns an MCP `isError` result with a message that says what to do next (including the exact `npx playwright install chromium` command when the browser is missing).
- **Tested without the network** — 60 vitest tests cover the guards, the fetcher (timeouts, caps, redirect re-validation), tag detection on synthetic fixtures, and a real MCP client calling the real server over the SDK's in-memory transport. `npm test` never touches the internet; `npm run smoke` does, on purpose.

Built with the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (`McpServer` + `registerTool`, zod input schemas, stdio transport). Developed with Claude Code.

## Limitations

- **Static scan** — `detect_tracking_tags`, `find_duplicate_tags`, and `tracking_summary` read the served HTML only. Tags injected at runtime by GTM, a CMP after consent, or client-side routing are invisible to them. The reports say so explicitly.
- **Lab data, not field data** — `measure_performance` is one headless load from your machine: no INP (needs real interaction), no CrUX percentiles, and numbers vary run to run. Treat it as a smoke check, not a Core Web Vitals verdict.
- **Single page scope** — every tool audits exactly the URL you give it. No crawling.
- **Third-party classification is a heuristic** — registrable-domain comparison without a full Public Suffix List; `foo.co.uk` style domains are handled, exotic suffixes may misclassify.
- **Transfer sizes can read 0 B** — cross-origin resources without `Timing-Allow-Origin` hide their size from the browser; page-weight measurements reflect what this client was served, which may differ from what your browser gets.
- **Bot protection** — sites behind aggressive bot walls (Cloudflare challenges etc.) may serve this tool different HTML than they serve a real browser.

## License

MIT — see [LICENSE](LICENSE).
