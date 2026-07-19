/**
 * Smoke test: drive the built stdio server with a real MCP client against
 * live sites. Run with `npm run smoke` (network required).
 *
 *   node scripts/smoke.mjs [url]
 *
 * Not part of the vitest suite — this intentionally hits the internet.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const target = process.argv[2] ?? "https://example.com";

const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/index.js"],
});
const client = new Client({ name: "smoke-client", version: "0.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`# tools/list -> ${tools.map((t) => t.name).join(", ")}\n`);

async function call(name, url) {
  console.log(`\n=== ${name}(${url}) ===\n`);
  const result = await client.callTool({ name, arguments: { url } });
  for (const item of result.content) {
    if (item.type === "text") console.log(item.text);
  }
  if (result.isError) console.log("(returned as structured error)");
}

await call("audit_page", target);
await call("tracking_summary", target);
await call("check_headers", target);
await call("measure_performance", target);
// Error-path demo: a URL that must be refused
await call("audit_page", "http://169.254.169.254/latest/meta-data/");

await client.close();
