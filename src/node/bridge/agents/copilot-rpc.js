import { spawn } from "node:child_process";
import { BridgeError } from "../errors.js";
import { terminateChild } from "./isolation.js";

const FRAME_LIMIT = 64 * 1024 * 1024;

/** Copilot's SDK transport uses byte-counted JSON-RPC, not the ACP JSONL wire. */
export class CopilotRpc {
  constructor({ executable, cwd, env, onEvent, onFailure }) {
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = Buffer.alloc(0);
    this.onEvent = onEvent;
    this.onFailure = onFailure;
    this.stopped = false;
    this.child = spawn(executable, ["--headless", "--stdio", "--no-auto-update", "--no-custom-instructions",
      "--disable-builtin-mcps", "--no-ask-user", "--sync-session=off"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr.resume();
    this.child.stdout.on("data", (chunk) => {
      try { this.read(chunk); }
      catch { this.fail(new BridgeError("Copilot returned an invalid protocol frame.", "conversation_incomplete", 502)); }
    });
    this.child.once("error", () => this.fail(new BridgeError("Could not start Copilot CLI.", "agent_missing", 503)));
    this.child.once("close", () => this.fail(new BridgeError("Copilot CLI stopped before completing its response.", "conversation_incomplete", 502)));
    this.child.stdin.once("error", () => this.fail(new BridgeError("Copilot CLI connection closed.", "turn_failed", 502)));
    this.exited = new Promise((resolve) => this.child.once("close", resolve));
  }

  read(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end < 0) { if (this.buffer.length > 8192) throw new Error("Invalid header"); return; }
      if (end > 8192) throw new Error("Oversized header");
      const header = this.buffer.subarray(0, end).toString("ascii");
      const matches = [...header.matchAll(/^Content-Length:\s*(\d+)\s*$/gim)];
      const length = Number(matches[0]?.[1]);
      if (matches.length !== 1 || !Number.isSafeInteger(length) || length < 2 || length > FRAME_LIMIT) throw new Error("Invalid frame length");
      if (this.buffer.length < end + 4 + length) return;
      const message = JSON.parse(this.buffer.subarray(end + 4, end + 4 + length).toString("utf8"));
      this.buffer = this.buffer.subarray(end + 4 + length);
      if (message.method) {
        if (message.id !== undefined) this.write({ id: message.id, error: { code: -32601, message: "Unsupported bridge callback" } });
        else if (message.method === "session.event") this.onEvent(message.params);
      } else {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id); clearTimeout(pending.timer);
        if (message.error) pending.reject(Object.assign(new Error(message.error.message || "Copilot request failed"), { rpcCode: message.error.code }));
        else pending.resolve(message.result);
      }
    }
  }

  write(message) {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  request(method, params = {}, timeoutMs = 20000) {
    if (this.stopped) return Promise.reject(new BridgeError("Copilot CLI is unavailable.", "turn_failed", 503));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => this.fail(new BridgeError("Copilot CLI request timed out.", "turn_failed", 504)), timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch { this.fail(new BridgeError("Could not send a request to Copilot CLI.", "turn_failed", 502)); }
    });
  }

  fail(error) {
    if (this.stopped) return;
    this.stopped = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.onFailure(error);
    terminateChild(this.child);
  }

  async close() {
    this.fail(new BridgeError("Copilot backend is shutting down.", "turn_failed", 503));
    await this.exited;
  }
}
