import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BridgeError } from "./errors.js";
import { parseRequestBody } from "../shared/http.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const DEFAULT_RUNTIME_PATH = path.join(REPO_ROOT, ".atlas-dist", "atlas-bridge-runtime.mjs");

let cachedRuntimePromise = null;

async function defaultLoadRuntime() {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = import(pathToFileURL(DEFAULT_RUNTIME_PATH).href);
  }
  return cachedRuntimePromise;
}

/** @param {import("node:http").ServerResponse} res @param {string} event @param {unknown} data */
function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** @param {any} backend @param {{ model: string, reasoning?: string, cwd?: string }} opts */
function wrapLiveBackendPort(backend, { model, reasoning, cwd }) {
  return {
    backend: "bridge",
    model,
    /** @param {{ system: string, user: string, signal?: AbortSignal }} p */
    async completeJson({ system, user, signal }) {
      let collected = "";
      const res = await backend.generate({
        model,
        modelImages: false,
        input: [{ type: "text", text: user }],
        ...(cwd ? { cwd } : {}),
        instructions: system,
        ...(reasoning ? { reasoningEffort: reasoning } : {}),
        ...(signal ? { signal } : {}),
        /** @param {string} d */
        onDelta(d) {
          if (d) collected += d;
        },
        onSearch() {},
        onSession() {},
      });
      return collected.trim() || String(res?.text ?? "").trim();
    },
    /** @param {{ system: string, user: string, signal?: AbortSignal, onDelta?: (d: string) => void }} p */
    async completeText({ system, user, signal, onDelta }) {
      let collected = "";
      const res = await backend.generate({
        model,
        modelImages: false,
        input: [{ type: "text", text: user }],
        ...(cwd ? { cwd } : {}),
        instructions: system,
        ...(reasoning ? { reasoningEffort: reasoning } : {}),
        ...(signal ? { signal } : {}),
        /** @param {string} d */
        onDelta(d) {
          if (d) {
            collected += d;
            onDelta?.(d);
          }
        },
        onSearch() {},
        onSession() {},
      });
      return collected.trim() || String(res?.text ?? "").trim();
    },
    async close() {},
  };
}

/**
 * @param {{
 *   rabbitholeDir: string,
 *   store: { workspaceForHole: (holeId: string) => Promise<string | undefined> },
 *   backends: Record<string, any>,
 *   env?: NodeJS.ProcessEnv,
 *   sendJson: (res: import("node:http").ServerResponse, statusCode: number, body: unknown) => void,
 *   loadRuntime?: () => Promise<any>,
 * }} opts
 */
export function createAtlasBridgeHandler({
  rabbitholeDir,
  store,
  backends,
  env = process.env,
  sendJson,
  loadRuntime = defaultLoadRuntime,
}) {
  /** @param {any} runtime @param {any} atlasStore @param {{ backend?: string, model?: string }} [overrides] */
  async function openRolePorts(runtime, atlasStore, overrides = {}) {
    try {
      const config = await atlasStore.loadModelConfig();
      const overrideRole = {
        ...(overrides.backend ? { backend: overrides.backend } : {}),
        ...(overrides.model ? { model: overrides.model } : {}),
      };
      if (typeof runtime.createAtlasModelPorts === "function") {
        return await runtime.createAtlasModelPorts({
          config,
          ...(Object.keys(overrideRole).length > 0 ? { fastOverride: overrideRole, strongOverride: overrideRole } : {}),
          env,
        });
      }
      const single = await runtime.createChannelABridgeModelPort({
        ...(overrides.backend ? { backend: overrides.backend } : {}),
        ...(overrides.model ? { model: overrides.model } : {}),
        env,
      });
      return { fast: single, strong: single, close: () => single.close() };
    } catch {
      return null;
    }
  }

  /**
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @param {URL} url
   */
  return async function handleAtlasRequest(req, res, url) {
    const runtime = await loadRuntime();
    const atlasStore = new runtime.AtlasStore(rabbitholeDir);

    if (req.method === "GET" && url.pathname === "/bridge/atlas/continents") {
      const [index, continents, rules] = await Promise.all([
        atlasStore.loadIndex(),
        atlasStore.loadAllContinents(),
        atlasStore.loadRules(),
      ]);
      sendJson(res, 200, {
        index,
        continents: index?.continents ?? continents,
        rules,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/bridge/atlas/config") {
      const config = await atlasStore.loadModelConfig();
      sendJson(res, 200, { config });
      return;
    }

    if (req.method !== "POST") {
      throw new BridgeError("Atlas route not found.", "turn_failed", 404);
    }

    const body = /** @type {Record<string, any>} */ (await parseRequestBody(req, { maxBytes: 2 * 1024 * 1024 }));

    if (url.pathname === "/bridge/atlas/query") {
      const query = String(body?.query ?? "").trim();
      if (!query) throw new BridgeError("query is required.", "input_invalid", 400);
      const [index, digests] = await Promise.all([atlasStore.loadIndex(), atlasStore.loadAllDigests()]);
      if (!index) throw new BridgeError("Atlas index not compiled yet.", "turn_failed", 404);
      const recall = runtime.queryAtlas(index, digests, {
        query,
        ...(body?.anchorHoleId ? { anchorHoleId: String(body.anchorHoleId) } : {}),
      });
      sendJson(res, 200, recall);
      return;
    }

    if (url.pathname === "/bridge/atlas/config") {
      const validated = runtime.AtlasModelConfigSchema.parse(body);
      await atlasStore.saveModelConfig(validated);
      const saved = await atlasStore.loadModelConfig();
      sendJson(res, 200, { config: saved });
      return;
    }

    if (url.pathname === "/bridge/atlas/steer") {
      const instruction = String(body?.instruction ?? "").trim();
      if (!instruction) throw new BridgeError("instruction is required.", "input_invalid", 400);
      const ports = await openRolePorts(runtime, atlasStore, {
        ...(body?.backend ? { backend: body.backend } : {}),
        ...(body?.model ? { model: body.model } : {}),
      });
      try {
        const result = await runtime.steerContinents({
          store: atlasStore,
          modelPort: ports?.strong ?? null,
          instruction,
        });
        sendJson(res, 200, result);
      } finally {
        await ports?.close();
      }
      return;
    }

    const evolveMatch = /^\/bridge\/atlas\/continents\/([^/]+)\/evolve$/.exec(url.pathname);
    if (evolveMatch?.[1]) {
      const continentId = decodeURIComponent(evolveMatch[1]);
      const ports = await openRolePorts(runtime, atlasStore);
      const backend = body?.backend ? backends[body.backend] : null;
      const cwd = body?.holeId ? await store.workspaceForHole(String(body.holeId)) : undefined;
      const overviewPort =
        backend && body?.model
          ? wrapLiveBackendPort(backend, { model: String(body.model), reasoning: body?.reasoning, cwd })
          : (ports?.strong ?? null);
      try {
        const result = await runtime.evolveContinent({
          store: atlasStore,
          syncPort: ports?.fast ?? null,
          strongSyncPort: ports?.strong ?? null,
          overviewPort,
          continentId,
        });
        sendJson(res, 200, result);
      } finally {
        await ports?.close();
      }
      return;
    }

    if (url.pathname === "/bridge/atlas/global-ask") {
      const question = String(body?.question ?? "").trim();
      if (!question) throw new BridgeError("question is required.", "input_invalid", 400);

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      const ac = new AbortController();
      req.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });

      const ports = await openRolePorts(runtime, atlasStore);
      const backend = body?.backend ? backends[body.backend] : null;
      const cwd = body?.holeId ? await store.workspaceForHole(String(body.holeId)) : undefined;
      const overviewPort =
        backend && body?.model
          ? wrapLiveBackendPort(backend, { model: String(body.model), reasoning: body?.reasoning, cwd })
          : (ports?.strong ?? null);

      try {
        const result = await runtime.runGlobalAsk({
          store: atlasStore,
          syncPort: ports?.fast ?? null,
          strongSyncPort: ports?.strong ?? null,
          overviewPort,
          question,
          ...(body?.holeId ? { anchorHoleId: String(body.holeId) } : {}),
          signal: ac.signal,
          /** @param {any} progress */
          onProgress(progress) {
            if (progress.delta) {
              writeSse(res, "delta", { delta: progress.delta });
            } else {
              writeSse(res, "stage", { stage: progress.stage, message: progress.message });
            }
          },
        });
        writeSse(res, "completed", result);
      } catch (err) {
        if (!ac.signal.aborted) {
          writeSse(res, "error", { message: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        await ports?.close();
        if (!res.writableEnded) res.end();
      }
      return;
    }

    if (url.pathname === "/bridge/atlas/compile") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      const ac = new AbortController();
      req.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });

      const ports = body?.localOnly
        ? null
        : await openRolePorts(runtime, atlasStore, {
            ...(body?.backend ? { backend: body.backend } : {}),
            ...(body?.model ? { model: body.model } : {}),
          });
      try {
        const result = await runtime.compileLearningAtlas({
          store: atlasStore,
          modelPort: ports?.fast ?? null,
          strongModelPort: ports?.strong ?? null,
          mode: body?.localOnly ? "local-only" : "incremental",
          force: body?.force === true,
          signal: ac.signal,
          /** @param {any} progress */
          onProgress(progress) {
            writeSse(res, "stage", progress);
          },
        });
        writeSse(res, "completed", {
          stats: result.index.stats,
          updatedOverviews: result.updatedOverviews,
          compiledThreads: result.compiledThreads,
          cachedThreads: result.cachedThreads,
        });
      } catch (err) {
        if (!ac.signal.aborted) {
          writeSse(res, "error", { message: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        await ports?.close();
        if (!res.writableEnded) res.end();
      }
      return;
    }

    throw new BridgeError("Atlas route not found.", "turn_failed", 404);
  };
}
