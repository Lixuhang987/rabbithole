import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { HAIKU_ACTIONS, callHaikuRag, connectHaikuRag } from "./haiku-rag.js";

const [endpoint] = process.argv.slice(2);
if (!endpoint) throw new Error("A haiku.rag MCP endpoint is required.");
const upstream = await connectHaikuRag(endpoint);
const controller = new AbortController();
const calls = new Set();
const server = new McpServer({ name: "rabbithole_haiku_rag", version: "1.0.0" });
server.registerTool("haiku_rag", {
  description: "Use the haiku-rag skill to search ingested documents, read complete revisioned chapters with continuation, inspect section image assets, or compute in the document sandbox. action=describe returns available upstream operations and JSON argument schemas. Follow the skill's complete-section protocol for chapter requests.",
  inputSchema: {
    action: z.enum(HAIKU_ACTIONS),
    arguments: z.record(z.unknown()).optional().describe("The selected operation's JSON arguments; use action=describe to see its schema."),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}, async (args, extra) => {
  const cancellation = new AbortController();
  const abort = () => cancellation.abort();
  controller.signal.addEventListener("abort", abort, { once: true });
  extra.signal.addEventListener("abort", abort, { once: true });
  if (controller.signal.aborted || extra.signal.aborted) abort();
  const call = callHaikuRag(upstream, args, { signal: cancellation.signal });
  calls.add(call);
  try { return await call; } catch (error) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  } finally {
    calls.delete(call);
    controller.signal.removeEventListener("abort", abort);
    extra.signal.removeEventListener("abort", abort);
  }
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  controller.abort();
  await Promise.allSettled([...calls]);
  await upstream.close();
  process.exit(0);
}
server.server.onclose = shutdown;
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
await server.connect(new StdioServerTransport());
