/** @protects direct haiku.rag HTTP MCP configuration, native tool allowlisting and skill-independent create/fork execution. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAppServer } from "../../src/node/bridge/agents/codex.js";
import { bridgeConfigEnv, publicBridgeConfig } from "../../src/node/bridge/config.js";
import { createHaikuFixture } from "./fixtures/haiku-rag.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-haiku-native-"));
const fixture = await createHaikuFixture();
const launches = path.join(tmp, "launches.ndjson");
const protocol = path.join(tmp, "protocol.ndjson");
const configPath = path.join(tmp, ".codex/config.toml");
const executable = path.join(root, "test/integration/fixtures/fake-codex.mjs");
const allowed = ["search_documents", "get_document", "get_document_outline", "get_document_section", "get_document_asset", "list_documents", "execute_code", "search_documents_by_image"];
const env = { ...process.env, HOME: tmp, CODEX_HOME: path.join(tmp, ".codex"),
  RABBITHOLE_DIR: path.join(tmp, "data"), FAKE_CODEX_APP_SERVER_ARGS: launches,
  FAKE_CODEX_PROTOCOL_RECORD: protocol, FAKE_CODEX_HISTORY: path.join(tmp, "history.json"),
  RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: undefined, RABBITHOLE_BRIDGE_HAIKU_RAG_URL: undefined };
const servers = [];
const records = async (file) => (await fs.readFile(file, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
async function start(overrides) {
  const server = new CodexAppServer({ executable, env: { ...env, ...overrides }, cwd: tmp, version: "test" });
  servers.push(server);
  await server.ensureStarted();
  const launch = (await records(launches)).filter(item => item.args[0] === "app-server").at(-1);
  return { server, entry: launch.args.find(arg => arg.startsWith("mcp_servers={")) };
}
try {
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, 'web_search = "cached"\n');
  const { server, entry } = await start({ RABBITHOLE_BRIDGE_HAIKU_RAG_URL: fixture.url });
  assert.ok(entry.includes("url=" + JSON.stringify(fixture.url)), "Codex connects to the service URL without a skill installation");
  assert.ok(entry.includes('"user_server"={enabled=false}'));
  const nativeTools = JSON.parse(entry.match(/"rabbithole_haiku_rag"=\{[^}]*enabled_tools=(\[[^\]]*\])/)[1]);
  assert.deepEqual(nativeTools, allowed);
  assert.equal(nativeTools.includes("delete_document"), false);
  assert.equal(fixture.calls.length, 0, "the bridge configures native transport without an intermediary connection");
  const turn = (sourceSession = null) => server.turn({ model: "gpt-fake", input: [{type:"text",text:"Study chapter 1.3"}],
    instructions: "Answer the reader.", reasoningEffort: "medium", signal: new AbortController().signal,
    onDelta() {}, sourceSession });
  const created = await turn();
  const forked = await turn(created.session);
  assert.notEqual(created.session.sessionId, forked.session.sessionId);
  const executions = (await records(protocol)).filter(item => ["thread/start","thread/fork"].includes(item.method));
  assert.deepEqual(executions.map(item => item.method), ["thread/start","thread/fork"]);
  for (const execution of executions) assert.equal(execution.params.developerInstructions, "Answer the reader.");
  await server.close();

  const disabled = await start({ RABBITHOLE_BRIDGE_HAIKU_RAG_URL: fixture.url, RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: "false" });
  assert.equal(disabled.entry.includes("rabbithole_haiku_rag"), false);
  await disabled.server.close();
  const unconfigured = await start({});
  assert.equal(unconfigured.entry.includes("rabbithole_haiku_rag"), false);
  await unconfigured.server.close();
  const enabled = await start({ RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: "true" });
  assert.ok(enabled.entry.includes('url="http://127.0.0.1:8766/mcp"'));
  await enabled.server.close();
  assert.equal(publicBridgeConfig({}, env).haiku_rag.enabled, false);
  assert.equal(publicBridgeConfig({}, { ...env, RABBITHOLE_BRIDGE_HAIKU_RAG_URL: fixture.url }).haiku_rag.enabled, true);
  assert.equal(publicBridgeConfig({ haiku_rag: {enabled:false} }, { ...env, RABBITHOLE_BRIDGE_HAIKU_RAG_URL: fixture.url }).haiku_rag.enabled, false);
  assert.equal(bridgeConfigEnv({ haiku_rag: {enabled:true} }, env).RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED, "true");
  const invalid = new CodexAppServer({ executable, env: { ...env, RABBITHOLE_BRIDGE_HAIKU_RAG_URL: "file:///private/source" }, cwd: tmp, version: "test" });
  servers.push(invalid);
  await assert.rejects(invalid.ensureStarted(), /HTTP/);
  assert.equal(await fs.readFile(configPath, "utf8"), 'web_search = "cached"\n');
  console.log("haiku.rag: native URL/tool config, opt-in, create/fork, isolation and original user config verified");
} finally {
  await Promise.all(servers.map(server => server.close()));
  await fixture.close();
  await fs.rm(tmp, { recursive:true, force:true });
}
