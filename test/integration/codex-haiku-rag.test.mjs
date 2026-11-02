/** @protects the haiku.rag skill's MCP discovery, read-only adapter, multimodal results and cancellation. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { discoverHaikuRag, haikuRagInstructions } from "../../src/node/bridge/agents/haiku-rag.js";
import { createHaikuFixture, haikuImage, haikuInstructions } from "./fixtures/haiku-rag.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-haiku-test-"));
const skill = path.join(tmp, ".agents/skills/haiku-rag/SKILL.md");
const fixture = await createHaikuFixture();
const client = new Client({ name: "haiku-adapter-test", version: "1" });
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
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["haiku_rag"]);
  const call = (action, args = {}) => client.callTool({ name: "haiku_rag", arguments: { action, arguments: args } });
  const describe = await call("describe");
  const catalog = JSON.parse(describe.content[0].text);
  assert.equal(catalog.instructions, haikuInstructions);
  assert.equal(catalog.tools.length, 7);
  assert.equal(catalog.tools.find((tool) => tool.name === "search_documents").inputSchema.properties.query.type, "string");
  const searched = await call("search_documents", { query: "青鹭备份", sources: ["notes"] });
  assert.match(searched.content[0].text, /03:30/);
  assert.deepEqual(searched.content[1], { type: "image", mimeType: "image/png", data: haikuImage });
  assert.deepEqual(fixture.calls.filter((message) => message.method === "tools/call").at(-1).params.arguments,
    { query: "青鹭备份", sources: ["notes"] });
  const document = await call("get_document", { document_id: "manual", source: "notes" });
  assert.deepEqual(document.structuredContent, { id: "manual", content: "03:30" });
  assert.match((await call("get_document_outline", { document_id: "manual" })).content[0].text, /section-1/);
  assert.match((await call("get_document_section", { document_id: "manual", section_id: "section-1" })).content[0].text, /03:30/);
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
  console.log("haiku.rag: installed skill, single tool, schemas, search/read/compute, images, errors and cancellation verified");
} finally {
  await client.close();
  await fixture.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
