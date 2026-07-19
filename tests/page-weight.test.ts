import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzePageWeight, extractResources, isThirdParty } from "../src/lib/page-weight.js";

vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
  },
}));

const fullStack = readFileSync(new URL("./fixtures/full-stack.html", import.meta.url), "utf-8");
const PAGE_URL = "https://shop.example.com/";

describe("isThirdParty", () => {
  it("treats same registrable domain as first-party", () => {
    expect(isThirdParty("https://cdn.example.com/x.js", "https://www.example.com/")).toBe(false);
    expect(isThirdParty("https://example.com/x.js", "https://example.com/")).toBe(false);
  });

  it("treats different domains as third-party", () => {
    expect(isThirdParty("https://cdn.vendor.net/x.js", "https://example.com/")).toBe(true);
  });

  it("handles two-part TLDs", () => {
    expect(isThirdParty("https://assets.shop.co.uk/x.js", "https://www.shop.co.uk/")).toBe(false);
    expect(isThirdParty("https://other.co.uk/x.js", "https://shop.co.uk/")).toBe(true);
  });
});

describe("extractResources", () => {
  const resources = extractResources(fullStack, PAGE_URL);

  it("finds scripts, styles, images, fonts and iframes with absolute URLs", () => {
    const kinds = resources.reduce<Record<string, number>>((acc, r) => {
      acc[r.kind] = (acc[r.kind] ?? 0) + 1;
      return acc;
    }, {});
    expect(kinds.script).toBeGreaterThanOrEqual(5);
    expect(kinds.stylesheet).toBe(1);
    expect(kinds.image).toBe(2);
    expect(kinds.font).toBe(1);
    expect(kinds.iframe).toBeGreaterThanOrEqual(1);
    expect(resources.every((r) => r.url.startsWith("http"))).toBe(true);
  });

  it("resolves relative URLs against the page URL", () => {
    expect(resources.some((r) => r.url === "https://shop.example.com/assets/main.css")).toBe(true);
  });

  it("classifies third parties", () => {
    const widget = resources.find((r) => r.url.includes("cdn.thirdparty.example"));
    expect(widget?.thirdParty).toBe(true);
    const css = resources.find((r) => r.url.endsWith("main.css"));
    expect(css?.thirdParty).toBe(false);
  });
});

describe("analyzePageWeight", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL | string, opts: { method?: string }) => {
        const u = url.toString();
        if (opts?.method === "HEAD") {
          if (u.includes("widget.js")) {
            return new Response(null, { status: 200, headers: { "content-length": "204800" } });
          }
          // Others: HEAD without content-length forces GET fallback
          return new Response(null, { status: 200 });
        }
        return new Response("a".repeat(1000), { status: 200, headers: { "content-type": "text/plain" } });
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("measures resources via HEAD content-length or GET fallback", async () => {
    const html = `<html><head>
      <script src="https://cdn.thirdparty.example/widget.js"></script>
      <link rel="stylesheet" href="/main.css">
    </head><body><img src="/logo.png"></body></html>`;
    const report = await analyzePageWeight(html, PAGE_URL, 5000, false);
    expect(report.counts).toEqual({ script: 1, stylesheet: 1, image: 1, font: 0, iframe: 0 });
    const widget = report.resources.find((r) => r.url.includes("widget.js"));
    expect(widget?.bytes).toBe(204800);
    const css = report.resources.find((r) => r.url.endsWith("main.css"));
    expect(css?.bytes).toBe(1000); // GET fallback measured bytes
    expect(report.measured).toBe(3);
  });

  it("records errors per resource instead of failing the whole report", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
      })
    );
    const html = `<html><script src="https://dead.example/x.js"></script></html>`;
    const report = await analyzePageWeight(html, PAGE_URL, 100, false);
    expect(report.resources[0]!.bytes).toBeNull();
    expect(report.resources[0]!.error).toMatch(/Could not connect/);
  });
});
