import { computeConvergenceDagLayout } from "../core/layout.js";
import {
  applyDagPass2Synthesis,
  applyFrontierBriefings,
  applyModuleSpines,
  buildDraftDagGraph,
  buildFrontierBriefingInputs,
  buildModuleSpineInputs,
  computeAtlasStats,
} from "../core/linker.js";
import {
  buildConceptConsolidationPrompt,
  buildDagStructurePrompt,
  buildFallbackNodeDigest,
  buildFrontierBriefingPrompt,
  buildModuleSpinePrompt,
  buildThreadDistillationPrompt,
  type ConceptConsolidationInputItem,
  parseConceptConsolidationResponse,
  parseDagStructureResponse,
  parseFrontierBriefingResponse,
  parseModuleSpineResponse,
  parseThreadDistillationResponse,
} from "../core/prompts.js";
import {
  ATLAS_SCHEMA_VERSION,
  ATLAS_V3_SCHEMA_VERSION,
  type AtlasIndex,
  type AtlasRules,
  type ConceptConsolidation,
  type Continent,
  type DagPass2Response,
  type FrontierBriefingResponse,
  fnv1aHex,
  type HoleDigestFile,
  type ModuleSpineResponse,
  type NodeDigest,
  type ThreadSummary,
} from "../core/schema.js";
import { computeHoleContentHash, type PreparedThread, segmentHoleIntoThreads } from "../core/threads.js";
import type { AtlasModelPort } from "./bridge-model-port.js";
import { buildOverviewInputFromGraph, generateOverviewMarkdown } from "./overview-builder.js";
import type { AtlasStore } from "./store.js";

export type CompileMode = "incremental" | "relink" | "local-only";

export interface CompileProgress {
  phase: "loading" | "pass1" | "pass15" | "linking" | "pass2" | "overviews" | "layout" | "done";
  completed: number;
  total: number;
  message: string;
}

export interface CompileOptions {
  store: AtlasStore;
  /** Fast model port for high-volume distillation (Pass 1 / 1.5 / 2B / 2C). */
  modelPort?: AtlasModelPort | null;
  /** Strong model port for Continent DAG architecture (Pass 2A) and Continent overviews (Stage 5). Falls back to modelPort. */
  strongModelPort?: AtlasModelPort | null;
  mode?: CompileMode;
  force?: boolean;
  skipPass1?: boolean;
  /** When true (Global Ask pre-step), updates digests & 3-tier DAG without regenerating unrelated Continent overviews. */
  syncGraphOnly?: boolean;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: CompileProgress) => void;
}

export interface CompileResult {
  index: AtlasIndex;
  compiledThreads: number;
  cachedThreads: number;
  updatedOverviews: number;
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

  const [library, manifest, overrides, rules, previousLayout, savedContinents] = await Promise.all([
    options.store.loadLibrary(),
    options.store.loadManifest(),
    options.store.loadOverrides(),
    options.store.loadRules(),
    options.store.loadLayout(),
    options.store.loadAllContinents(),
  ]);

  const extractionSig = rulesSignature(rules, ["extraction_rules"]);
  const globalRulesSig = rulesSignature(rules, ["bridge_rules", "territory_rules", "frontier_rules"]);
  const frontierRulesSig = rulesSignature(rules, ["frontier_rules"]);
  const fastPort = options.modelPort ?? null;
  const strongPort = options.strongModelPort ?? fastPort;
  const backendLabel = fastPort ? `${fastPort.backend}:${fastPort.model}` : "local-baseline";
  const strongBackendLabel = strongPort ? `${strongPort.backend}:${strongPort.model}` : "local-baseline";
  const compilerSignature = `atlas-v3|${backendLabel}|strong:${strongBackendLabel}|ext:${extractionSig}`;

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
              (existingDigest?.compiler_signature.startsWith("atlas-v1|") ||
                existingDigest?.compiler_signature.startsWith("atlas-v3|")) &&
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
    const mechanismVocabSet = new Set<string>();
    for (const hw of holeWork) {
      if (!hw.cacheCompatible) continue;
      for (const n of hw.cachedNodeById.values()) {
        for (const c of n.inquiry.focus_concepts) vocabularySet.add(c.canonical);
        for (const m of n.inquiry.mechanisms) mechanismVocabSet.add(m);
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
          const mechVocab = [...mechanismVocabSet].slice(0, 60);
          const prompt = buildThreadDistillationPrompt(task.thread, vocab, rules, mechVocab);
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
              if (options.signal?.aborted) throw retryError;
              const retryMsg = retryError instanceof Error ? retryError.message : String(retryError);
              process.stderr.write(
                `[atlas:pass1:warn] ${task.thread.thread_id} retry failed, using fallback: ${retryMsg}\n`,
              );
              distilled = fallbackThreadDistillation(task.thread);
            }
          }
          for (const n of distilled.nodes) {
            for (const c of n.inquiry.focus_concepts) vocabularySet.add(c.canonical);
            for (const m of n.inquiry.mechanisms) mechanismVocabSet.add(m);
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
  const pinnedContinents = savedContinents.filter((c) => c.pinned);
  const pinnedPromptRefs = pinnedContinents.map((c) => ({ title: c.title, scope_prompt: c.scope_prompt }));

  const preDraft = buildDraftDagGraph(digests, overrides, [], undefined, pinnedPromptRefs);
  const consolidationSig = fnv1aHex(
    JSON.stringify({
      backend: backendLabel,
      rules: globalRulesSig,
      concepts: preDraft.concepts.map((c) => `${c.id}:${c.inquiry_evidence.length}`),
    }),
  );

  let consolidation: ConceptConsolidation | undefined;
  const cachedConsolidation = options.force ? null : await options.store.loadConsolidationCache();
  if (mode === "relink" || (cachedConsolidation && cachedConsolidation.signature === consolidationSig)) {
    consolidation = cachedConsolidation?.response;
  } else if (mode !== "local-only" && options.modelPort && preDraft.concepts.length > 0) {
    const items: ConceptConsolidationInputItem[] = preDraft.concepts.map((c) => ({
      id: c.id,
      canonical: c.canonical,
      inquiry_count: c.inquiry_evidence.length,
      hole_titles: [...new Set(c.inquiry_evidence.map((e) => e.hole_title))].slice(0, 4),
      sample_question: c.inquiry_evidence[0]?.resolved_question ?? "",
    }));
    const knownHubs = preDraft.concepts
      .filter((c) => c.revisit.is_revisited)
      .slice(0, 40)
      .map((c) => c.canonical);
    const knownMechs = [...new Set(preDraft.concepts.flatMap((c) => c.mechanisms))].slice(0, 80);
    const batchSize = 35;
    const batches: ConceptConsolidationInputItem[][] = [];
    for (let i = 0; i < items.length; i += batchSize) {
      batches.push(items.slice(i, i + batchSize));
    }

    report({
      phase: "pass15",
      completed: 0,
      total: batches.length,
      message: `Pass 1.5 概念实体与受控机制词表提纯 (${batches.length} 批)...`,
    });

    let doneBatches = 0;
    const batchResults = await runPool(batches, Math.min(2, concurrency), async (batch) => {
      options.signal?.throwIfAborted();
      const prompt = buildConceptConsolidationPrompt(batch, knownHubs, rules, knownMechs);
      try {
        const raw = await options.modelPort!.completeJson({
          system: prompt.system,
          user: prompt.user,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseConceptConsolidationResponse(raw);
      } catch (err) {
        if (options.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[atlas:pass15:warn] consolidation batch failed: ${msg}\n`);
        return {
          merges: [],
          mechanism_merges: [],
          concept_mechanisms: {},
          drop_noise_ids: [],
        } satisfies ConceptConsolidation;
      } finally {
        doneBatches += 1;
        report({
          phase: "pass15",
          completed: doneBatches,
          total: batches.length,
          message: `Pass 1.5 概念与机制提纯 (${doneBatches}/${batches.length})`,
        });
      }
    });

    const mergedMechs: Record<string, string[]> = {};
    const mergedDrops = new Set<string>();
    const mergedList: ConceptConsolidation["merges"] = [];
    const mergedMechMerges: ConceptConsolidation["mechanism_merges"] = [];
    for (const r of batchResults) {
      mergedList.push(...r.merges);
      mergedMechMerges.push(...r.mechanism_merges);
      for (const d of r.drop_noise_ids) mergedDrops.add(d);
      for (const [k, tags] of Object.entries(r.concept_mechanisms)) {
        mergedMechs[k] = [...new Set([...(mergedMechs[k] ?? []), ...tags])].slice(0, 3);
      }
    }
    consolidation = {
      merges: mergedList,
      mechanism_merges: mergedMechMerges,
      concept_mechanisms: mergedMechs,
      drop_noise_ids: [...mergedDrops],
    };
    await options.store.saveConsolidationCache(consolidationSig, consolidation);
  }

  // -------------------------------------------------------------------------
  // Stage 2: Deterministic 3-Tier DAG Linker on Consolidated Concepts
  // -------------------------------------------------------------------------
  report({ phase: "linking", completed: 0, total: 1, message: "构建三层 DAG 共享概念池与专题子岛..." });
  let draft = buildDraftDagGraph(digests, overrides, [], consolidation, pinnedPromptRefs);

  // -------------------------------------------------------------------------
  // Stage 3A: Pass 2A Continents (Multi-parent DAG) + Contrast/Resonance Links
  // -------------------------------------------------------------------------
  const pass2Sig = fnv1aHex(
    JSON.stringify({
      backend: strongBackendLabel,
      dagGranularity: "v3.3",
      rules: globalRulesSig,
      consolidationSig,
      moduleIds: draft.draftModules.map((m) => [m.id, m.concept_ids.slice(0, 8)]),
    }),
  );

  let pass2Response: DagPass2Response | null = null;
  let usedPass2Llm = false;
  const cachedPass2 = options.force ? null : await options.store.loadDagPass2Cache();
  if (mode === "relink" || (cachedPass2 && cachedPass2.signature === pass2Sig && compiledThreads === 0)) {
    pass2Response = cachedPass2?.response ?? null;
  } else if (mode !== "local-only" && strongPort && draft.concepts.length > 0) {
    report({
      phase: "pass2",
      completed: 0,
      total: 3,
      message: "Pass 2A 组织三层 DAG 主题大陆与横向机理边...",
    });
    const prompt = buildDagStructurePrompt(draft.pass2Input, rules);
    try {
      const raw = await strongPort.completeJson({
        system: prompt.system,
        user: prompt.user,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      pass2Response = parseDagStructureResponse(raw);
      usedPass2Llm = true;
      await options.store.saveDagPass2Cache(pass2Sig, pass2Response);
    } catch (err) {
      if (options.signal?.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[atlas:pass2a:warn] Pass 2A DAG failed, using fallback/cache: ${msg}\n`);
      pass2Response = cachedPass2?.response ?? null;
    }
  }

  const extraMerges =
    pass2Response && pass2Response.concept_merges.length > 0
      ? pass2Response.concept_merges.map((m) => ({
          from: m.from_concept_id,
          into: m.into_concept_id,
        }))
      : [];

  if (extraMerges.length > 0) {
    draft = buildDraftDagGraph(digests, overrides, extraMerges, consolidation, pinnedPromptRefs);
  }

  const dagApplied = applyDagPass2Synthesis(draft, pass2Response, overrides, pinnedContinents);

  // -------------------------------------------------------------------------
  // Stage 3B: Pass 2B TopicModule Naming & Causal Spines
  // -------------------------------------------------------------------------
  const spineInputs = buildModuleSpineInputs(dagApplied.modules, dagApplied.concepts, dagApplied.continents);
  const spineSig = fnv1aHex(
    JSON.stringify({
      backend: backendLabel,
      rules: globalRulesSig,
      modules: spineInputs.map((m) => [m.module_id, m.concepts.map((c) => c.id)]),
    }),
  );

  let spineResponse: ModuleSpineResponse | null = null;
  const cachedSpines = options.force ? null : await options.store.loadModuleSpinesCache();
  if (mode === "relink" || (cachedSpines && cachedSpines.signature === spineSig)) {
    spineResponse = cachedSpines?.response ?? null;
  } else if (mode !== "local-only" && options.modelPort && spineInputs.length > 0) {
    report({
      phase: "pass2",
      completed: 1,
      total: 3,
      message: `Pass 2B 专题子岛因果主线构建 (${spineInputs.length} 个模块)...`,
    });
    const batchSize = 8;
    const batches: (typeof spineInputs)[] = [];
    for (let i = 0; i < spineInputs.length; i += batchSize) {
      batches.push(spineInputs.slice(i, i + batchSize));
    }
    const batchOut = await runPool(batches, Math.min(2, concurrency), async (batch) => {
      options.signal?.throwIfAborted();
      const prompt = buildModuleSpinePrompt(batch, rules);
      try {
        const raw = await options.modelPort!.completeJson({
          system: prompt.system,
          user: prompt.user,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return parseModuleSpineResponse(raw).modules;
      } catch (err) {
        if (options.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[atlas:pass2b:warn] module spine batch failed: ${msg}\n`);
        return [];
      }
    });
    const merged = batchOut.flat();
    if (merged.length > 0) {
      spineResponse = { modules: merged };
      await options.store.saveModuleSpinesCache(spineSig, spineResponse);
    } else {
      spineResponse = cachedSpines?.response ?? null;
    }
  }

  const spined = applyModuleSpines(
    dagApplied.modules,
    dagApplied.concepts,
    dagApplied.lateral_links,
    spineResponse,
  );

  // -------------------------------------------------------------------------
  // Stage 3C: Pass 2C AI-Driven Frontier Contextual Briefings (Batched + Retry)
  // -------------------------------------------------------------------------
  const frontierInputs = buildFrontierBriefingInputs(draft.frontiers, spined.concepts, digests);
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
            if (options.signal?.aborted) throw err;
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

  const curated = applyFrontierBriefings(
    draft.frontiers,
    dagApplied.continents,
    spined.modules,
    spined.concepts,
    frontierBriefing,
  );

  // Merge existing saved Continent overviews (document_markdown, source_signature, recall_log)
  const savedById = new Map(savedContinents.map((c) => [c.id, c]));
  let finalContinents: Continent[] = curated.continents.map((cont) => {
    const prev = savedById.get(cont.id);
    if (!prev) return cont;
    return {
      ...cont,
      document_markdown: prev.document_markdown,
      updated_at: prev.document_markdown ? prev.updated_at : cont.updated_at,
      ...(prev.recall_log ? { recall_log: prev.recall_log } : {}),
      ...(prev.steering_notes ? { steering_notes: prev.steering_notes } : {}),
      ...(prev.anchor_hole_id ? { anchor_hole_id: prev.anchor_hole_id } : {}),
    };
  });

  // -------------------------------------------------------------------------
  // Stage 4: Convergence Bridge Map Layout & Preliminary Index
  // -------------------------------------------------------------------------
  report({ phase: "layout", completed: 0, total: 1, message: "计算三层 DAG 桥梁拓扑布局..." });
  const layout = computeConvergenceDagLayout({
    continents: finalContinents,
    modules: curated.modules,
    concepts: spined.concepts,
    frontiers: curated.frontiers,
    previousLayout,
  });

  const now = new Date().toISOString();
  let index: AtlasIndex = {
    schema_version: ATLAS_V3_SCHEMA_VERSION,
    generated_at: now,
    compiler_signature: compilerSignature,
    stats: computeAtlasStats(
      draft.threads,
      finalContinents,
      curated.modules,
      spined.concepts,
      spined.lateral_links,
      curated.frontiers,
    ),
    continents: finalContinents,
    modules: curated.modules,
    concepts: spined.concepts,
    lateral_links: spined.lateral_links,
    retrieval_links: draft.retrievalLinks,
    frontiers: curated.frontiers,
    threads: draft.threads,
    layout,
  };

  // -------------------------------------------------------------------------
  // Stage 5: Auto-Generate / Auto-Update Continent Overviews (unless syncGraphOnly)
  // -------------------------------------------------------------------------
  let updatedOverviews = 0;
  if (!options.syncGraphOnly) {
    const toUpdate = finalContinents.filter((cont) => {
      const prev = savedById.get(cont.id);
      if (!prev || !prev.document_markdown.trim()) return true;
      if (options.force && !cont.pinned) return true;
      return !cont.pinned && prev.source_signature !== cont.source_signature;
    });

    if (toUpdate.length > 0) {
      report({
        phase: "overviews",
        completed: 0,
        total: toUpdate.length,
        message: `更新 ${toUpdate.length} 个大陆综合文档 (Continent overview)...`,
      });
      let doneOverviews = 0;
      const updatedMap = new Map<string, Continent>();
      await runPool(toUpdate, Math.min(2, concurrency), async (cont) => {
        options.signal?.throwIfAborted();
        const prev = savedById.get(cont.id);
        const { promptInput, recallLog } = await buildOverviewInputFromGraph({
          store: options.store,
          index,
          digests,
          continent: cont,
          ...(prev?.document_markdown ? { previousMarkdown: prev.document_markdown } : {}),
        });
        const markdown = await generateOverviewMarkdown({
          modelPort: mode === "local-only" ? null : strongPort,
          promptInput,
          rules,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const nextCont: Continent = {
          ...cont,
          document_markdown: markdown,
          source_node_refs: promptInput.source_refs,
          updated_at: new Date().toISOString(),
          recall_log: recallLog,
        };
        await options.store.saveContinent(nextCont);
        updatedMap.set(nextCont.id, nextCont);
        updatedOverviews += 1;
        doneOverviews += 1;
        report({
          phase: "overviews",
          completed: doneOverviews,
          total: toUpdate.length,
          message: `已更新大陆文档：${cont.title} (${doneOverviews}/${toUpdate.length})`,
        });
      });

      finalContinents = finalContinents.map((c) => updatedMap.get(c.id) ?? c);
      index = { ...index, continents: finalContinents };
    }
  }

  // Persist all active continents and prune obsolete non-pinned continent files
  await Promise.all(finalContinents.map((c) => options.store.saveContinent(c)));
  const activeContinentIds = new Set(finalContinents.map((c) => c.id));
  for (const old of savedContinents) {
    if (!old.pinned && !activeContinentIds.has(old.id)) {
      await options.store.deleteContinent(old.id);
    }
  }

  manifest.compiler_signature = compilerSignature;
  manifest.last_compiled_at = now;
  manifest.backend = fastPort?.backend ?? "local";
  manifest.model = fastPort?.model ?? "baseline";
  manifest.strong_backend = strongPort?.backend ?? null;
  manifest.strong_model = strongPort?.model ?? null;

  await Promise.all([
    options.store.saveIndex(index),
    options.store.saveLayout(layout),
    options.store.saveManifest(manifest),
  ]);

  report({
    phase: "done",
    completed: 1,
    total: 1,
    message: `Learning Atlas V3 编译完成：${index.stats.continent_count} 个大陆，${index.stats.module_count} 个专题子岛，${index.stats.shared_bridge_concept_count} 个跨大陆共享桥梁概念。`,
  });

  return {
    index,
    compiledThreads,
    cachedThreads,
    updatedOverviews,
    usedPass2Llm,
    prunedHoles,
    durationMs: Date.now() - startedAt,
  };
}
