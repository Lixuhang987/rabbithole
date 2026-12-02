/** @protects ACP request correlation, concurrent session streaming and permission callbacks without model requests. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import test from "node:test";
import { AntigravityAcp } from "../../src/node/bridge/agents/antigravity-acp.js";
import { AntigravityBackend } from "../../src/node/bridge/agents/antigravity.js";

test("ACP routes interleaved answers and permission requests to their own sessions", async (t) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const acp = new AntigravityAcp(child);
  const received = createInterface({ input: child.stdin })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await received.next()).value);
  const send = (message) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  t.after(() => {
    child.emit("close");
    child.stdin.end();
    child.stdout.end();
    child.stderr.end();
  });

  const updates = new Map([["a", []], ["b", []]]);
  for (const [id, chunks] of updates) acp.sessions.set(id, {
    allowedMcpTools: new Set(id === "a" ? ["mcp_rabbithole_haiku_rag_list_documents"] : []),
    onUpdate: (update) => chunks.push(update.content.text),
  });
  const a = acp.request("session/prompt", { sessionId: "a" });
  const b = acp.request("session/prompt", { sessionId: "b" });
  const [requestA, requestB] = [await read(), await read()];
  for (const [sessionId, text] of [["b", "B"], ["a", "A"]]) {
    send({ method: "session/update", params: { sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text },
    } } });
  }
  const mcp = { kind: "other", name: "mcp_rabbithole_haiku_rag_list_documents" };
  for (const [sessionId, toolCall, optionId] of [
    ["a", mcp, "allow"],
    ["b", mcp, "deny"],
    ["a", { kind: "execute", name: "run_command" }, "allow"],
    ["a", { kind: "other", name: "run_command" }, "deny"],
    ["a", { kind: "execute", name: "unrecognized_tool", title: "run_command" }, "deny"],
  ]) {
    send({ method: "session/request_permission", id: "permission", params: { sessionId, toolCall,
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    assert.deepEqual(await read(), { jsonrpc: "2.0", id: "permission",
      result: { outcome: { outcome: "selected", optionId } } });
  }
  send({ id: requestB.id, result: { stopReason: "end_turn" } });
  send({ id: requestA.id, result: { stopReason: "end_turn" } });
  assert.deepEqual(await Promise.all([a, b]), [{ stopReason: "end_turn" }, { stopReason: "end_turn" }]);
  assert.deepEqual([...updates.values()], [["A"], ["B"]]);
});

test("ACP selects the advertised ID for a fixed-effort model", async () => {
  const requests = [];
  const acp = { async request(method, params) { requests.push({ method, ...params }); } };
  const backend = new AntigravityBackend({ env: {} });
  await backend.selectModel(acp, "example", "gpt-oss-120b", "medium", [
    { id: "model", options: [{ value: "gpt-oss-120b-medium" }] },
  ]);
  assert.deepEqual(requests, [{ method: "session/set_config_option", sessionId: "example", configId: "model", value: "gpt-oss-120b-medium" }]);
});

test("Antigravity discards a mixed partial answer and forks one clean retry", async () => {
  const backend = new AntigravityBackend({ env: {} });
  const source = { backend: "antigravity", sessionId: "parent", scopeId: "scope" };
  const forks = [];
  const turns = [];
  const sessions = [];
  backend.executable = "agy";
  backend.ensureGeminiHome = async () => {};
  backend.prepareTools = async (cwd) => ({ workspace: cwd, sourceDirectory: cwd, tools: [], mcpServers: [], instructions: "" });
  backend.deniedMcpServers = async () => [];
  backend.historyScope = async () => "scope";
  backend.withLock = async (_id, _signal, action) => action();
  backend.fork = async () => {
    const child = `child-${forks.length + 1}`;
    forks.push(child);
    return child;
  };
  backend.turn = async ({ conversationId, onSession }) => {
    turns.push(conversationId);
    if (turns.length === 1) throw Object.assign(new Error("partial response"), { code: "native_retryable" });
    const session = { backend: "antigravity", sessionId: conversationId, scopeId: "scope" };
    onSession(session);
    return { text: undefined, session };
  };

  const result = await backend.generate({
    model: "fixture-model", reasoningEffort: "medium", cwd: "/tmp/rabbithole-fixture",
    instructions: "fixture", input: [{ type: "text", text: "answer" }], sourceSession: source,
    signal: AbortSignal.timeout(5000), onSession: (session) => sessions.push(session),
  });

  assert.deepEqual(forks, ["child-1", "child-2"]);
  assert.deepEqual(turns, ["child-1", "child-2"]);
  assert.equal(result.session.sessionId, "child-2");
  assert.deepEqual(sessions.map((session) => session.sessionId), ["child-2"]);
});
