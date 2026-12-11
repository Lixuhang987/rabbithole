import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type AtlasModelConfig,
  type AtlasModelRoleConfig,
  type BridgeBackendName,
  BridgeBackendNameSchema,
  defaultAtlasModelConfig,
} from "../core/schema.js";

export type { BridgeBackendName };
export type AtlasModelRole = "fast" | "strong";

export interface AtlasModelPort {
  readonly backend: string;
  readonly model: string;
  readonly reasoning?: string;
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

export interface BridgeModelCatalogItem {
  id: string;
  name: string;
  reasoning: {
    default: string;
    options: string[];
  };
}

export interface BridgeBackendCatalogEntry {
  id: BridgeBackendName;
  label: string;
  state: "ready" | "unavailable";
  detail?: string;
  models: BridgeModelCatalogItem[];
}

interface NativeModelLike {
  id: string;
  name?: string;
  reasoning?: { default?: string; options?: string[] };
}

interface NativeBackendLike {
  probe?: () => Promise<{
    status?: string;
    state?: string;
    detail?: string;
    models?: NativeModelLike[];
  }>;
  listModels: () => Promise<NativeModelLike[]>;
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

const BACKEND_LABELS: Record<BridgeBackendName, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  copilot: "GitHub Copilot CLI",
};

function sanitizeAtlasEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    // Disable optional external MCP tools (haiku.rag / ego-browser) for pure text-to-JSON compilation
    // so Atlas never fails or stalls waiting on unrelated local MCP servers.
    RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: "false",
    RABBITHOLE_BRIDGE_EGO_BROWSER_BIN: path.join(os.tmpdir(), "rabbithole-atlas-no-ego"),
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function importAgentModule<T>(fileName: string, env?: NodeJS.ProcessEnv): Promise<T> {
  const candidates = [
    env?.RABBITHOLE_BRIDGE_AGENTS_DIR ? path.join(env.RABBITHOLE_BRIDGE_AGENTS_DIR, fileName) : null,
    path.resolve(__dirname, "../../node/bridge/agents", fileName),
    path.resolve(__dirname, "../src/node/bridge/agents", fileName),
    path.resolve(process.cwd(), "src/node/bridge/agents", fileName),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return (await import(pathToFileURL(candidate).href)) as T;
    } catch {
      // Try next candidate
    }
  }
  throw new Error(`Unable to locate Bridge agent module "${fileName}".`);
}

async function instantiateBackend(
  name: BridgeBackendName,
  env: NodeJS.ProcessEnv,
): Promise<{ instance: NativeBackendLike; cleanup?: () => Promise<void> }> {
  if (name === "claude") {
    const mod = await importAgentModule<{
      ClaudeBackend: new (opts: { env: NodeJS.ProcessEnv; allowLocalRead: boolean }) => NativeBackendLike;
    }>("claude.js", env);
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
    }>("codex.js", env);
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
    }>("antigravity.js", env);
    return { instance: new mod.AntigravityBackend({ env }) };
  }
  if (name === "opencode") {
    const mod = await importAgentModule<{
      OpenCodeBackend: new (opts: { env: NodeJS.ProcessEnv }) => NativeBackendLike;
    }>("opencode.js", env);
    return { instance: new mod.OpenCodeBackend({ env }) };
  }
  const mod = await importAgentModule<{
    CopilotBackend: new (opts: { env: NodeJS.ProcessEnv }) => NativeBackendLike;
  }>("copilot.js", env);
  return { instance: new mod.CopilotBackend({ env }) };
}

function normalizeCatalogItem(m: NativeModelLike): BridgeModelCatalogItem {
  const options =
    Array.isArray(m.reasoning?.options) && m.reasoning.options.length > 0 ? m.reasoning.options : ["default"];
  const def =
    m.reasoning?.default && options.includes(m.reasoning.default) ? m.reasoning.default : options[0]!;
  return {
    id: m.id,
    name: m.name?.trim() || m.id,
    reasoning: {
      default: def,
      options,
    },
  };
}

function pickModelAndEffort(
  backendName: BridgeBackendName,
  catalog: NativeModelLike[],
  opts: {
    role?: AtlasModelRole;
    requestedModel?: string;
    requestedReasoning?: string;
  } = {},
): { model: string; effort: string } {
  const role = opts.role ?? "fast";
  const matched = opts.requestedModel
    ? (catalog.find((m) => m.id === opts.requestedModel) ??
      catalog.find((m) => m.id.toLowerCase().includes(opts.requestedModel!.toLowerCase())))
    : backendName === "antigravity"
      ? (catalog.find((m) => m.id === "gemini-4-neon") ??
        catalog.find((m) => m.id.toLowerCase().includes("neon")) ??
        catalog.find((m) => m.id === "gemini-4-hydrogen") ??
        catalog.find((m) => m.id.toLowerCase().includes("hydrogen")) ??
        catalog.find((m) => m.id.toLowerCase().includes("opus")) ??
        catalog.find((m) => m.id.toLowerCase().includes("sonnet")) ??
        catalog.find((m) => m.id.includes("argon") || m.id.includes("carbon")) ??
        catalog[0])
      : backendName === "claude"
        ? (catalog.find((m) => m.id === "default") ?? catalog[0])
        : catalog[0];

  if (!matched) {
    throw new Error(
      opts.requestedModel
        ? `Model "${opts.requestedModel}" not found in backend "${backendName}". Available: ${catalog.map((c) => c.id).join(", ")}`
        : `Backend "${backendName}" returned an empty model catalog.`,
    );
  }

  const options = matched.reasoning?.options ?? ["default"];
  let effort: string;
  if (opts.requestedReasoning && (options.includes(opts.requestedReasoning) || options.length === 1)) {
    effort = opts.requestedReasoning;
  } else if (role === "strong") {
    effort = options.includes("medium") ? "medium" : (matched.reasoning?.default ?? options[0] ?? "default");
  } else {
    effort = options.includes("low") ? "low" : (matched.reasoning?.default ?? options[0] ?? "default");
  }

  return { model: matched.id, effort };
}

function wrapBackendHandle(
  backendName: BridgeBackendName,
  instance: NativeBackendLike,
  model: string,
  effort: string,
  onClose: () => Promise<void>,
): AtlasModelPort {
  return {
    backend: backendName,
    model,
    reasoning: effort,
    async completeJson({ system, user, signal }) {
      let collected = "";
      const result = await instance.generate({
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
      const result = await instance.generate({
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
    close: onClose,
  };
}

/**
 * Channel A (Zero Extra Config): reuses the user's already signed-in Rabbithole
 * Bridge backend without touching any legacy Bridge files or requiring extra API keys.
 */
export async function createChannelABridgeModelPort(
  options: {
    role?: AtlasModelRole;
    backend?: BridgeBackendName;
    model?: string;
    reasoning?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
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

      const { model, effort } = pickModelAndEffort(name, catalog, {
        ...(options.role ? { role: options.role } : {}),
        ...(options.model ? { requestedModel: options.model } : {}),
        ...(options.reasoning ? { requestedReasoning: options.reasoning } : {}),
      });

      return wrapBackendHandle(name, instance, model, effort, async () => {
        await instance?.close?.().catch(() => {});
        await cleanup?.();
      });
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      await instance?.close?.().catch(() => {});
      await cleanup?.();
    }
  }

  throw new Error(`No ready Rabbithole Bridge backend found for Atlas Channel A.\n${errors.join("\n")}`);
}

function parseEnvBackend(raw: string | undefined): BridgeBackendName | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = BridgeBackendNameSchema.safeParse(raw.trim().toLowerCase());
  return parsed.success ? parsed.data : undefined;
}

function resolveRoleConfig(
  role: AtlasModelRole,
  config: AtlasModelConfig | undefined,
  override: AtlasModelRoleConfig | undefined,
  env: NodeJS.ProcessEnv,
): AtlasModelRoleConfig {
  const defaults = defaultAtlasModelConfig()[role];
  const saved = config?.[role];
  const prefix = role === "strong" ? "RABBITHOLE_ATLAS_STRONG" : "RABBITHOLE_ATLAS_FAST";
  const envBackend = parseEnvBackend(env[`${prefix}_BACKEND`]);
  const envModel = env[`${prefix}_MODEL`]?.trim() || undefined;
  const envReasoning = env[`${prefix}_REASONING`]?.trim() || undefined;

  const backend = override?.backend ?? envBackend ?? saved?.backend ?? defaults.backend;
  const model = override?.model ?? envModel ?? saved?.model ?? defaults.model;
  const reasoning = override?.reasoning ?? envReasoning ?? saved?.reasoning ?? defaults.reasoning;
  return {
    ...(backend ? { backend } : {}),
    ...(model ? { model } : {}),
    ...(reasoning ? { reasoning } : {}),
  };
}

export interface AtlasDualModelPorts {
  fast: AtlasModelPort;
  strong: AtlasModelPort;
  close(): Promise<void>;
}

/**
 * Opens paired `fast` (concept/thread distillation) and `strong` (Continent DAG & overview)
 * model ports, reusing a single backend instance when both roles target the same backend.
 */
export async function createAtlasModelPorts(
  options: {
    config?: AtlasModelConfig;
    fastOverride?: AtlasModelRoleConfig;
    strongOverride?: AtlasModelRoleConfig;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<AtlasDualModelPorts> {
  const env = sanitizeAtlasEnv(options.env ?? process.env);
  const fastCfg = resolveRoleConfig("fast", options.config, options.fastOverride, env);
  const strongCfg = resolveRoleConfig("strong", options.config, options.strongOverride, env);

  const openShared = async (
    backendName: BridgeBackendName,
  ): Promise<{
    instance: NativeBackendLike;
    catalog: NativeModelLike[];
    cleanup?: () => Promise<void>;
  }> => {
    const created = await instantiateBackend(backendName, env);
    try {
      const catalog = await created.instance.listModels();
      if (!catalog.length) throw new Error("empty model catalog");
      return {
        instance: created.instance,
        catalog,
        ...(created.cleanup ? { cleanup: created.cleanup } : {}),
      };
    } catch (err) {
      await created.instance.close?.().catch(() => {});
      await created.cleanup?.();
      throw err;
    }
  };

  // Fast path: both roles target the same backend (e.g. antigravity) → instantiate once!
  if (fastCfg.backend && fastCfg.backend === strongCfg.backend) {
    try {
      const shared = await openShared(fastCfg.backend);
      const fastPick = pickModelAndEffort(fastCfg.backend, shared.catalog, {
        role: "fast",
        ...(fastCfg.model ? { requestedModel: fastCfg.model } : {}),
        ...(fastCfg.reasoning ? { requestedReasoning: fastCfg.reasoning } : {}),
      });
      const strongPick = pickModelAndEffort(strongCfg.backend, shared.catalog, {
        role: "strong",
        ...(strongCfg.model ? { requestedModel: strongCfg.model } : {}),
        ...(strongCfg.reasoning ? { requestedReasoning: strongCfg.reasoning } : {}),
      });
      let closed = false;
      const closeOnce = async () => {
        if (closed) return;
        closed = true;
        await shared.instance.close?.().catch(() => {});
        await shared.cleanup?.();
      };
      const fast = wrapBackendHandle(
        fastCfg.backend,
        shared.instance,
        fastPick.model,
        fastPick.effort,
        async () => {},
      );
      const strong = wrapBackendHandle(
        strongCfg.backend,
        shared.instance,
        strongPick.model,
        strongPick.effort,
        async () => {},
      );
      return { fast, strong, close: closeOnce };
    } catch {
      // Fall through to independent resolution with fallback preference
    }
  }

  const openRoleWithFallback = async (
    role: AtlasModelRole,
    cfg: AtlasModelRoleConfig,
  ): Promise<AtlasModelPort> => {
    try {
      return await createChannelABridgeModelPort({
        role,
        ...(cfg.backend ? { backend: cfg.backend } : {}),
        ...(cfg.model ? { model: cfg.model } : {}),
        ...(cfg.reasoning ? { reasoning: cfg.reasoning } : {}),
        env,
      });
    } catch {
      return createChannelABridgeModelPort({ role, env });
    }
  };

  const fast = await openRoleWithFallback("fast", fastCfg);
  try {
    const strong = await openRoleWithFallback("strong", strongCfg);
    return {
      fast,
      strong,
      async close() {
        await Promise.all([fast.close().catch(() => {}), strong.close().catch(() => {})]);
      },
    };
  } catch (err) {
    await fast.close().catch(() => {});
    throw err;
  }
}

/**
 * Probes all local Rabbithole Bridge backends in parallel and returns their
 * normalized model catalogs for the Atlas Model Config Dialog.
 */
export async function discoverBridgeModelCatalog(
  env: NodeJS.ProcessEnv = process.env,
): Promise<BridgeBackendCatalogEntry[]> {
  const safeEnv = sanitizeAtlasEnv(env);
  const results = await Promise.all(
    DEFAULT_PREFERENCE.map(async (id): Promise<BridgeBackendCatalogEntry> => {
      let instance: NativeBackendLike | undefined;
      let cleanup: (() => Promise<void>) | undefined;
      try {
        const created = await instantiateBackend(id, safeEnv);
        instance = created.instance;
        cleanup = created.cleanup;
        if (typeof instance.probe === "function") {
          const probed = await instance.probe();
          const state = probed.state ?? probed.status;
          const models = Array.isArray(probed.models) ? probed.models.map(normalizeCatalogItem) : [];
          if (state === "ready" && models.length > 0) {
            return { id, label: BACKEND_LABELS[id], state: "ready", models };
          }
          return {
            id,
            label: BACKEND_LABELS[id],
            state: "unavailable",
            ...(probed.detail ? { detail: probed.detail } : {}),
            models,
          };
        }
        const rawModels = await instance.listModels();
        const models = rawModels.map(normalizeCatalogItem);
        return {
          id,
          label: BACKEND_LABELS[id],
          state: models.length > 0 ? "ready" : "unavailable",
          models,
        };
      } catch (err) {
        return {
          id,
          label: BACKEND_LABELS[id],
          state: "unavailable",
          detail: err instanceof Error ? err.message : String(err),
          models: [],
        };
      } finally {
        await instance?.close?.().catch(() => {});
        await cleanup?.();
      }
    }),
  );
  return results;
}
