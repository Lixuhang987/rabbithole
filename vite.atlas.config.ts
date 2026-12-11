import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(rootDir, "src/atlas/ui"),
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: path.resolve(rootDir, ".atlas-dist"),
    emptyOutDir: false,
    target: "es2022",
  },
  server: {
    port: 41421,
    fs: {
      allow: [path.resolve(rootDir)],
    },
    proxy: {
      "/api": "http://127.0.0.1:41420",
    },
  },
});
