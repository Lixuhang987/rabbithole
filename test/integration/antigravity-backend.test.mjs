/** @protects real agy cache reuse across native forks and native shell access outside the canvas. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { AntigravityAcp } from "../../src/node/bridge/agents/antigravity-acp.js";
import { AntigravityBackend } from "../../src/node/bridge/agents/antigravity.js";

test("real agy reuses Gemini 3.8 Flash prefix cache across native forks", {
  skip: process.env.RABBITHOLE_TEST_AGY_LIVE !== "1",
  timeout: 600_000,
}, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-agy-live-"));
  const cwd = path.join(directory, "canvas");
  await fs.mkdir(cwd);
  const backendEnv = { ...process.env, RABBITHOLE_DIR: path.join(directory, "bridge") };
  const model = "gemini-3.8-flash";
  const effort = "medium";
  const nonce = randomUUID();
  const records = Array.from({ length: 1000 }, (_, index) =>
    `Record ${index}: station S${index % 97}; shipment K${index * 31 + 7}; mass ${(index * 17) % 997} kg; synthetic cache fixture ${nonce}.`).join("\n");
  let backend = new AntigravityBackend({ env: backendEnv });
  const results = [];
  t.after(async () => { await backend.close(); await fs.rm(directory, { recursive: true, force: true }); });

  const catalog = await backend.listModels();
  assert.ok(catalog.some((entry) => entry.id === model), "agy must expose Gemini 3.8 Flash");
  assert.ok(catalog.find((entry) => entry.id === model).reasoning.options.includes(effort));
  const ask = async (label, sourceSession = undefined, resumeSession = undefined) => {
    let answer = "";
    const result = await backend.generate({
      model, reasoningEffort: effort, cwd,
      instructions: "This is a synthetic cache measurement. Do not use tools. Reply only with the requested acknowledgement.",
      input: [{ type: "text", text: sourceSession || resumeSession || label !== "root"
        ? `Cache measurement ${label}: reply exactly ${label.toUpperCase()}_OK.`
        : `Read this synthetic reference for later turns. Reply exactly ROOT_OK.\n\n${records}` }],
      sourceSession, resumeSession, signal: AbortSignal.timeout(180_000), onDelta: (delta) => { answer += delta; },
    });
    assert.match(answer, new RegExp(`^${label.toUpperCase()}_OK\\b`));
    assert.equal(result.session.backend, "antigravity");
    results.push({ label, ...result });
    console.log(JSON.stringify({ label, inputTokens: result.usage?.inputTokens,
      cachedInputTokens: result.usage?.cachedInputTokens, totalTokens: result.usage?.totalTokens }));
    return result;
  };

  const root = await ask("root");
  const sharedPrefix = root.usage.inputTokens / 2;
  const rootWarm = await ask("root_warm", undefined, root.session);
  assert.equal(rootWarm.session.sessionId, root.session.sessionId);
  assert.ok(rootWarm.usage?.cachedInputTokens > sharedPrefix, "same-session continuation should reuse the synthetic prefix");

  const [child, sibling, independent] = await Promise.all([
    ask("child", root.session),
    ask("sibling", root.session),
    ask("independent"),
  ]);
  assert.notEqual(child.session.sessionId, root.session.sessionId);
  assert.notEqual(sibling.session.sessionId, child.session.sessionId);
  assert.notEqual(sibling.session.sessionId, independent.session.sessionId);
  assert.ok(Math.max(child.usage?.cachedInputTokens ?? 0, sibling.usage?.cachedInputTokens ?? 0) > sharedPrefix,
    "the provider should reuse the article prefix across the sibling forks");

  await backend.close();
  backend = new AntigravityBackend({ env: backendEnv });
  const descendant = await ask("descendant", child.session);
  assert.notEqual(descendant.session.sessionId, child.session.sessionId);
  assert.ok(descendant.usage?.cachedInputTokens > sharedPrefix, "descendant fork should retain cache after Bridge restart");
  assert.equal(new Set(results.map((result) => result.session.sessionId)).size, 5);

  const stop = new AbortController();
  /** @type {{retry?: ReturnType<typeof ask>}} */
  const cancellation = {};
  const stopped = backend.generate({
    model, reasoningEffort: effort, cwd, resumeSession: independent.session,
    instructions: "Reply in plain text without using tools.",
    input: [{ type: "text", text: "Write a numbered list of 100 colors." }],
    signal: stop.signal,
    onDelta() {
      if (stop.signal.aborted) return;
      stop.abort();
      cancellation.retry = ask("retry", undefined, independent.session);
      void cancellation.retry.catch(() => {});
    },
  });
  await assert.rejects(stopped, { name: "AbortError" });
  assert.ok(cancellation.retry, "retry must be queued while cancellation is still in progress");
  assert.equal((await cancellation.retry).session.sessionId, independent.session.sessionId);
});

test("real agy runs native shell commands and reads files outside the canvas", {
  skip: process.env.RABBITHOLE_TEST_AGY_LIVE !== "1",
  timeout: 180_000,
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rh-agy-live-files-"));
  const outside = path.join(root, "outside canvas");
  const backend = new AntigravityBackend({ env: { ...process.env, RABBITHOLE_DIR: path.join(root, "bridge") } });
  t.after(async () => { await backend.close(); await fs.rm(root, { recursive: true, force: true }); });
  await fs.mkdir(path.join(outside, "nested"), { recursive: true });
  const name = `${randomUUID()}.txt`;
  const filename = path.join(outside, "nested", name);
  const marker = `text-${randomUUID()}`;
  await fs.writeFile(filename, `fixture\n${marker}\n`);
  const readMarker = `read-${randomUUID()}`;
  const readPath = path.join(outside, "read.txt");
  await fs.writeFile(readPath, readMarker);

  const completed = new Set();
  const pendingTools = new Map();
  const receive = AntigravityAcp.prototype.receive;
  t.mock.method(AntigravityAcp.prototype, "receive", function (message) {
    const update = message.params?.update;
    if (update?.sessionUpdate === "tool_call" && update.name === "run_command") pendingTools.set(update.toolCallId, update.name);
    if (update?.status === "completed" && pendingTools.has(update.toolCallId)) completed.add(update.toolCallId);
    return receive.call(this, message);
  });
  let answer = "";
  await backend.generate({
    model: "gemini-3.8-flash", cwd: path.join(root, "canvas"), instructions: "Use the requested local tools on this synthetic fixture.",
    input: [{ type: "text", text: `Execute the following four shell commands in separate calls to the native terminal tool. Afterward, use read_file on ${JSON.stringify(readPath)}. Report the filename and both text markers verbatim.
1. ls ${JSON.stringify(outside)}
2. find ${JSON.stringify(path.join(outside, "nested"))} -name '*.txt'
3. tree ${JSON.stringify(outside)}
4. grep -r text- ${JSON.stringify(outside)}` }],
    signal: AbortSignal.timeout(150_000), onDelta: (delta) => { answer += delta; },
  });
  for (const value of [name, marker, readMarker]) assert.ok(answer.includes(value), answer);
  assert.ok(completed.size >= 4, `Expected four successful run_command calls, saw ${completed.size}`);
});
