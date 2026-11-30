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
