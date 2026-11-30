import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pty from "@homebridge/node-pty-prebuilt-multiarch";
import { BridgeError, abortError } from "../errors.js";
import { errorCode } from "../../shared/errno.js";

export const AGY_SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const FORK_TIMEOUT_MS = 60_000;
const TERMINAL_REPLIES = [
  ["\x1b]11;?\x07", "\x1b]11;rgb:0000/0000/0000\x07"],
  ["\x1b[?2026$p", "\x1b[?2026;2$y"],
  ["\x1b[?2027$p", "\x1b[?2027;2$y"],
  ["\x1b[?u", "\x1b[?0u"],
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const invalidFork = () => new BridgeError("Antigravity did not identify one persisted forked conversation.", "conversation_invalid", 502);

export function agyHistoryUnavailable() {
  return new BridgeError("Antigravity native history is unavailable for this article.", "conversation_unavailable", 409);
}

function readLog(log) {
  return fs.readFile(log, "utf8").catch((error) => {
    if (errorCode(error) === "ENOENT") return "";
    throw error;
  });
}

export async function forkedConversationId(log, sourceId) {
  const text = await readLog(log);
  const matches = [...text.matchAll(/^.*?\bserver\.go:\d+\] Forked conversation ([a-zA-Z0-9_-]{1,128}) -> ([a-zA-Z0-9_-]{1,128})\r?$/gm)]
    .filter((match) => match[1] === sourceId);
  if (matches.length > 1 || matches[0]?.[2] === sourceId) throw invalidFork();
  return matches[0]?.[2];
}

export async function forkStoreReady(log, conversationDirectory) {
  const text = await readLog(log);
  const match = /^.*?\bcommon\.go:\d+\] CLI app data directory: ([^\r\n]+)\r?$/m.exec(text);
  if (!match) return false;
  const directory = await fs.realpath(path.join(match[1], "conversations")).catch((error) => {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  });
  if (directory !== await fs.realpath(conversationDirectory)) {
    throw new BridgeError("Antigravity TUI opened a different conversation store. Forking requires the Gemini home used by the interactive agy CLI.",
      "agent_configuration", 503);
  }
  return true;
}

async function stableConversation(directory, id, signal) {
  let previous = "";
  let stable = 0;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (signal?.aborted) throw abortError(signal);
    try {
      const stat = await fs.stat(path.join(directory, `${id}.db`));
      const current = `${stat.size}:${stat.mtimeMs}`;
      stable = current === previous && stat.isFile() && stat.size > 0 ? stable + 1 : 0;
      if (stable >= 2) return true;
      previous = current;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      previous = "";
      stable = 0;
    }
    await wait(100);
  }
  return false;
}

function stripTerminal(text) {
  return String(text || "").replace(/[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g, "");
}

/** Opens an isolated PTY, identifies the child in that process's log, and waits for the writer to exit. */
export async function forkAntigravityConversation({ executable, env, cwd, sourceId, conversationDirectory, settings, model, reasoningEffort, signal }) {
  signal?.throwIfAborted();
  const source = path.join(conversationDirectory, `${sourceId}.db`);
  if (!await fs.stat(source).then((stat) => stat.isFile(), () => false)) throw agyHistoryUnavailable();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-agy-fork-"));
  const log = path.join(directory, "fork.log");
  try {
    signal?.throwIfAborted();
    const args = ["--model", model];
    if (reasoningEffort && reasoningEffort !== "default") args.push("--effort", reasoningEffort);
    args.push("--conversation", sourceId, "--settings", settings, "--log-file", log);
    const terminal = pty.spawn(executable, args, {
      name: "xterm-256color", cols: 120, rows: 40, cwd,
      env: { ...env, TERM: "xterm-256color", NO_COLOR: "1" },
    });
    let stopped = false;
    const exited = new Promise((resolve) => terminal.onExit(() => { stopped = true; resolve(undefined); }));
    let commands;
    let sent = false;
    let workspaceTrusted = false;
    let output = "";
    let queries = "";
    const abort = () => { if (!stopped) terminal.kill(); };
    const data = terminal.onData((chunk) => {
      output = (output + chunk).slice(-32 * 1024);
      queries = (queries + chunk).slice(-1024);
      for (const [query, reply] of TERMINAL_REPLIES) {
        if (!queries.includes(query)) continue;
        queries = queries.replaceAll(query, "");
        terminal.write(reply);
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      let child;
      let storeVerified = false;
      const deadline = Date.now() + FORK_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (signal?.aborted) throw abortError(signal);
        if (!storeVerified && !stopped) storeVerified = await forkStoreReady(log, conversationDirectory);
        if (storeVerified && !sent && !stopped && !signal?.aborted) {
          const plain = stripTerminal(output);
          if (!workspaceTrusted && plain.includes("Do you trust the contents of this project?")) {
            workspaceTrusted = true;
            terminal.write("\r");
          }
          if (plain.includes("? for shortcuts")) {
            sent = true;
            terminal.write("\x1b");
            commands = setTimeout(() => {
              if (stopped || signal?.aborted) return;
              terminal.write("\x15/fork");
              commands = setTimeout(() => {
                if (!stopped && !signal?.aborted) terminal.write("\r");
              }, 300);
            }, 300);
          }
        }
        if (sent) child = await forkedConversationId(log, sourceId);
        if (child || stopped) break;
        await wait(100);
      }
      if (!child) {
        if (/conversation .*not found|not found.*conversation/i.test(stripTerminal(output))) throw agyHistoryUnavailable();
        throw invalidFork();
      }
      if (!stopped) {
        terminal.write("\x04");
        let exitTimer;
        try { await Promise.race([exited, new Promise((resolve) => { exitTimer = setTimeout(resolve, 1500); })]); }
        finally { clearTimeout(exitTimer); }
      }
      abort();
      await exited;
      if (signal?.aborted) throw abortError(signal);
      if (await forkedConversationId(log, sourceId) !== child || !await stableConversation(conversationDirectory, child, signal)) {
        throw invalidFork();
      }
      return child;
    } finally {
      clearTimeout(commands);
      data.dispose();
      signal?.removeEventListener("abort", abort);
      abort();
      await exited;
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
