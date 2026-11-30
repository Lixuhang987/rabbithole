/** @protects Antigravity fork identity against unrelated conversation databases and ambiguous fork diagnostics. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { forkedConversationId, forkStoreReady } from "../../src/node/bridge/agents/antigravity-fork.js";

test("each PTY claims only the child recorded in its own log", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rh-fork-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.log");
  const b = path.join(dir, "b.log");
  const line = (parent, child) => `I1128 17:57:13.363736 643 server.go:2826] Forked conversation ${parent} -> ${child}\n`;
  await Promise.all([
    fs.writeFile(a, line("other-parent", "other-child") + line("parent", "child-a")),
    fs.writeFile(b, line("parent", "child-b")),
    fs.writeFile(path.join(dir, "acp-new.db"), "unrelated"),
    fs.writeFile(path.join(dir, "child-a.db"), "a"),
    fs.writeFile(path.join(dir, "child-b.db"), "b"),
  ]);
  assert.deepEqual(await Promise.all([forkedConversationId(a, "parent"), forkedConversationId(b, "parent")]),
    ["child-a", "child-b"]);
  assert.equal(await forkedConversationId(a, "absent-parent"), undefined);
  await fs.appendFile(a, line("parent", "ambiguous"));
  await assert.rejects(forkedConversationId(a, "parent"), { code: "conversation_invalid" });

  const app = path.join(dir, "antigravity-cli");
  const conversations = path.join(app, "conversations");
  await fs.mkdir(conversations, { recursive: true });
  assert.equal(await forkStoreReady(b, conversations), false);
  await fs.appendFile(b, `I1128 17:57:13.000000 643 common.go:215] CLI app data directory: ${app}\n`);
  assert.equal(await forkStoreReady(b, conversations), true);
  await assert.rejects(forkStoreReady(b, dir), { code: "agent_configuration" });
});
