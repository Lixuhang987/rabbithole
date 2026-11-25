import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { bridgeDirectory } from "./token.js";
import { BridgeError } from "./errors.js";

export async function readBridgeConfig(env) {
  try {
    const config = JSON.parse(await fs.readFile(path.join(bridgeDirectory(env), "bridge-config.json"), "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)
      || (config.claude !== undefined && (!config.claude || typeof config.claude.allow_local_read !== "boolean"))
      || (config.haiku_rag !== undefined && (!config.haiku_rag || typeof config.haiku_rag.enabled !== "boolean"))) {
      throw new Error("Invalid bridge configuration.");
    }
    return config;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

export function bridgeConfigEnv(config, env) {
  return config.haiku_rag === undefined ? env : {
    ...env, RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: String(config.haiku_rag.enabled),
  };
}

export function publicBridgeConfig(config, env) {
  return { haiku_rag: { enabled: haikuRagEnabled(bridgeConfigEnv(config, env)) } };
}

export function haikuRagEnabled(env) {
  if (env.RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED === "false") return false;
  return env.RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED === "true"
    || Boolean(env.RABBITHOLE_BRIDGE_HAIKU_RAG_URL);
}

export async function saveBridgeConfig(env, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some((key) => key !== "haiku_rag")
    || !input.haiku_rag || typeof input.haiku_rag.enabled !== "boolean"
    || Object.keys(input.haiku_rag).some((key) => key !== "enabled")) {
    throw new BridgeError("Expected a haiku.rag enabled switch.", "input_invalid", 400);
  }
  const config = await readBridgeConfig(env);
  const directory = bridgeDirectory(env);
  const target = path.join(directory, "bridge-config.json");
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ ...config, haiku_rag: { ...config.haiku_rag, enabled: input.haiku_rag.enabled } }, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
