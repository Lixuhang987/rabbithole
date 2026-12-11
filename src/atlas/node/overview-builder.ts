import { buildContinentOverviewPrompt, type ContinentOverviewPromptInput } from "../core/prompts.js";
import { queryAtlas } from "../core/query.js";
import type {
  AtlasIndex,
  AtlasRules,
  Continent,
  FrontierItem,
  HoleDigestFile,
  SharedConcept,
  TopicModule,
} from "../core/schema.js";
import type { AtlasModelPort } from "./bridge-model-port.js";
import type { AtlasStore } from "./store.js";

export async function buildOverviewInputFromGraph(params: {
  store: AtlasStore;
  index: AtlasIndex;
  digests: HoleDigestFile[];
  continent: Continent;
  previousMarkdown?: string;
}): Promise<{
  promptInput: ContinentOverviewPromptInput;
  recallLog: Continent["recall_log"];
}> {
  const { store, index, digests, continent, previousMarkdown } = params;
  const queryText = continent.scope_prompt || `${continent.title} ${continent.description}`;
  const recall = queryAtlas(index, digests, {
    query: queryText,
    ...(continent.anchor_hole_id ? { anchorHoleId: continent.anchor_hole_id } : {}),
    maxConcepts: 18,
    maxSourceRefs: 20,
    maxExcerptTargets: 6,
  });

  const contModules = index.modules.filter((m) => continent.module_ids.includes(m.id));
  const mergedModules = new Map<string, TopicModule>();
  for (const m of [...contModules, ...recall.modules]) {
    if (!mergedModules.has(m.id)) mergedModules.set(m.id, m);
  }

  const contConcepts = index.concepts.filter((c) => continent.concept_ids.includes(c.id));
  const mergedConcepts = new Map<string, SharedConcept>();
  for (const c of [...recall.concepts, ...contConcepts]) {
    if (!mergedConcepts.has(c.id)) mergedConcepts.set(c.id, c);
  }

  const conceptById = new Map(index.concepts.map((c) => [c.id, c]));
  const continentTitleById = new Map(index.continents.map((c) => [c.id, c.title]));

  const modulesList = [...mergedModules.values()].slice(0, 8).map((m) => ({
    name: m.name,
    one_liner: m.one_liner,
    causal_spine: m.causal_spine.map(
      (s) => `${conceptById.get(s.concept_id)?.canonical ?? s.concept_id} (${s.role_label})`,
    ),
  }));

  const conceptsList = [...mergedConcepts.values()].slice(0, 18).map((c) => ({
    canonical: c.canonical,
    other_continents: c.continent_ids
      .filter((cid) => cid !== continent.id)
      .map((cid) => continentTitleById.get(cid) ?? cid),
    mechanisms: c.mechanisms.slice(0, 2).map((m) => `${m.label}: ${m.summary}`),
    questions: c.inquiry_evidence.slice(0, 3).map((e) => ({
      hole_id: e.hole_id,
      hole_title: e.hole_title,
      node_id: e.node_id,
      question: e.resolved_question,
    })),
  }));

  const refMap = new Map<string, (typeof recall.source_refs)[number]>();
  for (const r of [...recall.source_refs, ...continent.source_node_refs]) {
    refMap.set(`${r.hole_id}::${r.node_id}`, r);
  }
  const sourceRefs = [...refMap.values()].slice(0, 20);
  const rawExcerpts = await store.loadRawNodeExcerpts(sourceRefs.slice(0, 6));

  const contFrontiers = index.frontiers.filter((f) => continent.frontier_ids.includes(f.id));
  const mergedFrontiers = new Map<string, FrontierItem>();
  for (const f of [...recall.frontiers, ...contFrontiers]) {
    if (!mergedFrontiers.has(f.id)) mergedFrontiers.set(f.id, f);
  }

  return {
    promptInput: {
      continent_title: continent.title,
      scope_prompt: queryText,
      origin: continent.origin,
      modules: modulesList,
      concepts: conceptsList,
      raw_excerpts: rawExcerpts,
      frontiers: [...mergedFrontiers.values()].slice(0, 6).map((f) => ({
        label: f.label,
        ...(f.why_frontier ? { why_frontier: f.why_frontier } : {}),
        suggested_questions: f.suggested_questions,
      })),
      ...(previousMarkdown ? { previous_markdown: previousMarkdown } : {}),
      source_refs: sourceRefs,
    },
    recallLog: recall.recall_log,
  };
}

export function buildFallbackOverviewMarkdown(input: ContinentOverviewPromptInput): string {
  const lines: string[] = [`# ${input.continent_title}`, "", input.scope_prompt, ""];
  if (input.modules.length > 0) {
    lines.push("## 专题结构与因果主线", "");
    for (const m of input.modules) {
      lines.push(`### ${m.name}`, m.one_liner);
      if (m.causal_spine.length > 0) {
        lines.push(`- 因果主线：${m.causal_spine.join(" → ")}`);
      }
      lines.push("");
    }
  }
  if (input.concepts.length > 0) {
    lines.push("## 核心共享概念与历史探索足迹", "");
    for (const c of input.concepts.slice(0, 10)) {
      const bridgeNote =
        c.other_continents.length > 0 ? `（跨大陆桥接：${c.other_continents.join("、")}）` : "";
      lines.push(`- **${c.canonical}**${bridgeNote}`);
      for (const q of c.questions.slice(0, 2)) {
        lines.push(`  - [↗ ${q.question}](atlas-node://${q.hole_id}/${q.node_id})`);
      }
    }
    lines.push("");
  }
  if (input.frontiers.length > 0) {
    lines.push("## 待展开的探索边界（Frontier）", "");
    for (const f of input.frontiers) {
      lines.push(`- **${f.label}**：${f.why_frontier ?? "尚未深入追问的边界概念。"}`);
    }
  }
  return lines.join("\n").trim();
}

export async function generateOverviewMarkdown(params: {
  modelPort: AtlasModelPort | null;
  promptInput: ContinentOverviewPromptInput;
  rules: AtlasRules;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}): Promise<string> {
  if (!params.modelPort) {
    return buildFallbackOverviewMarkdown(params.promptInput);
  }
  const bundle = buildContinentOverviewPrompt(params.promptInput, params.rules);
  if (params.modelPort.completeText) {
    const out = await params.modelPort.completeText({
      system: bundle.system,
      user: bundle.user,
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.onDelta ? { onDelta: params.onDelta } : {}),
    });
    return out.trim() || buildFallbackOverviewMarkdown(params.promptInput);
  }
  const out = await params.modelPort.completeJson({
    system: bundle.system,
    user: bundle.user,
    ...(params.signal ? { signal: params.signal } : {}),
  });
  return out.trim() || buildFallbackOverviewMarkdown(params.promptInput);
}
