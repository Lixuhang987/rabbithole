/** @protects native read_image returns bounded image content from the fixed local directory. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { MAX_ASSET_BYTES } from "../../src/core/assets.js";
import { haikuImage } from "./fixtures/haiku-rag.mjs";

const otherImage = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("read_image returns image blocks and confines reads to its fixed directory", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rh-document-images-"));
  const root = path.join(directory, "images");
  const client = new Client({ name: "document-image-test", version: "1" });
  const url = new URL("../../src/node/bridge/agents/document-image-mcp.js", import.meta.url);
  try {
    await fs.mkdir(root);
    const image = Buffer.from(haikuImage, "base64");
    await fs.writeFile(path.join(root, "chart one.png"), image);
    await fs.writeFile(path.join(root, "other.png"), Buffer.from(otherImage, "base64"));
    await fs.writeFile(path.join(root, "invalid.png"), "not an image");
    await fs.writeFile(path.join(root, "no-pixels.png"), Buffer.concat([image.subarray(0, 33), image.subarray(-12)]));
    await fs.writeFile(path.join(root, "large.png"), Buffer.alloc(MAX_ASSET_BYTES + 1));
    await fs.writeFile(path.join(directory, "outside.png"), image);
    await fs.symlink(path.join(directory, "outside.png"), path.join(root, "escape.png"));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(url), root] }));
    const call = async (imagePath) => CallToolResultSchema.parse(await client.callTool({ name: "read_image", arguments: { path: imagePath } }));
    const [chart, other] = await Promise.all([call("/docs/chart%20one.png"), call("/docs/other.png")]);
    for (const { result, source, data } of [
      { result: chart, source: "/docs/chart%20one.png", data: haikuImage }, { result: other, source: "/docs/other.png", data: otherImage },
    ]) {
      assert.ok(!result.isError);
      assert.ok(result.content.some((block) => block.type === "text" && block.text.includes(source)));
      assert.deepEqual(result.content.find((block) => block.type === "image"), { type: "image", mimeType: "image/png", data });
    }
    await fs.unlink(path.join(root, "other.png"));
    for (const { source, error } of [
      { source: "/docs/other.png", error: /not found/i }, { source: "/docs/invalid.png", error: /invalid/i }, { source: "/docs/large.png", error: /size limit/i },
      { source: "/docs/no-pixels.png", error: /invalid/i },
      { source: "/docs/%2e%2e/outside.png", error: /outside/i }, { source: "/docs/escape.png", error: /outside/i },
      { source: "https://example.com/docs/other.png", error: /start with/i }, { source: "/docs/chart.svg", error: /unsupported/i },
    ]) {
      const result = await call(source);
      assert.equal(result.isError, true);
      assert.equal(result.content[0].type, "text");
      assert.match(result.content[0].text, error);
    }
  } finally {
    await client.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
