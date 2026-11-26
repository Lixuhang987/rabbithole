import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { BridgeError, abortError } from "../errors.js";
import { startingAgent, readyAgent, unavailableAgent } from "../state.js";
import { bridgeDirectory } from "../token.js";
import { resolveExecutable, terminateChild } from "./isolation.js";
import { egoBrowserInstructions } from "./ego-browser.js";
import { prepareOpenCode, assertOpenCodeConfig, openCodeHistoryScope } from "./opencode-config.js";
import { DOCUMENT_IMAGE_SERVER, DOCUMENT_IMAGE_TOOL } from "./document-image-tool.js";

const INSTALL = "npm install -g opencode-ai";
const LOGIN = "opencode auth login";
const DEFAULT_VARIANT = "default";
const HAIKU_DOCUMENT_LIST_TOOL = "rabbithole_haiku_rag_list_documents";
const LOCAL_FILE_GUIDANCE = "列目录用 `read`；递归找文件时，绝对目录放 `glob.path`，相对模式放 `glob.pattern`。搜文件内容用 `grep`，搜索词或正则表达式传给 `pattern`，不要用 `query`。";

function nativeError(error) {
  const name = error?.name;
  return new BridgeError(error?.data?.message || error?.message || `OpenCode failed (${name || "unknown error"}).`,
    name === "ProviderAuthError" ? "agent_signed_out" : name === "MessageOutputLengthError" ? "conversation_incomplete" : "turn_failed", 502);
}

/** Parse arbitrary SSE fragmentation without assuming one event per chunk. */
async function consumeEvents(response, onEvent) {
  const reader = response.body?.getReader();
  if (!reader) throw new BridgeError("OpenCode did not return an event stream.", "conversation_incomplete", 502);
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new BridgeError("OpenCode event stream ended before completion.", "conversation_incomplete", 502);
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/); buffer = frames.pop() || "";
      if (buffer.length > 64 * 1024 * 1024) throw new BridgeError("OpenCode event exceeded the stream limit.", "turn_failed", 502);
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (data) onEvent(JSON.parse(data));
      }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export class OpenCodeBackend {
  constructor({ env = process.env }) {
    this.env = { ...env, ...(env.OPENCODE_DB ? { OPENCODE_DB: path.resolve(env.OPENCODE_DB) } : {}) };
    this.executable = resolveExecutable("opencode", env.RABBITHOLE_BRIDGE_OPENCODE_BIN, env);
    this.cwd = path.join(bridgeDirectory(env), "opencode/workspace");
    this.child = null;
    this.url = null;
    this.runtime = null;
    this.prepared = null;
    this.defaultModel = "";
    this.startPromise = null;
    this.closed = false;
    this.turns = new Set();
    this.variants = new Map();
    this.password = randomBytes(32).toString("hex");
  }

  initialState() { return startingAgent("opencode", "Starting OpenCode"); }

  async probe() {
    if (!this.executable) return unavailableAgent("opencode", "missing", INSTALL);
    try {
      const models = await this.listModels();
      if (!models.length) return unavailableAgent("opencode", "signed_out", LOGIN, "Connect a provider in OpenCode.");
      return readyAgent("opencode", { models });
    } catch (error) {
      return unavailableAgent("opencode", error?.code === "agent_signed_out" ? "signed_out" : "error", LOGIN,
        error instanceof BridgeError ? error.message : "OpenCode could not start. Check its installation and provider configuration.");
    }
  }

  async ensureStarted() {
    if (this.closed) throw new BridgeError("OpenCode backend is closed.", "turn_failed", 503);
    if (!this.executable) throw new BridgeError("OpenCode is not installed.", "agent_missing", 503);
    if (this.startPromise) { await this.startPromise; return; }
    if (this.url) return;
    this.startPromise = this.start().catch(async (error) => { await this.stopProcess(); throw error; })
      .finally(() => { this.startPromise = null; });
    await this.startPromise;
  }

  async start() {
    await this.stopProcess();
    await fs.mkdir(this.cwd, { recursive: true, mode: 0o700 });
    this.runtime = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-opencode-"));
    this.prepared = await prepareOpenCode(this.env, this.runtime);
    const child = spawn(this.executable, ["serve", "--pure", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: this.cwd, env: { ...this.prepared.env, OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: this.password },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    // OpenCode owns diagnostic logs. Never relay configuration or credentials.
    child.stderr.resume();
    this.url = await new Promise((resolve, reject) => {
      let output = "";
      const finish = (error, url = undefined) => {
        clearTimeout(timer); child.stdout.removeListener("data", read); child.removeListener("error", failed); child.removeListener("close", exited);
        if (error) reject(error); else resolve(url);
      };
      const read = (chunk) => {
        output += chunk;
        const match = output.match(/opencode server listening on (http:\/\/127\.0\.0\.1:\d+)(?=\s)/);
        if (match) finish(null, match[1]);
        else if (output.length > 64 * 1024) finish(new BridgeError("OpenCode returned an invalid startup response.", "turn_failed", 502));
      };
      const failed = () => finish(new BridgeError("Could not start OpenCode. Check its installation.", "agent_missing", 503));
      const exited = () => finish(new BridgeError("OpenCode exited before becoming ready. OpenCode 1.19.2 or newer is required.", "turn_failed", 503));
      const timer = setTimeout(() => finish(new BridgeError("OpenCode startup timed out.", "turn_failed", 503)), 15000);
      child.stdout.setEncoding("utf8"); child.stdout.on("data", read); child.once("error", failed); child.once("close", exited);
    });
    child.stdout.resume();
    child.once("close", () => { if (this.child === child) this.url = null; });
    const health = await this.request("/global/health");
    const version = /^1\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(health.version));
    if (!health.healthy || !version || Number(version[1]) < 19 || (Number(version[1]) === 19 && Number(version[2]) < 2)) {
      throw new BridgeError("OpenCode 1.19.2 or newer in the 1.x series is required.", "agent_configuration", 503);
    }
    const effectiveConfig = await this.request("/config");
    assertOpenCodeConfig(effectiveConfig, this.prepared.config);
    this.defaultModel = effectiveConfig.model || "";
    const mcp = await this.request("/mcp");
    for (const name of Object.keys(this.prepared.config.mcp)) {
      if (mcp[name]?.status !== "connected") throw new BridgeError(`OpenCode could not connect to required integration ${name}.`, "agent_configuration", 503);
    }
  }

  /** @param {string} route @param {{method?: string, body?: any, signal?: AbortSignal, cwd?: string}} [options] */
  async fetch(route, { method = "GET", body, signal = undefined, cwd = this.cwd } = {}) {
    if (!this.url) throw new BridgeError("OpenCode is unavailable.", "turn_failed", 503);
    const response = await fetch(`${this.url}${route}?directory=${encodeURIComponent(cwd)}`, {
      method, signal, headers: { Authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}`,
        ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new BridgeError(response.status === 404 ? "OpenCode native history is unavailable." : `OpenCode returned HTTP ${response.status}.`,
        response.status === 404 ? "conversation_unavailable" : "turn_failed", response.status === 404 ? 409 : 502);
    }
    return response;
  }

  /** @param {string} route @param {{method?: string, body?: any, signal?: AbortSignal, timeoutMs?: number, cwd?: string}} [options] */
  async request(route, { signal = undefined, timeoutMs = 15000, ...options } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort(abortError(signal));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const timer = timeoutMs ? setTimeout(() => controller.abort(new BridgeError("OpenCode request timed out.", "turn_failed", 504)), timeoutMs) : null;
    try { return await (await this.fetch(route, { ...options, signal: controller.signal })).json(); }
    finally { if (timer) clearTimeout(timer); signal?.removeEventListener("abort", abort); }
  }

  async listModels() {
    await this.ensureStarted();
    const catalog = await this.request("/provider");
    const connected = new Set(catalog.connected || []);
    const models = (catalog.all || []).filter((provider) => connected.has(provider.id)).flatMap((provider) =>
      Object.entries(provider.models || {}).map(([id, model]) => {
        const variants = Object.entries(model.variants || {}).filter(([, variant]) => !variant.disabled).map(([name]) => name);
        const fullId = `${provider.id}/${id}`;
        this.variants.set(fullId, variants);
        const configured = model.options?.reasoningEffort;
        return { id: fullId, name: `${model.name || id} (${provider.name || provider.id})`,
          images: model.capabilities?.input?.image === true,
          reasoning: { options: variants.length ? variants : [DEFAULT_VARIANT],
            default: variants.includes(configured) ? configured : variants[0] || DEFAULT_VARIANT } };
      }));
    return models.sort((a, b) => Number(b.id === this.defaultModel) - Number(a.id === this.defaultModel));
  }

  async generate({ model, modelImages = false, input, cwd = this.cwd, instructions, reasoningEffort, signal, onDelta = (_delta) => {}, onSearch = (_event) => {}, onSession = (_session) => {}, sourceSession, resumeSession = undefined }) {
    await this.ensureStarted();
    if (signal?.aborted) throw abortError(signal);
    const scopeId = await openCodeHistoryScope(this.env);
    const history = resumeSession || sourceSession;
    if (history && (history.backend !== "opencode" || history.scopeId !== scopeId)) {
      throw new BridgeError("The article belongs to another OpenCode history store or backend.", "conversation_unavailable", 409);
    }
    /** @param {string} route @param {Parameters<OpenCodeBackend["request"]>[1]} options */
    const request = (route, options) => this.request(route, { ...options, cwd });
    const cancellation = new AbortController();
    this.turns.add(cancellation);
    let sessionID;
    let abortRequest;
    let completed = false;
    const abortNative = () => {
      if (sessionID && !abortRequest) abortRequest = request(`/session/${sessionID}/abort`, { method: "POST" }).catch(() => {});
      return abortRequest;
    };
    const abort = () => {
      cancellation.abort(abortError(signal));
      void abortNative();
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const permission = Object.entries(this.prepared.permission).map(([name, action]) => ({ permission: name, pattern: "*", action }));
    permission.push({ permission: `${DOCUMENT_IMAGE_SERVER}_${DOCUMENT_IMAGE_TOOL}`, pattern: "*", action: modelImages ? "allow" : "deny" });
    const events = new AbortController();
    const cancelEvents = () => events.abort(cancellation.signal.reason);
    cancellation.signal.addEventListener("abort", cancelEvents, { once: true });
    let stream;
    let eventFailure;
    let text = "";
    const parts = new Map();
    const messages = new Map();
    const searching = new Set();
    const updateText = (id, value) => {
      const previous = parts.get(id) || { type: "text", text: "" };
      if (!value.startsWith(previous.text)) throw new BridgeError("OpenCode replaced streamed article text.", "conversation_incomplete", 502);
      const delta = value.slice(previous.text.length);
      parts.set(id, { type: "text", text: value });
      if (delta) { text += delta; onDelta(delta); }
    };
    try {
      const existing = history ? await request(`/session/${history.sessionId}`, { signal: cancellation.signal }) : null;
      const session = resumeSession ? existing : await request(sourceSession ? `/session/${sourceSession.sessionId}/fork` : "/session", {
        method: "POST", body: sourceSession ? {} : { title: "Rabbithole", permission }, signal: cancellation.signal,
      });
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(session?.id || "") || session.id === sourceSession?.sessionId
        || (resumeSession && session.id !== resumeSession.sessionId)) {
        throw new BridgeError("OpenCode returned a different session than requested.", "conversation_invalid", 502);
      }
      sessionID = session.id;
      const reference = { backend: "opencode", sessionId: sessionID, scopeId };
      // Forks lack inherited permissions, and resumed sessions use the current model's permissions.
      if (history) await request(`/session/${sessionID}`, { method: "PATCH", body: { permission }, signal: cancellation.signal });
      if (cancellation.signal.aborted) { abort(); throw abortError(cancellation.signal); }
      const subscriptionTimer = setTimeout(() => events.abort(new BridgeError("OpenCode event subscription timed out.", "turn_failed", 504)), 15000);
      let response;
      try { response = await this.fetch("/event", { cwd, signal: events.signal }); }
      finally { clearTimeout(subscriptionTimer); }
      stream = consumeEvents(response, (event) => {
        const value = event.properties || {};
        const part = value.part;
        if ((value.sessionID || part?.sessionID || value.info?.sessionID) !== sessionID) return;
        if (event.type === "session.error") throw nativeError(value.error);
        if (event.type === "message.updated") messages.set(value.info.id, value.info);
        if (event.type === "message.part.updated") {
          if (part.type === "text" && messages.get(part.messageID)?.role === "assistant") updateText(part.id, part.text);
          else parts.set(part.id, { type: part.type, text: "" });
          if (part.type === "tool" && ["websearch", "webfetch"].includes(part.tool)) {
            const active = ["pending", "running"].includes(part.state?.status);
            if (active && !searching.has(part.id)) { searching.add(part.id); onSearch({ id: part.id, status: "searching" }); }
            if (!active && searching.delete(part.id)) onSearch({ id: part.id, status: "completed" });
          }
        }
        if (event.type === "message.part.delta" && value.field === "text" && parts.get(value.partID)?.type === "text"
          && messages.get(value.messageID)?.role === "assistant") {
          updateText(value.partID, parts.get(value.partID).text + value.delta);
        }
      }).catch((error) => {
        if (!events.signal.aborted) { eventFailure = error; cancellation.abort(error); }
      });
      const separator = model.indexOf("/");
      if (cancellation.signal.aborted) throw abortError(cancellation.signal);
      onSession(reference);
      const documentListGuidance = this.prepared.permission[HAIKU_DOCUMENT_LIST_TOOL] === "allow"
        ? `\n\n知识库的文档列表工具在 OpenCode 中的完整名称是 \`${HAIKU_DOCUMENT_LIST_TOOL}\`。`
        : "";
      const result = await request(`/session/${sessionID}/message`, { method: "POST", timeoutMs: 0, signal: cancellation.signal,
        body: { agent: "rabbithole", model: { providerID: model.slice(0, separator), modelID: model.slice(separator + 1) },
          ...(reasoningEffort && (reasoningEffort !== DEFAULT_VARIANT || this.variants.get(model)?.includes(DEFAULT_VARIANT)) ? { variant: reasoningEffort } : {}),
          system: `${instructions}\n\n${LOCAL_FILE_GUIDANCE}${documentListGuidance}${egoBrowserInstructions(this.prepared.ego)}`,
          parts: input.map((part) => part.type === "text" ? { type: "text", text: part.text }
            : { type: "file", mime: part.url.slice(5, part.url.indexOf(";")), url: part.url }) } });
      if (result.info?.error) throw nativeError(result.info.error);
      if (result.info?.role !== "assistant" || result.info?.sessionID !== sessionID || !result.info?.time?.completed
        || result.info.finish !== "stop") {
        throw new BridgeError("OpenCode did not complete its answer.", "conversation_incomplete", 502);
      }
      // The terminal HTTP response is authoritative; it may race the last SSE chunk.
      for (const part of result.parts || []) if (part.type === "text") updateText(part.id, part.text);
      if (eventFailure) throw eventFailure;
      if (cancellation.signal.aborted) throw abortError(cancellation.signal);
      const tokens = result.info.tokens;
      completed = true;
      return { text, session: reference,
        ...(tokens ? { usage: { inputTokens: tokens.input || 0, outputTokens: tokens.output || 0,
          cachedInputTokens: tokens.cache?.read || 0, totalTokens: tokens.total ?? (tokens.input || 0) + (tokens.output || 0) } } : {}) };
    } finally {
      events.abort(); await stream;
      if (!completed) await abortNative();
      signal?.removeEventListener("abort", abort); cancellation.signal.removeEventListener("abort", cancelEvents);
      this.turns.delete(cancellation);
    }
  }

  async stopProcess() {
    const child = this.child;
    this.child = null; this.url = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once("close", resolve));
      terminateChild(child); await closed;
    }
    if (this.runtime) await fs.rm(this.runtime, { recursive: true, force: true });
    this.runtime = null;
  }

  async close() {
    this.closed = true;
    for (const controller of this.turns) controller.abort(new BridgeError("OpenCode backend is shutting down.", "turn_failed", 503));
    await this.startPromise?.catch(() => {});
    await this.stopProcess();
  }
}
