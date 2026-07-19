#!/usr/bin/env node
/**
 * webaudit-mcp — MCP server entry point (stdio transport).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./tools.js";

const server = new McpServer({
  name: "webaudit-mcp",
  version: "0.1.0",
});

registerTools(server);

const transport = new StdioServerTransport();
await server.connect(transport);

// stdout carries the MCP protocol; operational messages go to stderr
console.error("webaudit-mcp running on stdio (7 tools registered)");
