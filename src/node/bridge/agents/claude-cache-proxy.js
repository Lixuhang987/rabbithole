import { parseRequestBody } from "../../shared/http.js";
import { createProviderProxy } from "./provider-proxy.js";

const MAX_CACHE_BREAKPOINTS = 4;

function markArticlePrefix(body, articlePrefix) {
  if (!articlePrefix || !Array.isArray(body?.messages)) return;
  const articleBlock = body.messages.filter((message) => message?.role === "user" && Array.isArray(message.content))
    .flatMap((message) => message.content).find((block) => block?.type === "text" && block.text === articlePrefix);
  if (!articleBlock || articleBlock.cache_control) return;
  const blocks = [
    ...(Array.isArray(body.tools) ? body.tools : []),
    ...(Array.isArray(body.system) ? body.system : []),
    ...body.messages.flatMap((message) => Array.isArray(message?.content) ? message.content : []),
  ];
  const count = Number(Boolean(body.cache_control)) + blocks.filter((block) => block?.cache_control).length;
  if (count >= MAX_CACHE_BREAKPOINTS) return;
  const extended = body.cache_control?.ttl === "1h"
    || blocks.slice(blocks.indexOf(articleBlock) + 1).some((block) => block?.cache_control?.ttl === "1h");
  articleBlock.cache_control = { type: "ephemeral", ...(extended ? { ttl: "1h" } : {}) };
}

export function createClaudeCacheProxy({ upstream, sessionId, root, articlePrefix }) {
  return createProviderProxy({ upstream, async rewrite(req, pathname, headers) {
    if (req.method !== "POST" || pathname !== "/v1/messages"
      || (headers["content-encoding"] && headers["content-encoding"] !== "identity")) return;
    const body = await parseRequestBody(req, { maxBytes: Infinity });
    if (typeof body?.metadata?.user_id === "string") {
      let identity;
      try { identity = JSON.parse(body.metadata.user_id); } catch {}
      if (identity?.session_id === sessionId) {
        body.metadata.user_id = JSON.stringify({ ...identity, session_id: root });
      }
    }
    markArticlePrefix(body, articlePrefix);
    return Buffer.from(JSON.stringify(body));
  } });
}
