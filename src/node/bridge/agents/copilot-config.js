import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BridgeError } from "../errors.js";
import { discoverEgoBrowser } from "./ego-browser.js";
import { HAIKU_TOOLS, haikuRagMcpConfig } from "./haiku-rag.js";
import { DOCUMENT_IMAGE_SERVER, DOCUMENT_IMAGE_TOOL, documentImageCommand } from "./document-image-tool.js";

export const COPILOT_WEB_TOOLS = ["web_search", "web_fetch"];

export function copilotHome(env) { return path.resolve(env.COPILOT_HOME || path.join(env.HOME || os.homedir(), ".copilot")); }

export async function copilotHistoryScope(env) {
  const filename = path.join(copilotHome(env), "rabbithole-history-scope");
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  await fs.writeFile(filename, randomUUID(), { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
  const scope = (await fs.readFile(filename, "utf8")).trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(scope)) throw new BridgeError("Copilot history scope is invalid.", "conversation_unavailable", 409);
  return scope;
}

function providerTokenLimit(value) {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new BridgeError("Invalid Copilot provider token limit.", "agent_configuration", 503);
  return limit;
}

function providerHeaders(value = "") {
  return Object.fromEntries(value.replace(/\\n/g, "\n").split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new BridgeError("Invalid Copilot provider headers.", "agent_configuration", 503);
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
  }));
}

export async function prepareCopilot(env) {
  const ego = await discoverEgoBrowser(env);
  const haiku = haikuRagMcpConfig(env);
  const mcpServers = {};
  if (ego) {
    ego.serverName = "rabbithole_ego_browser";
    mcpServers[ego.serverName] = { type: "local", command: process.execPath,
      args: [fileURLToPath(new URL("./ego-browser-mcp.js", import.meta.url)), ego.executable, ego.skillPath],
      tools: ["ego_browser"], deferTools: "never", timeout: 65000 };
  }
  if (haiku) mcpServers.rabbithole_haiku_rag = { type: "http", url: haiku.url, tools: [...HAIKU_TOOLS], deferTools: "never", timeout: 200000 };
  const availableTools = [...COPILOT_WEB_TOOLS, ...Object.entries(mcpServers).flatMap(([server, config]) => config.tools.map((name) => `${server}/${name}`))];
  // The headless SDK wire requires explicit provider configuration; it does not
  // apply the prompt-mode COPILOT_PROVIDER_* overlay to session.create itself.
  const provider = env.COPILOT_PROVIDER_BASE_URL ? {
    baseUrl: env.COPILOT_PROVIDER_BASE_URL, type: env.COPILOT_PROVIDER_TYPE || "openai",
    wireApi: env.COPILOT_PROVIDER_WIRE_API || "completions", transport: env.COPILOT_PROVIDER_TRANSPORT || "http",
    apiKey: env.COPILOT_PROVIDER_API_KEY, bearerToken: env.COPILOT_PROVIDER_BEARER_TOKEN,
    apiKeyCommand: env.COPILOT_PROVIDER_API_KEY_COMMAND,
    wireModel: env.COPILOT_PROVIDER_WIRE_MODEL, modelId: env.COPILOT_PROVIDER_MODEL_ID,
    headers: providerHeaders(env.COPILOT_PROVIDER_HEADERS),
    maxPromptTokens: providerTokenLimit(env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS),
    maxOutputTokens: providerTokenLimit(env.COPILOT_PROVIDER_MAX_OUTPUT_TOKENS),
    ...(env.COPILOT_PROVIDER_AZURE_API_VERSION ? { azure: { apiVersion: env.COPILOT_PROVIDER_AZURE_API_VERSION } } : {}),
  } : undefined;
  const providerModel = env.COPILOT_MODEL || env.COPILOT_PROVIDER_MODEL_ID;
  if (provider && !providerModel) throw new BridgeError("Set COPILOT_MODEL for the configured Copilot provider.", "agent_configuration", 503);
  return { ego, mcpServers, availableTools, provider, providerModel, env: { ...env, COPILOT_HOME: copilotHome(env),
    COPILOT_ALLOW_ALL: "false", COPILOT_ASSISTED_APPROVAL: "false", COPILOT_AUTO_UPDATE: "false",
    COPILOT_PLUGIN_DIR_ONLY: "true", COPILOT_SKILLS_DIRS: "", COPILOT_CUSTOM_INSTRUCTIONS_DIRS: "",
    COPILOT_DISABLE_LOGIN_SHELL_ENV: "true", NODE_DEBUG: "", DEBUG: "" } };
}

/** Apply on both create and cold resume; these are the SDK empty-mode gates. */
export function copilotSessionConfig(prepared, cwd, instructions, modelImages) {
  const mcpServers = { ...prepared.mcpServers };
  const availableTools = [...prepared.availableTools];
  if (modelImages) {
    const [command, ...args] = documentImageCommand(prepared.env);
    mcpServers[DOCUMENT_IMAGE_SERVER] = { type: "local", command, args, tools: [DOCUMENT_IMAGE_TOOL], deferTools: "never", timeout: 15_000 };
    availableTools.push(`${DOCUMENT_IMAGE_SERVER}/${DOCUMENT_IMAGE_TOOL}`);
  }
  return { workingDirectory: cwd, systemMessage: { mode: "replace", content: instructions },
    availableTools, mcpServers, streaming: true,
    includeSubAgentStreamingEvents: false, requestPermission: false, requestUserInput: false,
    enableConfigDiscovery: false, enableSkills: false, enableFileHooks: false,
    enableOnDemandInstructionDiscovery: false, enableHostGitOperations: false, enableSessionStore: false,
    skipEmbeddingRetrieval: true, embeddingCacheStorage: "in-memory", memory: { enabled: false },
    customAgents: [], customAgentsLocalOnly: true, skillDirectories: [], agentDirectories: [], hookDirectories: [],
    pluginDirectories: [], instructionDirectories: [], organizationCustomInstructions: "", isExperimentalMode: false,
    enableSessionTelemetry: false, mcpOAuthTokenStorage: "in-memory", envValueMode: "direct",
    ...(prepared.provider ? { provider: prepared.provider, modelCapabilities: { supports: { vision: prepared.env.COPILOT_PROVIDER_VISION === "true" } } } : {}) };
}

/** Verify the model-facing tool set, including MCP include filters, before send. */
export function assertCopilotTools(metadata, prepared) {
  if (!Array.isArray(metadata?.tools)) throw new BridgeError("Copilot CLI cannot verify tool isolation. Update Copilot CLI.", "agent_configuration", 503);
  for (const tool of metadata.tools) {
    const allowed = tool.mcpServerName
      ? prepared.mcpServers[tool.mcpServerName]?.tools.includes(tool.mcpToolName)
      : COPILOT_WEB_TOOLS.includes(tool.name);
    if (!allowed) throw new BridgeError("Copilot configuration overrides the bridge-owned tools.", "agent_configuration", 503);
  }
  for (const [server, config] of Object.entries(prepared.mcpServers)) {
    if (!config.tools.every((name) => metadata.tools.some((tool) => tool.mcpServerName === server && tool.mcpToolName === name))) {
      throw new BridgeError(`Copilot could not connect to required integration ${server}.`, "agent_configuration", 503);
    }
  }
}
