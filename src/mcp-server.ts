import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadDotEnv } from "./config.js";
import { createPosinMcpServer } from "./mcp-factory.js";

async function run(): Promise<void> {
  loadDotEnv();
  const server = createPosinMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((err) => {
  console.error("posin MCP stdio server failed:", err);
  process.exit(1);
});
