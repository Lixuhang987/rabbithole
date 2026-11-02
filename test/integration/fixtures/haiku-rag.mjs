import http from "node:http";

export const haikuInstructions = "HAIKU_UPSTREAM_INSTRUCTIONS: Search the user's documents before answering from memory.";
export const haikuImage = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

export async function createHaikuFixture() {
  const calls = [];
  const properties = {
    search_documents: { query: { type: "string" }, sources: { type: "array", items: { type: "string" } } },
    get_document: { document_id: { type: "string" }, source: { type: "string" } },
    get_document_outline: { document_id: { type: "string" } },
    get_document_section: { document_id: { type: "string" }, section_id: { type: "string" } },
    list_documents: {},
    execute_code: { code: { type: "string" } },
    search_documents_by_image: { image_base64: { type: "string" } },
    delete_document: { document_id: { type: "string" } },
  };
  const tools = Object.entries(properties).map(([name, fields]) => ({
    name, description: `Upstream ${name} guidance.`,
    inputSchema: { type: "object", properties: fields },
  }));
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const message = JSON.parse(raw);
    calls.push(message);
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (message.method === "initialize") {
      result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "haiku-rag", version: "test" }, instructions: haikuInstructions };
    } else if (message.method === "tools/list") {
      result = { tools };
    } else if (message.method === "tools/call") {
      const { name, arguments: args } = message.params;
      if (args?.query === "slow") return;
      if (args?.query === "error") result = { content: [{ type: "text", text: "Knowledge base unavailable." }], isError: true };
      else if (name === "search_documents") result = { content: [
        { type: "text", text: "HAIKU_TOOL_ROUNDTRIP: Document ID: manual; Collection: notes; p. 3: 青鹭备份时间 03:30。" },
        { type: "image", mimeType: "image/png", data: haikuImage },
      ] };
      else if (name === "search_documents_by_image") result = { content: [{ type: "image", mimeType: "image/png", data: haikuImage }] };
      else if (name === "get_document") result = { content: [{ type: "text", text: "Manual: 03:30" }], structuredContent: { id: "manual", content: "03:30" } };
      else if (name === "get_document_outline") result = { content: [{ type: "text", text: '[{"id":"section-1","title":"Backups","page_numbers":[3]}]' }] };
      else if (name === "get_document_section") result = { content: [{ type: "text", text: "Backups: 03:30" }] };
      else if (name === "list_documents") result = { content: [{ type: "text", text: '[{"id":"manual","title":"Manual","source":"notes"}]' }] };
      else if (name === "execute_code") result = { content: [{ type: "text", text: "Document count: 1" }] };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture has no port.");
  return { url: `http://127.0.0.1:${address.port}/mcp`, calls,
    close: () => new Promise((resolve) => { server.close(() => resolve(undefined)); server.closeAllConnections(); }) };
}
