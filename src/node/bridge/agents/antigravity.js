import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

import { BridgeError, abortError } from "../errors.js";
import { readyAgent, startingAgent, unavailableAgent } from "../state.js";
import { bridgeDirectory } from "../token.js";
import { errorCode } from "../../shared/errno.js";
import { warn } from "../../shared/logger.js";
import { tokenUsage } from "./agent.js";
import { resolveExecutable, runCaptured } from "./isolation.js";
import { discoverEgoBrowser, egoBrowserInstructions } from "./ego-browser.js";
import { HAIKU_TOOLS, haikuRagMcpConfig } from "./haiku-rag.js";
import { DOCUMENT_IMAGE_TOOL, DOCUMENT_IMAGE_SERVER, documentImageCommand } from "./document-image-tool.js";
import { createAntigravityCacheProxy } from "./antigravity-cache-proxy.js";
import { AGY_SESSION_ID, agyHistoryUnavailable, forkAntigravityConversation } from "./antigravity-fork.js";
import { AntigravityAcp } from "./antigravity-acp.js";

const BACKEND = "antigravity";
const INSTALL = "curl -fsSL https://antigravity.google/cli/install.sh | bash";
const LOGIN = "agy";
const UPDATE = "agy update";
const AUTH_NETWORK_ERROR = /token (?:refresh|validation) failed due to network error/i;
const MODEL_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const ORCHESTRATOR_PLANNERS = new Map([
  ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
  ["gemini-pro-orchestrator", "gemini-4-carbon"],
  ["gemini-pro-orchestrator-argon", "gemini-4-argon"],
]);
const FORK_QUEUE = Symbol("Antigravity PTY fork");
const nativeReservations = new Map();
const DENIED_PERMISSIONS = ["write_file(*)", "read_url(*)", "execute_url(*)", "unsandboxed(*)"];

function egoBrowserCommand(ego) {
  return [process.execPath, fileURLToPath(new URL("./ego-browser-mcp.js", import.meta.url)), ego.executable, ego.skillPath];
}

function isolatedSettings(mcpTools, deniedMcpServers) {
  return { toolPermission: "request-review", allowNonWorkspaceAccess: true, altScreenMode: "never",
    permissions: { allow: ["read_file(*)", "command(*)", ...mcpTools.map(({ server, name }) => `mcp(${server}/${name})`)],
      deny: [...DENIED_PERMISSIONS, ...deniedMcpServers.map((server) => `mcp(${server}/*)`)] } };
}

function nativeFailure(message, code = "turn_failed", statusCode = 502) {
  return new BridgeError(message, code, statusCode);
}

function effortModel(modelId) {
  const match = /-(low|medium|high|xhigh|max)$/.exec(modelId);
  return match ? { base: modelId.slice(0, -match[0].length), effort: match[1] } : { base: modelId };
}

function parseCatalog(text) {
  const entries = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = /^\s*(\S+)(?:\t+| {2,})(.+?)\s*$/.exec(line);
    if (!match || !/^[a-z0-9][a-z0-9._:-]*$/i.test(match[1])) continue;
    const parsed = effortModel(match[1]);
    const name = parsed.effort ? match[2].replace(new RegExp(`\\s+\\(${parsed.effort}\\)$`, "i"), "") : match[2];
    const current = entries.get(parsed.base) || { id: parsed.base, name, images: false,
      efforts: new Set() };
    if (parsed.effort) current.efforts.add(parsed.effort);
    entries.set(parsed.base, current);
  }
  return [...entries.values()].map(({ efforts, ...model }) => {
    const planner = ORCHESTRATOR_PLANNERS.get(model.id);
    const variants = planner ? entries.get(planner)?.efforts : efforts;
    const options = MODEL_EFFORTS.filter((effort) => variants?.has(effort));
    if (planner || !options.length) options.unshift("default");
    return { ...model, reasoning: { options, default: !planner && options.includes("medium") ? "medium" : options[0] } };
  });
}

function isSignedOut(text) {
  return /not signed in|authentication required|please sign in|sign in to view/i.test(String(text || ""));
}

function promptText(input, instructions) {
  return [instructions, ...input.filter((part) => part.type === "text").map((part) => part.text)]
    .filter((value) => value).join("\n\n");
}

export class AntigravityBackend {
  constructor({ env = process.env }) {
    this.nativeGeminiHome = path.resolve(env.GEMINI_HOME || path.join(env.HOME || os.homedir(), ".gemini"));
    this.geminiHome = this.nativeGeminiHome;
    this.env = /** @type {NodeJS.ProcessEnv} */ ({ ...env, GEMINI_HOME: this.geminiHome });
    this.executable = resolveExecutable("agy", env.RABBITHOLE_BRIDGE_ANTIGRAVITY_BIN, env);
    this.cwd = path.join(bridgeDirectory(env), "antigravity/workspace");
    this.conversationDirectory = path.join(this.geminiHome, "antigravity-cli", "conversations");
    this.acpConnections = new Map();
    this.lockHome = this.nativeGeminiHome;
    this.closed = false;
    this.scopeMarkers = new Map();
    this.models = new Map();
  }

  initialState() { return startingAgent(BACKEND, "Starting Antigravity CLI"); }

  async status() {
    await this.ensureGeminiHome();
    await fs.mkdir(this.cwd, { recursive: true, mode: 0o700 });
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-agy-models-"));
    try {
      const status = await this.modelCatalogStatus(path.join(directory, "models.log"));
      if (!status.authNetworkFailure) return status;
      warn("[antigravity] OAuth network error during model discovery. Retrying once.");
      const retry = await this.modelCatalogStatus(path.join(directory, "retry.log"));
      if (!retry.authNetworkFailure) return retry;
      warn("[antigravity] OAuth network error during model discovery after retry.");
      throw nativeFailure("Antigravity could not reach its sign-in service to check credentials. Check the network or proxy and retry.", "turn_failed", 503);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async modelCatalogStatus(log) {
    const result = await runCaptured(this.executable, ["--log-file", log, "models"], { cwd: this.cwd, env: this.env, timeoutMs: 30_000 });
    const signedOut = isSignedOut(result.stdout) || isSignedOut(result.stderr);
    if (result.code === 0 && !signedOut) return { signedIn: true, stdout: result.stdout };
    // agy can print its sign-in hint when a saved token could not be checked over the network.
    const diagnostics = await fs.readFile(log, "utf8").catch((error) => {
      if (errorCode(error) === "ENOENT") return "";
      throw error;
    });
    if ([result.stdout, result.stderr, diagnostics].some((text) => AUTH_NETWORK_ERROR.test(text))) return { authNetworkFailure: true };
    if (signedOut) return { signedIn: false, stdout: result.stdout };
    throw nativeFailure(`Antigravity model discovery failed (exit code ${result.code ?? "unknown"}). Check the Bridge network/proxy and CLI configuration, then retry.`, "turn_failed", 503);
  }

  async listModels() {
    if (this.closed) throw nativeFailure("Antigravity backend is closed.", "turn_failed", 503);
    await fs.mkdir(this.cwd, { recursive: true, mode: 0o700 });
    const status = await this.status();
    if (!status.signedIn) throw nativeFailure(`Antigravity is signed out. Run \`${LOGIN}\` and sign in.`, "agent_signed_out", 503);
    const models = parseCatalog(status.stdout);
    if (!models.length) throw nativeFailure("Antigravity returned an empty model catalog.", "agent_configuration", 503);
    this.models = new Map(models.map((model) => [model.id, model]));
    return models;
  }

  async probe() {
    if (!this.executable) return unavailableAgent(BACKEND, "missing", INSTALL);
    try {
      const status = await this.status();
      if (!status.signedIn) return unavailableAgent(BACKEND, "signed_out", LOGIN);
      const models = parseCatalog(status.stdout);
      if (!models.length) return unavailableAgent(BACKEND, "error", UPDATE, "Empty model catalog");
      this.models = new Map(models.map((model) => [model.id, model]));
      return readyAgent(BACKEND, { models });
    } catch (error) {
      if (error?.code === "agent_signed_out") return unavailableAgent(BACKEND, "signed_out", LOGIN);
      if (error instanceof BridgeError && error.code === "turn_failed") {
        return unavailableAgent(BACKEND, "error", "agy models", error.message);
      }
      return unavailableAgent(BACKEND, "error", UPDATE, "Model discovery failed");
    }
  }

  async historyScope(cwd) {
    await this.ensureGeminiHome();
    const realCwd = await fs.realpath(cwd || this.cwd);
    if (!this.scopeMarkers.has(realCwd)) {
      const home = await fs.realpath(this.nativeGeminiHome);
      this.scopeMarkers.set(realCwd, createHash("sha256").update(home).update(realCwd).digest("hex"));
    }
    return this.scopeMarkers.get(realCwd);
  }

  async ensureGeminiHome() {
    await fs.mkdir(this.conversationDirectory, { recursive: true, mode: 0o700 });
    this.lockHome = await fs.realpath(this.nativeGeminiHome);
  }

  async deniedMcpServers() {
    const configRoot = path.join(this.env.HOME || os.homedir(), ".gemini", "config");
    const files = [path.join(configRoot, "mcp_config.json")];
    for (const entry of await fs.readdir(path.join(configRoot, "plugins"), { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) files.push(path.join(configRoot, "plugins", entry.name, "mcp_config.json"));
    }
    const names = new Set();
    for (const filename of files) {
      const text = await fs.readFile(filename, "utf8").catch((error) => error.code === "ENOENT" ? "" : Promise.reject(error));
      if (!text) continue;
      const errors = [];
      const config = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
      if (errors.length || !config || typeof config !== "object" || Array.isArray(config)
        || (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)))) {
        throw nativeFailure(`Cannot safely inspect Antigravity MCP configuration at ${filename}.`, "agent_configuration", 503);
      }
      for (const name of Object.keys(config.mcpServers || {})) names.add(name);
    }
    return [...names];
  }

  async prepareTools(cwd) {
    const ego = await discoverEgoBrowser(this.env);
    if (ego) ego.serverName = "rabbithole_ego_browser";
    const sourceDirectory = path.resolve(cwd || this.cwd);
    if (cwd) await fs.mkdir(sourceDirectory, { recursive: true, mode: 0o700 });
    const workspaceHash = createHash("sha256").update(sourceDirectory).digest("hex");
    const workspace = path.join(this.cwd, workspaceHash);
    await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
    const haiku = haikuRagMcpConfig(this.env);
    const [imageCommand, ...imageArgs] = documentImageCommand(this.env);
    /** @type {Array<{name: string, command: string, args: string[], env: any[]}
     * | {name: string, type: "http", url: string, headers: any[]}>} */
    const mcpServers = [{ name: DOCUMENT_IMAGE_SERVER, command: imageCommand, args: imageArgs, env: [] }];
    const tools = [{ server: DOCUMENT_IMAGE_SERVER, name: DOCUMENT_IMAGE_TOOL }];
    if (haiku) {
      mcpServers.push({ type: "http", name: "rabbithole_haiku_rag", url: haiku.url, headers: [] });
      tools.push(...HAIKU_TOOLS.map((name) => ({ server: "rabbithole_haiku_rag", name })));
    }
    if (ego) {
      const [command, ...args] = egoBrowserCommand(ego);
      mcpServers.push({ name: ego.serverName, command, args, env: [] });
      tools.push({ server: ego.serverName, name: "ego_browser" });
    }
    // Older bridge versions wrote this workspace profile. ACP attaches the same servers per session.
    await fs.rm(path.join(workspace, ".agents", "mcp_config.json"), { force: true });
    return { workspace: await fs.realpath(workspace), sourceDirectory: await fs.realpath(sourceDirectory), tools,
      mcpServers, instructions: egoBrowserInstructions(ego) };
  }

  async fork(sourceSession, cwd, settings, model, reasoningEffort, signal) {
    return this.withLock(FORK_QUEUE, signal, () => forkAntigravityConversation({
      executable: this.executable, env: this.env, cwd, sourceId: sourceSession.sessionId,
      conversationDirectory: this.conversationDirectory, settings, model, reasoningEffort, signal,
    }));
  }

  reserve(id) {
    const key = JSON.stringify([this.lockHome, id === FORK_QUEUE ? "" : id]);
    const previous = nativeReservations.get(key) || Promise.resolve();
    let release = () => {};
    const ready = new Promise((resolve) => { release = () => resolve(undefined); });
    const tail = previous.then(() => ready);
    nativeReservations.set(key, tail);
    void tail.then(() => { if (nativeReservations.get(key) === tail) nativeReservations.delete(key); });
    return { previous, release };
  }

  async withLock(id, signal, action) {
    const { previous, release } = this.reserve(id);
    let abort;
    try {
      signal?.throwIfAborted();
      if (signal) {
        const cancelled = new Promise((_resolve, reject) => {
          abort = () => reject(abortError(signal));
          signal.addEventListener("abort", abort, { once: true });
        });
        await Promise.race([previous, cancelled]);
      } else {
        await previous;
      }
      signal?.removeEventListener("abort", abort);
      signal?.throwIfAborted();
      if (this.closed) throw nativeFailure("Antigravity backend is closed.", "turn_failed", 503);
      return await action();
    } finally {
      signal?.removeEventListener("abort", abort);
      release();
    }
  }

  /** Use separate settings and customization discovery while retaining the same native history. */
  async acpProfile(settings, planner) {
    const homeHash = createHash("sha256").update(this.lockHome).digest("hex");
    const geminiHome = path.join(path.dirname(this.cwd), "acp-gemini", homeHash, planner || "default");
    const app = path.join(geminiHome, "antigravity-cli");
    await fs.mkdir(app, { recursive: true, mode: 0o700 });
    for (const name of ["conversations", "brain"]) {
      const native = path.join(this.geminiHome, "antigravity-cli", name);
      const link = path.join(app, name);
      await fs.mkdir(native, { recursive: true, mode: 0o700 });
      try { await fs.symlink(native, link, "junction"); }
      catch (error) {
        if (errorCode(error) !== "EEXIST" || await fs.realpath(link) !== await fs.realpath(native)) throw error;
      }
    }
    const configPath = path.join(app, "settings.json");
    const temporaryPath = path.join(app, `settings-${randomUUID()}.tmp`);
    const nativeSettings = await fs.readFile(path.join(this.geminiHome, "antigravity-cli", "settings.json"), "utf8")
      .then((text) => parse(text), (error) => {
        if (errorCode(error) !== "ENOENT") throw error;
        return {};
      });
    try {
      await fs.writeFile(temporaryPath, JSON.stringify({
        authMethod: nativeSettings?.authMethod, gcp: nativeSettings?.gcp,
        modelProvider: nativeSettings?.modelProvider,
        orchestrator: planner ? { executor: nativeSettings?.orchestrator?.executor, planner } : nativeSettings?.orchestrator,
        ...settings,
      }), { mode: 0o600 });
      await fs.rename(temporaryPath, configPath);
    } finally {
      await fs.rm(temporaryPath, { force: true });
    }
    return geminiHome;
  }

  connectAcp(settings, planner = undefined) {
    const existing = this.acpConnections.get(planner);
    if (existing) return existing;
    const start = (async () => {
      await fs.mkdir(this.cwd, { recursive: true, mode: 0o700 });
      const geminiHome = await this.acpProfile(settings, planner);
      const usageBySession = new Map();
      const responseBySession = new Map();
      const proxy = await createAntigravityCacheProxy({
        env: this.env,
        log: warn,
        onUsage(id, usage) { usageBySession.get(id)?.push(usage); },
        onResponse(id, response) { responseBySession.get(id)?.push(response); },
      });
      try {
        if (this.closed) throw nativeFailure("Antigravity backend is closed.", "turn_failed", 503);
        const acp = await AntigravityAcp.start({ executable: this.executable, cwd: this.cwd, env: proxy.env, geminiHome });
        const disposed = acp.exited.then(() => proxy.close()).finally(() => {
          if (this.acpConnections.get(planner) === start) this.acpConnections.delete(planner);
        });
        // Disposing is also awaited explicitly by close() and failed turns.
        void disposed.catch(() => {});
        return { acp, disposed, usageBySession, responseBySession };
      } catch (error) {
        await proxy.close();
        throw error;
      }
    })();
    this.acpConnections.set(planner, start);
    void start.catch(() => { if (this.acpConnections.get(planner) === start) this.acpConnections.delete(planner); });
    return start;
  }

  async selectModel(acp, sessionId, model, reasoningEffort, configOptions) {
    const set = (configId, value) => acp.request("session/set_config_option", { sessionId, configId, value });
    const base = effortModel(model);
    const effort = reasoningEffort || base.effort || this.models.get(base.base)?.reasoning.default;
    const options = configOptions?.find((option) => option.id === "model")?.options;
    const variant = `${base.base}-${effort}`;
    // Some models expose a fixed-effort ID instead of a separate thinking-level option.
    const fixedEffort = !options?.some((option) => option.value === base.base)
      && options?.some((option) => option.value === variant);
    const selected = await set("model", fixedEffort ? variant : base.base);
    if (!fixedEffort && effort && effort !== "default" && !ORCHESTRATOR_PLANNERS.has(base.base)) {
      const thought = selected?.configOptions?.find((option) => option.id === "thought_level");
      if (thought?.currentValue !== effort) await set("thought_level", effort);
    }
  }

  async turn({ model, reasoningEffort, conversationId, prepared, prompt, settings, signal, onDelta, onSession, scopeId }) {
    signal?.throwIfAborted();
    const plannerBase = ORCHESTRATOR_PLANNERS.get(model);
    const planner = plannerBase && MODEL_EFFORTS.includes(reasoningEffort) ? `${plannerBase}-${reasoningEffort}` : undefined;
    const { acp, disposed, usageBySession, responseBySession } = await this.connectAcp(settings, planner);
    signal?.throwIfAborted();
    const method = conversationId ? "session/resume" : "session/new";
    const params = { cwd: prepared.workspace, additionalDirectories: prepared.sourceDirectory === prepared.workspace ? [] : [prepared.sourceDirectory],
      mcpServers: prepared.mcpServers, ...(conversationId ? { sessionId: conversationId } : {}) };
    let sessionId;
    let newSession;
    let promptSent = false;
    let abort;
    let answer = "";
    const usageRequests = [];
    try {
      const opened = await acp.request(method, params);
      sessionId = opened?.sessionId || conversationId;
      if (!AGY_SESSION_ID.test(sessionId || "") || (conversationId && sessionId !== conversationId)) {
        await acp.close();
        throw nativeFailure("Antigravity returned an unexpected ACP session.", "conversation_invalid");
      }
      const session = { backend: BACKEND, sessionId, scopeId };
      if (!conversationId) newSession = this.reserve(sessionId);
      signal?.throwIfAborted();
      await this.selectModel(acp, sessionId, model, reasoningEffort, opened?.configOptions);
      signal?.throwIfAborted();

      acp.sessions.set(sessionId, {
        allowedMcpTools: new Set(prepared.tools.map(({ server, name }) => `mcp_${server}_${name}`)),
        onUpdate(update) {
          if (signal?.aborted || update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") return;
          const delta = update.content.text;
          if (typeof delta !== "string" || !delta) return;
          answer += delta;
        },
      });
      usageBySession.set(sessionId, usageRequests);
      const responseTelemetry = [];
      responseBySession.set(sessionId, responseTelemetry);
      const stopped = new Promise((_resolve, reject) => {
        abort = () => {
          acp.sessions.delete(sessionId);
          if (promptSent && !acp.stopped) {
            try { acp.notify("session/cancel", { sessionId }); }
            catch { void acp.close(); }
          }
          reject(abortError(signal));
        };
        signal?.addEventListener("abort", abort, { once: true });
      });
      promptSent = true;
      const result = await Promise.race([
        acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }, 0),
        stopped,
      ]);
      signal?.throwIfAborted();
      if (result?.stopReason !== "end_turn" || !answer.trim()) {
        throw nativeFailure("Antigravity did not complete its answer.", "conversation_incomplete");
      }
      const collected = (await Promise.race([Promise.all(usageRequests), stopped])).filter(Boolean);
      const responses = await Promise.all(responseTelemetry);
      const mixedOutput = responses.some((response) =>
        response.visibleText && (response.aborted || response.partialFrame || !response.complete));
      if (mixedOutput) {
        throw nativeFailure("Antigravity returned a partial answer before retrying the turn.", "native_retryable");
      }
      onSession(result.session);
      if (answer) onDelta(answer);
      const usage = collected.length ? tokenUsage(collected.reduce((totals, item) => ({
        inputTokens: totals.inputTokens + item.inputTokens,
        cachedInputTokens: totals.cachedInputTokens + item.cachedInputTokens,
        outputTokens: totals.outputTokens + item.outputTokens,
      }), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 })) : undefined;
      return { text: undefined, session, ...(usage ? { usage } : {}) };
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (error instanceof BridgeError) throw error;
      if (error?.rpcCode === -32000 || isSignedOut(error?.message)) {
        throw nativeFailure(`Antigravity is signed out. Run \`${LOGIN}\` and sign in.`, "agent_signed_out", 503);
      }
      if (conversationId && !sessionId && (error?.rpcCode === -32002 || /not found|unknown session/i.test(error?.message))) {
        throw agyHistoryUnavailable();
      }
      throw nativeFailure(error?.message || "Antigravity ACP did not complete its answer.");
    } finally {
      signal?.removeEventListener("abort", abort);
      try {
        if (sessionId) {
          usageBySession.delete(sessionId);
          responseBySession.delete(sessionId);
          acp.sessions.delete(sessionId);
          if (!acp.stopped) {
            try { await acp.closeSession(sessionId); }
            catch (error) {
              await acp.close();
              if (!signal?.aborted) throw error;
            }
          }
        }
        if (acp.stopped) { await acp.close(); await disposed; }
      } finally {
        newSession?.release();
      }
    }
  }

  /** @param {{model: string, input: any[], cwd?: string, instructions: string, reasoningEffort?: string,
   * sourceSession?: any, resumeSession?: any, signal?: AbortSignal, onDelta?: (delta: string) => void,
   * onSession?: (session: any) => void}} options */
  async generate({ model, input, cwd = this.cwd, instructions, reasoningEffort, sourceSession, resumeSession, signal,
    onDelta = () => {}, onSession = () => {} }) {
    if (!this.executable) throw nativeFailure("Antigravity CLI is not installed.", "agent_missing", 503);
    if (this.closed) throw nativeFailure("Antigravity backend is closed.", "turn_failed", 503);
    await this.ensureGeminiHome();
    const prepared = await this.prepareTools(cwd);
    const scopeId = await this.historyScope(prepared.sourceDirectory);
    const deniedServers = await this.deniedMcpServers();
    const collision = prepared.tools.find(({ server }) => deniedServers.includes(server));
    if (collision) throw nativeFailure(`Antigravity MCP server name conflicts with a user-configured server: ${collision.server}.`, "agent_configuration", 503);
    const settings = isolatedSettings(prepared.tools, deniedServers);
    const history = resumeSession || sourceSession;
    if (history && (history.backend !== BACKEND || history.scopeId !== scopeId || !AGY_SESSION_ID.test(history.sessionId))) {
      throw agyHistoryUnavailable();
    }
    let conversationId = resumeSession?.sessionId;
    let forkedFrom = null;
    const forkForRetry = async (source) => this.withLock(source.sessionId, signal, () => this.fork(source, prepared.workspace,
      JSON.stringify(settings), model, reasoningEffort || this.models.get(model)?.reasoning.default, signal));
    if (sourceSession) {
      conversationId = await forkForRetry(sourceSession);
      forkedFrom = sourceSession;
    }
    const capabilityInstructions = [
      "Use read_file to read local files, including outside the workspace. Use absolute paths when provided.",
      "Use the native shell tool for commands such as ls, find, tree, and grep.",
      "If a referenced file is inaccessible, answer from the available article text or explain what material is needed.",
    ].join(" ");
    const prompt = promptText(input, `${instructions}${prepared.instructions}\n\n${capabilityInstructions}`);
    let retried = false;
    while (true) {
      const run = () => this.turn({ model, reasoningEffort, conversationId, prepared, prompt, settings, signal,
          onDelta, onSession, scopeId });
      try {
        return conversationId ? await this.withLock(conversationId, signal, run) : await run();
      } catch (error) {
        if (error?.code !== "native_retryable" || signal?.aborted) throw error;
        if (retried) throw nativeFailure("Antigravity returned partial output after its clean retry.", "conversation_incomplete");
        retried = true;
        const source = sourceSession || resumeSession;
        conversationId = source ? await forkForRetry(source) : undefined;
        forkedFrom = source || null;
        warn("[antigravity] partial answer discarded; retrying from a clean native turn", {
          source: Boolean(source),
        });
      }
    }
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.acpConnections.values()].map(async (starting) => {
      const current = await starting;
      await current.acp.close();
      await current.disposed;
    }));
  }
}
