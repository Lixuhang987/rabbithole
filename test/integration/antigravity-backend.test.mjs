/** @protects Antigravity catalog, streamed native answers, interactive native forks and restart persistence through the HTTP bridge. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBridge } from "../../src/node/bridge/server.js";

test("Antigravity streams answers and forks native conversations", async (testContext) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-antigravity-"));
  const fixture = fileURLToPath(new URL("./fixtures/fake-antigravity.mjs", import.meta.url));
  const record = path.join(directory, "wire.jsonl");
  const skill = path.join(directory, "SKILL.md");
  const userMcpConfig = { mcpServers: { user_private_server: { serverUrl: "https://user.invalid/mcp" } } };
  await fs.mkdir(path.join(directory, "home", ".gemini", "config"), { recursive: true });
  await fs.writeFile(skill, "---\nname: ego-browser\n---\nEGO_SKILL_BODY\n");
  await fs.writeFile(path.join(directory, "home", ".gemini", "config", "mcp_config.json"), JSON.stringify(userMcpConfig));
  const env = { ...process.env, HOME: path.join(directory, "home"), GEMINI_HOME: path.join(directory, "gemini"),
    RABBITHOLE_DIR: path.join(directory, "store"), RABBITHOLE_BRIDGE_CODEX_BIN: path.join(directory, "missing-codex"),
    RABBITHOLE_BRIDGE_OPENCODE_BIN: path.join(directory, "missing-opencode"), RABBITHOLE_BRIDGE_COPILOT_BIN: path.join(directory, "missing-copilot"),
    RABBITHOLE_BRIDGE_CLAUDE_BIN: path.join(directory, "missing-claude"), RABBITHOLE_BRIDGE_ANTIGRAVITY_BIN: fixture,
    RABBITHOLE_BRIDGE_EGO_BIN: fileURLToPath(new URL("./fixtures/fake-ego-browser.mjs", import.meta.url)),
    RABBITHOLE_BRIDGE_EGO_SKILL: skill, RABBITHOLE_BRIDGE_HAIKU_RAG_URL: "http://127.0.0.1:8766/mcp",
    FAKE_ANTIGRAVITY_RECORD: record };
  let bridge = await createBridge({ port: 0, env });
  testContext.after(async () => { await bridge?.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const request = (input, sourceSession) => fetch(`${bridge.url}/bridge/generate`, { method: "POST",
    headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ backend: "antigravity", model: "gemini-test", reasoning: "medium", input, sourceSession }) });
  const events = async (input, sourceSession) => {
    const response = await request(input, sourceSession);
    assert.equal(response.status, 200, await (response.ok ? "" : response.text()));
    return (await response.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  };
  await bridge.start();
  const state = await bridge.refreshState();
  const agent = state.agents.find((entry) => entry.id === "antigravity");
  assert.equal(agent?.state, "ready");
  assert.deepEqual(agent.models[0].reasoning.options, ["medium", "high"]);
  assert.equal(agent.models[0].images, false);
  const root = await events({ kind: "explain", question: "ROOT" });
  assert.equal(root.at(-1).type, "completed");
  const source = root.at(-1).session;
  assert.equal(source.backend, "antigravity");
  const firstGeneration = (await fs.readFile(record, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .find((entry) => entry.mode === "generate");
  const workspace = firstGeneration.cwd;
  const mcpPath = path.join(workspace, ".agents", "mcp_config.json");
  const mcp = JSON.parse(await fs.readFile(mcpPath, "utf8"));
  assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["rabbithole_document_images", "rabbithole_ego_browser", "rabbithole_haiku_rag"]);
  assert.deepEqual(mcp.mcpServers.rabbithole_haiku_rag.enabledTools,
    ["search_documents", "get_document", "get_document_outline", "get_document_section", "get_document_asset", "list_documents", "execute_code", "search_documents_by_image"]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(env.HOME, ".gemini", "config", "mcp_config.json"), "utf8")), userMcpConfig);
  const [child, sibling] = await Promise.all([
    events({ kind: "ask", question: "CHILD" }, source),
    events({ kind: "ask", question: "SIBLING" }, source),
  ]);
  assert.notEqual(child.at(-1).session.sessionId, source.sessionId);
  assert.notEqual(child.at(-1).session.sessionId, sibling.at(-1).session.sessionId);
  const records = (await fs.readFile(record, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.filter((entry) => entry.mode === "fork").length, 2);
  assert.ok(records.filter((entry) => entry.mode === "fork").every((entry) => entry.source === source.sessionId));
  assert.ok(records.filter((entry) => entry.mode === "generate").every((entry) => entry.args.includes("gemini-test-medium")));
  const recordedRoot = records.find((entry) => entry.mode === "generate");
  const settings = JSON.parse(recordedRoot.args[recordedRoot.args.indexOf("--settings") + 1]);
  const readableFolder = recordedRoot.args[recordedRoot.args.indexOf("--add-dir") + 1];
  assert.ok(settings.permissions.allow.some((rule) => rule.startsWith("read_file(")));
  assert.ok(settings.permissions.allow.includes("mcp(rabbithole_document_images/read_image)"));
  assert.ok(settings.permissions.allow.includes("mcp(rabbithole_haiku_rag/search_documents)"));
  assert.ok(settings.permissions.deny.includes("mcp(user_private_server/*)"));
  assert.ok(settings.permissions.allow.includes(`read_file(${readableFolder})`));
  assert.ok(records.filter((entry) => entry.mode === "generate").every((entry) => entry.args.includes("--add-dir") && entry.args.includes(readableFolder)));
  assert.match(records.find((entry) => entry.mode === "generate").prompt, /EGO_SKILL_BODY/);
  await bridge.close();
  bridge = await createBridge({ port: 0, env });
  await bridge.start();
  await bridge.refreshState();
  const restarted = await events({ kind: "ask", question: "CHILD" }, child.at(-1).session);
  assert.equal(restarted.at(-1).session.scopeId, source.scopeId);
});
