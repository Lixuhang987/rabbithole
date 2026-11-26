import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { abortError, BridgeError } from "../errors.js";
import { startingAgent } from "../state.js";
import { bridgeDirectory } from "../token.js";
import { probeAgent, tokenUsage } from "./agent.js";
import { articleCacheRoot, CACHE_ROOT_ID, PersistedCacheRoots } from "./cache-roots.js";
import { createClaudeCacheProxy } from "./claude-cache-proxy.js";
import { DOCUMENT_IMAGE_SERVER, DOCUMENT_IMAGE_TOOL, documentImageCommand } from "./document-image-tool.js";
import { discoverEgoBrowser, egoBrowserInstructions } from "./ego-browser.js";
import { HAIKU_TOOLS, haikuRagMcpConfig } from "./haiku-rag.js";
import { parseJsonOutput, resolveExecutable, runCaptured, terminateChild } from "./isolation.js";

const BACKEND = "claude";
const LOGIN = "claude auth login";
const INSTALL = "npm install -g @anthropic-ai/claude-code";
const WEB_TOOLS = ["WebSearch", "WebFetch"];
const LOCAL_READ_TOOLS = ["Read", "Glob", "Grep"];
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const STARTUP_MS = 30_000;
const PROVIDER_ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const MODEL_ENV = ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"];
const CLOUD_PROVIDER_ENV = ["CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS"];
const PROVIDER_OVERRIDES = [...PROVIDER_ENV, "CLAUDE_CODE_OAUTH_TOKEN", ...CLOUD_PROVIDER_ENV];
const CLI_ARGS = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
  "--safe-mode", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
  "--disable-slash-commands", "--no-chrome", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--permission-mode", "dontAsk"];

function unavailableHistory() {
  return new BridgeError("Claude Code native history is unavailable for this article.", "conversation_unavailable", 409);
}

function incomplete() {
  return new BridgeError("Claude Code did not complete its answer.", "conversation_incomplete", 502);
}

function signedOut() {
  return new BridgeError(`Claude Code could not authenticate. Check your provider credentials or run \`${LOGIN}\` and try again.`, "agent_signed_out", 503);
}

async function providerEnvironment(env, configDirectory) {
  if (PROVIDER_OVERRIDES.some((key) => env[key] !== undefined)) return env;
  let settings;
  try {
    settings = JSON.parse(await fs.readFile(path.join(configDirectory, "settings.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return env;
    throw new BridgeError("Could not read Claude Code user settings. Check settings.json in the Claude Code config directory.", "agent_configuration", 503);
  }
  const inherited = {};
  for (const key of [...PROVIDER_ENV, ...MODEL_ENV]) {
    const value = settings?.env?.[key];
    if (env[key] === undefined && typeof value === "string" && value) inherited[key] = value;
  }
  return { ...env, ...inherited };
}

function modelCatalog(models) {
  return (Array.isArray(models) ? models : []).filter((model) => typeof model?.value === "string" && model.value).map((model) => {
    const efforts = model.supportsEffort === false || !Array.isArray(model.supportedEffortLevels)
      ? [] : model.supportedEffortLevels.filter((effort) => EFFORTS.has(effort));
    return { id: model.value, name: model.displayName || model.value, images: model.supportsImageInput !== false,
      reasoning: { options: [...new Set(["default", ...efforts])], default: "default" } };
  });
}

async function integrations(env, modelImages) {
  const ego = await discoverEgoBrowser(env);
  const haiku = haikuRagMcpConfig(env);
  const servers = {};
  const allowed = [];
  const add = (name, config, tools) => {
    servers[name] = config;
    allowed.push(...tools.map((tool) => `mcp__${name}__${tool}`));
  };
  if (ego) {
    ego.serverName = "rabbithole_ego_browser";
    add(ego.serverName, { type: "stdio", command: process.execPath,
      args: [fileURLToPath(new URL("./ego-browser-mcp.js", import.meta.url)), ego.executable, ego.skillPath] }, ["ego_browser"]);
  }
  if (haiku) add("rabbithole_haiku_rag", { type: "http", url: haiku.url }, HAIKU_TOOLS);
  if (modelImages) {
    const [command, ...args] = documentImageCommand(env);
    add(DOCUMENT_IMAGE_SERVER, { type: "stdio", command, args }, [DOCUMENT_IMAGE_TOOL]);
  }
  return { servers, allowed, instructions: egoBrowserInstructions(ego) };
}

class ClaudeProcess {
  constructor(executable, args, { cwd, env, signal }) {
    this.signal = signal;
    this.child = spawn(executable, [...CLI_ARGS, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    this.stderr = "";
    this.timedOut = false;
    this.child.stderr.setEncoding("utf8").on("data", (chunk) => { this.stderr = (this.stderr + chunk).slice(-8192); });
    this.child.on("error", () => { this.failedToStart = true; });
    this.child.stdin.on("error", () => this.stop());
    this.closed = new Promise((resolve) => this.child.once("close", resolve));
    this.abort = () => this.stop();
    signal?.addEventListener("abort", this.abort, { once: true });
    if (signal?.aborted) this.abort();
  }

  stop() { terminateChild(this.child); }

  send(packet) { this.child.stdin.write(`${JSON.stringify(packet)}\n`); }

  async read() {
    for (;;) {
      const next = await this.lines.next();
      if (this.signal?.aborted) throw abortError(this.signal);
      if (next.done) return null;
      if (!next.value.trim()) continue;
      try { return JSON.parse(next.value); } catch { throw incomplete(); }
    }
  }

  async request(request) {
    const requestId = randomUUID();
    this.send({ type: "control_request", request_id: requestId, request });
    for (let packet; (packet = await this.read());) {
      if (packet.type === "result") {
        await this.finish();
        throw this.failure();
      }
      if (packet.type !== "control_response" || packet.response?.request_id !== requestId) continue;
      if (packet.response.subtype === "success") return packet.response.response ?? {};
      throw new BridgeError("Claude Code rejected the Bridge initialization request.", "agent_configuration", 503);
    }
    await this.closed;
    throw this.failure();
  }

  failure() {
    if (this.signal?.aborted) return abortError(this.signal);
    if (this.timedOut) return new BridgeError("Claude Code did not respond in time.", "turn_failed", 504);
    if (this.failedToStart) return new BridgeError("Could not start Claude Code. Check its installation.", "agent_missing", 503);
    if (/No conversation found with session ID/i.test(this.stderr)) return unavailableHistory();
    return incomplete();
  }

  async finish() {
    const deadline = setTimeout(() => this.stop(), 5000);
    this.child.stdin.end();
    try { return await this.closed; } finally { clearTimeout(deadline); }
  }

  async dispose() {
    this.signal?.removeEventListener("abort", this.abort);
    this.stop();
    await this.closed;
  }
}

function userContent(input) {
  return input.map((part) => {
    if (part.type !== "image") return { type: "text", text: part.text };
    const [, mediaType, data] = /^data:([^;]+);base64,(.+)$/.exec(part.url);
    return { type: "image", source: { type: "base64", media_type: mediaType, data } };
  });
}

async function readTurn(cli, sessionId, onDelta, onSearch, onStarted) {
  let text = "";
  let messageText = "";
  let authenticationFailed = false;
  const publish = (delta) => { text += delta; messageText += delta; onDelta(delta); };
  const searches = new Set();
  const finishSearch = (id) => { if (searches.delete(id)) onSearch({ id, status: "completed" }); };
  const toolBlock = (block) => {
    if (["tool_use", "server_tool_use"].includes(block?.type)
      && ["WebSearch", "WebFetch", "web_search", "web_fetch"].includes(block.name) && block.id && !searches.has(block.id)) {
      searches.add(block.id);
      onSearch({ id: block.id, status: "searching" });
    } else if (block?.tool_use_id) finishSearch(block.tool_use_id);
  };
  for (let packet; (packet = await cli.read());) {
    if (packet.type === "control_request") {
      cli.send({ type: "control_response", response: { subtype: "error", request_id: packet.request_id,
        error: "Interactive requests are disabled by Rabbithole." } });
      continue;
    }
    if (packet.type === "result") {
      const exitCode = await cli.finish();
      if (cli.signal?.aborted) throw abortError(cli.signal);
      if (exitCode !== 0 || packet.is_error || packet.subtype !== "success") {
        if (authenticationFailed || (packet.is_error && /^Not logged in\b/i.test(packet.result ?? ""))
          || /Not logged in/i.test(cli.stderr)) throw signedOut();
        throw cli.failure();
      }
      if (packet.session_id !== sessionId) throw new BridgeError("Claude Code returned a different session.", "conversation_invalid", 502);
      onStarted();
      if (packet.stop_reason === "max_tokens" || typeof packet.result !== "string" || !packet.result.trim()) throw incomplete();
      if (packet.result.startsWith(messageText) && packet.result.length > messageText.length) publish(packet.result.slice(messageText.length));
      for (const id of searches) finishSearch(id);
      const usage = packet.usage && tokenUsage({ input_tokens: (packet.usage.input_tokens || 0)
        + (packet.usage.cache_creation_input_tokens || 0) + (packet.usage.cache_read_input_tokens || 0),
        cachedInputTokens: packet.usage.cache_read_input_tokens, output_tokens: packet.usage.output_tokens });
      return { text, finishReason: "stop", usage };
    }
    if (packet.session_id !== sessionId || packet.parent_tool_use_id) continue;
    if (packet.type === "stream_event") {
      onStarted();
      const event = packet.event;
      if (event?.type === "message_start") messageText = "";
      if (event?.delta?.type === "text_delta" && typeof event.delta.text === "string") publish(event.delta.text);
      if (event?.type === "content_block_start") {
        const block = event.content_block;
        if (block?.type === "text" && typeof block.text === "string" && block.text) publish(block.text);
        else toolBlock(block);
      }
    } else if (packet.type === "assistant" && packet.error === "authentication_failed") {
      authenticationFailed = true;
    } else if (packet.type === "user" && Array.isArray(packet.message?.content)) {
      for (const block of packet.message.content) toolBlock(block);
    }
  }
  await cli.closed;
  throw cli.failure();
}

export class ClaudeBackend {
  constructor({ env = process.env, allowLocalRead = false } = {}) {
    this.executable = resolveExecutable("claude", env.RABBITHOLE_BRIDGE_CLAUDE_BIN, env);
    this.builtinTools = allowLocalRead ? [...WEB_TOOLS, ...LOCAL_READ_TOOLS] : WEB_TOOLS;
    this.cwd = path.resolve(bridgeDirectory(env), "claude-workspace");
    this.cacheRoots = new PersistedCacheRoots(env, BACKEND);
    this.configDirectory = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude"));
    /** @type {NodeJS.ProcessEnv} */
    this.env = { ...env, CLAUDE_CONFIG_DIR: this.configDirectory, DISABLE_AUTOUPDATER: "1", ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
    delete this.env.CLAUDECODE;
    delete this.env.CLAUDE_CODE_SIMPLE;
    this.processes = new Set();
  }

  initialState() { return startingAgent(BACKEND, "Starting Claude Code"); }

  async status() {
    await fs.mkdir(this.cwd, { recursive: true, mode: 0o700 });
    const env = await providerEnvironment(this.env, this.configDirectory);
    const { code, stdout } = await runCaptured(this.executable, ["auth", "status", "--json"], { cwd: this.cwd, env });
    const status = parseJsonOutput(stdout);
    if (typeof status?.loggedIn !== "boolean") throw new BridgeError("Could not read Claude Code login status.", "agent_configuration", 503);
    return { signedIn: code === 0 && status.loggedIn, plan: status.authMethod };
  }

  async run(args, signal, handler, { cacheIdentity = undefined, cwd = this.cwd } = {}) {
    if (signal?.aborted) throw abortError(signal);
    if (this.closed) throw new BridgeError("Claude Code backend is shutting down.", "turn_failed", 503);
    if (!this.executable) throw new BridgeError("Claude Code is not installed.", "agent_missing", 503);
    let env = await providerEnvironment(this.env, this.configDirectory);
    const nativeCloud = CLOUD_PROVIDER_ENV.some((key) => env[key] && !/^(0|false)$/i.test(env[key]));
    const proxy = cacheIdentity && !nativeCloud ? await createClaudeCacheProxy({
      upstream: env.ANTHROPIC_BASE_URL || "https://api.anthropic.com", ...cacheIdentity,
    }) : null;
    try {
      if (proxy) {
        const noProxy = [env.no_proxy || env.NO_PROXY, "127.0.0.1"].filter(Boolean).join(",");
        env = { ...env, ANTHROPIC_BASE_URL: proxy.baseUrl, NO_PROXY: noProxy, no_proxy: noProxy };
      }
      if (signal?.aborted) throw abortError(signal);
      if (this.closed) throw new BridgeError("Claude Code backend is shutting down.", "turn_failed", 503);
      const cli = new ClaudeProcess(this.executable, ["--tools", this.builtinTools.join(","), ...args], { cwd, env, signal });
      this.processes.add(cli);
      const timer = setTimeout(() => { cli.timedOut = true; cli.stop(); }, STARTUP_MS);
      try { return await handler(cli, () => clearTimeout(timer)); } finally {
        clearTimeout(timer);
        await cli.dispose();
        this.processes.delete(cli);
      }
    } finally {
      await proxy?.close();
    }
  }

  async discoverModels() {
    return this.run([], undefined, async (cli) => {
      const ready = await cli.request({ subtype: "initialize", hooks: {} });
      if (await cli.finish() !== 0) throw cli.failure();
      return modelCatalog(ready.models);
    });
  }

  async probe() {
    return probeAgent({ name: BACKEND, executable: this.executable, installFix: INSTALL, loginFix: LOGIN,
      errorFix: "claude update", status: () => this.status(), models: () => this.discoverModels() });
  }

  async listModels() {
    if (!(await this.status()).signedIn) throw signedOut();
    const models = await this.discoverModels();
    if (!models.length) throw new BridgeError("Claude Code returned an empty model catalog.", "agent_configuration", 503);
    return models;
  }

  async historyScope(cwd) {
    if (!this.scopeMarker) this.scopeMarker = (async () => {
      await fs.mkdir(this.configDirectory, { recursive: true, mode: 0o700 });
      const filename = path.join(this.configDirectory, "rabbithole-history-scope");
      await fs.writeFile(filename, randomUUID(), { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
      const marker = (await fs.readFile(filename, "utf8")).trim();
      if (!CACHE_ROOT_ID.test(marker)) throw unavailableHistory();
      return marker;
    })().catch((error) => { this.scopeMarker = null; throw error; });
    return createHash("sha256").update(await this.scopeMarker).update(await fs.realpath(cwd)).digest("hex");
  }

  async generate({ model, modelImages, input, cwd = this.cwd, articlePrefix = undefined, instructions, reasoningEffort, sourceSession, resumeSession = undefined, signal, onDelta, onSearch, onSession = (_session) => {} }) {
    const scopeId = await this.historyScope(cwd);
    const history = resumeSession || sourceSession;
    if (history && (history.backend !== BACKEND || history.scopeId !== scopeId || !CACHE_ROOT_ID.test(history.sessionId))) {
      throw unavailableHistory();
    }
    const sessionId = resumeSession?.sessionId || randomUUID();
    const reference = { backend: BACKEND, sessionId, scopeId };
    const root = history ? (await this.cacheRoots.get(scopeId, history.sessionId)) || history.sessionId
      : articlePrefix ? articleCacheRoot(scopeId, articlePrefix) : undefined;
    const cacheIdentity = root ? { sessionId, root, articlePrefix } : undefined;
    let prepared;
    try { prepared = await integrations(this.env, modelImages); } catch {
      throw new BridgeError("Check the Bridge's Ego and haiku.rag configuration for Claude Code.", "agent_configuration", 503);
    }
    const promptFile = path.join(this.cwd, `${sessionId}.prompt`);
    await fs.writeFile(promptFile, instructions + prepared.instructions, { flag: "wx", mode: 0o600 });
    const args = ["--include-partial-messages", "--model", model,
      ...(!resumeSession ? ["--session-id", sessionId] : []),
      "--system-prompt-file", promptFile, "--system-prompt-snapshot", "off", "--allowedTools", [...this.builtinTools, ...prepared.allowed].join(","),
      ...(reasoningEffort === "default" ? [] : ["--effort", reasoningEffort]),
      ...(history ? ["--resume", history.sessionId] : []),
      ...(sourceSession ? ["--fork-session"] : [])];
    try {
      return await this.run(args, signal, async (cli, started) => {
        await cli.request({ subtype: "initialize", hooks: {} });
        const names = Object.keys(prepared.servers);
        if (names.length) await cli.request({ subtype: "mcp_set_servers", servers: prepared.servers });
        const { mcpServers } = await cli.request({ subtype: "mcp_status" });
        if (!Array.isArray(mcpServers) || mcpServers.length !== names.length
          || names.some((name) => !mcpServers.some((server) => server.name === name && server.status === "connected" && Array.isArray(server.tools)))) {
          throw new BridgeError("Claude Code could not start the Bridge's required tools.", "agent_configuration", 503);
        }
        const deny = mcpServers.flatMap((server) => server.tools.map((tool) => `mcp__${server.name}__${tool.name}`))
          .filter((name) => !prepared.allowed.includes(name));
        if (deny.length) await cli.request({ subtype: "apply_flag_settings", settings: { permissions: { deny } } });
        if (root && !resumeSession && !signal?.aborted) await this.cacheRoots.set(scopeId, sessionId, root);
        started();
        cli.send({ type: "user", message: { role: "user", content: userContent(input) }, session_id: "", parent_tool_use_id: null });
        let announced = false;
        const result = await readTurn(cli, sessionId, onDelta, onSearch, () => {
          if (announced) return;
          announced = true;
          onSession(reference);
        });
        return { ...result, session: reference };
      }, { cacheIdentity, cwd });
    } finally {
      await fs.rm(promptFile, { force: true });
    }
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.processes].map((cli) => cli.dispose()));
  }
}
