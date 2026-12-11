import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AtlasModelPort } from "../../src/atlas/node/bridge-model-port.js";
import { compileLearningAtlas } from "../../src/atlas/node/compiler.js";
import { processReaderFeedback } from "../../src/atlas/node/reflection.js";
import { AtlasStore } from "../../src/atlas/node/store.js";

const tempDirs: string[] = [];

async function makeTempStore(): Promise<{ dir: string; store: AtlasStore }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-atlas-test-"));
  tempDirs.push(dir);
  await fs.mkdir(path.join(dir, "documents", "hole-a"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "documents", "hole-a", "hole.json"),
    JSON.stringify({
      hole_id: "hole-a",
      title: "Neural Nets",
      folderId: null,
      root_id: "n1",
      created_at: "2026-11-01T10:00:00Z",
      updated_at: "2026-11-01T10:00:00Z",
      nodes: [
        {
          id: "n1",
          parent_id: null,
          title: "MLP",
          markdown: "MLP 使用激活函数引入非线性，否则多层线性变换会坍缩。LayerNorm 常配合使用。",
          status: "answered",
          read: true,
          created_at: "2026-11-01T10:00:00Z",
          origin: { web_root_question: "MLP 为什么需要激活函数？" },
        },
      ],
    }),
    "utf8",
  );
  return { dir, store: new AtlasStore(dir) };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe("incremental compiler & bounded self-evolving reflection (V3)", () => {
  it("caches Pass 1 digests, auto-generates Continent overview, and enforces bounded L2 rules", async () => {
    const { store } = await makeTempStore();
    let pass1Calls = 0;

    const mockPort: AtlasModelPort = {
      backend: "mock",
      model: "mock-1",
      async completeJson({ user }) {
        if (user.includes("待蒸馏探索脉络")) {
          pass1Calls += 1;
          return JSON.stringify({
            thread_title: "MLP 非线性动机",
            arc_summary: "追问 MLP 激活函数必要性。",
            nodes: [
              {
                node_id: "n1",
                resolved_question: "MLP 为什么需要激活函数？",
                thinking_step: "理解非线性表达能力",
                inquiry_act: "mechanism_deepdive",
                focus_concepts: [{ canonical: "激活函数", aliases: [] }],
                mechanisms: [
                  {
                    label: "非线性防止线性坍缩",
                    summary: "多层线性相乘等价于单层。",
                    evidence_quote: "多层线性变换会坍缩",
                  },
                ],
                exposure_concepts: [
                  {
                    canonical: "LayerNorm",
                    aliases: [],
                    role: "extension",
                    evidence_quote: "LayerNorm 常配合使用",
                  },
                ],
              },
            ],
          });
        }
        if (user.includes("读者反馈")) {
          return JSON.stringify({
            summary: "已将该概念标记为太泛并沉淀规则。",
            l1_overrides: {
              merges: [],
              blocked_bridges: [],
              dismissed_frontiers: [],
              generic_stopwords: ["MLP"],
              territory_renames: {},
            },
            l2_rule_ops: [
              {
                scope: "extraction_rules",
                action: "add",
                text: "避免把纯缩写词当成核心概念，优先提炼底层机制。",
              },
            ],
          });
        }
        if (user.includes("三层 DAG 蒸馏输入")) {
          return JSON.stringify({
            continents: [
              {
                title: "神经网络基础机制",
                description: "探索 MLP 与非线性。",
                module_ids: ["mod_0"],
                extra_concept_ids: [],
              },
            ],
            lateral_links: [],
            concept_merges: [],
          });
        }
        return JSON.stringify({ merges: [], abstract_tags: {}, drop_noise_ids: [], modules: [] });
      },
      async completeText({ user }) {
        expect(user).toContain("目标大陆：神经网络基础机制");
        return "# 神经网络基础机制\n\n从 [↗ MLP 为什么需要激活函数？](atlas-node://hole-a/n1) 出发理解非线性表达能力。";
      },
      async close() {},
    };

    const first = await compileLearningAtlas({ store, modelPort: mockPort });
    expect(first.compiledThreads).toBe(1);
    expect(first.cachedThreads).toBe(0);
    expect(first.updatedOverviews).toBe(1);
    expect(pass1Calls).toBe(1);
    expect(first.index.continents[0]?.document_markdown).toContain("atlas-node://hole-a/n1");

    // Second compile with unchanged hole -> 100% cache hit, 0 Pass 1 & 0 overview re-generation
    const second = await compileLearningAtlas({ store, modelPort: mockPort });
    expect(second.compiledThreads).toBe(0);
    expect(second.cachedThreads).toBe(1);
    expect(second.updatedOverviews).toBe(0);
    expect(pass1Calls).toBe(1);

    // Reader feedback routes to L1 overrides, bounded L2 rules, and L3 evals
    const fb = await processReaderFeedback({
      store,
      modelPort: mockPort,
      input: {
        target_kind: "concept",
        target_id: "激活函数",
        target_label: "激活函数",
        tags: ["太泛/属于背景词"],
        comment: "请多关注底层机制",
      },
    });
    expect(fb.record.applied_l1_count).toBe(1);
    expect(fb.record.applied_l2_count).toBe(1);
    expect(fb.rules.extraction_rules.length).toBe(1);

    const evals = await store.loadFeedbackRecords();
    expect(evals.length).toBe(1);
  });

  it("tolerates slightly oversized LLM Pass 1 fields and retries cached fallback threads on incremental compile", async () => {
    const { store } = await makeTempStore();

    const localRes = await compileLearningAtlas({ store, mode: "local-only", syncGraphOnly: true });
    expect(localRes.compiledThreads).toBe(1);
    expect(localRes.updatedOverviews).toBe(0);
    expect(localRes.index.threads[0]?.distillation_mode).toBe("fallback");

    let pass1Called = 0;
    const tolerantMockPort: AtlasModelPort = {
      backend: "mock",
      model: "mock-1",
      async completeJson({ user }) {
        if (user.includes("待蒸馏探索脉络")) {
          pass1Called += 1;
          return JSON.stringify({
            thread_title: "A".repeat(160),
            arc_summary: "B".repeat(400),
            nodes: [
              {
                node_id: "n1",
                resolved_question: "MLP 为什么需要激活函数？",
                thinking_step: "理解非线性",
                inquiry_act: "unknown_custom_act",
                focus_concepts: [
                  { canonical: "激活函数" },
                  { canonical: "非线性" },
                  { canonical: "MLP" },
                  { canonical: "C4" },
                  { canonical: "C5" },
                  { canonical: "C6_should_be_sliced" },
                ],
                mechanisms: [
                  {
                    label: "非线性防止线性坍缩",
                    summary: "多层线性相乘等价于单层。",
                    evidence_quote: "",
                  },
                ],
                exposure_concepts: [
                  { canonical: "LayerNorm", role: "unknown_role", evidence_quote: "" },
                  { canonical: "基本正确", role: "extension", evidence_quote: "基本正确" },
                ],
              },
            ],
          });
        }
        if (user.includes("三层 DAG 蒸馏输入")) {
          return JSON.stringify({
            continents: [
              { title: "神经网络", description: "基础", module_ids: ["mod_0"], extra_concept_ids: [] },
            ],
            lateral_links: [],
            concept_merges: [],
          });
        }
        return JSON.stringify({ merges: [], abstract_tags: {}, drop_noise_ids: [], modules: [] });
      },
      async close() {},
    };

    const llmRes = await compileLearningAtlas({ store, modelPort: tolerantMockPort });
    expect(pass1Called).toBe(1);
    expect(llmRes.compiledThreads).toBe(1);
    expect(llmRes.index.threads[0]?.distillation_mode).toBe("llm");
    expect(llmRes.index.concepts.some((c) => c.canonical === "激活函数")).toBe(true);
    expect(llmRes.index.concepts.some((c) => c.canonical === "C6_should_be_sliced")).toBe(false);
  });

  it("invalidates thread cache when a single node is deleted and prunes orphan digests when a hole is deleted", async () => {
    const { dir, store } = await makeTempStore();

    await fs.writeFile(
      path.join(dir, "documents", "hole-a", "hole.json"),
      JSON.stringify({
        hole_id: "hole-a",
        title: "Neural Nets",
        folderId: null,
        root_id: "n1",
        created_at: "2026-11-01T10:00:00Z",
        updated_at: "2026-11-01T10:05:00Z",
        nodes: [
          {
            id: "n1",
            parent_id: null,
            title: "MLP",
            markdown: "MLP 使用激活函数引入非线性。",
            status: "answered",
            read: true,
            created_at: "2026-11-01T10:00:00Z",
            origin: { web_root_question: "MLP 为什么需要激活函数？" },
          },
          {
            id: "n2",
            parent_id: "n1",
            title: "ReLU",
            markdown: "ReLU 是常见激活函数。",
            status: "answered",
            read: true,
            created_at: "2026-11-01T10:05:00Z",
            origin: { question: "ReLU 是什么？" },
          },
        ],
      }),
      "utf8",
    );
    await fs.mkdir(path.join(dir, "documents", "hole-b"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "documents", "hole-b", "hole.json"),
      JSON.stringify({
        hole_id: "hole-b",
        title: "To Be Deleted",
        folderId: null,
        root_id: "b1",
        created_at: "2026-11-02T10:00:00Z",
        updated_at: "2026-11-02T10:00:00Z",
        nodes: [
          {
            id: "b1",
            parent_id: null,
            title: "DMA",
            markdown: "DMA 控制器。",
            status: "answered",
            read: true,
            created_at: "2026-11-02T10:00:00Z",
            origin: { web_root_question: "DMA 是什么？" },
          },
        ],
      }),
      "utf8",
    );

    const first = await compileLearningAtlas({ store, mode: "local-only" });
    expect(first.index.stats.hole_count).toBe(2);
    expect(first.index.stats.node_count).toBe(3);

    await fs.writeFile(
      path.join(dir, "documents", "hole-a", "hole.json"),
      JSON.stringify({
        hole_id: "hole-a",
        title: "Neural Nets",
        folderId: null,
        root_id: "n1",
        created_at: "2026-11-01T10:00:00Z",
        updated_at: "2026-11-01T10:06:00Z",
        nodes: [
          {
            id: "n1",
            parent_id: null,
            title: "MLP",
            markdown: "MLP 使用激活函数引入非线性。",
            status: "answered",
            read: true,
            created_at: "2026-11-01T10:00:00Z",
            origin: { web_root_question: "MLP 为什么需要激活函数？" },
          },
        ],
      }),
      "utf8",
    );
    await fs.rm(path.join(dir, "documents", "hole-b"), { recursive: true, force: true });

    const second = await compileLearningAtlas({ store, mode: "local-only" });
    expect(second.compiledThreads).toBe(1);
    expect(second.prunedHoles).toEqual(["hole-b"]);
    expect(second.index.stats.hole_count).toBe(1);
    expect(second.index.stats.node_count).toBe(1);

    const digests = await store.loadAllDigests();
    expect(digests.map((d) => d.hole_id)).toEqual(["hole-a"]);
  });

  it("retries failed Pass 2C frontier briefing batch and caches curated briefings", async () => {
    const { dir, store } = await makeTempStore();
    await fs.mkdir(path.join(dir, "documents", "hole-b"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "documents", "hole-b", "hole.json"),
      JSON.stringify({
        hole_id: "hole-b",
        title: "ViT",
        folderId: null,
        root_id: "b1",
        created_at: "2026-11-02T10:00:00Z",
        updated_at: "2026-11-02T10:00:00Z",
        nodes: [
          {
            id: "b1",
            parent_id: null,
            title: "ViT Block",
            markdown: "ViT 使用 Transformer Block 与 LayerNorm。",
            status: "answered",
            read: true,
            created_at: "2026-11-02T10:00:00Z",
            origin: { web_root_question: "ViT 块结构是什么？" },
          },
        ],
      }),
      "utf8",
    );
    let pass2cCalls = 0;

    const mockPort: AtlasModelPort = {
      backend: "mock",
      model: "mock-1",
      async completeJson({ user }) {
        if (user.includes("待蒸馏探索脉络")) {
          const isHoleB = user.includes("ViT 块结构");
          return JSON.stringify({
            thread_title: isHoleB ? "ViT 结构" : "MLP 非线性动机",
            arc_summary: isHoleB ? "追问 ViT 块结构。" : "追问 MLP 激活函数必要性。",
            nodes: [
              {
                node_id: isHoleB ? "b1" : "n1",
                resolved_question: isHoleB ? "ViT 块结构是什么？" : "MLP 为什么需要激活函数？",
                thinking_step: isHoleB ? "理解 ViT 架构" : "理解非线性表达能力",
                inquiry_act: "mechanism_deepdive",
                focus_concepts: [{ canonical: isHoleB ? "ViT" : "激活函数", aliases: [] }],
                mechanisms: [
                  {
                    label: isHoleB ? "Patch 序列化输入" : "非线性防止线性坍缩",
                    summary: isHoleB ? "图像切块嵌入。" : "多层线性相乘等价于单层。",
                    evidence_quote: isHoleB ? "ViT 使用 Transformer Block" : "多层线性变换会坍缩",
                  },
                ],
                exposure_concepts: [
                  {
                    canonical: "LayerNorm",
                    aliases: [],
                    role: "extension",
                    evidence_quote: "LayerNorm",
                  },
                ],
              },
            ],
          });
        }
        if (user.includes("候选 Frontier 列表")) {
          pass2cCalls += 1;
          if (pass2cCalls === 1) {
            return "{ invalid json response";
          }
          const idMatch = user.match(/"id":\s*"([^"]+)"/);
          const fid = idMatch?.[1] ?? "frontier::layernorm";
          return JSON.stringify({
            frontiers: [
              {
                id: fid,
                keep: true,
                refined_label: "LayerNorm",
                context_overview: "在 MLP 探索中作为扩展概念出现。",
                why_frontier: "连接多层网络表达与归一化机制。",
                suggested_questions: ["LayerNorm 如何稳定深层网络训练？"],
              },
            ],
          });
        }
        if (user.includes("三层 DAG 蒸馏输入")) {
          return JSON.stringify({
            continents: [
              { title: "神经网络基础", description: "基础", module_ids: ["mod_0"], extra_concept_ids: [] },
            ],
            lateral_links: [],
            concept_merges: [],
          });
        }
        return JSON.stringify({ merges: [], abstract_tags: {}, drop_noise_ids: [], modules: [] });
      },
      async close() {},
    };

    const first = await compileLearningAtlas({ store, modelPort: mockPort });
    expect(pass2cCalls).toBe(2);
    const frontier = first.index.frontiers.find((f) => f.label === "LayerNorm");
    expect(frontier).toBeDefined();
    expect(frontier?.curated_by_llm).toBe(true);
    expect(frontier?.context_overview).toContain("MLP");

    const second = await compileLearningAtlas({ store, modelPort: mockPort });
    expect(pass2cCalls).toBe(2);
    expect(second.index.frontiers.find((f) => f.label === "LayerNorm")?.curated_by_llm).toBe(true);
  });
});
