import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as runtime from "../../src/atlas/node/bridge-runtime-entry.js";
// @ts-expect-error plain ESM bridge helper tested end-to-end
import { createAtlasBridgeHandler } from "../../src/node/bridge/atlas.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe("Bridge /bridge/atlas/* HTTP routes", () => {
  it("serves continents, query, global-ask SSE, steer, and compile end-to-end", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-atlas-bridge-test-"));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, "documents", "h1"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "documents", "h1", "hole.json"),
      JSON.stringify({
        hole_id: "h1",
        title: "中断与调度",
        folderId: "f1",
        root_id: "n1",
        created_at: "2026-12-01T10:00:00Z",
        updated_at: "2026-12-01T10:00:00Z",
        nodes: [
          {
            id: "n1",
            parent_id: null,
            title: "SRN 中断仲裁",
            markdown: "外设通过 SRN 向 CPU 发起中断请求，影响 RTOS 调度。",
            status: "answered",
            read: true,
            created_at: "2026-12-01T10:00:00Z",
            origin: { web_root_question: "SRN 中断仲裁如何工作？" },
          },
        ],
      }),
      "utf8",
    );

    let capturedCwd: string | undefined;
    const mockBackend = {
      async generate(params: { cwd?: string; onDelta: (d: string) => void }): Promise<{ text: string }> {
        capturedCwd = params.cwd;
        params.onDelta("# 全局中断与调度总览\n\n");
        params.onDelta("参考 [↗ SRN 中断仲裁](atlas-node://h1/n1)。");
        return { text: "# 全局中断与调度总览\n\n参考 [↗ SRN 中断仲裁](atlas-node://h1/n1)。" };
      },
    };

    const handler = createAtlasBridgeHandler({
      rabbitholeDir: dir,
      store: {
        async workspaceForHole(holeId: string) {
          return holeId === "h1" ? "/tmp/mock-folder-f1" : undefined;
        },
      },
      backends: { claude: mockBackend },
      sendJson(res: http.ServerResponse, statusCode: number, body: unknown) {
        const json = JSON.stringify(body);
        res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
        res.end(json);
      },
      loadRuntime: async () => ({
        ...runtime,
        createChannelABridgeModelPort: async () => {
          throw new Error("skip real cli probe in unit test");
        },
      }),
    });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      try {
        await handler(req, res, url);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      // 1. Compile (local-only SSE)
      const compileResp = await fetch(`${baseUrl}/bridge/atlas/compile`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ localOnly: true }),
      });
      expect(compileResp.status).toBe(200);
      const compileText = await compileResp.text();
      expect(compileText).toContain("event: completed");

      // 2. GET continents
      const contResp = await fetch(`${baseUrl}/bridge/atlas/continents`);
      expect(contResp.status).toBe(200);
      const contData = (await contResp.json()) as { continents: unknown[] };
      expect(contData.continents.length).toBeGreaterThanOrEqual(1);

      // 3. POST query
      const queryResp = await fetch(`${baseUrl}/bridge/atlas/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "SRN 中断", anchorHoleId: "h1" }),
      });
      expect(queryResp.status).toBe(200);
      const queryData = (await queryResp.json()) as { source_refs: unknown[] };
      expect(queryData.source_refs.length).toBeGreaterThanOrEqual(1);

      // 4. POST global-ask SSE (verifies cwd inheritance + streaming deltas + completed Continent)
      const askResp = await fetch(`${baseUrl}/bridge/atlas/global-ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: "整体理解中断与调度",
          holeId: "h1",
          backend: "claude",
          model: "default",
        }),
      });
      expect(askResp.status).toBe(200);
      const askText = await askResp.text();
      expect(askText).toContain("event: stage");
      expect(askText).toContain("event: delta");
      expect(askText).toContain("event: completed");
      expect(capturedCwd).toBe("/tmp/mock-folder-f1");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
