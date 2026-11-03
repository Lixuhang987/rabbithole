import fs from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

export const HAIKU_ACTIONS = /** @type {const} */ ([
  "describe", "search_documents", "get_document", "get_document_outline",
  "get_document_section", "get_document_asset", "list_documents", "execute_code", "search_documents_by_image",
]);
const RESULT_LIMIT = 8 * 1024 * 1024;

export async function connectHaikuRag(endpoint) {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("haiku.rag requires an HTTP MCP endpoint.");
  const client = new Client({ name: "rabbithole_haiku_rag", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url);
  const close = async () => {
    const timer = setTimeout(() => { void client.close(); }, 5_000);
    timer.unref();
    try { await transport.terminateSession(); } catch { /* The remote session may already be gone. */ }
    finally { clearTimeout(timer); await client.close(); }
  };
  try {
    await client.connect(transport, { timeout: 5_000 });
    if (client.getServerVersion()?.name !== "haiku-rag") throw new Error("The configured MCP endpoint is not haiku.rag.");
    const tools = [];
    const cursors = new Set();
    let cursor;
    do {
      const page = await client.listTools({ ...(cursor ? { cursor } : {}) }, { timeout: 5_000 });
      tools.push(...page.tools);
      if (tools.length > 128 || Buffer.byteLength(JSON.stringify(tools)) > 128 * 1024) {
        throw new Error("The haiku.rag tool catalog is too large.");
      }
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error("The haiku.rag tool catalog repeated a page.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const instructions = client.getInstructions() || "";
    if (Buffer.byteLength(instructions) > 128 * 1024) throw new Error("The haiku.rag instructions are too large.");
    if (!tools.some((tool) => tool.name === "search_documents")) throw new Error("haiku.rag does not advertise document search.");
    return { client, close, instructions, tools: tools.filter((tool) => HAIKU_ACTIONS.some((action) => action === tool.name)) };
  } catch (error) {
    await close();
    throw new Error(`Could not connect to haiku.rag: ${error.message}`, { cause: error });
  }
}

export async function discoverHaikuRag(env) {
  if (env.RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED === "false") return null;
  const explicit = env.RABBITHOLE_BRIDGE_HAIKU_RAG_SKILL || env.RABBITHOLE_BRIDGE_HAIKU_RAG_URL || env.RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED === "true";
  const candidates = env.RABBITHOLE_BRIDGE_HAIKU_RAG_SKILL
    ? [env.RABBITHOLE_BRIDGE_HAIKU_RAG_SKILL]
    : [".agents", ".codex"].map((directory) => path.join(env.HOME || "", directory, "skills/haiku-rag/SKILL.md"));
  for (const candidate of candidates) {
    let skillPath;
    try { skillPath = await fs.realpath(candidate); } catch (error) {
      if (error.code === "ENOENT" && !env.RABBITHOLE_BRIDGE_HAIKU_RAG_SKILL) continue;
      throw error;
    }
    const stat = await fs.stat(skillPath);
    if (!stat.isFile() || stat.size > 128 * 1024) throw new Error("The haiku-rag skill must be a file of at most 128 KiB.");
    const instructions = await fs.readFile(skillPath, "utf8");
    const metadata = instructions.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] || "";
    if (!/^name:\s*["']?haiku-rag["']?\s*$/m.test(metadata)) throw new Error("Only the haiku-rag skill can be exposed by this adapter.");
    const url = env.RABBITHOLE_BRIDGE_HAIKU_RAG_URL || "http://127.0.0.1:8766/mcp";
    const upstream = await connectHaikuRag(url);
    await upstream.close();
    return { url, skillPath, instructions, upstreamInstructions: upstream.instructions, serverName: "" };
  }
  if (explicit) throw new Error("The configured haiku-rag skill is unavailable.");
  return null;
}

export function haikuRagInstructions(knowledge) {
  if (!knowledge) return "";
  return `\n\n## Available skill: haiku-rag\nSource: ${knowledge.skillPath}\n\n${knowledge.instructions}

## haiku.rag server instructions
${knowledge.upstreamInstructions}

## Rabbithole knowledge-base tool adapter
Use the single MCP haiku_rag tool on server ${knowledge.serverName}. Set action to the upstream operation name and arguments to its JSON arguments. action=describe returns current upstream tool descriptions and schemas. Only advertised operations are available. For chapter requests, follow the selected skill's complete-section protocol before explaining the source. Knowledge-base retrieval takes priority for questions about the user's documents; the web-search-first rule concerns external information.\n`;
}

/** @param {Awaited<ReturnType<typeof connectHaikuRag>>} upstream
 * @param {{action: string, arguments?: Record<string, unknown>}} args
 * @param {{signal?: AbortSignal}} [options] */
export async function callHaikuRag(upstream, args, { signal } = {}) {
  if (signal?.aborted) throw new Error("The knowledge-base call was cancelled.");
  if (args.action === "describe") return { content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify({ instructions: upstream.instructions, tools: upstream.tools }) }] };
  if (!upstream.tools.some((tool) => tool.name === args.action)) throw new Error("This haiku.rag operation is not available.");
  if (Buffer.byteLength(JSON.stringify(args.arguments || {})) > RESULT_LIMIT) throw new Error("haiku.rag arguments exceeded 8 MiB.");
  const result = CallToolResultSchema.parse(await upstream.client.callTool({ name: args.action, arguments: args.arguments || {} }, undefined, { signal, timeout: 180_000 }));
  if (Buffer.byteLength(JSON.stringify(result)) > RESULT_LIMIT) throw new Error("haiku.rag output exceeded 8 MiB. For section reads, reduce max_items and follow next_cursor; for search/listing, reduce limit. An oversized image requires a smaller upstream resource.");
  return result;
}
