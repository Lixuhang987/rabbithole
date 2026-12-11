import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { queryAtlas } from "../core/query.js";
import {
  AtlasRulesSchema,
  canonicalBridgeKey,
  FeedbackInputSchema,
  normalizeConceptKey,
} from "../core/schema.js";
import {
  type AtlasModelPort,
  type BridgeBackendName,
  createChannelABridgeModelPort,
} from "./bridge-model-port.js";
import { type CompileProgress, compileLearningAtlas } from "./compiler.js";
import { evolveContinent, runGlobalAsk, steerContinents } from "./global-ask-service.js";
import { processReaderFeedback } from "./reflection.js";
import { AtlasStore, resolveRabbitholeDir } from "./store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const ATLAS_UI_DIST = path.join(REPO_ROOT, ".atlas-dist");

function parseArg(args: string[], prefix: string): string | undefined {
  const hit = args.find((a) => a.startsWith(`${prefix}=`));
  return hit ? hit.slice(prefix.length + 1) : undefined;
}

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

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
};

async function runCompileCli(args: string[]): Promise<void> {
  const store = new AtlasStore(resolveRabbitholeDir());
  const localOnly = args.includes("--local-only");
  const relink = args.includes("--relink");
  const force = args.includes("--force");
  const skipPass1 = args.includes("--reprocess");
  const backend = parseArg(args, "--backend") as BridgeBackendName | undefined;
  const model = parseArg(args, "--model");
  const concurrency = Number(parseArg(args, "--concurrency") ?? "3");

  let modelPort: AtlasModelPort | null = null;
  if (!localOnly && !relink) {
    process.stderr.write("[atlas] Probing Channel A Bridge backend...\n");
    modelPort = await createChannelABridgeModelPort({
      ...(backend ? { backend } : {}),
      ...(model ? { model } : {}),
    });
    process.stderr.write(`[atlas] Using Channel A backend: ${modelPort.backend} (${modelPort.model})\n`);
  }

  try {
    const result = await compileLearningAtlas({
      store,
      modelPort,
      mode: relink ? "relink" : localOnly ? "local-only" : "incremental",
      force,
      skipPass1,
      concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? concurrency : 3,
      onProgress(p) {
        process.stderr.write(`[atlas:${p.phase}] ${p.message}\n`);
      },
    });

    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          atlas_dir: store.atlasDir,
          duration_ms: result.durationMs,
          compiled_threads: result.compiledThreads,
          cached_threads: result.cachedThreads,
          pruned_holes: result.prunedHoles,
          updated_overviews: result.updatedOverviews,
          used_pass2_llm: result.usedPass2Llm,
          stats: result.index.stats,
          continents: result.index.continents.map((c) => ({
            id: c.id,
            title: c.title,
            origin: c.origin,
            pinned: c.pinned,
            modules: c.module_ids.length,
            concepts: c.concept_ids.length,
            overview_chars: c.document_markdown.length,
            frontiers: c.frontier_ids.length,
          })),
          sample_lateral_links: result.index.lateral_links.slice(0, 10).map((b) => ({
            kind: b.kind,
            label: b.label,
            llm: b.verified_by_llm,
          })),
          sample_frontiers: result.index.frontiers
            .filter((f) => f.status === "frontier")
            .slice(0, 10)
            .map((f) => ({
              label: f.label,
              kind: f.kind,
              curated: f.curated_by_llm,
              branches: f.branch_count,
            })),
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    await modelPort?.close();
  }
}

async function runServeCli(args: string[]): Promise<void> {
  const port = Number(parseArg(args, "--port") ?? "41420");
  const rabbitholeUrl = parseArg(args, "--rabbithole-url") ?? "http://localhost:3000";
  const defaultBackend = parseArg(args, "--backend") as BridgeBackendName | undefined;
  const defaultModel = parseArg(args, "--model");
  const store = new AtlasStore(resolveRabbitholeDir());

  let compileState: { running: boolean; progress: CompileProgress | null; error: string | null } = {
    running: false,
    progress: null,
    error: null,
  };
  let activeAbort: AbortController | null = null;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

      if (req.method === "GET" && url.pathname === "/api/atlas/index") {
        const [index, manifest, rules, overrides, feedback] = await Promise.all([
          store.loadIndex(),
          store.loadManifest(),
          store.loadRules(),
          store.loadOverrides(),
          store.loadFeedbackRecords(30),
        ]);
        sendJson(res, 200, {
          index,
          manifest,
          rules,
          overrides,
          feedback,
          compileState,
          rabbitholeUrl,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/atlas/status") {
        sendJson(res, 200, compileState);
        return;
      }

      // Future-ready read-only lookup seam for Canvas lightweight hints
      if (req.method === "GET" && url.pathname === "/api/atlas/lookup") {
        const q = normalizeConceptKey(url.searchParams.get("q") ?? "");
        const index = await store.loadIndex();
        if (!index || !q) {
          sendJson(res, 200, { matches: [] });
          return;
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
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/query") {
        const body = (await readJsonBody(req)) as { query?: string; anchor_hole_id?: string };
        const [index, digests] = await Promise.all([store.loadIndex(), store.loadAllDigests()]);
        if (!index || !body.query?.trim()) {
          sendJson(res, 400, { error: "index and query are required" });
          return;
        }
        const recall = queryAtlas(index, digests, {
          query: body.query.trim(),
          ...(body.anchor_hole_id ? { anchorHoleId: body.anchor_hole_id } : {}),
        });
        sendJson(res, 200, recall);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/steer") {
        const body = (await readJsonBody(req)) as {
          instruction?: string;
          backend?: BridgeBackendName;
          model?: string;
        };
        if (!body.instruction?.trim()) {
          sendJson(res, 400, { error: "instruction is required" });
          return;
        }
        const portHandle = await createChannelABridgeModelPort({
          ...(body.backend || defaultBackend ? { backend: body.backend ?? defaultBackend! } : {}),
          ...(body.model || defaultModel ? { model: body.model ?? defaultModel! } : {}),
        }).catch(() => null);
        try {
          const result = await steerContinents({
            store,
            modelPort: portHandle,
            instruction: body.instruction.trim(),
          });
          sendJson(res, 200, result);
        } finally {
          await portHandle?.close();
        }
        return;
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
          return;
        }
        const portHandle = await createChannelABridgeModelPort({
          ...(body.backend || defaultBackend ? { backend: body.backend ?? defaultBackend! } : {}),
          ...(body.model || defaultModel ? { model: body.model ?? defaultModel! } : {}),
        }).catch(() => null);
        try {
          const result = await runGlobalAsk({
            store,
            syncPort: portHandle,
            overviewPort: portHandle,
            question: body.question.trim(),
            ...(body.anchor_hole_id ? { anchorHoleId: body.anchor_hole_id } : {}),
          });
          sendJson(res, 200, result);
        } finally {
          await portHandle?.close();
        }
        return;
      }

      const evolveMatch = /^\/api\/atlas\/continents\/([^/]+)\/evolve$/.exec(url.pathname);
      if (req.method === "POST" && evolveMatch?.[1]) {
        const portHandle = await createChannelABridgeModelPort({
          ...(defaultBackend ? { backend: defaultBackend } : {}),
          ...(defaultModel ? { model: defaultModel } : {}),
        }).catch(() => null);
        try {
          const result = await evolveContinent({
            store,
            syncPort: portHandle,
            overviewPort: portHandle,
            continentId: decodeURIComponent(evolveMatch[1]),
          });
          sendJson(res, 200, result);
        } finally {
          await portHandle?.close();
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/refresh") {
        if (compileState.running) {
          sendJson(res, 409, { error: "Atlas compilation is already running." });
          return;
        }
        const body = (await readJsonBody(req)) as {
          mode?: "incremental" | "relink" | "local-only";
          force?: boolean;
          backend?: BridgeBackendName;
          model?: string;
        };
        const mode = body.mode ?? "incremental";
        activeAbort = new AbortController();
        compileState = {
          running: true,
          progress: { phase: "loading", completed: 0, total: 1, message: "准备编译..." },
          error: null,
        };
        sendJson(res, 202, { accepted: true, mode });

        void (async () => {
          let portHandle: AtlasModelPort | null = null;
          try {
            if (mode === "incremental") {
              portHandle = await createChannelABridgeModelPort({
                ...(body.backend || defaultBackend ? { backend: body.backend ?? defaultBackend! } : {}),
                ...(body.model || defaultModel ? { model: body.model ?? defaultModel! } : {}),
              });
            }
            await compileLearningAtlas({
              store,
              modelPort: portHandle,
              mode,
              force: body.force === true,
              signal: activeAbort!.signal,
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
            await portHandle?.close();
            activeAbort = null;
          }
        })();
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/cancel") {
        activeAbort?.abort();
        sendJson(res, 200, { cancelled: true });
        return;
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
          return;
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
        return;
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
          return;
        }

        await store.saveOverrides(overrides);
        const relinked = await compileLearningAtlas({ store, mode: "relink" });
        sendJson(res, 200, { index: relinked.index, overrides });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/feedback") {
        const body = await readJsonBody(req);
        const parsed = FeedbackInputSchema.parse(body);
        let portHandle: AtlasModelPort | null = null;
        try {
          portHandle = await createChannelABridgeModelPort({
            ...(defaultBackend ? { backend: defaultBackend } : {}),
            ...(defaultModel ? { model: defaultModel } : {}),
          });
        } catch {
          portHandle = null;
        }
        try {
          const result = await processReaderFeedback({ store, input: parsed, modelPort: portHandle });
          sendJson(res, 200, result);
        } finally {
          await portHandle?.close();
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/atlas/rules") {
        const body = await readJsonBody(req);
        const validated = AtlasRulesSchema.parse(body);
        await store.saveRules(validated);
        sendJson(res, 200, { rules: validated });
        return;
      }

      // Serve static built Atlas UI bundle
      const cleanPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const candidate = path.resolve(ATLAS_UI_DIST, `.${cleanPath}`);
      if (!candidate.startsWith(ATLAS_UI_DIST)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      try {
        const data = await fs.readFile(candidate);
        const ext = path.extname(candidate);
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
        res.end(data);
      } catch {
        const fallback = await fs.readFile(path.join(ATLAS_UI_DIST, "index.html"));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(fallback);
      }
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  process.stdout.write(`Rabbithole Learning Atlas running at http://127.0.0.1:${port}\n`);
  process.stdout.write(`Jump links point to Rabbithole app at ${rabbitholeUrl}\n`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "compile") {
  await runCompileCli(rest);
} else if (command === "serve") {
  await runServeCli(rest);
} else {
  process.stderr.write(
    "Usage:\n  tsx src/atlas/node/cli.ts compile [--backend=claude|codex|antigravity] [--model=...] [--local-only] [--relink] [--force]\n  tsx src/atlas/node/cli.ts serve [--port=41420] [--rabbithole-url=http://localhost:3000]\n",
  );
  process.exit(2);
}
