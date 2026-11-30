import { describe, expect, it } from "vitest";
import { computeGeographicLayout } from "../../src/atlas/core/layout.js";
import {
  applyFrontierBriefings,
  applyPass2Synthesis,
  applySubTerritorySynthesis,
  buildDraftAtlasGraph,
  buildLocalLinks,
} from "../../src/atlas/core/linker.js";
import { parseThreadDistillationResponse } from "../../src/atlas/core/prompts.js";
import {
  ATLAS_SCHEMA_VERSION,
  canonicalBridgeKey,
  emptyOverrides,
  type HoleDigestFile,
} from "../../src/atlas/core/schema.js";
import { segmentHoleIntoThreads } from "../../src/atlas/core/threads.js";

function makeHoleDigest(params: {
  holeId: string;
  holeTitle: string;
  folderName?: string | null;
  nodes: HoleDigestFile["nodes"];
}): HoleDigestFile {
  return {
    schema_version: ATLAS_SCHEMA_VERSION,
    hole_id: params.holeId,
    hole_title: params.holeTitle,
    folder_id: params.folderName ? "f1" : null,
    folder_name: params.folderName ?? null,
    compiler_signature: "atlas-v1|test",
    updated_at: "2026-11-10T10:00:00.000Z",
    threads: [
      {
        thread_id: `${params.holeId}::t1`,
        hole_id: params.holeId,
        hole_title: params.holeTitle,
        folder_name: params.folderName ?? null,
        title: params.holeTitle,
        arc_summary: "测试脉络",
        node_ids: params.nodes.map((n) => n.node_id),
        root_node_id: params.nodes[0]?.node_id ?? "n1",
        depth: 1,
        has_correction: false,
        has_todo: false,
        created_at: params.nodes[0]?.created_at ?? null,
        updated_at: params.nodes[0]?.created_at ?? null,
      },
    ],
    nodes: params.nodes,
  };
}

describe("inquiry vs exposure slot separation", () => {
  it("strips duplicate focus concepts from exposure and grounds quotes", () => {
    const [thread] = segmentHoleIntoThreads({
      hole_id: "h1",
      title: "MLP",
      root_id: "n1",
      created_at: null,
      updated_at: null,
      nodes: [
        {
          id: "n1",
          parent_id: null,
          title: "激活函数",
          markdown: "如果没有非线性激活函数，多层矩阵乘法会合并成单层线性变换。LayerNorm 用于稳定训练。",
          status: "answered",
          read: true,
          created_at: "2026-11-01T10:00:00Z",
          origin: { question: "激活函数有什么意义？" },
        },
      ],
    });

    const parsed = parseThreadDistillationResponse(
      JSON.stringify({
        thread_title: "MLP 激活函数动机",
        arc_summary: "从激活函数作用深入到非线性意义。",
        nodes: [
          {
            node_id: "n1",
            resolved_question: "激活函数在 MLP 中的意义是什么？",
            thinking_step: "追问非线性的必要性",
            inquiry_act: "mechanism_deepdive",
            focus_concepts: [{ canonical: "激活函数", aliases: ["Activation Function"] }],
            mechanisms: [
              {
                label: "非线性防止多层线性坍缩",
                summary: "打破纯矩阵乘法的线性等价性。",
                evidence_quote: "多层矩阵乘法会合并成单层线性变换",
              },
            ],
            exposure_concepts: [
              {
                canonical: "激活函数",
                aliases: [],
                role: "sibling",
                evidence_quote: "激活函数",
              },
              {
                canonical: "LayerNorm",
                aliases: [],
                role: "extension",
                evidence_quote: "LayerNorm 用于稳定训练",
              },
            ],
          },
        ],
      }),
      thread!,
    );

    const n1 = parsed.nodes[0]!;
    expect(n1.inquiry.focus_concepts.map((c) => c.canonical)).toEqual(["激活函数"]);
    expect(n1.exposure.introduced_concepts.map((e) => e.canonical)).toEqual(["LayerNorm"]);
  });
});

describe("linker, revisit detection, frontier state machine, and deterministic layout", () => {
  it("detects cross-hole revisits, promotes frontier to explored when asked, and keeps deterministic layout", () => {
    const d1 = makeHoleDigest({
      holeId: "bsw-1",
      holeTitle: "BSW",
      folderName: "BSW",
      nodes: [
        {
          node_id: "b1",
          hole_id: "bsw-1",
          thread_id: "bsw-1::t1",
          content_hash: "h_b1_1234",
          created_at: "2026-11-05T06:40:00Z",
          raw_question: "DSPR 是什么？",
          selected_text: "",
          inquiry: {
            resolved_question: "TC2xx 中的 DSPR 数据暂存 RAM 是什么？",
            thinking_step: "定位 CPU 本地暂存内存",
            focus_concepts: [{ canonical: "DSPR", aliases: ["Data Scratchpad RAM"] }],
            mechanisms: [
              {
                label: "DMA 绕过本地地址转换与缓存一致性",
                summary: "CPU 访问 DSPR 与 DMA 视角不同。",
                evidence_quote: "TC2xx 还需要特别注意 CPU 的 DSPR",
              },
            ],
            inquiry_act: "concept_lookup",
          },
          exposure: {
            introduced_concepts: [
              {
                canonical: "LayerNorm",
                aliases: [],
                role: "prerequisite",
                evidence_quote: "LayerNorm",
              },
            ],
          },
        },
      ],
    });

    const d2 = makeHoleDigest({
      holeId: "bsw-2",
      holeTitle: "AUTOSAR BSW Learn",
      folderName: "BSW",
      nodes: [
        {
          node_id: "a1",
          hole_id: "bsw-2",
          thread_id: "bsw-2::t1",
          content_hash: "h_a1_1234",
          created_at: "2026-11-10T07:01:00Z",
          raw_question: "为什么 PSPR 也不会进入 cache？",
          selected_text: "DSPR 也不会进入本核心 DCache",
          inquiry: {
            resolved_question: "为什么 DSPR 与 PSPR 不经过 CPU Cache？",
            thinking_step: "跨画布再次回到 DSPR 与 Cache 边界",
            focus_concepts: [{ canonical: "DSPR", aliases: [] }],
            mechanisms: [],
            inquiry_act: "mechanism_deepdive",
          },
          exposure: {
            introduced_concepts: [
              {
                canonical: "LayerNorm",
                aliases: [],
                role: "extension",
                evidence_quote: "LayerNorm",
              },
            ],
          },
        },
      ],
    });

    const overrides = emptyOverrides();
    overrides.territory_pins.draft_0 = { x: 120, y: -80 };

    const draft1 = buildDraftAtlasGraph([d1, d2], overrides);
    const dspr = draft1.concepts.find((c) => c.canonical === "DSPR");
    expect(dspr?.revisit.is_revisited).toBe(true);
    expect(dspr?.revisit.distinct_holes).toBe(2);
    expect(dspr?.revisit.span_days).toBeGreaterThanOrEqual(4);

    // LayerNorm appeared in 2 distinct threads' exposure without active inquiry -> Frontier!
    const layerNormFrontier = draft1.frontiers.find((f) => f.label === "LayerNorm");
    expect(layerNormFrontier?.status).toBe("frontier");
    expect(layerNormFrontier?.branch_count).toBe(2);

    const synth = applyPass2Synthesis(draft1, null, overrides);
    const layoutA = computeGeographicLayout({
      territories: synth.territories,
      concepts: synth.concepts,
      bridges: synth.bridges,
      frontiers: synth.frontiers,
      overrides,
    });
    const layoutB = computeGeographicLayout({
      territories: synth.territories,
      concepts: synth.concepts,
      bridges: synth.bridges,
      frontiers: synth.frontiers,
      overrides,
    });

    // Deterministic & pinned coordinate honored
    expect(layoutA).toEqual(layoutB);
    expect(layoutA.territories.draft_0?.x).toBe(120);
    expect(layoutA.territories.draft_0?.y).toBe(-80);

    // Frontier reef sits outside its island radius
    const tLayout = layoutA.territories[layerNormFrontier!.territory_id]!;
    const fLayout = layoutA.frontiers[layerNormFrontier!.id]!;
    expect(Math.hypot(fLayout.x - tLayout.x, fLayout.y - tLayout.y)).toBeGreaterThan(tLayout.radius);

    // Now simulate the user actively exploring LayerNorm -> automatically leaves Frontier!
    const d3 = makeHoleDigest({
      holeId: "llm-1",
      holeTitle: "Transformer",
      nodes: [
        {
          node_id: "l1",
          hole_id: "llm-1",
          thread_id: "llm-1::t1",
          content_hash: "h_l1_1234",
          created_at: "2026-11-12T10:00:00Z",
          raw_question: "LayerNorm 到底做了什么？",
          selected_text: "",
          inquiry: {
            resolved_question: "LayerNorm 在 Transformer 中如何做归一化？",
            thinking_step: "主动展开原先的 Frontier 概念",
            focus_concepts: [{ canonical: "LayerNorm", aliases: [] }],
            mechanisms: [],
            inquiry_act: "concept_lookup",
          },
          exposure: { introduced_concepts: [] },
        },
      ],
    });

    const draft2 = buildDraftAtlasGraph([d1, d2, d3], overrides);
    expect(draft2.frontiers.find((f) => f.label === "LayerNorm")).toBeUndefined();
    expect(draft2.concepts.find((c) => c.canonical === "LayerNorm")?.status).toBe("explored");

    // Verify canonicalBridgeKey symmetry
    expect(canonicalBridgeKey("b", "a")).toBe("a::b");
  });

  it("preserves exact territory membership when Pass 2 concept_merges triggers re-clustering and filters boilerplate/bare todo", () => {
    const llmDigest = makeHoleDigest({
      holeId: "llm-hole",
      holeTitle: "LLM",
      nodes: [
        {
          node_id: "l1",
          hole_id: "llm-hole",
          thread_id: "llm-hole::t1",
          content_hash: "hl1",
          created_at: "2026-11-01T10:00:00Z",
          raw_question: "Transformer 原理",
          selected_text: "",
          inquiry: {
            resolved_question: "Transformer 如何通过注意力机制并行计算？",
            thinking_step: "理解注意力并行化",
            focus_concepts: [
              { canonical: "Transformer", aliases: [] },
              { canonical: "Self-Attention", aliases: [] },
            ],
            mechanisms: [],
            inquiry_act: "mechanism_deepdive",
          },
          exposure: {
            introduced_concepts: [
              {
                canonical: "Original question",
                aliases: [],
                role: "extension",
                evidence_quote: "Original question",
              },
              { canonical: "基本正确", aliases: [], role: "extension", evidence_quote: "基本正确" },
            ],
          },
        },
        {
          node_id: "l_todo",
          hole_id: "llm-hole",
          thread_id: "llm-hole::t1",
          content_hash: "hltodo",
          created_at: "2026-11-01T10:05:00Z",
          raw_question: "",
          selected_text: "残差连接归一化",
          inquiry: {
            resolved_question: "todo",
            thinking_step: "待看",
            focus_concepts: [],
            mechanisms: [],
            inquiry_act: "explicit_todo",
          },
          exposure: { introduced_concepts: [] },
        },
      ],
    });

    const bswDigest = makeHoleDigest({
      holeId: "bsw-hole",
      holeTitle: "BSW",
      nodes: [
        {
          node_id: "b1",
          hole_id: "bsw-hole",
          thread_id: "bsw-hole::t1",
          content_hash: "hb1",
          created_at: "2026-11-02T10:00:00Z",
          raw_question: "CAN 总线是什么",
          selected_text: "",
          inquiry: {
            resolved_question: "CAN 总线与 CAN 在 BSW 中的位置",
            thinking_step: "理解总线分层",
            focus_concepts: [
              { canonical: "CAN 总线", aliases: [] },
              { canonical: "CAN 在 BSW 中的位置", aliases: [] },
            ],
            mechanisms: [],
            inquiry_act: "concept_lookup",
          },
          exposure: {
            introduced_concepts: [
              {
                canonical: "Original question",
                aliases: [],
                role: "extension",
                evidence_quote: "Original question",
              },
              { canonical: "基本正确", aliases: [], role: "extension", evidence_quote: "基本正确" },
            ],
          },
        },
      ],
    });

    const overrides = emptyOverrides();
    const initialDraft = buildDraftAtlasGraph([llmDigest, bswDigest], overrides);
    const conceptToOriginalDraft = new Map(initialDraft.concepts.map((c) => [c.id, c.territory_id]));
    const llmOrigDraft = conceptToOriginalDraft.get("transformer")!;
    const bswOrigDraft = conceptToOriginalDraft.get("can-总线")!;
    expect(llmOrigDraft).not.toBe(bswOrigDraft);

    const extraMerges = [{ from: "can-在-bsw-中的位置", into: "can-总线" }];
    const relinkedDraft = buildDraftAtlasGraph([llmDigest, bswDigest], overrides, extraMerges);

    const synth = applyPass2Synthesis(
      relinkedDraft,
      {
        territories: [
          { name: "LLM 架构", description: "大模型", merge_draft_ids: [llmOrigDraft] },
          { name: "AUTOSAR BSW", description: "嵌入式", merge_draft_ids: [bswOrigDraft] },
        ],
        verified_bridges: [],
        concept_merges: [
          { from_concept_id: "can-在-bsw-中的位置", into_concept_id: "can-总线", reason: "同义" },
        ],
      },
      overrides,
      { conceptToOriginalDraft, extraMerges },
    );

    const transformer = synth.concepts.find((c) => c.id === "transformer");
    const canBus = synth.concepts.find((c) => c.id === "can-总线");
    expect(transformer?.territory_id).toBe("territory_llm-架构");
    expect(canBus?.territory_id).toBe("territory_autosar-bsw");

    // Boilerplate must not appear as Frontier; bare todo must be contextualized
    expect(synth.frontiers.some((f) => f.label === "Original question" || f.label === "基本正确")).toBe(
      false,
    );
    const todoFrontier = synth.frontiers.find((f) => f.kind === "explicit_todo");
    expect(todoFrontier?.label).toBe("Todo · 残差连接归一化");
  });

  it("consolidates concepts via Pass 1.5, splits >18-concept continents recursively, builds L2 links, and contains child islands inside parent hull", () => {
    // Build a 24-concept continent with 2 distinct sub-clusters (12 + 12) plus a small 3-concept island
    const largeNodes: HoleDigestFile["nodes"] = [];
    for (let i = 0; i < 12; i += 1) {
      largeNodes.push({
        node_id: `mem_${i}`,
        hole_id: "h-big",
        thread_id: `h-big::th_mem_${Math.floor(i / 4)}`,
        content_hash: `hm_${i}`,
        created_at: "2026-11-01T10:00:00Z",
        raw_question: `Memory question ${i}`,
        selected_text: "",
        inquiry: {
          resolved_question: `Memory resolved ${i}`,
          thinking_step: "step",
          focus_concepts: [
            { canonical: `MemConcept_${i}`, aliases: [] },
            ...(i === 0 ? [{ canonical: "MemShard_dup", aliases: [] }] : []),
          ],
          mechanisms: [{ label: "缓存一致性", summary: "DMA 与 Cache 同步", evidence_quote: "q" }],
          inquiry_act: "mechanism_deepdive",
        },
        exposure: { introduced_concepts: [] },
      });
    }
    for (let i = 0; i < 12; i += 1) {
      largeNodes.push({
        node_id: `bus_${i}`,
        hole_id: "h-big",
        thread_id: `h-big::th_bus_${Math.floor(i / 4)}`,
        content_hash: `hb_${i}`,
        created_at: "2026-11-02T10:00:00Z",
        raw_question: `Bus question ${i}`,
        selected_text: "",
        inquiry: {
          resolved_question: `Bus resolved ${i}`,
          thinking_step: "step",
          focus_concepts: [{ canonical: `BusConcept_${i}`, aliases: [] }],
          mechanisms: [{ label: "总线主从仲裁", summary: "帧调度", evidence_quote: "q" }],
          inquiry_act: "mechanism_deepdive",
        },
        exposure: { introduced_concepts: [] },
      });
    }

    const bigDigest = makeHoleDigest({ holeId: "h-big", holeTitle: "Embedded Big", nodes: largeNodes });
    const consolidation = {
      merges: [{ from: "MemShard_dup", into: "MemConcept_0", reason: "合并伪碎片" }],
      abstract_tags: {
        "memconcept-0": ["存储层次与一致性", "异步解耦与中断"],
        "memconcept-4": ["存储层次与一致性"],
        "busconcept-0": ["总线通信与仲裁", "异步解耦与中断"],
        "busconcept-4": ["总线通信与仲裁"],
      },
      drop_noise_ids: [],
    };

    const draft = buildDraftAtlasGraph([bigDigest], emptyOverrides(), [], consolidation);
    expect(draft.concepts.some((c) => c.canonical === "MemShard_dup")).toBe(false);
    expect(draft.concepts.find((c) => c.id === "memconcept-0")?.abstract_tags).toContain("存储层次与一致性");

    const synth = applyPass2Synthesis(
      draft,
      {
        territories: [
          {
            name: "嵌入式大模型领地",
            description: "大领地",
            merge_draft_ids: draft.draftTerritories.map((d) => d.id),
          },
        ],
        verified_bridges: [],
        concept_merges: [],
      },
      emptyOverrides(),
    );

    const root = synth.territories.find((t) => t.depth === 0);
    const leaves = synth.territories.filter((t) => t.is_leaf);
    expect(root?.is_leaf).toBe(false);
    expect(leaves.length).toBeGreaterThanOrEqual(2);

    const firstLeaf = leaves[0]!;
    const subApplied = applySubTerritorySynthesis(
      synth.territories,
      synth.concepts,
      [
        {
          sub_territories: [
            {
              draft_id: firstLeaf.id,
              name: "专题子岛 A",
              description: "测试子岛",
              causal_spine: firstLeaf.concept_ids.slice(0, 3).map((cid, idx) => ({
                concept_id: cid,
                role_label: `环节 ${idx + 1}`,
                causal_link_to_next: idx < 2 ? "驱动下一步" : undefined,
              })),
            },
          ],
        },
      ],
      emptyOverrides(),
    );

    const links = buildLocalLinks(subApplied.concepts, subApplied.territories);
    expect(links.length).toBeGreaterThan(0);
    expect(links.some((l) => l.kind === "causal_neighbor" && l.breadth === "low")).toBe(true);
    expect(links.some((l) => l.kind === "shared_abstract_tag")).toBe(true);

    const layout = computeGeographicLayout({
      territories: subApplied.territories,
      concepts: subApplied.concepts,
      bridges: synth.bridges,
      frontiers: synth.frontiers,
    });
    const rootLayout = layout.territories[root!.id]!;
    for (const leaf of leaves) {
      const lLayout = layout.territories[leaf.id]!;
      const dist = Math.hypot(lLayout.x - rootLayout.x, lLayout.y - rootLayout.y);
      expect(dist).toBeLessThan(rootLayout.radius);
    }

    const briefed = applyFrontierBriefings(
      [
        {
          id: "frontier::reg",
          kind: "unexplored_mention",
          concept_id: "reg",
          label: "寄存器",
          territory_id: firstLeaf.id,
          anchor_concept_ids: [],
          status: "frontier",
          branch_count: 2,
          hole_count: 2,
          score: 5,
          reason: "raw",
          suggested_questions: [],
          curated_by_llm: false,
          mentions: [],
        },
        {
          id: "frontier::ahb",
          kind: "unexplored_mention",
          concept_id: "ahb",
          label: "AHB",
          territory_id: firstLeaf.id,
          anchor_concept_ids: [],
          status: "frontier",
          branch_count: 2,
          hole_count: 2,
          score: 6,
          reason: "raw",
          suggested_questions: [],
          curated_by_llm: false,
          mentions: [],
        },
      ],
      subApplied.territories,
      subApplied.concepts,
      {
        frontiers: [
          {
            id: "frontier::reg",
            keep: false,
            context_overview: "太泛",
            why_frontier: "无",
            suggested_questions: [],
          },
          {
            id: "frontier::ahb",
            keep: true,
            refined_label: "AHB/APB 总线",
            context_overview: "出现在 DMA 与外设配置上下文中",
            why_frontier: "连接内存搬运与外设寄存器访问",
            suggested_questions: ["AHB 与 APB 如何桥接？"],
          },
        ],
      },
    );
    expect(briefed.frontiers.length).toBe(1);
    expect(briefed.frontiers[0]?.label).toBe("AHB/APB 总线");
    expect(briefed.frontiers[0]?.curated_by_llm).toBe(true);
  });
});
