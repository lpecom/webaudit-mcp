import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { safeFetch, FetchError } from "../src/lib/safe-fetch.js";
import { UrlGuardError } from "../src/lib/url-guard.js";

// DNS mock: "*.private.example" resolves to a private address, everything else public
vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(async (hostname: string) => {
      if (hostname === "nxdomain.example") throw new Error("ENOTFOUND");
      if (hostname.endsWith("private.example")) return [{ address: "192.168.7.7", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    }),
  },
}));

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function htmlResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    ...init,
  });
}

describe("safeFetch", () => {
  it("fetches an HTML page and returns body + headers", async () => {
    fetchMock.mockResolvedValueOnce(htmlResponse("<html><body>hi</body></html>"));
    const res = await safeFetch("https://site.example/");
    expect(res.status).toBe(200);
    expect(res.body).toContain("hi");
    expect(res.bytesRead).toBeGreaterThan(0);
    expect(res.truncated).toBe(false);
  });

  it("rejects non-HTML content when html is expected", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    );
    await expect(safeFetch("https://api.example/data", { expect: "html" })).rejects.toThrowError(
      /instead of an HTML page/
    );
  });

  it("caps the body at maxBytes and reports truncation", async () => {
    fetchMock.mockResolvedValueOnce(htmlResponse("x".repeat(100_000)));
    const res = await safeFetch("https://big.example/", { maxBytes: 1024 });
    expect(res.truncated).toBe(true);
    expect(res.bytesRead).toBe(1024);
    expect(res.body.length).toBe(1024);
  });

  it("times out and reports a helpful error", async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        })
    );
    await expect(safeFetch("https://slow.example/", { timeoutMs: 50 })).rejects.toThrowError(/timed out after 0.05s/);
  });

  it("follows redirects and re-validates each hop", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "https://next.example/page" } }))
      .mockResolvedValueOnce(htmlResponse("<html>landed</html>"));
    const res = await safeFetch("https://start.example/");
    expect(res.url).toBe("https://next.example/page");
    expect(res.redirects).toEqual(["https://next.example/page"]);
  });

  it("blocks redirects into private address space", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "http://intranet.private.example/admin" } })
    );
    await expect(safeFetch("https://start.example/")).rejects.toThrowError(/private address/);
  });

  it("blocks redirects to localhost immediately", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/" } })
    );
    await expect(safeFetch("https://start.example/")).rejects.toThrowError(UrlGuardError);
  });

  it("gives up after too many redirects", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://loop.example/" } })
    );
    await expect(safeFetch("https://loop.example/")).rejects.toThrowError(/Too many redirects/);
  });

  it("reports unresolvable domains cleanly", async () => {
    await expect(safeFetch("https://nxdomain.example/")).rejects.toThrowError(/DNS lookup failed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses private targets before any network call", async () => {
    await expect(safeFetch("http://192.168.1.1/router")).rejects.toThrowError(UrlGuardError);
    await expect(safeFetch("http://internal.private.example/")).rejects.toThrowError(/private address/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("wraps connection failures in a FetchError", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }));
    await expect(safeFetch("https://down.example/")).rejects.toThrowError(FetchError);
    await expect(
      (async () => {
        fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }));
        return safeFetch("https://down.example/");
      })()
    ).rejects.toThrowError(/Could not connect/);
  });
});
