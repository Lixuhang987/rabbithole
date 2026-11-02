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
  description: "Use the haiku-rag skill to search, read or compute over the user's ingested documents. action=describe returns the upstream operations and their JSON argument schemas. execute_code is the knowledge base's Python sandbox.",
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
