import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { build as viteBuild } from "vite";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDirArg = process.argv.find((arg) => arg.startsWith("--out-dir="));
const outDir = outDirArg ? path.resolve(outDirArg.slice("--out-dir=".length)) : path.join(rootDir, ".atlas-dist");
const isDev = process.argv.includes("--dev");

await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(outDir, { recursive: true });

await viteBuild({
  configFile: path.join(rootDir, "vite.atlas.config.ts"),
  mode: isDev ? "development" : "production",
  build: {
    outDir,
    emptyOutDir: false,
    minify: isDev ? false : "esbuild",
    sourcemap: isDev ? "inline" : false,
  },
  logLevel: "info",
});

await esbuild.build({
  entryPoints: [path.join(rootDir, "src/atlas/node/bridge-runtime-entry.ts")],
  outfile: path.join(outDir, "atlas-bridge-runtime.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node18",
  packages: "external",
  logLevel: "info",
});

process.stdout.write(`ok atlas-ui & bridge-runtime built -> ${path.relative(rootDir, outDir)}\n`);
