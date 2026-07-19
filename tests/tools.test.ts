/**
 * Integration tests: a real MCP client calls the real server over an
 * in-memory transport. Network and DNS are mocked — nothing leaves the process.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../src/tools.js";

vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
  },
}));

const fullStack = readFileSync(new URL("./fixtures/full-stack.html", import.meta.url), "utf-8");
const duplicates = readFileSync(new URL("./fixtures/duplicates.html", import.meta.url), "utf-8");

let client: Client;

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((c) => c.text ?? "").join("\n");
}

beforeEach(async () => {
  const server = new McpServer({ name: "webaudit-test", version: "0.0.0" });
  registerTools(server);
  client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockHtml(body: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "text/html" } }))
  );
}

describe("MCP server over in-memory transport", () => {
  it("lists all seven tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "analyze_page_weight",
      "audit_page",
      "check_headers",
      "detect_tracking_tags",
      "find_duplicate_tags",
      "measure_performance",
      "tracking_summary",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.properties).toHaveProperty("url");
    }
  });

  it("detect_tracking_tags returns a readable report with IDs", async () => {
    mockHtml(fullStack);
    const result = await client.callTool({ name: "detect_tracking_tags", arguments: { url: "https://site.example/" } });
    expect(result.isError).toBeFalsy();
    const text = textOf(result);
    expect(text).toContain("G-TEST12345");
    expect(text).toContain("GTM-ABC1234");
    expect(text).toContain("123456789012345");
    expect(text).toContain("Cookiebot");
  });

  it("find_duplicate_tags surfaces the double-config", async () => {
    mockHtml(duplicates);
    const result = await client.callTool({ name: "find_duplicate_tags", arguments: { url: "https://site.example/" } });
    const text = textOf(result);
    expect(text).toContain("[HIGH]");
    expect(text).toContain("G-DUP999888");
  });

  it("audit_page combines tracking, duplicates and headers", async () => {
    mockHtml(fullStack);
    const result = await client.callTool({ name: "audit_page", arguments: { url: "https://site.example/" } });
    const text = textOf(result);
    expect(text).toContain("Tracking tags on");
    expect(text).toContain("Header check");
    expect(text).toContain("Duplicate-tag check");
  });

  it("tracking_summary speaks media-buyer language", async () => {
    mockHtml(fullStack);
    const result = await client.callTool({ name: "tracking_summary", arguments: { url: "https://site.example/" } });
    const text = textOf(result);
    expect(text).toContain("What is installed");
    expect(text).toContain("media buying");
    expect(text).toContain("Consent");
  });

  it("returns a structured error (not a crash) for an invalid URL", async () => {
    const result = await client.callTool({ name: "audit_page", arguments: { url: "not a url at all" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("not a valid URL");
  });

  it("returns a structured error for blocked SSRF targets", async () => {
    const result = await client.callTool({
      name: "detect_tracking_tags",
      arguments: { url: "http://169.254.169.254/latest/meta-data/" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("SSRF");
  });

  it("returns a structured error for non-HTML responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("%PDF-1.7", { status: 200, headers: { "content-type": "application/pdf" } }))
    );
    const result = await client.callTool({ name: "tracking_summary", arguments: { url: "https://site.example/file.pdf" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("instead of an HTML page");
  });

  it("returns a structured error when the site times out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, opts: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          })
      )
    );
    // The default timeout is 15s; this test relies on handlers passing through
    // safeFetch defaults, so instead call with an unreachable quick abort via
    // a rejected fetch to keep the suite fast.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: new Error("ETIMEDOUT") });
      })
    );
    const result = await client.callTool({ name: "check_headers", arguments: { url: "https://slow.example/" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Could not connect");
  });

  it("rejects a missing url argument at the schema boundary", async () => {
    const result = await client.callTool({ name: "audit_page", arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result).toLowerCase()).toContain("invalid");
  });
});
