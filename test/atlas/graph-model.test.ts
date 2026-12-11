import { describe, expect, it } from "vitest";
import { ATLAS_V3_SCHEMA_VERSION, type AtlasIndex } from "../../src/atlas/core/schema.js";
import {
  buildAtlasGraphModel,
  conceptGraphId,
  frontierGraphId,
  moduleGraphId,
} from "../../src/atlas/ui/graph/graph-model.js";

function makeSampleIndex(): AtlasIndex {
  return {
    schema_version: ATLAS_V3_SCHEMA_VERSION,
    generated_at: "2026-12-11T00:00:00Z",
    compiler_signature: "test",
    stats: {
      hole_count: 2,
      node_count: 10,
      thread_count: 3,
      continent_count: 2,
      module_count: 2,
      explored_concept_count: 3,
      shared_bridge_concept_count: 1,
      revisited_concept_count: 1,
      lateral_link_count: 1,
      frontier_count: 2,
      todo_count: 0,
    },
    continents: [
      {
        id: "cont-os",
        title: "操作系统与中断",
        description: "",
        origin: "auto_continent",
        scope_prompt: "",
        pinned: false,
        color_index: 0,
        module_ids: ["mod-irq"],
        concept_ids: ["c-irq", "c-prio"],
        frontier_ids: ["f-wcet"],
        hole_ids: ["h1"],
        source_node_refs: [],
        source_signature: "",
        document_markdown: "",
        updated_at: "2026-12-11T00:00:00Z",
      },
      {
        id: "cont-net",
        title: "网络调度",
        description: "",
        origin: "auto_continent",
        scope_prompt: "",
        pinned: false,
        color_index: 1,
        module_ids: ["mod-qos"],
        concept_ids: ["c-prio", "c-qos"],
        frontier_ids: ["f-dismissed"],
        hole_ids: ["h2"],
        source_node_refs: [],
        source_signature: "",
        document_markdown: "",
        updated_at: "2026-12-11T00:00:00Z",
      },
    ],
    modules: [
      {
        id: "mod-irq",
        name: "中断向量机制",
        one_liner: "中断分发",
        continent_ids: ["cont-os"],
        concept_ids: ["c-irq", "c-prio"],
        frontier_ids: ["f-wcet"],
        hole_ids: ["h1"],
        causal_spine: [],
      },
      {
        id: "mod-qos",
        name: "流量优先级队列",
        one_liner: "队列调度",
        continent_ids: ["cont-net"],
        concept_ids: ["c-prio", "c-qos"],
        frontier_ids: [],
        hole_ids: ["h2"],
        causal_spine: [],
      },
    ],
    concepts: [
      {
        id: "c-irq",
        canonical: "中断向量表",
        aliases: [],
        continent_ids: ["cont-os"],
        module_ids: ["mod-irq"],
        convergence_count: 1,
        status: "explored",
        is_generic_territory_tag: false,
        engagement_score: 5,
        abstract_tags: [],
        importance_tier: "standard",
        revisit: {
          is_revisited: false,
          distinct_holes: 1,
          distinct_days: 1,
          span_days: 0,
          has_forgotten_signal: false,
          has_correction_signal: false,
        },
        inquiry_evidence: [],
        exposure_evidence: [],
        mechanisms: [],
      },
      {
        id: "c-prio",
        canonical: "优先级仲裁",
        aliases: [],
        continent_ids: ["cont-os", "cont-net"],
        module_ids: ["mod-irq", "mod-qos"],
        convergence_count: 2,
        status: "explored",
        is_generic_territory_tag: false,
        engagement_score: 9,
        abstract_tags: [],
        importance_tier: "hub",
        revisit: {
          is_revisited: true,
          distinct_holes: 2,
          distinct_days: 2,
          span_days: 3,
          has_forgotten_signal: false,
          has_correction_signal: false,
        },
        inquiry_evidence: [],
        exposure_evidence: [],
        mechanisms: [],
      },
      {
        id: "c-qos",
        canonical: "WFQ 调度",
        aliases: [],
        continent_ids: ["cont-net"],
        module_ids: ["mod-qos"],
        convergence_count: 1,
        status: "explored",
        is_generic_territory_tag: false,
        engagement_score: 4,
        abstract_tags: [],
        importance_tier: "standard",
        revisit: {
          is_revisited: false,
          distinct_holes: 1,
          distinct_days: 1,
          span_days: 0,
          has_forgotten_signal: false,
          has_correction_signal: false,
        },
        inquiry_evidence: [],
        exposure_evidence: [],
        mechanisms: [],
      },
    ],
    lateral_links: [
      {
        id: "lat-1",
        source_concept_id: "c-irq",
        target_concept_id: "c-prio",
        kind: "causal",
        label: "触发仲裁",
        explanation: "中断触发优先级仲裁",
        weight: 0.9,
        verified_by_llm: true,
      },
    ],
    retrieval_links: [
      {
        id: "ret-dup",
        source_concept_id: "c-irq",
        target_concept_id: "c-prio",
        kind: "same_thread",
        weight: 0.8,
      },
      {
        id: "ret-unique",
        source_concept_id: "c-prio",
        target_concept_id: "c-qos",
        kind: "shared_abstract_tag",
        weight: 0.7,
      },
    ],
    frontiers: [
      {
        id: "f-wcet",
        kind: "unexplored_mention",
        concept_id: "wcet",
        label: "WCET 分析",
        continent_ids: ["cont-os"],
        module_ids: ["mod-irq"],
        anchor_concept_ids: ["c-irq"],
        status: "frontier",
        branch_count: 1,
        hole_count: 1,
        score: 5,
        reason: "高频提及",
        suggested_questions: [],
        curated_by_llm: true,
        mentions: [],
      },
      {
        id: "f-dismissed",
        kind: "unexplored_mention",
        concept_id: "old",
        label: "已忽略边界",
        continent_ids: ["cont-net"],
        module_ids: ["mod-qos"],
        anchor_concept_ids: ["c-qos"],
        status: "dismissed",
        branch_count: 1,
        hole_count: 1,
        score: 1,
        reason: "",
        suggested_questions: [],
        curated_by_llm: false,
        mentions: [],
      },
    ],
    threads: [],
    layout: {
      schema_version: ATLAS_V3_SCHEMA_VERSION,
      continents: {},
      modules: {},
      concepts: {},
      frontiers: {},
    },
  };
}

describe("buildAtlasGraphModel", () => {
  it("never emits Continent nodes and renders Concepts, Modules, and active Frontiers by default", () => {
    const model = buildAtlasGraphModel({
      index: makeSampleIndex(),
      continentFilterId: null,
      filterMode: "isolate",
    });

    const ids = new Set(model.nodes.map((n) => n.id));
    expect(ids.has(conceptGraphId("c-irq"))).toBe(true);
    expect(ids.has(conceptGraphId("c-prio"))).toBe(true);
    expect(ids.has(conceptGraphId("c-qos"))).toBe(true);
    expect(ids.has(moduleGraphId("mod-irq"))).toBe(true);
    expect(ids.has(moduleGraphId("mod-qos"))).toBe(true);
    expect(ids.has(frontierGraphId("f-wcet"))).toBe(true);
    expect(ids.has(frontierGraphId("f-dismissed"))).toBe(false);
    expect(
      model.nodes.every((n) => n.kind === "concept" || n.kind === "module" || n.kind === "frontier"),
    ).toBe(true);
    expect(model.continentHighlightIds).toBeNull();
  });

  it("deduplicates retrieval_links against existing lateral_links", () => {
    const model = buildAtlasGraphModel({
      index: makeSampleIndex(),
      continentFilterId: null,
      filterMode: "isolate",
    });
    const retrievalEdges = model.edges.filter((e) => e.kind === "retrieval");
    expect(retrievalEdges).toHaveLength(1);
    expect(retrievalEdges[0]?.id).toBe("ret:ret-unique");
  });

  it("isolates nodes and edges when Continent filterMode is isolate", () => {
    const model = buildAtlasGraphModel({
      index: makeSampleIndex(),
      continentFilterId: "cont-os",
      filterMode: "isolate",
    });
    const ids = new Set(model.nodes.map((n) => n.id));
    expect(ids).toEqual(
      new Set([
        conceptGraphId("c-irq"),
        conceptGraphId("c-prio"),
        moduleGraphId("mod-irq"),
        frontierGraphId("f-wcet"),
      ]),
    );
    expect(model.edges.every((e) => ids.has(e.sourceId) && ids.has(e.targetId))).toBe(true);
    expect(model.continentHighlightIds).toBeNull();
  });

  it("keeps full nebula and marks continentHighlightIds when filterMode is highlight", () => {
    const model = buildAtlasGraphModel({
      index: makeSampleIndex(),
      continentFilterId: "cont-os",
      filterMode: "highlight",
    });
    expect(model.nodes).toHaveLength(6);
    expect(model.continentHighlightIds).toEqual(
      new Set([
        conceptGraphId("c-irq"),
        conceptGraphId("c-prio"),
        moduleGraphId("mod-irq"),
        frontierGraphId("f-wcet"),
      ]),
    );
  });
});
