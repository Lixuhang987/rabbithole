import { describe, expect, it } from "vitest";
import { computeConvergenceDagLayout } from "../../src/atlas/core/layout.js";
import {
  applyDagPass2Synthesis,
  applyFrontierBriefings,
  applyModuleSpines,
  buildDraftDagGraph,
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
              { canonical: "激活函数", role: "prerequisite", evidence_quote: "激活函数" },
              { canonical: "LayerNorm", role: "extension", evidence_quote: "LayerNorm 用于稳定训练" },
            ],
          },
        ],
      }),
      thread!,
    );

    expect(parsed.nodes[0]?.inquiry.focus_concepts.map((c) => c.canonical)).toEqual(["激活函数"]);
    expect(parsed.nodes[0]?.exposure.introduced_concepts.map((c) => c.canonical)).toEqual(["LayerNorm"]);
  });
});

describe("3-tier DAG linker, multi-parent reuse, and convergence bridge layout", () => {
  it("supports multi-parent TopicModules, shared bridge concepts, and 3-kind lateral links", () => {
    const d1 = makeHoleDigest({
      holeId: "h-interrupt",
      holeTitle: "中断路由与嵌入式",
      nodes: [
        {
          node_id: "n1",
          hole_id: "h-interrupt",
          thread_id: "h-interrupt::t1",
          content_hash: "hash-11111111",
          created_at: "2026-11-01T10:00:00Z",
          raw_question: "SRN 和 MCU 中断如何配合？",
          selected_text: "",
          inquiry: {
            resolved_question: "SRN 和 MCU 中断如何配合？",
            thinking_step: "理解硬件中断路由",
            focus_concepts: [
              { canonical: "MCU", aliases: [] },
              { canonical: "SRN", aliases: ["Service Request Node"] },
            ],
            mechanisms: [
              {
                label: "外设触发线经 SRN 仲裁后送入 CPU",
                summary: "每个外设连接中断路由器 SRN。",
                evidence_quote: "SRN 仲裁",
              },
            ],
            inquiry_act: "mechanism_deepdive",
          },
          exposure: {
            introduced_concepts: [
              { canonical: "WCET", aliases: [], role: "extension", evidence_quote: "影响 WCET" },
            ],
          },
        },
      ],
    });

    const d2 = makeHoleDigest({
      holeId: "h-osek",
      holeTitle: "OSEK 与并发优先级",
      nodes: [
        {
          node_id: "n2",
          hole_id: "h-osek",
          thread_id: "h-osek::t1",
          content_hash: "hash-22222222",
          created_at: "2026-11-05T10:00:00Z",
          raw_question: "优先级继承和优先级天花板有什么区别？",
          selected_text: "",
          inquiry: {
            resolved_question: "优先级继承和优先级天花板有什么区别？",
            thinking_step: "对比并发同步策略",
            focus_concepts: [
              { canonical: "优先级天花板", aliases: ["Priority Ceiling"] },
              { canonical: "优先级继承", aliases: ["Priority Inheritance"] },
            ],
            mechanisms: [
              {
                label: "天花板消除死锁与多次阻塞",
                summary: "进入临界区直接抬升至最高访问者优先级。",
                evidence_quote: "优先级天花板",
              },
            ],
            inquiry_act: "mechanism_deepdive",
          },
          exposure: {
            introduced_concepts: [
              { canonical: "WCET", aliases: [], role: "extension", evidence_quote: "WCET 上界" },
            ],
          },
        },
      ],
    });

    const draft = buildDraftDagGraph([d1, d2], emptyOverrides());
    expect(draft.draftModules.length).toBeGreaterThanOrEqual(2);
    expect(draft.frontiers.some((f) => f.label === "WCET")).toBe(true);

    const mod0 = draft.draftModules[0]!;
    const mod1 = draft.draftModules[1]!;

    const dag = applyDagPass2Synthesis(
      draft,
      {
        continents: [
          {
            title: "硬件中断机制",
            description: "外设与中断路由器。",
            module_ids: [mod0.id],
            extra_concept_ids: ["mcu"],
          },
          {
            title: "并发与实时调度",
            description: "优先级策略与同步。",
            module_ids: [mod0.id, mod1.id], // Multi-parent reuse of mod0!
            extra_concept_ids: ["mcu"], // Multi-Continent reuse of MCU!
          },
        ],
        concept_merges: [],
        lateral_links: [
          {
            source_concept_id: "优先级继承",
            target_concept_id: "优先级天花板",
            kind: "contrast",
            label: "阻塞上界对比",
            explanation: "优先级天花板防止死锁与多次阻塞。",
            strength: 0.9,
          },
        ],
      },
      emptyOverrides(),
    );

    const reusedModule = dag.modules.find((m) => m.id === mod0.id)!;
    expect(reusedModule.continent_ids.length).toBe(2);

    const mcu = dag.concepts.find((c) => c.id === "mcu")!;
    expect(mcu.convergence_count).toBe(2);

    const spined = applyModuleSpines(dag.modules, dag.concepts, dag.lateral_links, {
      modules: [
        {
          module_id: mod0.id,
          name: "硬件中断路由",
          one_liner: "外设通过 SRN 到 MCU",
          causal_spine: [
            { concept_id: "srn", role_label: "硬件仲裁", causal_link_to_next: "触发 CPU 中断" },
            { concept_id: "mcu", role_label: "执行响应" },
          ],
        },
      ],
    });

    expect(spined.lateral_links.some((l) => l.kind === "causal")).toBe(true);
    expect(spined.lateral_links.some((l) => l.kind === "contrast")).toBe(true);

    const curated = applyFrontierBriefings(draft.frontiers, dag.continents, spined.modules, spined.concepts, {
      frontiers: [
        {
          id: "frontier::wcet",
          keep: true,
          refined_label: "WCET 最坏执行时间",
          context_overview: "在中断与并发探索中多次出现。",
          why_frontier: "连接中断阻塞与实时调度上界分析。",
          suggested_questions: ["关中断与优先级天花板如何影响 WCET？"],
        },
      ],
    });

    const layout = computeConvergenceDagLayout({
      continents: curated.continents,
      modules: curated.modules,
      concepts: spined.concepts,
      frontiers: curated.frontiers,
    });

    for (const pos of [
      ...Object.values(layout.continents),
      ...Object.values(layout.modules),
      ...Object.values(layout.concepts),
      ...Object.values(layout.frontiers),
    ]) {
      expect(Number.isFinite(pos.x)).toBe(true);
      expect(Number.isFinite(pos.y)).toBe(true);
      expect(pos.r).toBeGreaterThan(0);
    }

    // Bridge concept (MCU, convergence_count = 2) sits between Continents (negative Y) and local concepts
    expect(layout.continents[curated.continents[0]!.id]!.y).toBeLessThan(layout.modules[mod0.id]!.y);
    expect(layout.modules[mod0.id]!.y).toBeLessThan(layout.concepts.mcu!.y);

    // Respects blocked_bridges override
    const blockedOverrides = {
      ...emptyOverrides(),
      blocked_bridges: [
        {
          bridge_key: canonicalBridgeKey("优先级继承", "优先级天花板"),
          created_at: "2026-11-11T00:00:00Z",
        },
      ],
    };
    const filteredDag = applyDagPass2Synthesis(
      draft,
      {
        continents: [{ title: "并发", description: "测试", module_ids: [mod1.id], extra_concept_ids: [] }],
        concept_merges: [],
        lateral_links: [
          {
            source_concept_id: "优先级继承",
            target_concept_id: "优先级天花板",
            kind: "contrast",
            label: "阻塞上界对比",
            explanation: "优先级天花板防止死锁与多次阻塞。",
            strength: 0.9,
          },
        ],
      },
      blockedOverrides,
    );
    expect(filteredDag.lateral_links.length).toBe(0);
  });
});
