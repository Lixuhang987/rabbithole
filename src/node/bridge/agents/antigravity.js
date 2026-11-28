import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pty from "@homebridge/node-pty-prebuilt-multiarch";
import { parse } from "jsonc-parser";

import { BridgeError, abortError } from "../errors.js";
import { readyAgent, startingAgent, unavailableAgent } from "../state.js";
import { bridgeDirectory } from "../token.js";
import { errorCode } from "../../shared/errno.js";
import { tokenUsage } from "./agent.js";
import { resolveExecutable, runCaptured, terminateChild } from "./isolation.js";
import { discoverEgoBrowser, egoBrowserInstructions } from "./ego-browser.js";
import { HAIKU_TOOLS, haikuRagMcpConfig } from "./haiku-rag.js";
import { DOCUMENT_IMAGE_TOOL, DOCUMENT_IMAGE_SERVER, documentImageCommand } from "./document-image-tool.js";
import { createAntigravityCacheProxy } from "./antigravity-cache-proxy.js";

const BACKEND = "antigravity";
const INSTALL = "curl -fsSL https://antigravity.google/cli/install.sh | bash";
const LOGIN = "agy";
const UPDATE = "agy update";
const MODEL_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const ORCHESTRATOR_PLANNERS = new Map([
  ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
  ["gemini-pro-orchestrator", "gemini-4-carbon"],
  ["gemini-pro-orchestrator-argon", "gemini-4-argon"],
]);
const SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const FORK_TIMEOUT_MS = 60_000;
const DENIED_PERMISSIONS = ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "unsandboxed(*)"];

function egoBrowserCommand(ego) {
  return [process.execPath, fileURLToPath(new URL("./ego-browser-mcp.js", import.meta.url)), ego.executable, ego.skillPath];
}

function isolatedSettings(mcpTools, deniedMcpServers) {
  return { toolPermission: "request-review", allowNonWorkspaceAccess: true, altScreenMode: "never",
    permissions: { allow: ["read_file(*)", ...mcpTools.map(({ server, name }) => `mcp(${server}/${name})`)],
      deny: [...DENIED_PERMISSIONS, ...deniedMcpServers.map((server) => `mcp(${server}/*)`)] } };
}

function historyUnavailable() {
  return new BridgeError("Antigravity native history is unavailable for this article.", "conversation_unavailable", 409);
}

function nativeFailure(message, code = "turn_failed", statusCode = 502) {
  return new BridgeError(message, code, statusCode);
}

// agy can lose a database initialization race before it submits the first turn.
class NewConversationStartConflict extends BridgeError {
  constructor(message) { super(message, "turn_failed", 502); }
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

async function conversationIds(directory) {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    return new Set(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".db"))
      .map((entry) => entry.name.slice(0, -3)).filter((id) => SESSION_ID.test(id)));
  } catch (error) {
    if (error.code === "ENOENT") return new Set();
    throw error;
  }
}

async function stableConversation(directory, id) {
  let previous = "";
  let stable = 0;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const stat = await fs.stat(path.join(directory, `${id}.db`));
      const current = `${stat.size}:${stat.mtimeMs}`;
      stable = current === previous && stat.size > 0 ? stable + 1 : 0;
      if (stable >= 2) return true;
      previous = current;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

function stripTerminal(text) {
  return String(text || "").replace(/[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g, "");
}

class AntigravityFork {
  constructor({ executable, env, cwd, sourceId, conversationDirectory, settings, model, reasoningEffort, signal }) {
    this.executable = executable;
    this.env = env;
    this.cwd = cwd;
    this.sourceId = sourceId;
    this.conversationDirectory = conversationDirectory;
    this.settings = settings;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    this.signal = signal;
    this.output = "";
  }

  async run() {
    const before = await conversationIds(this.conversationDirectory);
    const args = ["--model", this.model];
    if (this.reasoningEffort && this.reasoningEffort !== "default") args.push("--effort", this.reasoningEffort);
    args.push("--conversation", this.sourceId, "--settings", this.settings);
    const terminal = pty.spawn(this.executable, args, {
      name: "xterm-256color", cols: 120, rows: 40, cwd: this.cwd,
      env: { ...this.env, TERM: "xterm-256color", NO_COLOR: "1" },
    });
    const exited = new Promise((resolve) => terminal.onExit(resolve));
    let sent = false;
    let settled = false;
    let launchTimer;
    let queries = "";
    let promptReady = false;
    let workspaceTrusted = false;
    const abort = () => { terminal.kill(); };
    const onData = (chunk) => {
      this.output = (this.output + chunk).slice(-32 * 1024);
      queries = (queries + chunk).slice(-1024);
      for (const [query, reply] of [["\x1b]11;?\x07", "\x1b]11;rgb:0000/0000/0000\x07"],
        ["\x1b[?2026$p", "\x1b[?2026;2$y"], ["\x1b[?2027$p", "\x1b[?2027;2$y"], ["\x1b[?u", "\x1b[?0u"]]) {
        if (queries.includes(query)) { queries = queries.replaceAll(query, ""); terminal.write(reply); }
      }
      if (!workspaceTrusted && stripTerminal(this.output).includes("Do you trust the contents of this project?")) {
        workspaceTrusted = true;
        terminal.write("\r");
      }
      if (!sent && stripTerminal(this.output).includes("? for shortcuts")) {
        promptReady = true;
        sent = true;
        terminal.write("\x1b"); // Dismiss the native announcement overlay.
        launchTimer = setTimeout(() => {
          terminal.write("\x15/fork");
          launchTimer = setTimeout(() => terminal.write("\r"), 300);
        }, 300);
      }
    };
    terminal.onData(onData);
    this.signal?.addEventListener("abort", abort, { once: true });
    const deadline = Date.now() + FORK_TIMEOUT_MS;
    try {
      while (!settled && Date.now() < deadline) {
        if (this.signal?.aborted) throw abortError(this.signal);
        const after = await conversationIds(this.conversationDirectory);
        const child = [...after].find((id) => !before.has(id) && id !== this.sourceId);
        if (child && await stableConversation(this.conversationDirectory, child)) {
          settled = true;
          terminal.kill();
          await exited;
          return child;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (this.signal?.aborted) throw abortError(this.signal);
      const output = stripTerminal(this.output);
      if (/conversation .*not found|not found.*conversation/i.test(output)) throw historyUnavailable();
      throw nativeFailure("Antigravity did not create a forked conversation.", "conversation_invalid");
    } finally {
      clearTimeout(launchTimer);
      this.signal?.removeEventListener("abort", abort);
      terminal.kill();
      await exited.catch(() => {});
    }
  }
}

export class AntigravityBackend {
  constructor({ env = process.env }) {
    this.nativeGeminiHome = path.resolve(env.GEMINI_HOME || path.join(env.HOME || os.homedir(), ".gemini"));
    this.geminiHome = this.nativeGeminiHome;
    this.env = /** @type {NodeJS.ProcessEnv} */ ({ ...env, GEMINI_HOME: this.geminiHome });
    this.executable = resolveExecutable("agy", env.RABBITHOLE_BRIDGE_ANTIGRAVITY_BIN, env);
    this.cwd = path.join(bridgeDirectory(env), "antigravity/workspace");
    this.conversationDirectory = path.join(this.geminiHome, "antigravity-cli", "conversations");
    this.processes = new Set();
    this.proxies = new Set();
    this.closed = false;
    this.scopeMarkers = new Map();
    this.forkQueue = Promise.resolve();
    this.models = new Map();
    this.prepared = null;
    this.preparePromise = null;
  }

  initialState() { return startingAgent(BACKEND, "Starting Antigravity CLI"); }

  async status() {
    await this.ensureGeminiHome();
    await fs.mkdir(this.cwd, { recursive: true, mode: 0o700 });
    const result = await runCaptured(this.executable, ["models"], { cwd: this.cwd, env: this.env, timeoutMs: 30_000 });
    if (isSignedOut(result.stdout) || isSignedOut(result.stderr)) return { signedIn: false, stdout: result.stdout };
    if (result.code !== 0) {
      throw nativeFailure(`Antigravity model discovery failed (exit code ${result.code ?? "unknown"}). Check the Bridge network/proxy and CLI configuration, then retry.`, "turn_failed", 503);
    }
    return { signedIn: true, stdout: result.stdout };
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
    const mcpServers = { [DOCUMENT_IMAGE_SERVER]: { command: process.execPath,
      args: documentImageCommand(this.env).slice(1), enabledTools: [DOCUMENT_IMAGE_TOOL], timeoutSeconds: 30 } };
    const tools = [{ server: DOCUMENT_IMAGE_SERVER, name: DOCUMENT_IMAGE_TOOL }];
    if (haiku) {
      mcpServers.rabbithole_haiku_rag = { serverUrl: haiku.url, enabledTools: [...HAIKU_TOOLS], timeoutSeconds: 200 };
      tools.push(...HAIKU_TOOLS.map((name) => ({ server: "rabbithole_haiku_rag", name })));
    }
    if (ego) {
      const [command, ...args] = egoBrowserCommand(ego);
      mcpServers[ego.serverName] = { command, args, enabledTools: ["ego_browser"], timeoutSeconds: 65 };
      tools.push({ server: ego.serverName, name: "ego_browser" });
    }
    const configDirectory = path.join(workspace, ".agents");
    await fs.mkdir(configDirectory, { recursive: true, mode: 0o700 });
    const configPath = path.join(configDirectory, "mcp_config.json");
    const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify({ mcpServers }, null, 2), { mode: 0o600 });
    await fs.rename(temporaryPath, configPath);
    const deniedMcpServers = await this.deniedMcpServers();
    const collision = tools.find(({ server }) => deniedMcpServers.includes(server));
    if (collision) throw nativeFailure(`Antigravity MCP server name conflicts with a user-configured server: ${collision.server}.`, "agent_configuration", 503);
    return { workspace: await fs.realpath(workspace), sourceDirectory, tools, ego,
      deniedMcpServers, instructions: egoBrowserInstructions(ego) };
  }

  async fork(sourceSession, cwd, settings, model, reasoningEffort, signal) {
    const previous = this.forkQueue;
    let release = (_value) => {};
    this.forkQueue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      await fs.mkdir(this.conversationDirectory, { recursive: true, mode: 0o700 });
      return await new AntigravityFork({ executable: this.executable, env: this.env, cwd, sourceId: sourceSession.sessionId,
        conversationDirectory: this.conversationDirectory, settings, model, reasoningEffort, signal }).run();
    } finally { release(); }
  }

  async headless(options) {
    if (options.signal?.aborted) throw abortError(options.signal);
    const proxy = await createAntigravityCacheProxy({ env: this.env });
    this.proxies.add(proxy);
    try {
      return await this.runHeadless({ ...options, env: proxy.env });
    } finally {
      this.proxies.delete(proxy);
      await proxy.close();
    }
  }

  async runHeadless({ model, reasoningEffort, conversationId, prepared, prompt, settings, signal, onDelta, onSession, scopeId, env }) {
    const catalog = this.models.get(model);
    const selectedEffort = reasoningEffort || catalog?.reasoning.default;
    const planner = ORCHESTRATOR_PLANNERS.get(model);
    const hasVariant = selectedEffort && selectedEffort !== "default" && catalog?.reasoning.options.includes(selectedEffort);
    let sessionSettings = settings;
    if (planner && hasVariant) {
      // agy replaces the whole orchestrator setting, so carry forward the saved executor.
      const saved = await fs.readFile(path.join(this.geminiHome, "antigravity-cli", "settings.json"), "utf8")
        .then((text) => parse(text), (error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
      const executor = saved?.orchestrator?.executor;
      sessionSettings = { ...settings, orchestrator: {
        planner: `${planner}-${selectedEffort}`,
        ...(typeof executor === "string" && executor ? { executor } : {}),
      } };
    }
    const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
      "--settings", JSON.stringify(sessionSettings)];
    const selectedModel = !planner && hasVariant ? `${effortModel(model).base}-${selectedEffort}` : model;
    args.push("--model", selectedModel);
    if (!planner && selectedEffort && selectedEffort !== "default") args.push("--effort", selectedEffort);
    args.push("--add-dir", prepared.sourceDirectory);
    if (conversationId) args.push("--conversation", conversationId);
    if (signal?.aborted) throw abortError(signal);
    if (this.closed) throw nativeFailure("Antigravity backend is closed.", "turn_failed", 503);
    const child = spawn(this.executable, args, { cwd: prepared.workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    this.processes.add(child);
    child.stdin.on("error", () => {});
    const closed = new Promise((resolve) => child.once("close", resolve));
    let buffer = "";
    let text = "";
    let sessionId = conversationId;
    let stepSeen = false;
    const usageByStep = new Map();
    let deniedTool = "";
    let resultSeen = false;
    let settled = false;
    let stderr = "";
    const complete = (fn) => { if (settled) return; settled = true; fn(); };
    const abort = () => { terminateChild(child); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = await new Promise((resolve, reject) => {
      const fail = (error) => complete(() => reject(error));
      const handle = (event) => {
        if (settled || !event || typeof event !== "object") return;
        const id = event.conversation_id || event.init?.conversation_id || event.step_update?.conversation_id || event.result?.conversation_id;
        if (id && !sessionId) {
          if (!SESSION_ID.test(id)) return fail(nativeFailure("Antigravity returned an invalid conversation ID.", "conversation_invalid"));
          sessionId = id;
          onSession({ backend: BACKEND, sessionId, scopeId });
        }
        if (event.event === "step_update") {
          stepSeen = true;
          const step = event.step_update;
          if (step?.step_type === "agent_response" && step.usage) usageByStep.set(step.step_index ?? 0, step.usage);
          if (step?.step_type === "agent_response" && typeof step.text_delta === "string") {
            text += step.text_delta;
            onDelta(step.text_delta);
          }
          if (step?.step_type === "tool" && step.state === "ERROR"
            && typeof step.tool_info?.error === "string" && /permission check failed/i.test(step.tool_info.error)) {
            deniedTool = step.tool_name || step.tool_info.name || "unknown";
          }
        }
        if (event.event !== "result") return;
        resultSeen = true;
        const payload = event.result || {};
        if (payload.status === "ERROR" && !sessionId && !stepSeen && !payload.response
          && (payload.num_turns === undefined || payload.num_turns === 0)
          && typeof payload.error === "string"
          && /^failed to start conversation: backend returned an empty conversation id$/i.test(payload.error.trim())) {
          // Wait for the failed CLI to exit before launching another one against the same store.
          return complete(() => resolve(new NewConversationStartConflict(payload.error)));
        }
        if (payload.status !== "SUCCESS") {
          return fail(isSignedOut(payload.error) ? nativeFailure(`Antigravity is signed out. Run \`${LOGIN}\` and sign in.`, "agent_signed_out", 503)
            : nativeFailure(payload.error || "Antigravity did not complete its answer."));
        }
        const response = typeof payload.response === "string" ? payload.response : "";
        if (response && !response.startsWith(text)) return fail(nativeFailure("Antigravity replaced streamed answer text.", "conversation_incomplete"));
        if (response.length > text.length) { const tail = response.slice(text.length); text += tail; onDelta(tail); }
        if (!text.trim()) {
          const message = deniedTool === "read_file"
            ? "Antigravity stopped because file access was denied. Check that the Bridge account can read the file, or paste the relevant text."
            : deniedTool
              ? "Antigravity stopped after a tool was denied. Try asking it to answer from the article or to use read_file for local files."
              : "Antigravity completed without an answer.";
          return fail(nativeFailure(message, "conversation_incomplete"));
        }
        if (!sessionId || !SESSION_ID.test(sessionId)) return fail(nativeFailure("Antigravity did not return a conversation ID.", "conversation_invalid"));
        if (conversationId && sessionId !== conversationId) return fail(nativeFailure("Antigravity resumed a different conversation.", "conversation_invalid"));
        const usage = usageByStep.size ? tokenUsage([...usageByStep.values()].reduce((sum, value) => {
          const cached = Number(value.cache_read_tokens) || 0;
          sum.inputTokens += (Number(value.input_tokens) || 0) + cached;
          sum.cachedInputTokens += cached;
          sum.outputTokens += Number(value.output_tokens) || 0;
          return sum;
        }, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 })) : undefined;
        complete(() => resolve({ session: { backend: BACKEND, sessionId, scopeId }, usage }));
        child.stdin.end();
      };
      const consume = (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
          if (!line) continue;
          try { handle(JSON.parse(line)); } catch { fail(nativeFailure("Antigravity returned invalid stream data.", "conversation_incomplete")); }
        }
      };
      child.stdout.setEncoding("utf8"); child.stdout.on("data", consume);
      child.stderr.setEncoding("utf8"); child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8192); });
      child.once("error", (error) => fail(errorCode(error) === "ENOENT" ? nativeFailure("Antigravity CLI is not installed.", "agent_missing", 503) : error));
      child.once("close", (code) => {
        if (settled) return;
        if (signal?.aborted) return fail(abortError(signal));
        if (resultSeen) return fail(nativeFailure("Antigravity closed before the response completed.", "conversation_incomplete"));
        fail(isSignedOut(stderr) ? nativeFailure(`Antigravity is signed out. Run \`${LOGIN}\` and sign in.`, "agent_signed_out", 503)
          : nativeFailure(`Antigravity exited before completing the response${code === null ? "" : ` (code ${code})`}.`, "conversation_incomplete"));
      });
      child.stdin.end(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");
      });
      let closeTimer;
      const exited = await Promise.race([closed, new Promise((resolve) => {
        closeTimer = setTimeout(() => resolve(null), 5000);
      })]);
      clearTimeout(closeTimer);
      if (exited === null) {
        terminateChild(child);
        await closed;
        throw nativeFailure("Antigravity did not save and close its conversation.", "conversation_incomplete");
      }
      if (result instanceof NewConversationStartConflict) throw result;
      return result;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (child.exitCode === null && child.signalCode === null) terminateChild(child);
      this.processes.delete(child);
    }
  }

  /** @param {{model: string, input: any[], cwd?: string, instructions: string, reasoningEffort?: string,
   * sourceSession?: any, resumeSession?: any, signal?: AbortSignal, onDelta?: (delta: string) => void,
   * onSession?: (session: any) => void}} options */
  async generate({ model, input, cwd = this.cwd, instructions, reasoningEffort, sourceSession, resumeSession, signal,
    onDelta = () => {}, onSession = () => {} }) {
    if (this.closed) throw nativeFailure("Antigravity backend is closed.", "turn_failed", 503);
    const tools = await this.prepareTools(cwd);
    const scopeId = await this.historyScope(tools.sourceDirectory);
    const settings = isolatedSettings(tools.tools, tools.deniedMcpServers);
    const history = resumeSession || sourceSession;
    if (history && (history.backend !== BACKEND || history.scopeId !== scopeId || !SESSION_ID.test(history.sessionId))) {
      throw historyUnavailable();
    }
    let sessionId = resumeSession?.sessionId;
    if (sourceSession) {
      sessionId = await this.fork(sourceSession, tools.workspace, JSON.stringify(settings), model,
        reasoningEffort || this.models.get(model)?.reasoning.default, signal);
      if (!SESSION_ID.test(sessionId) || sessionId === sourceSession.sessionId) throw nativeFailure("Antigravity did not create an independent fork.", "conversation_invalid");
      onSession({ backend: BACKEND, sessionId, scopeId });
    } else if (resumeSession) {
      onSession({ backend: BACKEND, sessionId, scopeId });
    }
    const capabilityInstructions = [
      "Read local files with read_file. Use absolute paths when provided. Do not use shell commands.",
      "If a referenced file is inaccessible, answer from the available article text or explain what material is needed.",
    ].join(" ");
    const prompt = promptText(input, `${instructions}${tools.instructions}\n\n${capabilityInstructions}`);
    const run = () => this.headless({ model, reasoningEffort, conversationId: sessionId, prepared: tools, settings,
      prompt, signal, onDelta, onSession, scopeId });
    const result = await run().catch((error) => {
      if (!(error instanceof NewConversationStartConflict)) throw error;
      return run();
    });
    if (sourceSession && result.session.sessionId === sourceSession.sessionId) throw nativeFailure("Antigravity fork reused the source conversation.", "conversation_invalid");
    return { text: undefined, session: result.session, ...(result.usage ? { usage: result.usage } : {}) };
  }

  async close() {
    this.closed = true;
    for (const child of this.processes) terminateChild(child);
    this.processes.clear();
    await Promise.all([...this.proxies].map((proxy) => proxy.close()));
  }
}
