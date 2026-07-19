/**
 * Lab performance metrics via Playwright + Chromium.
 *
 * These are LAB numbers from one load on this machine — useful for spotting
 * regressions and gross problems, not a substitute for field data (CrUX/RUM).
 * Playwright is a devDependency; when the browser is missing the tool returns
 * the exact install command instead of crashing.
 */
import { assertResolvesPublic, assertSafeUrl } from "./url-guard.js";

export interface LabMetrics {
  finalUrl: string;
  ttfbMs: number | null;
  fcpMs: number | null;
  lcpMs: number | null;
  cls: number | null;
  domContentLoadedMs: number | null;
  loadEventMs: number | null;
  requestCount: number;
  transferKb: number; // compressed bytes over the wire (reported transferSize)
  decodedKb: number; // decompressed body bytes
  byType: Record<string, { count: number; transferKb: number }>;
}

export class PerformanceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PerformanceUnavailableError";
  }
}

const INSTALL_HINT =
  "Chromium for Playwright is not installed. Run:\n\n" +
  "    npx playwright install chromium\n\n" +
  "then retry. (Playwright itself ships as a devDependency of webaudit-mcp.)";

const SETTLE_MS = 3_000; // let LCP/CLS settle after load
const NAV_TIMEOUT_MS = 30_000;

export async function measurePerformance(rawUrl: string): Promise<LabMetrics> {
  const url = assertSafeUrl(rawUrl);
  await assertResolvesPublic(url);

  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    throw new PerformanceUnavailableError(
      "The playwright package is not installed. Run `npm install` in the webaudit-mcp directory, then:\n\n" +
        "    npx playwright install chromium"
    );
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/executable doesn't exist|browserType\.launch/i.test(msg)) {
      throw new PerformanceUnavailableError(INSTALL_HINT);
    }
    throw err;
  }

  try {
    const context = await browser.newContext({ viewport: { width: 1365, height: 900 } });
    const page = await context.newPage();

    // Buffered observers must be registered before navigation
    await page.addInitScript(() => {
      const w = window as unknown as { __wa: { lcp: number | null; cls: number; fcp: number | null } };
      w.__wa = { lcp: null, cls: 0, fcp: null };
      new PerformanceObserver((list) => {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last) w.__wa.lcp = last.startTime;
      }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as PerformanceEntry[]) {
          const shift = entry as unknown as { hadRecentInput: boolean; value: number };
          if (!shift.hadRecentInput) w.__wa.cls += shift.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === "first-contentful-paint") w.__wa.fcp = entry.startTime;
        }
      }).observe({ type: "paint", buffered: true });
    });

    const response = await page.goto(url.toString(), { waitUntil: "load", timeout: NAV_TIMEOUT_MS });
    if (!response) {
      throw new PerformanceUnavailableError(`Chromium could not load ${url} (no response).`);
    }
    await page.waitForTimeout(SETTLE_MS);

    const metrics = await page.evaluate(() => {
      const w = window as unknown as { __wa: { lcp: number | null; cls: number; fcp: number | null } };
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const byType: Record<string, { count: number; transferKb: number }> = {};
      let transfer = 0;
      let decoded = 0;
      for (const r of resources) {
        transfer += r.transferSize || 0;
        decoded += r.decodedBodySize || 0;
        const kind = r.initiatorType || "other";
        byType[kind] = byType[kind] ?? { count: 0, transferKb: 0 };
        byType[kind].count++;
        byType[kind].transferKb += (r.transferSize || 0) / 1024;
      }
      if (nav) {
        transfer += nav.transferSize || 0;
        decoded += nav.decodedBodySize || 0;
      }
      return {
        finalUrl: location.href,
        ttfbMs: nav ? nav.responseStart : null,
        fcpMs: w.__wa.fcp,
        lcpMs: w.__wa.lcp,
        cls: w.__wa.cls,
        domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : null,
        loadEventMs: nav ? nav.loadEventEnd : null,
        requestCount: resources.length + 1,
        transferKb: transfer / 1024,
        decodedKb: decoded / 1024,
        byType,
      };
    });

    // Round the per-type accumulations
    for (const key of Object.keys(metrics.byType)) {
      metrics.byType[key]!.transferKb = Math.round(metrics.byType[key]!.transferKb);
    }
    return metrics as LabMetrics;
  } finally {
    await browser.close();
  }
}
