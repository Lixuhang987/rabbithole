import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAtlasApiHandler } from "./api-handler.js";
import {
  type AtlasDualModelPorts,
  type BridgeBackendName,
  createAtlasModelPorts,
} from "./bridge-model-port.js";
import { compileLearningAtlas } from "./compiler.js";
import { AtlasStore, resolveRabbitholeDir } from "./store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const ATLAS_UI_DIST = path.join(REPO_ROOT, ".atlas-dist");

function parseArg(args: string[], prefix: string): string | undefined {
  const hit = args.find((a) => a.startsWith(`${prefix}=`));
  return hit ? hit.slice(prefix.length + 1) : undefined;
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
  const fastBackend = (parseArg(args, "--fast-backend") as BridgeBackendName | undefined) ?? backend;
  const fastModel = parseArg(args, "--fast-model") ?? model;
  const fastReasoning = parseArg(args, "--fast-reasoning");
  const strongBackend = (parseArg(args, "--strong-backend") as BridgeBackendName | undefined) ?? backend;
  const strongModel = parseArg(args, "--strong-model") ?? model;
  const strongReasoning = parseArg(args, "--strong-reasoning");
  const concurrency = Number(parseArg(args, "--concurrency") ?? "3");

  let ports: AtlasDualModelPorts | null = null;
  if (!localOnly && !relink) {
    const savedConfig = await store.loadModelConfig();
    process.stderr.write("[atlas] Probing Channel A Bridge backends (fast + strong)...\n");
    ports = await createAtlasModelPorts({
      config: savedConfig,
      fastOverride: {
        ...(fastBackend ? { backend: fastBackend } : {}),
        ...(fastModel ? { model: fastModel } : {}),
        ...(fastReasoning ? { reasoning: fastReasoning } : {}),
      },
      strongOverride: {
        ...(strongBackend ? { backend: strongBackend } : {}),
        ...(strongModel ? { model: strongModel } : {}),
        ...(strongReasoning ? { reasoning: strongReasoning } : {}),
      },
    });
    process.stderr.write(
      `[atlas] Fast port: ${ports.fast.backend} (${ports.fast.model}${ports.fast.reasoning ? `/${ports.fast.reasoning}` : ""}) | Strong port: ${ports.strong.backend} (${ports.strong.model}${ports.strong.reasoning ? `/${ports.strong.reasoning}` : ""})\n`,
    );
  }

  try {
    const result = await compileLearningAtlas({
      store,
      modelPort: ports?.fast ?? null,
      strongModelPort: ports?.strong ?? null,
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
    await ports?.close();
  }
}

async function runServeCli(args: string[]): Promise<void> {
  const port = Number(parseArg(args, "--port") ?? "41420");
  const rabbitholeUrl = parseArg(args, "--rabbithole-url") ?? "http://localhost:3000";
  const defaultBackend = parseArg(args, "--backend") as BridgeBackendName | undefined;
  const defaultModel = parseArg(args, "--model");
  const store = new AtlasStore(resolveRabbitholeDir());
  const apiHandler = createAtlasApiHandler({
    store,
    rabbitholeUrl,
    ...(defaultBackend ? { defaultBackend } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (await apiHandler.handleRequest(req, res, url)) return;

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
      const payload = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
      res.writeHead(500, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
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
