/** @protects real agy Gemini 3.8 Flash cache reuse across native forks and Bridge restart. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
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
      input: [{ type: "text", text: sourceSession || resumeSession
        ? `Cache measurement ${label}: reply exactly ${label.toUpperCase()}_OK.`
        : `Read this synthetic reference for later turns. Reply exactly ROOT_OK.\n\n${records}` }],
      sourceSession, resumeSession, signal: AbortSignal.timeout(180_000), onDelta: (delta) => { answer += delta; },
    });
    assert.match(answer, new RegExp(`^${label.toUpperCase()}_OK\\b`));
    assert.equal(result.session.backend, "antigravity");
    results.push({ label, ...result });
    return result;
  };

  const root = await ask("root");
  const rootWarm = await ask("root_warm", undefined, root.session);
  assert.equal(rootWarm.session.sessionId, root.session.sessionId);
  assert.ok(rootWarm.usage?.cachedInputTokens > 10_000, "same-session continuation should reuse the synthetic prefix");

  const child = await ask("child", root.session);
  assert.notEqual(child.session.sessionId, root.session.sessionId);
  assert.ok(child.usage?.cachedInputTokens > 10_000, "fork should retain cached system and article prefix");

  const sibling = await ask("sibling", root.session);
  assert.notEqual(sibling.session.sessionId, child.session.sessionId);
  assert.ok(sibling.usage?.cachedInputTokens > 10_000, "sibling fork should reuse the same stable prefix");

  await backend.close();
  backend = new AntigravityBackend({ env: backendEnv });
  const descendant = await ask("descendant", child.session);
  assert.notEqual(descendant.session.sessionId, child.session.sessionId);
  assert.ok(descendant.usage?.cachedInputTokens > 10_000, "descendant continuation should retain cache after Bridge restart");
  assert.equal(new Set(results.map((result) => result.session.sessionId)).size, 4);
  console.log(JSON.stringify(results.map(({ label, session, usage }) => ({
    label, sessionId: session.sessionId, inputTokens: usage?.inputTokens,
    cachedInputTokens: usage?.cachedInputTokens, totalTokens: usage?.totalTokens,
  }))));
});
