import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type BridgeBackendName = "claude" | "codex" | "antigravity" | "opencode" | "copilot";

export interface AtlasModelPort {
  readonly backend: string;
  readonly model: string;
  completeJson(params: { system: string; user: string; signal?: AbortSignal }): Promise<string>;
  completeText?(params: {
    system: string;
    user: string;
    signal?: AbortSignal;
    onDelta?: (delta: string) => void;
  }): Promise<string>;
  close(): Promise<void>;
}

/** Future-ready optional EmbeddingPort seam (Phase 4 plug-in). */
export interface AtlasEmbeddingPort {
  readonly provider: string;
  readonly model: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

interface NativeBackendLike {
  probe?: () => Promise<{
    status?: string;
    models?: Array<{
      id: string;
      reasoning?: { default?: string; options?: string[] };
    }>;
  }>;
  listModels: () => Promise<
    Array<{
      id: string;
      reasoning?: { default?: string; options?: string[] };
    }>
  >;
  generate: (params: {
    model: string;
    modelImages?: boolean;
    input: Array<{ type: "text"; text: string }>;
    instructions: string;
    reasoningEffort?: string;
    signal?: AbortSignal;
    onDelta: (delta: string) => void;
    onSearch: (event: unknown) => void;
    onSession?: (session: unknown) => void;
  }) => Promise<{ text?: string }>;
  close?: () => Promise<void>;
}

const DEFAULT_PREFERENCE: BridgeBackendName[] = ["antigravity", "codex", "opencode", "copilot", "claude"];

function sanitizeAtlasEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    // Disable optional external MCP tools (haiku.rag / ego-browser) for pure text-to-JSON compilation
    // so Atlas never fails or stalls waiting on unrelated local MCP servers.
    RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: "false",
    RABBITHOLE_BRIDGE_EGO_BROWSER_BIN: path.join(os.tmpdir(), "rabbithole-atlas-no-ego"),
  };
}

async function importAgentModule<T>(relativePath: string): Promise<T> {
  return (await import(relativePath)) as T;
}

async function instantiateBackend(
  name: BridgeBackendName,
  env: NodeJS.ProcessEnv,
): Promise<{ instance: NativeBackendLike; cleanup?: () => Promise<void> }> {
  if (name === "claude") {
    const mod = await importAgentModule<{
      ClaudeBackend: new (opts: { env: NodeJS.ProcessEnv; allowLocalRead: boolean }) => NativeBackendLike;
    }>("../../node/bridge/agents/claude.js");
    return { instance: new mod.ClaudeBackend({ env, allowLocalRead: false }) };
  }
  if (name === "codex") {
    const mod = await importAgentModule<{
      CodexBackend: {
        create: (opts: {
          env: NodeJS.ProcessEnv;
          cwd: string;
          bridgeVersion: string;
        }) => Promise<NativeBackendLike>;
      };
    }>("../../node/bridge/agents/codex.js");
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-atlas-codex-"));
    const instance = await mod.CodexBackend.create({ env, cwd, bridgeVersion: "atlas-1" });
    return {
      instance,
      cleanup: async () => {
        await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
      },
    };
  }
  if (name === "antigravity") {
    const mod = await importAgentModule<{
      AntigravityBackend: new (opts: { env: NodeJS.ProcessEnv }) => NativeBackendLike;
    }>("../../node/bridge/agents/antigravity.js");
    return { instance: new mod.AntigravityBackend({ env }) };
  }
  if (name === "opencode") {
    const mod = await importAgentModule<{
      OpenCodeBackend: new (opts: { env: NodeJS.ProcessEnv }) => NativeBackendLike;
    }>("../../node/bridge/agents/opencode.js");
    return { instance: new mod.OpenCodeBackend({ env }) };
  }
  const mod = await importAgentModule<{
    CopilotBackend: new (opts: { env: NodeJS.ProcessEnv }) => NativeBackendLike;
  }>("../../node/bridge/agents/copilot.js");
  return { instance: new mod.CopilotBackend({ env }) };
}

function pickModelAndEffort(
  backendName: BridgeBackendName,
  catalog: Array<{ id: string; reasoning?: { default?: string; options?: string[] } }>,
  requestedModel?: string,
): { model: string; effort: string } {
  const matched = requestedModel
    ? (catalog.find((m) => m.id === requestedModel) ??
      catalog.find((m) => m.id.toLowerCase().includes(requestedModel.toLowerCase())))
    : backendName === "antigravity"
      ? (catalog.find((m) => m.id.toLowerCase().includes("hydrogen")) ??
        catalog.find((m) => m.id.includes("argon") || m.id.includes("carbon")) ??
        catalog[0])
      : backendName === "claude"
        ? (catalog.find((m) => m.id === "default") ?? catalog[0])
        : catalog[0];

  if (!matched) {
    throw new Error(
      requestedModel
        ? `Model "${requestedModel}" not found in backend "${backendName}". Available: ${catalog.map((c) => c.id).join(", ")}`
        : `Backend "${backendName}" returned an empty model catalog.`,
    );
  }

  const options = matched.reasoning?.options ?? ["default"];
  const effort = options.includes("low") ? "low" : (matched.reasoning?.default ?? options[0] ?? "default");

  return { model: matched.id, effort };
}

/**
 * Channel A (Zero Extra Config): reuses the user's already signed-in Rabbithole
 * Bridge backend without touching any legacy Bridge files or requiring extra API keys.
 */
export async function createChannelABridgeModelPort(
  options: { backend?: BridgeBackendName; model?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<AtlasModelPort> {
  const env = sanitizeAtlasEnv(options.env ?? process.env);
  const candidates: BridgeBackendName[] = options.backend ? [options.backend] : DEFAULT_PREFERENCE;

  const errors: string[] = [];
  for (const name of candidates) {
    let cleanup: (() => Promise<void>) | undefined;
    let instance: NativeBackendLike | undefined;
    try {
      const created = await instantiateBackend(name, env);
      instance = created.instance;
      cleanup = created.cleanup;
      const catalog = await instance.listModels();
      if (!catalog.length) throw new Error("empty model catalog");

      const { model, effort } = pickModelAndEffort(name, catalog, options.model);

      return {
        backend: name,
        model,
        async completeJson({ system, user, signal }) {
          let collected = "";
          const result = await instance!.generate({
            model,
            modelImages: false,
            input: [{ type: "text", text: user }],
            instructions: system,
            reasoningEffort: effort,
            ...(signal ? { signal } : {}),
            onDelta(delta) {
              if (delta) collected += delta;
            },
            onSearch() {},
            onSession() {},
          });
          return collected.trim() || String(result.text ?? "").trim();
        },
        async completeText({ system, user, signal, onDelta }) {
          let collected = "";
          const result = await instance!.generate({
            model,
            modelImages: false,
            input: [{ type: "text", text: user }],
            instructions: system,
            reasoningEffort: effort,
            ...(signal ? { signal } : {}),
            onDelta(delta) {
              if (delta) {
                collected += delta;
                onDelta?.(delta);
              }
            },
            onSearch() {},
            onSession() {},
          });
          return collected.trim() || String(result.text ?? "").trim();
        },
        async close() {
          await instance?.close?.().catch(() => {});
          await cleanup?.();
        },
      };
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      await instance?.close?.().catch(() => {});
      await cleanup?.();
    }
  }

  throw new Error(`No ready Rabbithole Bridge backend found for Atlas Channel A.\n${errors.join("\n")}`);
}
