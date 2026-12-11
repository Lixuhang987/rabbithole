import type http from "node:http";
import { queryAtlas } from "../core/query.js";
import {
  AtlasModelConfigSchema,
  AtlasRulesSchema,
  canonicalBridgeKey,
  FeedbackInputSchema,
  normalizeConceptKey,
} from "../core/schema.js";
import {
  type AtlasDualModelPorts,
  type BridgeBackendCatalogEntry,
  type BridgeBackendName,
  createAtlasModelPorts,
  discoverBridgeModelCatalog,
} from "./bridge-model-port.js";
import { type CompileProgress, compileLearningAtlas } from "./compiler.js";
import { evolveContinent, runGlobalAsk, steerContinents } from "./global-ask-service.js";
import { processReaderFeedback } from "./reflection.js";
import type { AtlasStore } from "./store.js";

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

export interface AtlasApiHandlerOptions {
  store: AtlasStore;
  rabbitholeUrl: string;
  defaultBackend?: BridgeBackendName;
  defaultModel?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AtlasApiHandler {
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean>;
  close(): void;
}

export function createAtlasApiHandler(options: AtlasApiHandlerOptions): AtlasApiHandler {
  const { store, rabbitholeUrl, defaultBackend, defaultModel } = options;
  const env = options.env ?? process.env;

  let compileState: { running: boolean; progress: CompileProgress | null; error: string | null } = {
    running: false,
    progress: null,
    error: null,
  };
  let activeAbort: AbortController | null = null;
  let cachedCatalog: BridgeBackendCatalogEntry[] | null = null;

  async function getModelCatalog(forceRefresh = false): Promise<BridgeBackendCatalogEntry[]> {
    if (!cachedCatalog || forceRefresh) {
      cachedCatalog = await discoverBridgeModelCatalog(env);
    }
    return cachedCatalog;
  }

  async function openConfiguredPorts(overrides?: {
    backend?: BridgeBackendName;
    model?: string;
  }): Promise<AtlasDualModelPorts | null> {
    const savedConfig = await store.loadModelConfig();
    const overrideBackend = overrides?.backend ?? defaultBackend;
    const overrideModel = overrides?.model ?? defaultModel;
    const overrideRole = {
      ...(overrideBackend ? { backend: overrideBackend } : {}),
      ...(overrideModel ? { model: overrideModel } : {}),
    };
    return createAtlasModelPorts({
      config: savedConfig,
      ...(Object.keys(overrideRole).length > 0
        ? { fastOverride: overrideRole, strongOverride: overrideRole }
        : {}),
      env,
    }).catch(() => null);
  }

  async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (!url.pathname.startsWith("/api/atlas/")) return false;

    try {
      if (req.method === "GET" && url.pathname === "/api/atlas/index") {
        const [index, manifest, rules, overrides, feedback, modelConfig] = await Promise.all([
          store.loadIndex(),
          store.loadManifest(),
          store.loadRules(),
          store.loadOverrides(),
          store.loadFeedbackRecords(30),
          store.loadModelConfig(),
        ]);
        sendJson(res, 200, {
          index,
          manifest,
          rules,
          overrides,
          feedback,
          modelConfig,
          compileState,
          rabbitholeUrl,
        });
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/atlas/models") {
        const refresh = url.searchParams.get("refresh") === "1";
        const [backends, config] = await Promise.all([getModelCatalog(refresh), store.loadModelConfig()]);
        sendJson(res, 200, { backends, config });
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/atlas/config") {
        const config = await store.loadModelConfig();
        sendJson(res, 200, { config });
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/config") {
        const body = await readJsonBody(req);
        const validated = AtlasModelConfigSchema.parse(body);
        await store.saveModelConfig(validated);
        const saved = await store.loadModelConfig();
        sendJson(res, 200, { config: saved });
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/atlas/status") {
        sendJson(res, 200, compileState);
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/atlas/lookup") {
        const q = normalizeConceptKey(url.searchParams.get("q") ?? "");
        const index = await store.loadIndex();
        if (!index || !q) {
          sendJson(res, 200, { matches: [] });
          return true;
        }
        const matches = index.concepts
          .filter(
            (c) =>
              normalizeConceptKey(c.canonical).includes(q) ||
              c.aliases.some((a) => normalizeConceptKey(a).includes(q)),
          )
          .slice(0, 8)
          .map((c) => ({
            id: c.id,
            canonical: c.canonical,
            revisited: c.revisit.is_revisited,
            holes: [...new Set(c.inquiry_evidence.map((e) => e.hole_title))],
            evidence_count: c.inquiry_evidence.length,
          }));
        sendJson(res, 200, { matches });
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/query") {
        const body = (await readJsonBody(req)) as { query?: string; anchor_hole_id?: string };
        const [index, digests] = await Promise.all([store.loadIndex(), store.loadAllDigests()]);
        if (!index || !body.query?.trim()) {
          sendJson(res, 400, { error: "index and query are required" });
          return true;
        }
        const recall = queryAtlas(index, digests, {
          query: body.query.trim(),
          ...(body.anchor_hole_id ? { anchorHoleId: body.anchor_hole_id } : {}),
        });
        sendJson(res, 200, recall);
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/steer") {
        const body = (await readJsonBody(req)) as {
          instruction?: string;
          backend?: BridgeBackendName;
          model?: string;
        };
        if (!body.instruction?.trim()) {
          sendJson(res, 400, { error: "instruction is required" });
          return true;
        }
        const ports = await openConfiguredPorts({
          ...(body.backend ? { backend: body.backend } : {}),
          ...(body.model ? { model: body.model } : {}),
        });
        try {
          const result = await steerContinents({
            store,
            modelPort: ports?.strong ?? null,
            instruction: body.instruction.trim(),
          });
          sendJson(res, 200, result);
        } finally {
          await ports?.close();
        }
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/global-ask") {
        const body = (await readJsonBody(req)) as {
          question?: string;
          anchor_hole_id?: string;
          backend?: BridgeBackendName;
          model?: string;
        };
        if (!body.question?.trim()) {
          sendJson(res, 400, { error: "question is required" });
          return true;
        }
        const ports = await openConfiguredPorts({
          ...(body.backend ? { backend: body.backend } : {}),
          ...(body.model ? { model: body.model } : {}),
        });
        try {
          const result = await runGlobalAsk({
            store,
            syncPort: ports?.fast ?? null,
            strongSyncPort: ports?.strong ?? null,
            overviewPort: ports?.strong ?? null,
            question: body.question.trim(),
            ...(body.anchor_hole_id ? { anchorHoleId: body.anchor_hole_id } : {}),
          });
          sendJson(res, 200, result);
        } finally {
          await ports?.close();
        }
        return true;
      }

      const evolveMatch = /^\/api\/atlas\/continents\/([^/]+)\/evolve$/.exec(url.pathname);
      if (req.method === "POST" && evolveMatch?.[1]) {
        const ports = await openConfiguredPorts();
        try {
          const result = await evolveContinent({
            store,
            syncPort: ports?.fast ?? null,
            strongSyncPort: ports?.strong ?? null,
            overviewPort: ports?.strong ?? null,
            continentId: decodeURIComponent(evolveMatch[1]),
          });
          sendJson(res, 200, result);
        } finally {
          await ports?.close();
        }
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/refresh") {
        if (compileState.running) {
          sendJson(res, 409, { error: "Atlas compilation is already running." });
          return true;
        }
        const body = (await readJsonBody(req)) as {
          mode?: "incremental" | "relink" | "local-only";
          force?: boolean;
          backend?: BridgeBackendName;
          model?: string;
        };
        const mode = body.mode ?? "incremental";
        const controller = new AbortController();
        activeAbort = controller;
        compileState = {
          running: true,
          progress: { phase: "loading", completed: 0, total: 1, message: "准备编译..." },
          error: null,
        };
        sendJson(res, 202, { accepted: true, mode });

        void (async () => {
          let ports: AtlasDualModelPorts | null = null;
          try {
            if (mode === "incremental") {
              ports = await openConfiguredPorts({
                ...(body.backend ? { backend: body.backend } : {}),
                ...(body.model ? { model: body.model } : {}),
              });
            }
            await compileLearningAtlas({
              store,
              modelPort: ports?.fast ?? null,
              strongModelPort: ports?.strong ?? null,
              mode,
              force: body.force === true,
              signal: controller.signal,
              onProgress(progress) {
                compileState = { running: true, progress, error: null };
              },
            });
            compileState = {
              running: false,
              progress: { phase: "done", completed: 1, total: 1, message: "完成" },
              error: null,
            };
          } catch (error) {
            compileState = {
              running: false,
              progress: null,
              error: error instanceof Error ? error.message : String(error),
            };
          } finally {
            await ports?.close();
            if (activeAbort === controller) activeAbort = null;
          }
        })();
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/cancel") {
        activeAbort?.abort();
        sendJson(res, 200, { cancelled: true });
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/pin") {
        const body = (await readJsonBody(req)) as {
          territory_id?: string;
          x?: number;
          y?: number;
          unpin?: boolean;
        };
        if (!body.territory_id) {
          sendJson(res, 400, { error: "territory_id is required" });
          return true;
        }
        const overrides = await store.loadOverrides();
        if (body.unpin) {
          delete overrides.territory_pins[body.territory_id];
        } else if (Number.isFinite(body.x) && Number.isFinite(body.y)) {
          overrides.territory_pins[body.territory_id] = { x: Number(body.x), y: Number(body.y) };
        }
        await store.saveOverrides(overrides);
        const relinked = await compileLearningAtlas({ store, mode: "relink" });
        sendJson(res, 200, { index: relinked.index, overrides });
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/quick-action") {
        const body = (await readJsonBody(req)) as {
          action?: string;
          concept_key?: string;
          from?: string;
          into?: string;
          source_concept_id?: string;
          target_concept_id?: string;
          territory_id?: string;
          name?: string;
          reason?: string;
        };
        const overrides = await store.loadOverrides();
        const now = new Date().toISOString();

        if (body.action === "dismiss_frontier" && body.concept_key) {
          if (!overrides.dismissed_frontiers.some((d) => d.concept_key === body.concept_key)) {
            overrides.dismissed_frontiers.push({
              concept_key: body.concept_key,
              reason: body.reason ?? "用户标记为已熟悉",
              created_at: now,
            });
          }
        } else if (body.action === "restore_frontier" && body.concept_key) {
          overrides.dismissed_frontiers = overrides.dismissed_frontiers.filter(
            (d) => d.concept_key !== body.concept_key,
          );
        } else if (body.action === "block_bridge" && body.source_concept_id && body.target_concept_id) {
          const key = canonicalBridgeKey(body.source_concept_id, body.target_concept_id);
          if (!overrides.blocked_bridges.some((b) => b.bridge_key === key)) {
            overrides.blocked_bridges.push({
              bridge_key: key,
              reason: body.reason ?? "用户标记连线无价值",
              created_at: now,
            });
          }
        } else if (body.action === "merge_concepts" && body.from && body.into) {
          overrides.merges.push({
            from: body.from,
            into: body.into,
            reason: body.reason ?? "用户手动合并",
            created_at: now,
          });
        } else if (body.action === "rename_territory" && body.territory_id && body.name) {
          overrides.territory_renames[body.territory_id] = body.name.trim();
        } else {
          sendJson(res, 400, { error: "Unsupported quick action payload." });
          return true;
        }

        await store.saveOverrides(overrides);
        const relinked = await compileLearningAtlas({ store, mode: "relink" });
        sendJson(res, 200, { index: relinked.index, overrides });
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/feedback") {
        const body = await readJsonBody(req);
        const parsed = FeedbackInputSchema.parse(body);
        const ports = await openConfiguredPorts();
        try {
          const result = await processReaderFeedback({
            store,
            input: parsed,
            modelPort: ports?.fast ?? null,
          });
          sendJson(res, 200, result);
        } finally {
          await ports?.close();
        }
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/rules") {
        const body = await readJsonBody(req);
        const validated = AtlasRulesSchema.parse(body);
        await store.saveRules(validated);
        sendJson(res, 200, { rules: validated });
        return true;
      }

      sendJson(res, 404, { error: "Atlas API route not found." });
      return true;
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      return true;
    }
  }

  return {
    handleRequest,
    close() {
      activeAbort?.abort();
      activeAbort = null;
    },
  };
}
