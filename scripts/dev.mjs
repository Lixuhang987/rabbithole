import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDocumentImagePath } from "../src/core/document-image-path.js";
import { documentImageDirectory, readDocumentImage } from "../src/node/shared/document-images.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reloadScript = `const initial = document.currentScript.dataset.build;
const events = new EventSource('/__dev/events');
events.onmessage = ({data}) => { if (data !== initial) location.reload(); };
`;
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".pfb": "application/octet-stream",
  ".bcmap": "application/octet-stream",
  ".png": "image/png",
};

/**
 * Keep the bridge independent: this server owns only temporary frontend builds.
 * @param {{rootDir?: string, imageRoot?: string, port?: number, pollInterval?: number, atlas?: boolean, rabbitholeDir?: string, log?: (message: string) => void}} [options]
 */
export async function startDevServer({
  rootDir = projectRoot,
  imageRoot = documentImageDirectory(),
  port = 3000,
  pollInterval = 300,
  atlas = false,
  rabbitholeDir,
  log = (message) => process.stderr.write(`${message}\n`),
} = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-dev-"));
  let files = new Map();
  let atlasFiles = new Map();
  let atlasApiHandler = null;
  const instance = randomUUID();
  let revision = "";
  let buildNumber = 0;
  let atlasBuildNumber = 0;
  let stopped = false;
  let timer;
  let child;
  let atlasChild;
  let building;
  let atlasBuilding;
  let polling;
  const clients = new Set();

  const server = http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
    if (!allowedHosts.has(req.headers.host)) return res.writeHead(403).end("Forbidden host");

    let parsedUrl;
    let pathname;
    try {
      parsedUrl = new URL(req.url, `http://localhost:${port}`);
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      return res.writeHead(400).end("Bad request");
    }

    if (atlas && pathname.startsWith("/api/atlas/")) {
      if (req.method !== "GET" && req.method !== "POST" && req.method !== "HEAD") {
        return res.writeHead(405, { Allow: "GET, POST, HEAD" }).end();
      }
      if (!atlasApiHandler) {
        const body = JSON.stringify({ error: "Building Atlas" });
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(req.method === "HEAD" ? undefined : body);
      }
      await atlasApiHandler.handleRequest(req, res, parsedUrl);
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405, { Allow: "GET, HEAD" }).end();
    const rawPath = req.url.split("?")[0];
    if (isDocumentImagePath(rawPath)) {
      try {
        const { bytes, mimeType } = await readDocumentImage(imageRoot, rawPath);
        res.writeHead(200, { "Content-Type": mimeType, "Content-Length": bytes.length });
        return res.end(req.method === "HEAD" ? undefined : bytes);
      } catch {
        return res.writeHead(404).end("Local image not found");
      }
    }
    if (pathname === "/__dev/events" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
      res.write(`data: ${revision}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (pathname === "/__dev/reload.js") {
      res.writeHead(200, { "Content-Type": contentTypes[".js"] });
      return res.end(req.method === "HEAD" ? undefined : reloadScript);
    }

    if (atlas && pathname === "/atlas") {
      res.writeHead(302, { Location: `/atlas/${parsedUrl.search}` });
      return res.end();
    }
    if (atlas && pathname.startsWith("/atlas/")) {
      let rel = pathname.slice("/atlas/".length);
      if (!rel || (!atlasFiles.has(rel) && !path.posix.extname(rel))) rel = "index.html";
      let bytes = atlasFiles.get(rel);
      if (!bytes) {
        return res.writeHead(atlasBuildNumber ? 404 : 503).end(atlasBuildNumber ? "Not found" : "Building Atlas");
      }
      if (rel === "index.html") {
        bytes = Buffer.from(
          bytes.toString().replace("</body>", `<script src="/__dev/reload.js" data-build="${revision}"></script></body>`),
        );
      }
      res.writeHead(200, { "Content-Type": contentTypes[path.posix.extname(rel)] || "application/octet-stream" });
      return res.end(req.method === "HEAD" ? undefined : bytes);
    }

    let name = pathname.slice(1);
    if (!name || (!files.has(name) && !path.posix.extname(name))) name = "index.html";
    let bytes = files.get(name);
    if (!bytes) return res.writeHead(revision ? 404 : 503).end(revision ? "Not found" : "Building frontend");
    if (name === "index.html") {
      bytes = Buffer.from(bytes.toString().replace("</body>", `<script src="/__dev/reload.js" data-build="${revision}"></script></body>`));
    }
    res.writeHead(200, { "Content-Type": contentTypes[path.posix.extname(name)] || "application/octet-stream" });
    res.end(req.method === "HEAD" ? undefined : bytes);
  });

  function broadcastReload() {
    revision = `${instance}:${buildNumber}:${atlasBuildNumber}`;
    for (const client of clients) client.write(`data: ${revision}\n\n`);
  }

  async function build() {
    log("Building frontend…");
    await new Promise((resolve, reject) => {
      child = spawn(process.execPath, ["build.mjs", `--dev-dir=${directory}`], { cwd: rootDir, stdio: ["ignore", "ignore", "pipe"] });
      let errors = "";
      child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-64_000); });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        child = null;
        if (code === 0) resolve();
        else reject(new Error(errors || `Build exited with ${signal || code}`));
      });
    });
    if (stopped) return;
    const next = new Map();
    await readAssets(path.join(directory, "web"), "", next);
    // Lazy imports in already-open pages still need chunks from earlier builds.
    for (const [name, bytes] of files) {
      if (name.startsWith("chunks/") && !next.has(name)) next.set(name, bytes);
    }
    files = next;
    ++buildNumber;
    broadcastReload();
    log(`Frontend ready (build ${buildNumber}).`);
  }

  async function buildAtlas() {
    const atlasDir = path.join(directory, "atlas");
    log("Building Learning Atlas…");
    await new Promise((resolve, reject) => {
      atlasChild = spawn(process.execPath, ["scripts/build-atlas.mjs", "--dev", `--out-dir=${atlasDir}`], {
        cwd: rootDir,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let errors = "";
      atlasChild.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-64_000); });
      atlasChild.once("error", reject);
      atlasChild.once("exit", (code, signal) => {
        atlasChild = null;
        if (code === 0) resolve();
        else reject(new Error(errors || `Atlas build exited with ${signal || code}`));
      });
    });
    if (stopped) return;
    const next = new Map();
    await readAssets(atlasDir, "", next);
    next.delete("atlas-bridge-runtime.mjs");
    atlasFiles = next;
    ++atlasBuildNumber;
    const runtimeUrl = `${pathToFileURL(path.join(atlasDir, "atlas-bridge-runtime.mjs")).href}?v=${atlasBuildNumber}`;
    const runtime = await import(runtimeUrl);
    if (stopped) return;
    const prevHandler = atlasApiHandler;
    const storeDir = rabbitholeDir ?? runtime.resolveRabbitholeDir();
    atlasApiHandler = runtime.createAtlasApiHandler({
      store: new runtime.AtlasStore(storeDir),
      rabbitholeUrl: `http://localhost:${port}`,
      env: {
        ...process.env,
        RABBITHOLE_BRIDGE_AGENTS_DIR: path.join(rootDir, "src/node/bridge/agents"),
      },
    });
    prevHandler?.close();
    broadcastReload();
    log(`Learning Atlas ready (build ${atlasBuildNumber}).`);
  }

  async function close() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    child?.kill("SIGTERM");
    atlasChild?.kill("SIGTERM");
    atlasApiHandler?.close();
    atlasApiHandler = null;
    for (const client of clients) client.end();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    await Promise.allSettled([polling, building, atlasBuilding]);
    await fs.rm(directory, { recursive: true, force: true });
  }

  try {
    if (atlas) {
      await fs.symlink(path.join(rootDir, "node_modules"), path.join(directory, "node_modules"), "dir").catch((err) => {
        if (err?.code !== "EEXIST") throw err;
      });
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve(undefined));
    });
    port = server.address().port;
    let fingerprint = await sourceFingerprint(rootDir);
    let atlasFingerprint = atlas ? await atlasSourceFingerprint(rootDir) : "";
    building = build();
    atlasBuilding = atlas ? buildAtlas() : Promise.resolve();
    await Promise.all([building, atlasBuilding]);
    async function poll() {
      try {
        const next = await sourceFingerprint(rootDir);
        if (stopped) return;
        if (next !== fingerprint) {
          fingerprint = next;
          building = build();
          await building;
        }
        if (atlas && !stopped) {
          const nextAtlas = await atlasSourceFingerprint(rootDir);
          if (stopped) return;
          if (nextAtlas !== atlasFingerprint) {
            atlasFingerprint = nextAtlas;
            atlasBuilding = buildAtlas();
            await atlasBuilding;
          }
        }
      } catch (error) {
        if (!stopped) log(`Build failed; keeping the last successful frontend.\n${error.message}`);
      } finally {
        if (!stopped) timer = setTimeout(() => { polling = poll(); }, pollInterval);
      }
    }
    timer = setTimeout(() => { polling = poll(); }, pollInterval);
    return { url: `http://localhost:${port}`, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function readAssets(directory, prefix, files) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const name = `${prefix}${entry.name}`;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await readAssets(target, `${name}/`, files);
    else if (entry.isFile()) files.set(name, await fs.readFile(target));
  }
}

async function fingerprintPaths(rootDir, paths) {
  const entries = [];
  async function walk(relative) {
    const target = path.join(rootDir, relative);
    const stat = await fs.stat(target);
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(target)).sort()) await walk(path.join(relative, name));
    } else {
      entries.push([relative, stat.mtimeMs, stat.size]);
    }
  }
  for (const name of paths) await walk(name);
  return JSON.stringify(entries);
}

async function sourceFingerprint(rootDir) {
  return fingerprintPaths(rootDir, [
    "src/core",
    "src/ui",
    "src/web",
    "src/design",
    "policy",
    "build.mjs",
    "scripts/check-css-integrity.mjs",
    "package.json",
  ]);
}

async function atlasSourceFingerprint(rootDir) {
  return fingerprintPaths(rootDir, [
    "src/atlas",
    "src/design/tokens.css",
    "vite.atlas.config.ts",
    "scripts/build-atlas.mjs",
  ]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const port = args.length === 0 ? 3000 : args.length === 2 && args[0] === "--port" ? Number(args[1]) : NaN;
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Usage: npm run dev -- [--port N]");
    const dev = await startDevServer({ port, atlas: true });
    process.stdout.write(`Rabbithole dev: ${dev.url}\n`);
    process.stdout.write(`Learning Atlas: ${dev.url}/atlas/\n`);
    process.stderr.write("Frontend edits rebuild and reload the page. Keep the local bridge running for documents and Codex.\n");
    const stop = () => { void dev.close().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    process.stderr.write(`Rabbithole dev: ${error.message}\n`);
    process.exitCode = 1;
  }
}
