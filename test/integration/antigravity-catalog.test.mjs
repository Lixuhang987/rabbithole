/** @protects Antigravity discovery through transient OAuth transport errors and confirmed sign-out. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AntigravityBackend } from "../../src/node/bridge/agents/antigravity.js";

async function catalogFixture(t, scenario) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-agy-catalog-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, "agy");
  const record = path.join(directory, "runs");
  await fs.writeFile(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const record = ${JSON.stringify(record)};
const scenario = ${JSON.stringify(scenario)};
const log = args[0] === '--log-file' ? args[1] : '';
const previous = fs.existsSync(record);
fs.appendFileSync(record, JSON.stringify(log) + '\\n');
if (scenario === 'recover' && previous) {
  process.stdout.write('gemini-fake  Gemini Fixture\\n');
} else {
  if (log && scenario !== 'signed_out') {
    fs.writeFileSync(log, 'keyringAuth: token validation failed due to network error (token may still be valid): Post "<endpoint>": EOF\\n');
  }
  process.stderr.write('Please sign in to view available models.\\n');
  process.exitCode = 1;
}
`, { mode: 0o700 });
  const backend = new AntigravityBackend({ env: { ...process.env, HOME: directory, GEMINI_HOME: path.join(directory, "gemini"),
    RABBITHOLE_DIR: path.join(directory, "bridge"), RABBITHOLE_BRIDGE_ANTIGRAVITY_BIN: executable } });
  t.after(() => backend.close());
  const attempts = async () => (await fs.readFile(record, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  return { backend, attempts };
}

test("a token refresh network failure retries model discovery without asking the user to sign in", async (t) => {
  const { backend, attempts } = await catalogFixture(t, "recover");
  assert.deepEqual((await backend.listModels()).map(({ id }) => id), ["gemini-fake"]);
  const diagnostics = await attempts();
  assert.equal(diagnostics.length, 2);
  assert.equal(new Set(diagnostics).size, 2);
  for (const filename of diagnostics) await assert.rejects(fs.stat(filename), { code: "ENOENT" });
});

test("persistent OAuth transport failures surface as discovery errors", async (t) => {
  const { backend, attempts } = await catalogFixture(t, "unreachable");
  const state = await backend.probe();
  assert.equal(state.state, "error");
  assert.match(state.detail, /network or proxy/i);
  assert.equal((await attempts()).length, 2);
});

test("a sign-in requirement without a refresh network failure still prompts for login", async (t) => {
  const { backend, attempts } = await catalogFixture(t, "signed_out");
  await assert.rejects(backend.listModels(), { code: "agent_signed_out" });
  assert.equal((await attempts()).length, 1);
});
