import http from "node:http";

export const haikuInstructions = "HAIKU_UPSTREAM_INSTRUCTIONS: Search the user's documents before answering from memory.";
export const haikuImage = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAE0lEQVR4nGOUC+hhgAEmOAsvBwAxagEC7bB4YgAAAABJRU5ErkJggg==";

export async function createHaikuFixture({ assets = true } = {}) {
  const calls = [];
  const properties = {
    search_documents: { query: { type: "string" }, sources: { type: "array", items: { type: "string" } } },
    get_document: { document_id: { type: "string" }, source: { type: "string" } },
    get_document_outline: { document_id: { type: "string" }, source: { type: "string" } },
    get_document_section: { document_id: { type: "string" }, section_id: { type: "string" }, revision: { type: "string" }, source: { type: "string" }, cursor: { type: "string" }, max_items: { type: "integer", minimum: 1, maximum: 500 } },
    get_document_asset: { document_id: { type: "string" }, asset_id: { type: "string" }, revision: { type: "string" }, source: { type: "string" } },
    list_documents: {},
    execute_code: { code: { type: "string" } },
    search_documents_by_image: { image_base64: { type: "string" } },
    delete_document: { document_id: { type: "string" } },
  };
  const tools = Object.entries(properties).filter(([name]) => assets || name !== "get_document_asset").map(([name, fields]) => ({
    name, description: `Upstream ${name} guidance.`,
    inputSchema: { type: "object", properties: fields, required: name === "get_document_section"
      ? ["document_id", "section_id", "revision"] : name === "get_document_asset" ? ["document_id", "asset_id", "revision"] : [] },
  }));
  const revision = "parse-v1";
  const section = { document_id: "manual", source: "notes", id: "sec-backups", title: "1.3 Backups", revision,
    source_hash: "source-sha256", boundary_status: "verified", page_numbers: [3, 4],
    pages: [{ page_no: 3, printed_label: "10" }, { page_no: 4, printed_label: "11" }],
    total_elements: 2, quality_issues: [] };
  const element = { self_ref: "#/texts/1", position: 1, label: "text", text: "Backups: 03:30", page_numbers: [3], provenance: [], asset_id: null, caption_refs: [] };
  const picture = { self_ref: "#/pictures/0", position: 2, label: "picture", text: "Timing diagram", page_numbers: [4], provenance: [], asset_id: "img-timing", caption_refs: [] };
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
      else if (name === "get_document_outline") {
        const directory = { document_id: "manual", source: "notes", source_hash: "source-sha256", revision, status: "available", reasons: [], tree: [
          { id: "sec-backups", self_ref: "#/texts/0", title: "1.3 Backups", number: "1.3", level: 1, parent_id: null, page_numbers: [3, 4], boundary_status: "verified", reasons: [], children: [] },
          { id: "sec-uncertain", self_ref: "#/texts/3", title: "1.4 Uncertain", number: "1.4", level: 1, parent_id: null, page_numbers: [4], boundary_status: "needs_review", reasons: ["Missing heading evidence"], children: [] },
        ] };
        result = { content: [{ type: "text", text: JSON.stringify(directory) }], structuredContent: directory };
      }
      else if ((name === "get_document_section" || name === "get_document_asset") && args.revision !== revision) result = { content: [{ type: "text", text: "stale_revision: Query the document directory again" }], isError: true };
      else if (name === "get_document_section" && args.section_id === "sec-uncertain") result = { content: [{ type: "text", text: "boundary_needs_review: Missing heading evidence" }], isError: true };
      else if (name === "get_document_section") {
        const continued = args.cursor === "opaque-next-batch";
        const data = { ...section, content: continued ? picture.text : element.text, elements: [continued ? picture : element], complete: continued, next_cursor: continued ? null : "opaque-next-batch" };
        result = { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
      }
      else if (name === "get_document_asset") result = { content: [{ type: "image", mimeType: "image/png", data: haikuImage }] };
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
