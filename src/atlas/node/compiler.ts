import { computeGeographicLayout } from "../core/layout.js";
import {
  applyFrontierBriefings,
  applyPass2Synthesis,
  applySubTerritorySynthesis,
  buildDraftAtlasGraph,
  buildFrontierBriefingInputs,
  buildLocalLinks,
  buildSubTerritoryPromptInputs,
  computeAtlasStats,
} from "../core/linker.js";
import {
  buildConceptConsolidationPrompt,
  buildFallbackNodeDigest,
  buildFrontierBriefingPrompt,
  buildGlobalSynthesisPrompt,
  buildSubTerritorySynthesisPrompt,
  buildThreadDistillationPrompt,
  type ConceptConsolidationInputItem,
  type Pass2Response,
  parseConceptConsolidationResponse,
  parseFrontierBriefingResponse,
  parseGlobalSynthesisResponse,
  parseSubTerritorySynthesisResponse,
  parseThreadDistillationResponse,
} from "../core/prompts.js";
import {
  ATLAS_SCHEMA_VERSION,
  type AtlasIndex,
  type AtlasRules,
  type ConceptConsolidation,
  type FrontierBriefingResponse,
  fnv1aHex,
  type HoleDigestFile,
  type NodeDigest,
  type SubTerritorySynthesis,
  type ThreadSummary,
} from "../core/schema.js";
import { computeHoleContentHash, type PreparedThread, segmentHoleIntoThreads } from "../core/threads.js";
import type { AtlasModelPort } from "./bridge-model-port.js";
import type { AtlasStore } from "./store.js";

export type CompileMode = "incremental" | "relink" | "local-only";

export interface CompileProgress {
  phase: "loading" | "pass1" | "pass15" | "linking" | "pass2" | "layout" | "done";
  completed: number;
  total: number;
  message: string;
}

export interface CompileOptions {
  store: AtlasStore;
  modelPort?: AtlasModelPort | null;
  mode?: CompileMode;
  force?: boolean;
  skipPass1?: boolean;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: CompileProgress) => void;
}

export interface CompileResult {
  index: AtlasIndex;
  compiledThreads: number;
  cachedThreads: number;
  usedPass2Llm: boolean;
  prunedHoles: string[];
  durationMs: number;
}

function rulesSignature(
  rules: AtlasRules,
  scopes: Array<
    keyof Pick<AtlasRules, "extraction_rules" | "bridge_rules" | "territory_rules" | "frontier_rules">
  >,
): string {
  const payload = scopes.map((scope) =>
    rules[scope].filter((r) => r.enabled).map((r) => `${r.id}:${r.text}`),
  );
  return fnv1aHex(JSON.stringify(payload));
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        const item = items[idx];
        if (item !== undefined) {
          results[idx] = await worker(item, idx);
        }
      }
    }),
  );

  return results;
}

function fallbackThreadDistillation(thread: PreparedThread): {
  summary: ThreadSummary;
  nodes: NodeDigest[];
} {
  const nodes = thread.nodes.map(buildFallbackNodeDigest);
  const timestamps = thread.nodes
    .map((n) => n.created_at)
    .filter((t): t is string => typeof t === "string" && t.length > 0)
    .sort();
  const lead = thread.nodes[0];
  const title = (lead?.raw_question || lead?.title || thread.hole_title).slice(0, 48);
  const summary: ThreadSummary = {
    thread_id: thread.thread_id,
    hole_id: thread.hole_id,
    hole_title: thread.hole_title,
    folder_name: thread.folder_name,
    title,
    arc_summary: `包含 ${thread.nodes.length} 个探索节点（最大深度 ${thread.max_depth}）。`,
    node_ids: thread.nodes.map((n) => n.node_id),
    root_node_id: thread.root_node_id,
    depth: thread.max_depth,
    has_correction: thread.has_correction,
    has_todo: thread.has_todo,
    distillation_mode: "fallback",
    created_at: timestamps[0] ?? null,
    updated_at: timestamps[timestamps.length - 1] ?? null,
  };
  return { summary, nodes };
}

function sameNodeIdSet(cachedThread: ThreadSummary, thread: PreparedThread): boolean {
  if (cachedThread.node_ids.length !== thread.nodes.length) return false;
  const set = new Set(cachedThread.node_ids);
  return thread.nodes.every((n) => set.has(n.node_id));
}

export async function compileLearningAtlas(options: CompileOptions): Promise<CompileResult> {
  const startedAt = Date.now();
  const mode: CompileMode = options.mode ?? "incremental";
  const concurrency = Math.max(1, options.concurrency ?? 3);
  const report = (p: CompileProgress): void => options.onProgress?.(p);

  report({ phase: "loading", completed: 0, total: 1, message: "读取 Rabbithole 本地学习库..." });

  const [library, manifest, overrides, rules, previousLayout] = await Promise.all([
    options.store.loadLibrary(),
    options.store.loadManifest(),
    options.store.loadOverrides(),
    options.store.loadRules(),
    options.store.loadLayout(),
  ]);

  const extractionSig = rulesSignature(rules, ["extraction_rules"]);
  const globalRulesSig = rulesSignature(rules, ["bridge_rules", "territory_rules", "frontier_rules"]);
  const frontierRulesSig = rulesSignature(rules, ["frontier_rules"]);
  const backendLabel = options.modelPort
    ? `${options.modelPort.backend}:${options.modelPort.model}`
    : "local-baseline";
  const compilerSignature = `atlas-v1|${backendLabel}|ext:${extractionSig}`;

  let digests: HoleDigestFile[] = [];
  let compiledThreads = 0;
  let cachedThreads = 0;
  let prunedHoles: string[] = [];

  if (mode === "relink" || options.skipPass1) {
    digests = await options.store.loadAllDigests();
    if (digests.length === 0) {
      throw new Error("No cached digests available. Run incremental or local-only compile first.");
    }
    if (options.skipPass1) {
      const validIds = new Set(library.holes.map((h) => h.hole_id));
      prunedHoles = await options.store.pruneOrphanDigests(validIds);
      if (prunedHoles.length > 0) {
        const prunedSet = new Set(prunedHoles);
        digests = digests.filter((d) => !prunedSet.has(d.hole_id));
      }
    }
  } else {
    // Prune deleted holes' orphan digests immediately
    const validHoleIds = new Set(library.holes.map((h) => h.hole_id));
    prunedHoles = await options.store.pruneOrphanDigests(validHoleIds);

    const holeWork = await Promise.all(
      library.holes.map(async (hole) => {
        const folderName = hole.folderId ? (library.folderNames.get(hole.folderId) ?? null) : null;
        const preparedThreads = segmentHoleIntoThreads(hole, folderName);
        const existingDigest = options.force ? null : await options.store.loadHoleDigest(hole.hole_id);
        const cachedNodeById = new Map((existingDigest?.nodes ?? []).map((n) => [n.node_id, n]));
        const cachedThreadById = new Map((existingDigest?.threads ?? []).map((t) => [t.thread_id, t]));
        const cachedThreadsAll = existingDigest?.threads ?? [];
        const cacheCompatible =
          Boolean(existingDigest) &&
          (mode === "local-only" ||
            existingDigest?.compiler_signature === compilerSignature ||
            (!options.force &&
              existingDigest?.compiler_signature.startsWith("atlas-v1|") &&
              !existingDigest?.compiler_signature.includes("local-baseline")));

        return {
          hole,
          folderName,
          holeHash: computeHoleContentHash(hole),
          preparedThreads,
          cachedNodeById,
          cachedThreadById,
          cachedThreadsAll,
          cacheCompatible,
        };
      }),
    );

    const vocabularySet = new Set<string>();
    for (const hw of holeWork) {
      if (!hw.cacheCompatible) continue;
      for (const n of hw.cachedNodeById.values()) {
        for (const c of n.inquiry.focus_concepts) vocabularySet.add(c.canonical);
      }
    }

    interface PendingThreadTask {
      holeIndex: number;
      threadIndex: number;
      thread: PreparedThread;
    }

    const perHoleResults: Array<Array<{ summary: ThreadSummary; nodes: NodeDigest[] } | null>> = holeWork.map(
      (hw) => hw.preparedThreads.map(() => null),
    );
    const pendingTasks: PendingThreadTask[] = [];

    for (let hi = 0; hi < holeWork.length; hi += 1) {
      const hw = holeWork[hi];
      if (!hw) continue;
      for (let ti = 0; ti < hw.preparedThreads.length; ti += 1) {
        const thread = hw.preparedThreads[ti];
        if (!thread) continue;

        // Match by stable thread_id, or migrate legacy tN_<lead> thread matching root + exact node_ids
        const cachedThread =
          hw.cachedThreadById.get(thread.thread_id) ??
          hw.cachedThreadsAll.find(
            (ct) => ct.root_node_id === thread.root_node_id && sameNodeIdSet(ct, thread),
          );

        const isFallbackCached =
          cachedThread?.distillation_mode === "fallback" ||
          (cachedThread ? /^包含 \d+ 个探索节点/.test(cachedThread.arc_summary) : false);
        const shouldRetryFallback = mode === "incremental" && Boolean(options.modelPort) && isFallbackCached;

        const allNodesCached =
          hw.cacheCompatible &&
          Boolean(cachedThread) &&
          !shouldRetryFallback &&
          sameNodeIdSet(cachedThread!, thread) &&
          thread.nodes.every((n) => hw.cachedNodeById.get(n.node_id)?.content_hash === n.content_hash);

        if (allNodesCached && cachedThread) {
          const nodes = thread.nodes
            .map((n) => hw.cachedNodeById.get(n.node_id))
            .filter((n): n is NodeDigest => Boolean(n))
            .map((n) => ({ ...n, thread_id: thread.thread_id }));
          const migratedSummary: ThreadSummary = {
            ...cachedThread,
            thread_id: thread.thread_id,
          };
          const row = perHoleResults[hi];
          if (row) row[ti] = { summary: migratedSummary, nodes };
          cachedThreads += 1;
        } else {
          pendingTasks.push({ holeIndex: hi, threadIndex: ti, thread });
        }
      }
    }

    const totalPending = pendingTasks.length;
    let finishedPending = 0;

    if (totalPending > 0) {
      report({
        phase: "pass1",
        completed: 0,
        total: totalPending,
        message:
          mode === "local-only" || !options.modelPort
            ? `本地基线解析 ${totalPending} 条探索脉络...`
            : `Pass 1 脉络蒸馏中（0/${totalPending}，缓存命中 ${cachedThreads} 条）...`,
      });

      await runPool(pendingTasks, mode === "local-only" ? 8 : concurrency, async (task) => {
        options.signal?.throwIfAborted();
        let distilled: { summary: ThreadSummary; nodes: NodeDigest[] };
        if (mode === "local-only" || !options.modelPort) {
          distilled = fallbackThreadDistillation(task.thread);
        } else {
          const vocab = [...vocabularySet].slice(0, 60);
          const prompt = buildThreadDistillationPrompt(task.thread, vocab, rules);
          try {
            const raw = await options.modelPort.completeJson({
              system: prompt.system,
              user: prompt.user,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            distilled = parseThreadDistillationResponse(raw, task.thread);
          } catch (error) {
            if (options.signal?.aborted) throw error;
            const firstMsg = error instanceof Error ? error.message : String(error);
            process.stderr.write(
              `[atlas:pass1:warn] ${task.thread.thread_id} attempt 1 failed: ${firstMsg}\n`,
            );
            try {
              const rawRetry = await options.modelPort.completeJson({
                system: `${prompt.system}\nIMPORTANT: Return ONLY valid minified JSON with exact node_id matches.`,
                user: prompt.user,
                ...(options.signal ? { signal: options.signal } : {}),
              });
              distilled = parseThreadDistillationResponse(rawRetry, task.thread);
            } catch (retryError) {
              const retryMsg = retryError instanceof Error ? retryError.message : String(retryError);
              process.stderr.write(
                `[atlas:pass1:warn] ${task.thread.thread_id} retry failed, using fallback: ${retryMsg}\n`,
              );
              distilled = fallbackThreadDistillation(task.thread);
            }
          }
          for (const n of distilled.nodes) {
            for (const c of n.inquiry.focus_concepts) vocabularySet.add(c.canonical);
          }
        }

        const row = perHoleResults[task.holeIndex];
        if (row) row[task.threadIndex] = distilled;
        compiledThreads += 1;
        finishedPending += 1;
        report({
          phase: "pass1",
          completed: finishedPending,
          total: totalPending,
          message: `Pass 1 蒸馏：${task.thread.hole_title.slice(0, 24)} (${finishedPending}/${totalPending})`,
        });

        const hw = holeWork[task.holeIndex];
        if (hw && row && row.every((item) => item !== null)) {
          const holeDigest: HoleDigestFile = {
            schema_version: ATLAS_SCHEMA_VERSION,
            hole_id: hw.hole.hole_id,
            hole_title: hw.hole.title || "Untitled",
            folder_id: hw.hole.folderId ?? null,
            folder_name: hw.folderName,
            compiler_signature: compilerSignature,
            updated_at: new Date().toISOString(),
            threads: row.map((r) => r!.summary),
            nodes: row.flatMap((r) => r!.nodes),
          };
          await options.store.saveHoleDigest(holeDigest);
        }
      });
    }

    const nextHoleHashes: Record<string, string> = {};
    for (let hi = 0; hi < holeWork.length; hi += 1) {
      const hw = holeWork[hi];
      const row = perHoleResults[hi];
      if (!hw || !row) continue;
      nextHoleHashes[hw.hole.hole_id] = hw.holeHash;
      const holeDigest: HoleDigestFile = {
        schema_version: ATLAS_SCHEMA_VERSION,
        hole_id: hw.hole.hole_id,
        hole_title: hw.hole.title || "Untitled",
        folder_id: hw.hole.folderId ?? null,
        folder_name: hw.folderName,
        compiler_signature: compilerSignature,
        updated_at: new Date().toISOString(),
        threads: row.filter((r): r is NonNullable<typeof r> => r !== null).map((r) => r.summary),
        nodes: row.filter((r): r is NonNullable<typeof r> => r !== null).flatMap((r) => r.nodes),
      };
      await options.store.saveHoleDigest(holeDigest);
      digests.push(holeDigest);
    }

    manifest.hole_hashes = nextHoleHashes;
  }

  // -------------------------------------------------------------------------
  // Stage 1.5: Concept Entity Consolidation & Abstract Mechanism Tagging
  // -------------------------------------------------------------------------
  const preDraft = buildDraftAtlasGraph(digests, overrides);
  const consolidationSig = fnv1aHex(
    JSON.stringify({
      ext: extractionSig,
      conceptIds: preDraft.concepts.map((c) => [c.id, c.inquiry_evidence.length]),
      pruned: prunedHoles.length,
    }),
  );

  let consolidation: ConceptConsolidation = { merges: [], abstract_tags: {}, drop_noise_ids: [] };
  const cachedConsolidation = options.force ? null : await options.store.loadConsolidationCache();

  if (mode === "relink" || (cachedConsolidation && cachedConsolidation.signature === consolidationSig)) {
    consolidation = cachedConsolidation?.response ?? consolidation;
  } else if (mode !== "local-only" && options.modelPort && preDraft.concepts.length > 0) {
    // Batch concepts by initial territory clusters (~85 items per batch)
    const batches: ConceptConsolidationInputItem[][] = [];
    let currentBatch: ConceptConsolidationInputItem[] = [];
    const conceptsById = new Map(preDraft.concepts.map((c) => [c.id, c]));

    for (const t of preDraft.draftTerritories) {
      const items = t.concept_ids
        .map((cid) => conceptsById.get(cid))
        .filter((c): c is NonNullable<typeof c> => Boolean(c))
        .map((c) => ({
          id: c.id,
          canonical: c.canonical,
          inquiry_count: c.inquiry_evidence.length,
          hole_titles: [...new Set(c.inquiry_evidence.map((e) => e.hole_title.slice(0, 28)))].slice(0, 3),
          sample_question: (c.inquiry_evidence[0]?.resolved_question ?? "").slice(0, 90),
        }));
      if (currentBatch.length > 0 && currentBatch.length + items.length > 90) {
        batches.push(currentBatch);
        currentBatch = [];
      }
      if (items.length > 90) {
        for (let i = 0; i < items.length; i += 85) {
          batches.push(items.slice(i, i + 85));
        }
      } else {
        currentBatch.push(...items);
      }
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    const knownHubs = preDraft.concepts
      .filter((c) => c.inquiry_evidence.length >= 2)
      .slice(0, 50)
      .map((c) => `${c.id} (${c.canonical})`);

    report({
      phase: "pass15",
      completed: 0,
      total: batches.length,
      message: `Pass 1.5 概念实体提纯与抽象机制标注 (${batches.length} 批)...`,
    });

    let doneBatches = 0;
    const batchResults = await runPool(batches, Math.min(2, concurrency), async (batch) => {
      options.signal?.throwIfAborted();
      const prompt = buildConceptConsolidationPrompt(batch, knownHubs, rules);
      try {
        const raw = await options.modelPort!.completeJson({
          system: prompt.system,
          user: prompt.user,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseConceptConsolidationResponse(raw);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[atlas:pass15:warn] consolidation batch failed: ${msg}\n`);
        return { merges: [], abstract_tags: {}, drop_noise_ids: [] } satisfies ConceptConsolidation;
      } finally {
        doneBatches += 1;
        report({
          phase: "pass15",
          completed: doneBatches,
          total: batches.length,
          message: `Pass 1.5 概念提纯 (${doneBatches}/${batches.length})`,
        });
      }
    });

    const mergedTags: Record<string, string[]> = {};
    const mergedDrops = new Set<string>();
    const mergedList: ConceptConsolidation["merges"] = [];
    for (const r of batchResults) {
      mergedList.push(...r.merges);
      for (const d of r.drop_noise_ids) mergedDrops.add(d);
      for (const [k, tags] of Object.entries(r.abstract_tags)) {
        mergedTags[k] = [...new Set([...(mergedTags[k] ?? []), ...tags])].slice(0, 3);
      }
    }
    consolidation = {
      merges: mergedList,
      abstract_tags: mergedTags,
      drop_noise_ids: [...mergedDrops],
    };
    await options.store.saveConsolidationCache(consolidationSig, consolidation);
  }

  // -------------------------------------------------------------------------
  // Stage 2: Deterministic Linker on Consolidated Concepts
  // -------------------------------------------------------------------------
  report({ phase: "linking", completed: 0, total: 1, message: "确定性图谱链接与递归集群构建..." });
  let draft = buildDraftAtlasGraph(digests, overrides, [], consolidation);

  // -------------------------------------------------------------------------
  // Stage 3A: Pass 2A Global Continents & L1 Deep Mechanism Bridges
  // -------------------------------------------------------------------------
  const pass2Sig = fnv1aHex(
    JSON.stringify({
      backend: backendLabel,
      rules: globalRulesSig,
      consolidationSig,
      draftIds: draft.draftTerritories.map((t) => [t.id, t.concept_ids.slice(0, 8)]),
      threadModes: digests.map((d) =>
        d.threads.map((t) => [t.thread_id, t.distillation_mode ?? "unknown", t.title]),
      ),
      merges: overrides.merges.length,
    }),
  );

  let pass2Response: Pass2Response | null = null;
  let usedPass2Llm = false;

  const cachedPass2 = options.force ? null : await options.store.loadPass2Cache();
  if (mode === "relink") {
    pass2Response = cachedPass2?.response ?? null;
  } else if (cachedPass2 && cachedPass2.signature === pass2Sig && compiledThreads === 0) {
    pass2Response = cachedPass2.response;
  } else if (mode !== "local-only" && options.modelPort && draft.concepts.length > 0) {
    report({
      phase: "pass2",
      completed: 0,
      total: 3,
      message: "Pass 2A 全局跨画布大陆组织与深层机制共振精判...",
    });
    const prompt = buildGlobalSynthesisPrompt(draft.pass2Input, rules);
    try {
      const raw = await options.modelPort.completeJson({
        system: prompt.system,
        user: prompt.user,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      pass2Response = parseGlobalSynthesisResponse(raw);
      usedPass2Llm = true;
      await options.store.savePass2Cache(pass2Sig, pass2Response);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[atlas:pass2:warn] Pass 2A failed, using fallback/cache: ${msg}\n`);
      pass2Response = cachedPass2?.response ?? null;
    }
  }

  const conceptToOriginalDraft = new Map(draft.concepts.map((c) => [c.id, c.territory_id]));
  const extraMerges =
    pass2Response && pass2Response.concept_merges.length > 0
      ? pass2Response.concept_merges.map((m) => ({
          from: m.from_concept_id,
          into: m.into_concept_id,
        }))
      : [];

  if (extraMerges.length > 0) {
    draft = buildDraftAtlasGraph(digests, overrides, extraMerges, consolidation);
  }

  const synthesized = applyPass2Synthesis(draft, pass2Response, overrides, {
    conceptToOriginalDraft,
    extraMerges,
  });

  // -------------------------------------------------------------------------
  // Stage 3B: Pass 2B Sub-Territory Naming & Directed Causal Mechanism Spines
  // -------------------------------------------------------------------------
  const subInputs = buildSubTerritoryPromptInputs(synthesized.territories, synthesized.concepts);
  const subSig = fnv1aHex(
    JSON.stringify({
      backend: backendLabel,
      rules: globalRulesSig,
      leaves: subInputs.map((s) => s.drafts.map((d) => [d.draft_id, d.concepts.map((c) => c.id)])),
    }),
  );

  let subSyntheses: SubTerritorySynthesis[] = [];
  const cachedSub = options.force ? null : await options.store.loadSubTerritoryCache();
  if (mode === "relink" || (cachedSub && cachedSub.signature === subSig)) {
    subSyntheses = cachedSub?.response ?? [];
  } else if (mode !== "local-only" && options.modelPort && subInputs.length > 0) {
    report({
      phase: "pass2",
      completed: 1,
      total: 3,
      message: `Pass 2B 子岛命名与机制因果主线构建 (${subInputs.length} 块大陆)...`,
    });
    subSyntheses = await runPool(subInputs, Math.min(2, concurrency), async (subInput) => {
      options.signal?.throwIfAborted();
      const prompt = buildSubTerritorySynthesisPrompt(subInput, rules);
      try {
        const raw = await options.modelPort!.completeJson({
          system: prompt.system,
          user: prompt.user,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseSubTerritorySynthesisResponse(raw);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[atlas:pass2b:warn] sub-territory synthesis failed: ${msg}\n`);
        return { sub_territories: [] };
      }
    });
    await options.store.saveSubTerritoryCache(subSig, subSyntheses);
  }

  const subApplied = applySubTerritorySynthesis(
    synthesized.territories,
    synthesized.concepts,
    subSyntheses,
    overrides,
  );

  // Build L2 Local Links (multi-channel, DF-guarded)
  const localLinks = buildLocalLinks(subApplied.concepts, subApplied.territories);

  // -------------------------------------------------------------------------
  // Stage 3C: Pass 2C AI-Driven Frontier Contextual Briefings
  // -------------------------------------------------------------------------
  const frontierInputs = buildFrontierBriefingInputs(synthesized.frontiers, subApplied.concepts, digests);
  const frontierSig = fnv1aHex(
    JSON.stringify({
      backend: backendLabel,
      rules: frontierRulesSig,
      items: frontierInputs.map((f) => [f.id, f.mentions.length]),
    }),
  );

  let frontierBriefing: FrontierBriefingResponse | null = null;
  const cachedFrontier = options.force ? null : await options.store.loadFrontierBriefingCache();
  if (mode === "relink" || (cachedFrontier && cachedFrontier.signature === frontierSig)) {
    frontierBriefing = cachedFrontier?.response ?? null;
  } else if (mode !== "local-only" && options.modelPort && frontierInputs.length > 0) {
    const FRONTIER_BATCH_SIZE = 8;
    const batches: Array<typeof frontierInputs> = [];
    for (let i = 0; i < frontierInputs.length; i += FRONTIER_BATCH_SIZE) {
      batches.push(frontierInputs.slice(i, i + FRONTIER_BATCH_SIZE));
    }

    let doneBatches = 0;
    const batchResults = await runPool(batches, Math.min(2, concurrency), async (batch) => {
      options.signal?.throwIfAborted();
      const prompt = buildFrontierBriefingPrompt(batch, rules);
      let lastErr: unknown;
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          options.signal?.throwIfAborted();
          try {
            const raw = await options.modelPort!.completeJson({
              system: prompt.system,
              user: prompt.user,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            return parseFrontierBriefingResponse(raw).frontiers;
          } catch (err) {
            lastErr = err;
          }
        }
        const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
        process.stderr.write(`[atlas:pass2c:warn] frontier briefing batch failed after retry: ${msg}\n`);
        return [];
      } finally {
        doneBatches += 1;
        report({
          phase: "pass2",
          completed: 2,
          total: 3,
          message: `Pass 2C 生成 Frontier 探索简报 (${doneBatches}/${batches.length})`,
        });
      }
    });

    const mergedFrontiers = batchResults.flat();
    if (mergedFrontiers.length > 0) {
      frontierBriefing = { frontiers: mergedFrontiers };
      await options.store.saveFrontierBriefingCache(frontierSig, frontierBriefing);
    } else {
      frontierBriefing = cachedFrontier?.response ?? null;
    }
  }

  const curatedFrontiers = applyFrontierBriefings(
    synthesized.frontiers,
    subApplied.territories,
    subApplied.concepts,
    frontierBriefing,
  );

  const finalStats = computeAtlasStats(
    synthesized.threads,
    curatedFrontiers.territories,
    subApplied.concepts,
    synthesized.bridges,
    localLinks,
    curatedFrontiers.frontiers,
  );

  // -------------------------------------------------------------------------
  // Stage 4: Bottom-Up Recursive 2D Geographic Layout
  // -------------------------------------------------------------------------
  report({ phase: "layout", completed: 0, total: 1, message: "计算递归嵌套 2D 地理岛屿布局..." });
  const layout = computeGeographicLayout({
    territories: curatedFrontiers.territories,
    concepts: subApplied.concepts,
    bridges: synthesized.bridges,
    frontiers: curatedFrontiers.frontiers,
    previousLayout,
    overrides,
  });

  const now = new Date().toISOString();
  const index: AtlasIndex = {
    schema_version: ATLAS_SCHEMA_VERSION,
    generated_at: now,
    compiler_signature: compilerSignature,
    stats: finalStats,
    territories: curatedFrontiers.territories,
    concepts: subApplied.concepts,
    bridges: synthesized.bridges,
    local_links: localLinks,
    frontiers: curatedFrontiers.frontiers,
    threads: synthesized.threads,
    layout,
  };

  await Promise.all([
    options.store.saveIndex(index),
    options.store.saveLayout(layout),
    options.store.saveManifest({
      ...manifest,
      compiler_signature: compilerSignature,
      last_compiled_at: now,
      backend: options.modelPort?.backend ?? manifest.backend,
      model: options.modelPort?.model ?? manifest.model,
    }),
  ]);

  report({ phase: "done", completed: 1, total: 1, message: "Learning Atlas V2 编译完成。" });

  return {
    index,
    compiledThreads,
    cachedThreads,
    usedPass2Llm,
    prunedHoles,
    durationMs: Date.now() - startedAt,
  };
}
