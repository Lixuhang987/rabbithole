import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(rootDir, ".atlas-dist");

await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, "src/atlas/ui/main.tsx")],
  outfile: path.join(outDir, "atlas.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  minify: !process.argv.includes("--dev"),
  sourcemap: process.argv.includes("--dev") ? "inline" : false,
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

await fs.copyFile(
  path.join(rootDir, "src/atlas/ui/index.html"),
  path.join(outDir, "index.html"),
);

process.stdout.write(`ok atlas-ui & bridge-runtime built -> ${path.relative(rootDir, outDir)}\n`);
