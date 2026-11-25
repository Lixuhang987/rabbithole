import { buildJsonError, parseRequestBody } from "../../shared/http.js";
import { createProviderProxy } from "./provider-proxy.js";

export function createCodexCacheProxy({ upstream, roots }) {
  return createProviderProxy({ upstream, async rewrite(req, pathname, headers) {
    if (req.method !== "POST" || !/^\/responses(?:\/compact)?$/.test(pathname)) return;
    const root = roots.get(req.headers["thread-id"]);
    if (!root) {
      const error = buildJsonError("Unknown Codex cache lineage", 409);
      throw Object.assign(error, { responseBody: JSON.stringify({ error: { message: error.message } }) });
    }
    if (headers["content-encoding"]) throw buildJsonError("Encoded Codex requests are unsupported.", 415);
    const body = await parseRequestBody(req, { maxBytes: Infinity });
    body.prompt_cache_key = root;
    headers["session-id"] = root;
    return Buffer.from(JSON.stringify(body));
  } });
}
