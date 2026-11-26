import fs from "node:fs/promises";
import path from "node:path";
import { BridgeError, abortError } from "../errors.js";
import { startingAgent, readyAgent, unavailableAgent } from "../state.js";
import { bridgeDirectory } from "../token.js";
import { resolveExecutable } from "./isolation.js";
import { egoBrowserInstructions } from "./ego-browser.js";
import { CopilotRpc } from "./copilot-rpc.js";
import { prepareCopilot, copilotSessionConfig, copilotHistoryScope, assertCopilotTools, copilotHome } from "./copilot-config.js";

const INSTALL = "npm install -g @github/copilot";
const LOGIN = "copilot login";
const UPDATE = "copilot update";
const sessionIdValid = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

function nativeError(error, history = false) {
  if (error instanceof BridgeError || error?.name === "AbortError") return error;
  if (history && /no persisted|not found|no.*session|does not exist/i.test(error?.message || "")) {
    return new BridgeError("The article's Copilot history is unavailable.", "conversation_unavailable", 409);
  }
  if (error?.rpcCode === -32601) return new BridgeError("Copilot CLI lacks a required native capability. Update Copilot CLI.", "agent_configuration", 503);
  if (/unauthori[sz]ed|not logged in|not authenticated|authentication|401/i.test(error?.message || "")) {
    return new BridgeError("Copilot is signed out. Run `copilot login` and try again.", "agent_signed_out", 503);
  }
  return new BridgeError("Copilot could not complete the response. Check its model and provider configuration.", "turn_failed", 502);
}

export class CopilotBackend {
  constructor({ env = process.env }) {
    this.env = { ...env, COPILOT_HOME: copilotHome(env) };
    this.executable = resolveExecutable("copilot", env.RABBITHOLE_BRIDGE_COPILOT_BIN, env);
    this.cwd = path.join(bridgeDirectory(env), "copilot/workspace");
    this.rpc = null;
    this.prepared = null;
    this.startPromise = null;
    this.closed = false;
    this.turns = new Map();
    this.models = new Map();
  }

  initialState() { return startingAgent("copilot", "Starting GitHub Copilot CLI"); }

  async probe() {
    if (!this.executable) return unavailableAgent("copilot", "missing", INSTALL);
    try {
      const models = await this.listModels();
      if (!models.length) {
        const auth = await this.rpc.request("auth.getStatus");
        return unavailableAgent("copilot", auth.isAuthenticated ? "error" : "signed_out", LOGIN,
          "No usable Copilot models. Check Copilot login and provider access.");
      }
      return readyAgent("copilot", { models });
    } catch (error) {
      const failure = nativeError(error);
      return unavailableAgent("copilot", failure.code === "agent_signed_out" ? "signed_out" : "error",
        failure.code === "agent_configuration" ? UPDATE : LOGIN, failure.message);
    }
  }

  async ensureStarted() {
    if (this.closed) throw new BridgeError("Copilot backend is closed.", "turn_failed", 503);
    if (!this.executable) throw new BridgeError("GitHub Copilot CLI is not installed.", "agent_missing", 503);
    if (this.startPromise) return this.startPromise;
    if (this.rpc && !this.rpc.stopped) return;
    this.startPromise = this.start().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async start() {
    await this.rpc?.close();
    await fs.mkdir(this.cwd, { recursive: true, mode: 0o700 });
    this.prepared = await prepareCopilot(this.env);
    if (this.closed) throw new BridgeError("Copilot backend is closed.", "turn_failed", 503);
    const rpc = new CopilotRpc({ executable: this.executable, cwd: this.cwd, env: this.prepared.env,
      onEvent: (notification) => this.onEvent(notification),
      onFailure: (error) => { for (const turn of this.turns.values()) turn.reject(error); } });
    this.rpc = rpc;
    try {
      const connected = await rpc.request("connect", {});
      const version = /^1\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(connected.version || "");
      if (connected.protocolVersion !== 3 || !version || (Number(version[1]) === 0 && Number(version[2]) < 112)) {
        throw new BridgeError("Copilot CLI 1.0.112 or newer with native protocol v3 is required.", "agent_configuration", 503);
      }
    } catch (error) { await rpc.close(); throw nativeError(error); }
  }

  async listModels() {
    await this.ensureStarted();
    const catalog = await this.fetchCatalog();
    const entries = [];
    const selections = new Map();
    for (const tier of catalog.auto?.tiers || []) {
      if (!tier.status?.enabled || tier.status.pickerVisible === false) continue;
      const id = tier.id === catalog.auto.defaultTier ? "auto" : `auto:${tier.id}`;
      entries.push({ id, name: tier.displayName || "Auto", images: false, reasoning: { options: ["default"], default: "default" } });
      selections.set(id, { model: "auto", autoTier: tier.id });
    }
    for (const model of catalog.models || []) {
      if (typeof model.id !== "string" || !model.id || model.policy?.state === "disabled") continue;
      const options = model.capabilities?.supports?.reasoningEffort === true
        ? (model.supportedReasoningEfforts || []).filter((value) => typeof value === "string" && value) : [];
      const reasoning = options.length ? [...new Set(options)] : ["default"];
      entries.push({ id: model.id, name: model.name || model.id, images: model.capabilities?.supports?.vision === true,
        reasoning: { options: reasoning, default: reasoning.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : reasoning[0] } });
      selections.set(model.id, { model: model.id });
    }
    this.models = selections;
    return entries;
  }

  async fetchCatalog() {
    if (!this.prepared.provider) return this.rpc.request("models.list");
    // Ask the runtime to resolve BYOK capabilities without invoking a model.
    const rpc = this.rpc;
    const session = await rpc.request("session.create", { ...copilotSessionConfig(this.prepared, this.cwd, "Model discovery only."),
      model: this.prepared.providerModel, availableTools: [], mcpServers: {} });
    try {
      const result = await rpc.request("session.model.list", { sessionId: session.sessionId });
      return { models: result.list.map((model) => ({ ...model,
        capabilities: { ...model.capabilities, supports: { ...model.capabilities?.supports,
          vision: this.prepared.env.COPILOT_PROVIDER_VISION === "true" } } })) };
    } finally {
      await rpc.request("session.detach", { sessionId: session.sessionId }).catch(() => {});
      await rpc.request("session.delete", { sessionId: session.sessionId }).catch(() => {});
    }
  }

  /** @param {{sessionId?: string, event?: any}} notification */
  onEvent({ sessionId, event } = {}) {
    const turn = this.turns.get(sessionId);
    if (!turn || event?.agentId || event?.data?.parentToolCallId) return;
    const data = event?.data || {};
    try {
      if (event.type === "session.error") { turn.reject(nativeError(new Error(data.message))); return; }
      if (event.type === "permission.requested") {
        void this.rpc.request("session.permissions.handlePendingPermissionRequest", { sessionId, requestId: data.requestId,
          result: { kind: "user-not-available" } }).catch(() => {});
        throw new BridgeError("Copilot requires an interactive permission that the bridge cannot provide.", "agent_configuration", 503);
      }
      if (event.type === "assistant.turn_start") { turn.ended = false; turn.finalMessage = false; }
      if (event.type === "assistant.message_start") { turn.phases.set(data.messageId, data.phase); return; }
      if (["assistant.message_delta", "assistant.message"].includes(event.type)) {
        const phase = data.phase ?? turn.phases.get(data.messageId);
        if (phase && !["response", "final_answer"].includes(phase)) return;
      }
      if (event.type === "assistant.message_delta" && typeof data.deltaContent === "string") {
        turn.messages.set(data.messageId, (turn.messages.get(data.messageId) || "") + data.deltaContent);
        turn.text += data.deltaContent; turn.onDelta(data.deltaContent);
      }
      if (event.type === "assistant.message" && !data.toolRequests?.length && typeof data.content === "string") {
        const streamed = turn.messages.get(data.messageId) || "";
        if (!data.content.startsWith(streamed)) throw new BridgeError("Copilot replaced streamed article text.", "conversation_incomplete", 502);
        const tail = data.content.slice(streamed.length);
        if (tail) { turn.text += tail; turn.onDelta(tail); }
        turn.messages.set(data.messageId, data.content);
        turn.finalMessage = true;
      }
      if (event.type === "assistant.turn_end") turn.ended = true;
      if (event.type === "assistant.usage") {
        turn.finishReason = data.finishReason;
        turn.usage.inputTokens += Number(data.inputTokens) || 0;
        turn.usage.outputTokens += Number(data.outputTokens) || 0;
        turn.usage.cachedInputTokens += Number(data.cacheReadTokens) || 0;
      }
      if (event.type === "tool.execution_start" && ["web_search", "web_fetch"].includes(data.toolName)) {
        turn.searches.add(data.toolCallId); turn.onSearch({ id: data.toolCallId, status: "searching" });
      }
      if (event.type === "tool.execution_complete" && turn.searches.delete(data.toolCallId)) turn.onSearch({ id: data.toolCallId, status: "completed" });
      if (event.type === "session.idle") {
        if (data.aborted || !turn.ended || !turn.finalMessage || ["length", "content_filter"].includes(turn.finishReason)) {
          throw new BridgeError("Copilot did not complete its answer.", "conversation_incomplete", 502);
        }
        turn.resolve();
      }
    } catch (error) { turn.reject(error); }
  }

  async generate({ model, modelImages = false, input, cwd = this.cwd, instructions, reasoningEffort, signal, onDelta = (_delta) => {}, onSearch = (_event) => {}, onSession = (_session) => {}, sourceSession, resumeSession = undefined }) {
    if (signal?.aborted) throw abortError(signal);
    await this.ensureStarted();
    const scopeId = await copilotHistoryScope(this.env);
    const history = resumeSession || sourceSession;
    if (history && (history.backend !== "copilot" || history.scopeId !== scopeId)) {
      throw new BridgeError("The article belongs to another Copilot history store or backend.", "conversation_unavailable", 409);
    }
    if (!this.models.has(model)) await this.listModels();
    const selection = this.models.get(model);
    if (!selection) throw new BridgeError("Unknown Copilot model.", "model_unknown", 400);
    const rpc = this.rpc;
    const config = { ...copilotSessionConfig(this.prepared, cwd, instructions + egoBrowserInstructions(this.prepared.ego), modelImages),
      model: selection.model, ...(reasoningEffort && reasoningEffort !== "default" ? { reasoningEffort } : {}) };
    let sessionId;
    let completed = false;
    let abortRequest;
    const abortNative = () => {
      if (sessionId && !abortRequest) abortRequest = rpc.request("session.abort", { sessionId }).catch(() => {});
      return abortRequest;
    };
    const turn = { text: "", messages: new Map(), phases: new Map(), searches: new Set(), finalMessage: false, ended: false, finishReason: undefined,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, onDelta, onSearch, resolve: () => {}, reject: (_error) => {} };
    const done = new Promise((resolve, reject) => { turn.resolve = () => resolve(undefined); turn.reject = reject; });
    void done.catch(() => {});
    const abort = () => { turn.reject(abortError(signal)); void abortNative(); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (signal?.aborted) throw abortError(signal);
      const session = resumeSession || await rpc.request(sourceSession ? "sessions.fork" : "session.create", sourceSession ? { sessionId: sourceSession.sessionId } : config);
      if (!sessionIdValid(session.sessionId) || session.sessionId === sourceSession?.sessionId) {
        throw new BridgeError("Copilot did not create an independent session.", "conversation_invalid", 502);
      }
      sessionId = session.sessionId;
      if (signal?.aborted) throw abortError(signal);
      if (history) {
        const resumed = await rpc.request("session.resume", { ...config, sessionId });
        if (resumed.sessionId !== sessionId) throw new BridgeError("Copilot resumed a different session.", "conversation_invalid", 502);
      }
      this.turns.set(sessionId, turn);
      await rpc.request("session.options.update", { sessionId, skipCustomInstructions: true, customAgentsLocalOnly: true,
        coauthorEnabled: false, manageScheduleEnabled: false, installedPlugins: [], includedBuiltinSkills: [] });
      await rpc.request("session.permissions.configure", { sessionId, approveAllToolPermissionRequests: true, approveAllReadPermissionRequests: true });
      if (selection.autoTier) await rpc.request("session.model.switchAutoTier", { sessionId, autoTier: selection.autoTier });
      assertCopilotTools(await rpc.request("session.tools.getCurrentMetadata", { sessionId }), config);
      if (signal?.aborted) throw abortError(signal);
      const reference = { backend: "copilot", sessionId, scopeId };
      onSession(reference);
      await rpc.request("session.send", { sessionId, prompt: input.filter((part) => part.type === "text").map((part) => part.text).join("\n\n"),
        attachments: input.filter((part) => part.type === "image").map((part) => ({ type: "blob",
          mimeType: part.url.slice(5, part.url.indexOf(";")), data: part.url.slice(part.url.indexOf(",") + 1) })) });
      await done;
      if (signal?.aborted) throw abortError(signal);
      completed = true;
      return { text: turn.text, finishReason: "stop", session: reference,
        usage: { ...turn.usage, totalTokens: turn.usage.inputTokens + turn.usage.outputTokens } };
    } catch (error) { throw nativeError(error, !!history); }
    finally {
      signal?.removeEventListener("abort", abort);
      if (!completed) await abortNative();
      this.turns.delete(sessionId);
      if (sessionId) await rpc.request("session.detach", { sessionId }).catch(() => {});
    }
  }

  async close() {
    this.closed = true;
    for (const turn of this.turns.values()) turn.reject(new BridgeError("Copilot backend is shutting down.", "turn_failed", 503));
    await this.startPromise?.catch(() => {});
    await this.rpc?.close();
  }
}
