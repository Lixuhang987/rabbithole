import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { BridgeError } from "../errors.js";
import { terminateChild } from "./isolation.js";

const CONTROL_TIMEOUT = 45_000;
const STOP_TIMEOUT = 5000;

const unavailable = () => new BridgeError("Antigravity ACP connection closed.", "conversation_incomplete", 502);

/** One ACP front process. Prompt updates and permission requests are scoped to an active session. */
export class AntigravityAcp {
  static async start({ executable, cwd, env, geminiHome }) {
    const child = spawn(executable, ["acp", "--process-per-session", "--gemini-dir", geminiHome,
      "--include-default-customizations=false"], { cwd, env, stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32" });
    const acp = new AntigravityAcp(child);
    try {
      const { protocolVersion, agentCapabilities } = await acp.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "rabbithole", version: "1" },
      });
      const caps = agentCapabilities?.sessionCapabilities;
      if (protocolVersion !== 1 || !caps?.resume || !caps?.close || !caps?.additionalDirectories || !agentCapabilities?.mcpCapabilities?.http) {
        throw new BridgeError("This agy does not expose the required ACP session capabilities. Update Antigravity CLI.", "agent_configuration", 503);
      }
      return acp;
    } catch (error) {
      await acp.close();
      throw error;
    }
  }

  constructor(child) {
    this.child = child;
    this.sessions = new Map();
    this.pending = new Map();
    this.nextId = 0;
    this.stopped = false;
    this.closing = undefined;
    this.exited = new Promise((resolve) => child.once("close", () => {
      this.fail(unavailable());
      resolve(undefined);
    }));
    child.stderr.resume();
    child.once("error", () => this.fail(new BridgeError("Could not start Antigravity ACP.", "agent_missing", 503)));
    child.stdin.on("error", () => this.fail(unavailable()));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (!line.trim() || this.stopped) return;
      try { this.receive(JSON.parse(line)); }
      catch { void this.close(new BridgeError("Antigravity returned invalid ACP data.", "conversation_incomplete", 502)); }
    });
    child.stdout.on("error", () => void this.close());
  }

  receive(message) {
    const { method, params, id } = message;
    if (method) {
      const session = this.sessions.get(params?.sessionId);
      if (id === undefined) {
        if (method === "session/update") session?.onUpdate(params.update);
        return;
      }
      if (method === "session/request_permission") {
        const tool = params?.toolCall;
        // agy can ask even for configured allow rules. Match the machine tool name and kind.
        const allowed = (tool?.kind === "execute" && tool.name === "run_command")
          || (tool?.kind === "other" && session?.allowedMcpTools?.has(tool.name));
        const choice = params?.options?.find((option) => option.kind === (allowed ? "allow_once" : "reject_once"));
        const outcome = session && choice
          ? { outcome: "selected", optionId: choice.optionId }
          : { outcome: "cancelled" };
        this.write({ id, result: { outcome } });
      } else {
        this.write({ id, error: { code: -32601, message: "Bridge callback is unavailable." } });
      }
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(Object.assign(new Error(message.error.message || "Antigravity ACP request failed."), { rpcCode: message.error.code }));
    } else {
      pending.resolve(message.result);
    }
  }

  write(message) {
    if (this.stopped) throw unavailable();
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  notify(method, params) {
    this.write({ method, params });
  }

  request(method, params, timeout = CONTROL_TIMEOUT) {
    if (this.stopped) return Promise.reject(unavailable());
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => {
        void this.close(new BridgeError(`Antigravity ACP ${method} timed out.`, "turn_failed", 504));
      }, timeout) : undefined;
      this.pending.set(id, { resolve, reject, timer, method, sessionId: params?.sessionId });
      try { this.write({ id, method, params }); }
      catch (error) { this.fail(error); }
    });
  }

  async closeSession(sessionId) {
    try { await this.request("session/close", { sessionId }, 10_000); }
    catch (error) {
      if (error?.rpcCode !== -32002) {
        throw new BridgeError("Antigravity could not close and save its ACP session.", "conversation_incomplete", 502);
      }
    }
    for (const [id, request] of this.pending) {
      if (request.method !== "session/prompt" || request.sessionId !== sessionId) continue;
      this.pending.delete(id);
      clearTimeout(request.timer);
      request.resolve({ stopReason: "cancelled" });
    }
  }

  fail(error) {
    if (this.stopped) return;
    this.stopped = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.sessions.clear();
  }

  close(error = unavailable()) {
    if (this.closing) return this.closing;
    this.fail(error);
    const child = this.child;
    child.stdin.end();
    const timer = setTimeout(() => {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { terminateChild(child); }
      } else {
        terminateChild(child);
      }
    }, STOP_TIMEOUT);
    this.closing = this.exited.finally(() => clearTimeout(timer));
    return this.closing;
  }
}
