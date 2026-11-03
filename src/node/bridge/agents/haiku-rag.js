import { haikuRagEnabled } from "../config.js";

export const HAIKU_TOOLS = /** @type {const} */ ([
  "search_documents", "get_document", "get_document_outline",
  "get_document_section", "get_document_asset", "list_documents", "execute_code", "search_documents_by_image",
]);

/** Configure the native MCP client; Codex owns discovery and transport. */
export function haikuRagMcpConfig(env) {
  if (!haikuRagEnabled(env)) return null;
  const url = new URL(env.RABBITHOLE_BRIDGE_HAIKU_RAG_URL || "http://127.0.0.1:8766/mcp");
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("haiku.rag requires an HTTP MCP endpoint.");
  return { url: url.href };
}
