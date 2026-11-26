import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "jsonc-parser";
import { BridgeError } from "../errors.js";
import { discoverEgoBrowser } from "./ego-browser.js";
import { HAIKU_TOOLS, haikuRagMcpConfig } from "./haiku-rag.js";
import { DOCUMENT_IMAGE_SERVER, documentImageCommand } from "./document-image-tool.js";

const PROVIDER_FIELDS = ["provider", "enabled_providers", "disabled_providers", "model", "small_model"];
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
function merge(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (["__proto__", "prototype", "constructor"].includes(key)) continue;
    target[key] = object(value) ? merge(object(target[key]) ? target[key] : {}, value) : value;
  }
  return target;
}

/** Read only provider settings; never initialize the user's plugins or agents. */
async function providerConfig(env) {
  const home = env.HOME || os.homedir();
  const configRoot = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  const files = ["config.json", "opencode.json", "opencode.jsonc"].map((name) => path.join(configRoot, name));
  if (env.OPENCODE_CONFIG) files.push(path.resolve(env.OPENCODE_CONFIG));
  if (env.OPENCODE_CONFIG_DIR) files.push(...["opencode.json", "opencode.jsonc"].map((name) => path.join(env.OPENCODE_CONFIG_DIR, name)));
  /** @type {Record<string, any>} */
  const result = {};
  const read = (text, source, directory) => {
    const errors = [];
    const value = parse(text, errors, { allowTrailingComma: true });
    if (errors.length || !object(value)) throw new BridgeError(`Invalid OpenCode configuration: ${source}`, "input_invalid", 400);
    const selected = Object.fromEntries(PROVIDER_FIELDS.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
    // OpenCode expands file references after parsing its runtime config. Keep
    // their original base directory when moving provider settings into isolation.
    const relocate = (item) => {
      if (typeof item === "string") return item.replace(/\{file:([^}]+)\}/g, (_, file) =>
        `{file:${file.startsWith("~/") ? path.join(home, file.slice(2)) : path.resolve(directory, file)}}`);
      if (Array.isArray(item)) return item.map(relocate);
      if (object(item)) return Object.fromEntries(Object.entries(item).map(([key, value]) => [key, relocate(value)]));
      return item;
    };
    merge(result, relocate(selected));
  };
  for (const file of [...new Set(files)]) {
    try { read(await fs.readFile(file, "utf8"), file, path.dirname(file)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (env.OPENCODE_CONFIG_CONTENT) read(env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT", process.cwd());
  return result;
}

/** Native history identity follows the actual OpenCode data/database location. */
export async function openCodeHistoryScope(env) {
  const data = path.join(env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), ".local/share"), "opencode");
  const filename = env.OPENCODE_DB ? `${path.resolve(env.OPENCODE_DB)}.rabbithole-scope` : path.join(data, "rabbithole-scope-id");
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  await fs.writeFile(filename, randomUUID(), { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
  const scopeId = (await fs.readFile(filename, "utf8")).trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(scopeId)) throw new BridgeError("OpenCode history scope is invalid.", "conversation_unavailable", 409);
  return scopeId;
}

/** Bridge-owned tools are identical on creates and forks. */
export async function prepareOpenCode(env, directory) {
  const providers = await providerConfig(env);
  const ego = await discoverEgoBrowser(env);
  if (ego) ego.serverName = "rabbithole_ego_browser";
  const haiku = haikuRagMcpConfig(env);
  const permission = { "*": "deny", read: "allow", glob: "allow", grep: "allow", external_directory: "allow",
    websearch: "allow", webfetch: "allow" };
  const mcp = { [DOCUMENT_IMAGE_SERVER]: { type: "local", enabled: true, command: documentImageCommand(env) } };
  if (ego) {
    mcp[ego.serverName] = { type: "local", enabled: true,
      command: [process.execPath, fileURLToPath(new URL("./ego-browser-mcp.js", import.meta.url)), ego.executable, ego.skillPath] };
    permission[`${ego.serverName}_ego_browser`] = "allow";
  }
  if (haiku) {
    mcp.rabbithole_haiku_rag = { type: "remote", url: haiku.url, enabled: true, oauth: false };
    for (const name of HAIKU_TOOLS) permission[`rabbithole_haiku_rag_${name}`] = "allow";
  }
  const config = { ...providers, $schema: "https://opencode.ai/config.json", autoupdate: false, share: "disabled", snapshot: false,
    plugin: [], instructions: [], lsp: false, formatter: false, permission, mcp,
    default_agent: "rabbithole", agent: { rabbithole: { description: "Answer the reader's document questions.", mode: "primary",
      prompt: "You are Rabbithole's reading assistant. Follow the task's system instructions and return the requested article directly.", options: {}, permission } } };
  const configHome = path.join(directory, "config");
  const home = path.join(directory, "home");
  await Promise.all([fs.mkdir(path.join(configHome, "opencode"), { recursive: true, mode: 0o700 }), fs.mkdir(home, { mode: 0o700 })]);
  await fs.writeFile(path.join(configHome, "opencode/opencode.json"), JSON.stringify(config), { mode: 0o600 });
  return { config, permission, ego, env: { ...env,
    XDG_CONFIG_HOME: configHome, OPENCODE_CONFIG_DIR: path.join(configHome, "opencode"), OPENCODE_TEST_HOME: home,
    OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_CONTENT: undefined, OPENCODE_PERMISSION: undefined,
    OPENCODE_WORKSPACE_ID: undefined, OPENCODE_PURE: "true", OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_CLAUDE_CODE: "true", OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "true", OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "true", OPENCODE_ENABLE_EXA: "true",
  } };
}

/** Config files merge, including organization policies; refuse capability drift. */
export function assertOpenCodeConfig(actual, expected) {
  const same = isDeepStrictEqual;
  if (!actual || actual.instructions?.length || actual.plugin?.length
    || Object.keys(actual.agent || {}).some((name) => name !== "rabbithole")
    || !same(actual.permission, expected.permission) || !same(actual.mcp || {}, expected.mcp)
    || actual.default_agent !== "rabbithole"
    || !same(actual.agent?.rabbithole, expected.agent.rabbithole)) {
    throw new BridgeError("OpenCode policy overrides the bridge-owned instructions or tools. Check managed OpenCode configuration.", "agent_configuration", 503);
  }
}
