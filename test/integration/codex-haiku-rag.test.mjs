/** @protects the haiku.rag skill's discovery, revisioned section continuation, image assets, read-only adapter and cancellation. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { callHaikuRag, connectHaikuRag, discoverHaikuRag, haikuRagInstructions } from "../../src/node/bridge/agents/haiku-rag.js";
import { createHaikuFixture, haikuImage, haikuInstructions } from "./fixtures/haiku-rag.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-haiku-test-"));
const skill = path.join(tmp, ".agents/skills/haiku-rag/SKILL.md");
const fixture = await createHaikuFixture();
const client = new Client({ name: "haiku-adapter-test", version: "1" });
function structure(result) {
  const parsed = JSON.parse(result.content[0].text);
  assert.deepEqual(result.structuredContent, parsed);
  return parsed;
}
try {
  assert.equal(await discoverHaikuRag({ HOME: tmp }), null);
  await fs.mkdir(path.dirname(skill), { recursive: true });
  await fs.copyFile(path.join(root, "src/node/bridge/agents/skills/haiku-rag/SKILL.md"), skill);
  const env = { HOME: tmp, RABBITHOLE_BRIDGE_HAIKU_RAG_URL: fixture.url };
  assert.equal(await discoverHaikuRag({ ...env, RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: "false" }), null);
  assert.equal(fixture.calls.length, 0, "disabled knowledge base performs no network discovery");
  const knowledge = await discoverHaikuRag(env);
  assert.match(haikuRagInstructions({ ...knowledge, serverName: "selected_haiku" }), /selected_haiku/);
  assert.match(haikuRagInstructions(knowledge), /HAIKU_UPSTREAM_INSTRUCTIONS/);
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [path.join(root, "src/node/bridge/agents/haiku-rag-mcp.js"), fixture.url], stderr: "pipe" }));
  const advertised = (await client.listTools()).tools;
  assert.deepEqual(advertised.map((tool) => tool.name), ["haiku_rag"]);
  const actions = /** @type {{ enum: string[] }} */ (advertised[0].inputSchema.properties.action);
  assert.ok(actions.enum.includes("get_document_asset"));
  const call = (action, args = {}) => client.callTool({ name: "haiku_rag", arguments: { action, arguments: args } });
  const describe = await call("describe");
  const catalog = JSON.parse(describe.content[0].text);
  assert.equal(catalog.instructions, haikuInstructions);
  assert.equal(catalog.tools.length, 8);
  assert.deepEqual(catalog.tools.find((tool) => tool.name === "get_document_section").inputSchema.required, ["document_id", "section_id", "revision"]);
  assert.equal(catalog.tools.find((tool) => tool.name === "search_documents").inputSchema.properties.query.type, "string");
  const searched = await call("search_documents", { query: "青鹭备份", sources: ["notes"] });
  assert.match(searched.content[0].text, /03:30/);
  assert.deepEqual(searched.content[1], { type: "image", mimeType: "image/png", data: haikuImage });
  assert.deepEqual(fixture.calls.filter((message) => message.method === "tools/call").at(-1).params.arguments,
    { query: "青鹭备份", sources: ["notes"] });
  const document = await call("get_document", { document_id: "manual", source: "notes" });
  assert.deepEqual(document.structuredContent, { id: "manual", content: "03:30" });
  const directory = structure(await call("get_document_outline", { document_id: "manual", source: "notes" }));
  const section = directory.tree.find((node) => node.number === "1.3");
  const sectionArgs = { document_id: directory.document_id, section_id: section.id, revision: directory.revision, source: directory.source, max_items: 1 };
  const first = structure(await call("get_document_section", sectionArgs));
  assert.equal(first.complete, false);
  assert.ok(first.next_cursor);
  const second = structure(await call("get_document_section", { ...sectionArgs, cursor: first.next_cursor }));
  assert.equal(second.complete, true);
  assert.equal(second.next_cursor, null);
  assert.equal(first.total_elements, 2);
  assert.equal(first.revision, second.revision);
  assert.equal([first.content, second.content].join("\n\n"), "Backups: 03:30\n\nTiming diagram");
  assert.equal([...first.elements, ...second.elements].length, first.total_elements);
  assert.deepEqual(second.pages, [{ page_no: 3, printed_label: "10" }, { page_no: 4, printed_label: "11" }]);
  assert.deepEqual(fixture.calls.filter((message) => message.method === "tools/call").at(-1).params.arguments,
    { ...sectionArgs, cursor: first.next_cursor });
  const assetArgs = { document_id: directory.document_id, asset_id: second.elements[0].asset_id, revision: directory.revision, source: directory.source };
  const image = await call("get_document_asset", assetArgs);
  assert.deepEqual(image.content, [{ type: "image", mimeType: "image/png", data: haikuImage }]);
  assert.deepEqual(fixture.calls.filter((message) => message.method === "tools/call").at(-1).params.arguments, assetArgs);
  for (const [args, code] of [[{ ...sectionArgs, revision: "old-parse" }, "stale_revision"], [{ ...sectionArgs, section_id: directory.tree[1].id }, "boundary_needs_review"]]) {
    const failedRead = await call("get_document_section", args);
    assert.equal(failedRead.isError, true);
    assert.ok(failedRead.content[0].text.includes(code));
    assert.equal(failedRead.structuredContent, undefined);
  }
  const older = await createHaikuFixture({ assets: false });
  const olderUpstream = await connectHaikuRag(older.url);
  try {
    const olderDescription = (await callHaikuRag(olderUpstream, { action: "describe" })).content[0];
    assert.ok("text" in olderDescription);
    const olderCatalog = JSON.parse(olderDescription.text);
    assert.equal(olderCatalog.tools.some((tool) => tool.name === "get_document_asset"), false);
    await assert.rejects(callHaikuRag(olderUpstream, { action: "get_document_asset", arguments: assetArgs }), /not available/);
    assert.equal(older.calls.some((message) => message.params?.name === "get_document_asset"), false);
  } finally { await olderUpstream.close(); await older.close(); }
  assert.match((await call("list_documents")).content[0].text, /Manual/);
  assert.match((await call("execute_code", { code: "docs = await list_documents()\nprint(len(docs))" })).content[0].text, /count: 1/);
  assert.equal((await call("search_documents_by_image", { image_base64: haikuImage })).content[0].data, haikuImage);
  const failed = await call("search_documents", { query: "error" });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /Knowledge base unavailable/);
  const forbidden = await call("delete_document", { document_id: "manual" });
  assert.equal(forbidden.isError, true);
  assert.equal(fixture.calls.some((message) => message.params?.name === "delete_document"), false);
  const cancellation = new AbortController();
  const slow = client.callTool({ name: "haiku_rag", arguments: { action: "search_documents", arguments: { query: "slow" } } }, undefined, { signal: cancellation.signal });
  for (let attempt = 0; !fixture.calls.some((message) => message.params?.arguments?.query === "slow"); attempt++) {
    assert.ok(attempt < 100, "slow request reaches upstream");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  cancellation.abort();
  await assert.rejects(slow);
  for (let attempt = 0; !fixture.calls.some((message) => message.method === "notifications/cancelled"); attempt++) {
    assert.ok(attempt < 100, "cancellation reaches upstream");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  console.log("haiku.rag: skill, single tool, revisioned sections, continuation, image assets, errors, isolation and cancellation verified");
} finally {
  await client.close();
  await fixture.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
