import { computeConvergenceDagLayout } from "../core/layout.js";
import { applyDagPass2Synthesis, buildDraftDagGraph, computeAtlasStats } from "../core/linker.js";
import {
  buildContinentSteeringPrompt,
  type DagModuleInput,
  parseContinentSteeringResponse,
} from "../core/prompts.js";
import { queryAtlas } from "../core/query.js";
import { type AtlasIndex, type AtlasRules, type Continent, fnv1aHex } from "../core/schema.js";
import type { AtlasModelPort } from "./bridge-model-port.js";
import { compileLearningAtlas } from "./compiler.js";
import { buildOverviewInputFromGraph, generateOverviewMarkdown } from "./overview-builder.js";
import type { AtlasStore } from "./store.js";

export type GlobalAskStage = "syncing" | "retrieving" | "generating" | "done";

export interface GlobalAskProgress {
  stage: GlobalAskStage;
  message: string;
  delta?: string;
}

export async function runGlobalAsk(params: {
  store: AtlasStore;
  /** Used for incremental graph sync (Pass 1 / 1.5 / 2B / 2C) if any holes changed. */
  syncPort: AtlasModelPort | null;
  /** Optional strong port for Pass 2A DAG structure during incremental sync. */
  strongSyncPort?: AtlasModelPort | null;
  /** Used to generate the Continent overview (in Bridge: inherits active folder cwd + all tools). */
  overviewPort: AtlasModelPort | null;
  question: string;
  anchorHoleId?: string;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: GlobalAskProgress) => void;
}): Promise<{
  continent: Continent;
  index: AtlasIndex;
  recallCount: number;
}> {
  const { store, syncPort, strongSyncPort, overviewPort, question, anchorHoleId, signal, onProgress } =
    params;
  const cleanQ = question.trim();
  if (!cleanQ) throw new Error("Global Ask question cannot be empty.");

  // Stage 1: Normal incremental compile up to shared concept & module DAG (syncGraphOnly: true)
  onProgress?.({ stage: "syncing", message: "正在增量同步最新画布脉络与共享概念图谱..." });
  const compiled = await compileLearningAtlas({
    store,
    modelPort: syncPort,
    strongModelPort: strongSyncPort ?? syncPort,
    mode: syncPort ? "incremental" : "local-only",
    syncGraphOnly: true,
    concurrency: params.concurrency ?? 3,
    ...(signal ? { signal } : {}),
  });

  signal?.throwIfAborted();
  onProgress?.({ stage: "retrieving", message: "正在跨分支与跨画布检索相关认知足迹..." });

  const [digests, rules] = await Promise.all([store.loadAllDigests(), store.loadRules()]);
  const recall = queryAtlas(compiled.index, digests, {
    query: cleanQ,
    ...(anchorHoleId ? { anchorHoleId } : {}),
    maxConcepts: 16,
    maxSourceRefs: 20,
    maxExcerptTargets: 6,
  });

  await store.appendRecallLog({
    kind: "global_ask",
    question: cleanQ,
    anchor_hole_id: anchorHoleId ?? null,
    ...recall.recall_log,
  });

  const continentId = `ask_${fnv1aHex(`${cleanQ}:${Date.now()}`).slice(0, 10)}`;
  const rawTitle = cleanQ.replace(/[？?。！!]+$/g, "").trim();
  const title = rawTitle.length > 32 ? `${rawTitle.slice(0, 31)}…` : rawTitle;
  const now = new Date().toISOString();

  const draftContinent: Continent = {
    id: continentId,
    title,
    description: cleanQ,
    origin: "user_global_ask",
    scope_prompt: cleanQ,
    pinned: true,
    color_index: compiled.index.continents.length % 8,
    module_ids: recall.modules.map((m) => m.id),
    concept_ids: recall.concepts.map((c) => c.id),
    frontier_ids: recall.frontiers.map((f) => f.id),
    hole_ids: [...new Set(recall.source_refs.map((r) => r.hole_id))],
    source_node_refs: recall.source_refs,
    source_signature: fnv1aHex(
      recall.source_refs.map((r) => `${r.hole_id}:${r.node_id}:${r.content_hash}`).join("|"),
    ),
    document_markdown: "",
    updated_at: now,
    ...(anchorHoleId ? { anchor_hole_id: anchorHoleId } : {}),
    recall_log: recall.recall_log,
  };

  signal?.throwIfAborted();
  onProgress?.({ stage: "generating", message: "正在综合全库探索记录生成 Continent overview..." });

  const { promptInput } = await buildOverviewInputFromGraph({
    store,
    index: compiled.index,
    digests,
    continent: draftContinent,
  });

  const markdown = await generateOverviewMarkdown({
    modelPort: overviewPort,
    promptInput,
    rules,
    ...(signal ? { signal } : {}),
    onDelta: (delta) => onProgress?.({ stage: "generating", message: "正在流式生成大陆综合文档...", delta }),
  });

  const headingMatch = /^#\s+(.+)$/m.exec(markdown);
  const finalTitle = headingMatch?.[1]?.trim().slice(0, 64) || title;

  const finalContinent: Continent = {
    ...draftContinent,
    title: finalTitle,
    document_markdown: markdown,
    updated_at: new Date().toISOString(),
  };

  await store.saveContinent(finalContinent);

  // Attach new pinned Continent into the DAG index & layout
  const updatedIndex = attachContinentToIndex(compiled.index, finalContinent);
  await Promise.all([store.saveIndex(updatedIndex), store.saveLayout(updatedIndex.layout)]);

  onProgress?.({ stage: "done", message: `已生成大陆总览：${finalContinent.title}` });

  return {
    continent: finalContinent,
    index: updatedIndex,
    recallCount: recall.source_refs.length,
  };
}

export async function evolveContinent(params: {
  store: AtlasStore;
  syncPort: AtlasModelPort | null;
  strongSyncPort?: AtlasModelPort | null;
  overviewPort: AtlasModelPort | null;
  continentId: string;
  signal?: AbortSignal;
  onProgress?: (progress: GlobalAskProgress) => void;
}): Promise<{ continent: Continent; index: AtlasIndex }> {
  const { store, syncPort, strongSyncPort, overviewPort, continentId, signal, onProgress } = params;
  const existing = await store.loadContinent(continentId);
  if (!existing) throw new Error(`Continent "${continentId}" not found.`);

  onProgress?.({ stage: "syncing", message: "正在增量同步最新画布脉络..." });
  const compiled = await compileLearningAtlas({
    store,
    modelPort: syncPort,
    strongModelPort: strongSyncPort ?? syncPort,
    mode: syncPort ? "incremental" : "local-only",
    syncGraphOnly: true,
    ...(signal ? { signal } : {}),
  });

  signal?.throwIfAborted();
  onProgress?.({ stage: "retrieving", message: "正在检索最新相关事实源..." });
  const [digests, rules] = await Promise.all([store.loadAllDigests(), store.loadRules()]);

  const { promptInput, recallLog } = await buildOverviewInputFromGraph({
    store,
    index: compiled.index,
    digests,
    continent: existing,
    ...(existing.document_markdown ? { previousMarkdown: existing.document_markdown } : {}),
  });

  signal?.throwIfAborted();
  onProgress?.({ stage: "generating", message: "正在基于旧版与新事实演进替换 Continent overview..." });
  const markdown = await generateOverviewMarkdown({
    modelPort: overviewPort,
    promptInput,
    rules,
    ...(signal ? { signal } : {}),
    onDelta: (delta) => onProgress?.({ stage: "generating", message: "正在演进文档...", delta }),
  });

  const evolved: Continent = {
    ...existing,
    document_markdown: markdown,
    source_node_refs: promptInput.source_refs,
    source_signature: fnv1aHex(
      promptInput.source_refs.map((r) => `${r.hole_id}:${r.node_id}:${r.content_hash}`).join("|"),
    ),
    updated_at: new Date().toISOString(),
    recall_log: recallLog,
  };

  await store.saveContinent(evolved);
  const updatedIndex = attachContinentToIndex(compiled.index, evolved);
  await Promise.all([store.saveIndex(updatedIndex), store.saveLayout(updatedIndex.layout)]);
  onProgress?.({ stage: "done", message: `已演进更新：${evolved.title}` });

  return { continent: evolved, index: updatedIndex };
}

export async function steerContinents(params: {
  store: AtlasStore;
  modelPort: AtlasModelPort | null;
  instruction: string;
  signal?: AbortSignal;
}): Promise<{ index: AtlasIndex; addedRule: string | null }> {
  const { store, modelPort, instruction, signal } = params;
  const cleanInst = instruction.trim();
  if (!cleanInst) throw new Error("Steering instruction cannot be empty.");

  const [index, digests, overrides, rules, savedContinents] = await Promise.all([
    store.loadIndex(),
    store.loadAllDigests(),
    store.loadOverrides(),
    store.loadRules(),
    store.loadAllContinents(),
  ]);
  if (!index) throw new Error("Atlas index not found. Compile Atlas first.");

  const pinnedContinents = savedContinents.filter((c) => c.pinned);
  const moduleInputs: DagModuleInput[] = index.modules.map((m) => ({
    module_id: m.id,
    hole_titles: m.hole_ids.slice(0, 4),
    folder_names: [],
    top_concepts: m.concept_ids
      .map((cid) => index.concepts.find((c) => c.id === cid))
      .filter((c): c is NonNullable<typeof c> => Boolean(c))
      .slice(0, 8)
      .map((c) => ({
        id: c.id,
        canonical: c.canonical,
        inquiry_count: c.inquiry_evidence.length,
        mechanisms: c.mechanisms.slice(0, 3),
      })),
  }));

  let steeredContinents: Array<{
    title: string;
    description: string;
    module_ids: string[];
    extra_concept_ids: string[];
  }> = [];
  let addedRule: string | null = null;

  if (modelPort) {
    const prompt = buildContinentSteeringPrompt(
      cleanInst,
      index.continents.map((c) => ({
        title: c.title,
        description: c.description,
        pinned: c.pinned,
        module_ids: c.module_ids,
      })),
      moduleInputs,
      rules,
    );
    const raw = await modelPort.completeJson({
      system: prompt.system,
      user: prompt.user,
      ...(signal ? { signal } : {}),
    });
    const parsed = parseContinentSteeringResponse(raw);
    steeredContinents = parsed.continents;
    if (parsed.rule_text) {
      addedRule = parsed.rule_text;
      const nextRules: AtlasRules = {
        ...rules,
        territory_rules: [
          ...rules.territory_rules,
          {
            id: `steer_${fnv1aHex(parsed.rule_text).slice(0, 8)}`,
            text: parsed.rule_text,
            enabled: true,
            updated_at: new Date().toISOString(),
          },
        ].slice(-rules.max_per_scope),
      };
      await store.saveRules(nextRules);
    }
  } else {
    steeredContinents = index.continents
      .filter((c) => !c.pinned)
      .map((c) => ({
        title: c.title,
        description: c.description,
        module_ids: c.module_ids,
        extra_concept_ids: [],
      }));
  }

  const draft = buildDraftDagGraph(
    digests,
    overrides,
    [],
    undefined,
    pinnedContinents.map((c) => ({ title: c.title, scope_prompt: c.scope_prompt })),
  );
  const dagApplied = applyDagPass2Synthesis(
    draft,
    {
      continents: steeredContinents,
      concept_merges: [],
      lateral_links: index.lateral_links
        .filter((l) => l.kind === "contrast" || l.kind === "resonance")
        .map((l) => ({
          source_concept_id: l.source_concept_id,
          target_concept_id: l.target_concept_id,
          kind: l.kind as "contrast" | "resonance",
          label: l.label,
          explanation: l.explanation,
          strength: Math.min(1, Math.max(0.4, l.weight)),
        })),
    },
    overrides,
    pinnedContinents,
  );

  // Preserve overviews for unchanged continents and regenerate changed non-pinned continents
  const oldById = new Map(savedContinents.map((c) => [c.id, c]));
  const updatedContinents: Continent[] = [];
  for (const cont of dagApplied.continents) {
    if (cont.pinned) {
      updatedContinents.push(cont);
      continue;
    }
    const prev = oldById.get(cont.id);
    if (prev && prev.source_signature === cont.source_signature && prev.document_markdown) {
      updatedContinents.push({
        ...cont,
        document_markdown: prev.document_markdown,
        steering_notes: cleanInst,
      });
      continue;
    }
    const tempIndex: AtlasIndex = {
      ...index,
      continents: dagApplied.continents,
      modules: dagApplied.modules,
      concepts: dagApplied.concepts,
    };
    const { promptInput, recallLog } = await buildOverviewInputFromGraph({
      store,
      index: tempIndex,
      digests,
      continent: cont,
      ...(prev?.document_markdown ? { previousMarkdown: prev.document_markdown } : {}),
    });
    const md = await generateOverviewMarkdown({
      modelPort,
      promptInput,
      rules,
      ...(signal ? { signal } : {}),
    });
    const nextCont: Continent = {
      ...cont,
      document_markdown: md,
      source_node_refs: promptInput.source_refs,
      steering_notes: cleanInst,
      updated_at: new Date().toISOString(),
      recall_log: recallLog,
    };
    await store.saveContinent(nextCont);
    updatedContinents.push(nextCont);
  }

  // Delete obsolete non-pinned continent files
  const activeIds = new Set(updatedContinents.map((c) => c.id));
  for (const old of savedContinents) {
    if (!old.pinned && !activeIds.has(old.id)) {
      await store.deleteContinent(old.id);
    }
  }

  const nextLayout = computeConvergenceDagLayout({
    continents: updatedContinents,
    modules: dagApplied.modules,
    concepts: dagApplied.concepts,
    frontiers: index.frontiers,
    previousLayout: index.layout,
  });

  const nextIndex: AtlasIndex = {
    ...index,
    generated_at: new Date().toISOString(),
    continents: updatedContinents,
    modules: dagApplied.modules,
    concepts: dagApplied.concepts,
    lateral_links: dagApplied.lateral_links,
    layout: nextLayout,
    stats: computeAtlasStats(
      index.threads,
      updatedContinents,
      dagApplied.modules,
      dagApplied.concepts,
      dagApplied.lateral_links,
      index.frontiers,
    ),
  };

  await Promise.all([store.saveIndex(nextIndex), store.saveLayout(nextLayout)]);
  return { index: nextIndex, addedRule };
}

function attachContinentToIndex(index: AtlasIndex, continent: Continent): AtlasIndex {
  const existingIdx = index.continents.findIndex((c) => c.id === continent.id);
  const nextContinents =
    existingIdx >= 0
      ? index.continents.map((c, i) => (i === existingIdx ? continent : c))
      : [continent, ...index.continents];

  const modSet = new Set(continent.module_ids);
  const nextModules = index.modules.map((m) =>
    modSet.has(m.id) && !m.continent_ids.includes(continent.id)
      ? { ...m, continent_ids: [...m.continent_ids, continent.id] }
      : m,
  );

  const conceptSet = new Set(continent.concept_ids);
  const nextConcepts = index.concepts.map((c) => {
    if (!conceptSet.has(c.id)) return c;
    const continent_ids = c.continent_ids.includes(continent.id)
      ? c.continent_ids
      : [...c.continent_ids, continent.id];
    return {
      ...c,
      continent_ids,
      convergence_count: continent_ids.length,
    };
  });

  const nextLayout = computeConvergenceDagLayout({
    continents: nextContinents,
    modules: nextModules,
    concepts: nextConcepts,
    frontiers: index.frontiers,
    previousLayout: index.layout,
  });

  return {
    ...index,
    generated_at: new Date().toISOString(),
    continents: nextContinents,
    modules: nextModules,
    concepts: nextConcepts,
    layout: nextLayout,
    stats: computeAtlasStats(
      index.threads,
      nextContinents,
      nextModules,
      nextConcepts,
      index.lateral_links,
      index.frontiers,
    ),
  };
}
