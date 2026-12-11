import Graph from "graphology";
import louvain from "graphology-communities-louvain";
import type {
  DagCandidateBridgeInput,
  DagModuleInput,
  DagPass2Input,
  FrontierBriefingPromptInput,
  ModuleSpinePromptInput,
} from "./prompts.js";
import {
  ATLAS_V3_SCHEMA_VERSION,
  type AtlasOverrides,
  type AtlasStats,
  type CausalSpineStep,
  type ConceptConsolidation,
  type Continent,
  type ContinentSourceRef,
  canonicalBridgeKey,
  conceptIdFromKey,
  type DagPass2Response,
  type ExposureEvidence,
  type FrontierBriefingResponse,
  type FrontierItem,
  type FrontierMention,
  fnv1aHex,
  type HoleDigestFile,
  type InquiryEvidence,
  type LateralLink,
  type ModuleSpineResponse,
  type NodeDigest,
  normalizeConceptKey,
  type RetrievalLink,
  type SharedConcept,
  type ThreadSummary,
  type TopicModule,
} from "./schema.js";

const MAX_MODULE_CONCEPTS = 18;
const MAX_RETRIEVAL_LINKS_PER_CONCEPT = 10;

const BUILTIN_GENERIC_STOPWORDS = new Set([
  "ai",
  "llm",
  "concept",
  "question",
  "note",
  "todo",
  "code",
  "system",
  "model",
  "data",
  "概念",
  "问题",
  "原理",
  "机制",
  "系统",
  "模型",
  "方法",
  "笔记",
  "代码",
  "知识",
  "学习",
  "结构",
  "过程",
  "功能",
  "应用",
  "配置",
  "技术",
  "original question",
  "基本正确",
  "核心结论",
  "总结",
  "补充说明",
  "参考",
  "示例",
  "注意",
]);

interface MutableConcept {
  id: string;
  canonical: string;
  aliases: Set<string>;
  inquiry_evidence: InquiryEvidence[];
  exposure_evidence: ExposureEvidence[];
  mechanisms: Set<string>;
  thread_ids: Set<string>;
  hole_ids: Set<string>;
  folder_names: Set<string>;
}

export interface DraftDagGraphResult {
  concepts: SharedConcept[];
  draftModules: TopicModule[];
  retrievalLinks: RetrievalLink[];
  candidateBridges: DagCandidateBridgeInput[];
  pass2Input: DagPass2Input;
  frontiers: FrontierItem[];
  threads: ThreadSummary[];
}

function createSeededRng(seedValue = 0x51a71a5): () => number {
  let seed = seedValue;
  return (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildAliasResolver(
  digests: HoleDigestFile[],
  overrides: AtlasOverrides,
  extraMerges: Array<{ from: string; into: string }> = [],
  consolidation?: ConceptConsolidation,
): { resolve: (raw: string) => { id: string; canonical: string } } {
  const canonicalCounts = new Map<string, Map<string, number>>();
  const keyToPreferred = new Map<string, string>();
  const aliasLinks = new Map<string, string>();

  const recordName = (raw: string): void => {
    const clean = raw.trim();
    if (!clean) return;
    const key = normalizeConceptKey(clean);
    if (!key) return;
    let counts = canonicalCounts.get(key);
    if (!counts) {
      counts = new Map();
      canonicalCounts.set(key, counts);
    }
    counts.set(clean, (counts.get(clean) ?? 0) + 1);
  };

  for (const digest of digests) {
    for (const node of digest.nodes) {
      for (const c of node.inquiry.focus_concepts) {
        recordName(c.canonical);
        for (const a of c.aliases) recordName(a);
        const ck = normalizeConceptKey(c.canonical);
        for (const a of c.aliases) {
          const ak = normalizeConceptKey(a);
          if (ak && ck && ak !== ck) aliasLinks.set(ak, ck);
        }
      }
      for (const exp of node.exposure.introduced_concepts) {
        recordName(exp.canonical);
      }
    }
  }

  for (const [key, counts] of canonicalCounts.entries()) {
    const best = [...counts.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]),
    )[0]?.[0];
    if (best) keyToPreferred.set(key, best);
  }

  const mergeList = [
    ...(consolidation?.merges ?? []),
    ...overrides.merges.map((m) => ({ from: m.from, into: m.into })),
    ...extraMerges,
  ];
  for (const m of mergeList) {
    const fromKey = normalizeConceptKey(m.from);
    const intoKey = normalizeConceptKey(m.into);
    if (fromKey && intoKey && fromKey !== intoKey) {
      aliasLinks.set(fromKey, intoKey);
      if (!keyToPreferred.has(intoKey)) keyToPreferred.set(intoKey, m.into.trim());
    }
  }

  const resolveKey = (key: string): string => {
    let cur = key;
    const seen = new Set<string>();
    while (aliasLinks.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = aliasLinks.get(cur) ?? cur;
    }
    return cur;
  };

  return {
    resolve(raw: string): { id: string; canonical: string } {
      const k = resolveKey(normalizeConceptKey(raw));
      const id = conceptIdFromKey(k || raw);
      const canonical = keyToPreferred.get(k) ?? raw.trim();
      return { id, canonical: canonical || id };
    },
  };
}

function buildClusterGraph(concepts: SharedConcept[], links: RetrievalLink[]): Record<string, number> {
  const graph = new Graph({ type: "undirected" });
  for (const c of concepts) graph.addNode(c.id);

  for (const l of links) {
    if (!graph.hasNode(l.source_concept_id) || !graph.hasNode(l.target_concept_id)) continue;
    if (l.source_concept_id === l.target_concept_id) continue;
    if (graph.hasEdge(l.source_concept_id, l.target_concept_id)) {
      const prev = Number(graph.getEdgeAttribute(l.source_concept_id, l.target_concept_id, "weight") ?? 1);
      graph.setEdgeAttribute(l.source_concept_id, l.target_concept_id, "weight", prev + l.weight);
    } else {
      graph.addEdge(l.source_concept_id, l.target_concept_id, { weight: l.weight });
    }
  }

  // Also link concepts sharing the same hole softly so isolated nodes cluster sensibly
  const byHole = new Map<string, string[]>();
  for (const c of concepts) {
    for (const ev of c.inquiry_evidence) {
      const list = byHole.get(ev.hole_id) ?? [];
      list.push(c.id);
      byHole.set(ev.hole_id, list);
    }
  }
  for (const ids of byHole.values()) {
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length && i < 24; i += 1) {
      for (let j = i + 1; j < unique.length && j < 24; j += 1) {
        const a = unique[i];
        const b = unique[j];
        if (!a || !b || a === b) continue;
        if (!graph.hasEdge(a, b)) graph.addEdge(a, b, { weight: 0.25 });
      }
    }
  }

  if (graph.order === 0) return {};
  return louvain(graph, {
    resolution: 1.15,
    rng: createSeededRng(),
    getEdgeWeight: "weight",
  });
}

function splitOversizedModule(
  memberIds: string[],
  conceptById: Map<string, SharedConcept>,
  links: RetrievalLink[],
): string[][] {
  if (memberIds.length <= MAX_MODULE_CONCEPTS) return [memberIds];
  const subConcepts = memberIds
    .map((id) => conceptById.get(id))
    .filter((c): c is SharedConcept => Boolean(c));
  const memberSet = new Set(memberIds);
  const subLinks = links.filter(
    (l) => memberSet.has(l.source_concept_id) && memberSet.has(l.target_concept_id),
  );
  const subGraph = new Graph({ type: "undirected" });
  for (const c of subConcepts) subGraph.addNode(c.id);
  for (const l of subLinks) {
    if (
      l.source_concept_id !== l.target_concept_id &&
      !subGraph.hasEdge(l.source_concept_id, l.target_concept_id)
    ) {
      subGraph.addEdge(l.source_concept_id, l.target_concept_id, { weight: l.weight });
    }
  }
  const comm =
    subGraph.size > 0
      ? louvain(subGraph, { resolution: 1.5, rng: createSeededRng(0xabc123), getEdgeWeight: "weight" })
      : {};
  const buckets = new Map<number, string[]>();
  for (const id of memberIds) {
    const cid = comm[id] ?? 0;
    const list = buckets.get(cid) ?? [];
    list.push(id);
    buckets.set(cid, list);
  }
  const groups = [...buckets.values()];
  if (groups.length > 1) return groups;

  // Deterministic chunk fallback when disconnected
  const chunks: string[][] = [];
  for (let i = 0; i < memberIds.length; i += MAX_MODULE_CONCEPTS) {
    chunks.push(memberIds.slice(i, i + MAX_MODULE_CONCEPTS));
  }
  return chunks;
}

export function buildDraftDagGraph(
  digests: HoleDigestFile[],
  overrides: AtlasOverrides,
  extraMerges: Array<{ from: string; into: string }> = [],
  consolidation?: ConceptConsolidation,
  existingPinnedContinents: Array<{ title: string; scope_prompt: string }> = [],
): DraftDagGraphResult {
  const resolver = buildAliasResolver(digests, overrides, extraMerges, consolidation);
  const stopwords = new Set([
    ...BUILTIN_GENERIC_STOPWORDS,
    ...overrides.generic_stopwords.map((w) => normalizeConceptKey(w)),
  ]);
  const droppedIds = new Set(consolidation?.drop_noise_ids ?? []);

  const conceptMap = new Map<string, MutableConcept>();
  const allThreads: ThreadSummary[] = [];
  const allNodes: Array<{ digest: HoleDigestFile; node: NodeDigest }> = [];

  for (const digest of digests) {
    allThreads.push(...digest.threads);
    for (const node of digest.nodes) {
      allNodes.push({ digest, node });
    }
  }

  const getOrCreateConcept = (rawName: string): MutableConcept | null => {
    const resolved = resolver.resolve(rawName);
    const norm = normalizeConceptKey(resolved.canonical);
    if (!norm || stopwords.has(norm) || droppedIds.has(resolved.id)) return null;
    let entry = conceptMap.get(resolved.id);
    if (!entry) {
      entry = {
        id: resolved.id,
        canonical: resolved.canonical,
        aliases: new Set(),
        inquiry_evidence: [],
        exposure_evidence: [],
        mechanisms: new Set(),
        thread_ids: new Set(),
        hole_ids: new Set(),
        folder_names: new Set(),
      };
      conceptMap.set(resolved.id, entry);
    }
    if (rawName.trim() && rawName.trim() !== entry.canonical) {
      entry.aliases.add(rawName.trim());
    }
    return entry;
  };

  const mechMergeMap = new Map<string, string>();
  for (const mm of consolidation?.mechanism_merges ?? []) {
    const fromKey = normalizeConceptKey(mm.from);
    const intoVal = mm.into.trim();
    if (fromKey && intoVal && fromKey !== normalizeConceptKey(intoVal)) {
      mechMergeMap.set(fromKey, intoVal);
    }
  }
  const resolveMechanism = (raw: string): string => {
    let cur = raw.trim();
    const seen = new Set<string>();
    while (cur) {
      const k = normalizeConceptKey(cur);
      if (!k || seen.has(k)) break;
      seen.add(k);
      const next = mechMergeMap.get(k);
      if (!next) break;
      cur = next;
    }
    return cur;
  };

  for (const { digest, node } of allNodes) {
    for (const fc of node.inquiry.focus_concepts) {
      const c = getOrCreateConcept(fc.canonical);
      if (!c) continue;
      for (const a of fc.aliases) {
        if (a.trim() !== c.canonical) c.aliases.add(a.trim());
      }
      c.thread_ids.add(node.thread_id);
      c.hole_ids.add(digest.hole_id);
      if (digest.folder_name) c.folder_names.add(digest.folder_name);
      c.inquiry_evidence.push({
        hole_id: digest.hole_id,
        hole_title: digest.hole_title,
        node_id: node.node_id,
        thread_id: node.thread_id,
        created_at: node.created_at,
        raw_question: node.raw_question,
        resolved_question: node.inquiry.resolved_question,
        selected_text: node.selected_text,
        inquiry_act: node.inquiry.inquiry_act,
        thinking_step: node.inquiry.thinking_step,
      });
      for (const mech of node.inquiry.mechanisms) {
        const clean = resolveMechanism(mech);
        if (clean.length >= 2) c.mechanisms.add(clean);
      }
    }
  }

  for (const { digest, node } of allNodes) {
    for (const exp of node.exposure.introduced_concepts) {
      const resolved = resolver.resolve(exp.canonical);
      const c = conceptMap.get(resolved.id);
      if (!c) continue;
      c.exposure_evidence.push({
        hole_id: digest.hole_id,
        hole_title: digest.hole_title,
        node_id: node.node_id,
        thread_id: node.thread_id,
        role: exp.role,
        evidence_quote: exp.evidence_quote,
      });
    }
  }

  if (consolidation?.concept_mechanisms) {
    for (const [rawId, tags] of Object.entries(consolidation.concept_mechanisms)) {
      const resolved = resolver.resolve(rawId);
      const target = conceptMap.get(rawId) ?? conceptMap.get(resolved.id);
      if (!target) continue;
      for (const t of tags) {
        const clean = resolveMechanism(t);
        if (clean.length >= 2) target.mechanisms.add(clean);
      }
    }
  }

  const totalHoles = Math.max(digests.length, 1);
  const concepts: SharedConcept[] = [];
  for (const mc of conceptMap.values()) {
    if (mc.inquiry_evidence.length === 0) continue;
    const distinctDays = new Set(
      mc.inquiry_evidence.map((e) => (e.created_at ? e.created_at.slice(0, 10) : "unknown")),
    );
    const sortedDates = mc.inquiry_evidence
      .map((e) => (e.created_at ? Date.parse(e.created_at) : Number.NaN))
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => a - b);
    const spanDays =
      sortedDates.length >= 2
        ? Math.max(
            0,
            Math.round(((sortedDates[sortedDates.length - 1] ?? 0) - (sortedDates[0] ?? 0)) / 86400000),
          )
        : 0;
    const hasForgotten = mc.inquiry_evidence.some((e) => e.inquiry_act === "revisit_forgotten");
    const hasCorrection = mc.inquiry_evidence.some((e) => e.inquiry_act === "correction");
    const isRevisited =
      mc.hole_ids.size >= 2 || mc.thread_ids.size >= 2 || distinctDays.size >= 2 || hasForgotten;

    const engagementScore =
      mc.inquiry_evidence.length * 1.4 +
      mc.hole_ids.size * 1.8 +
      mc.mechanisms.size * 0.9 +
      (hasCorrection ? 1.0 : 0);

    const isGenericTag =
      mc.hole_ids.size / totalHoles > 0.65 && mc.inquiry_evidence.length <= mc.hole_ids.size + 1;

    const importanceTier =
      mc.hole_ids.size >= 2 || mc.inquiry_evidence.length >= 3 || mc.mechanisms.size >= 2
        ? "hub"
        : mc.inquiry_evidence.length >= 2 || mc.mechanisms.size >= 1
          ? "standard"
          : "detail";

    concepts.push({
      id: mc.id,
      canonical: mc.canonical,
      aliases: [...mc.aliases].slice(0, 10),
      continent_ids: [],
      module_ids: [],
      convergence_count: 0,
      status: "explored",
      is_generic_territory_tag: isGenericTag,
      engagement_score: Math.round(engagementScore * 100) / 100,
      importance_tier: importanceTier,
      revisit: {
        is_revisited: isRevisited,
        distinct_holes: mc.hole_ids.size,
        distinct_days: distinctDays.size,
        span_days: spanDays,
        has_forgotten_signal: hasForgotten,
        has_correction_signal: hasCorrection,
      },
      inquiry_evidence: mc.inquiry_evidence,
      exposure_evidence: mc.exposure_evidence,
      mechanisms: [...mc.mechanisms].slice(0, 5),
    });
  }

  concepts.sort((a, b) => b.engagement_score - a.engagement_score || a.canonical.localeCompare(b.canonical));
  const conceptById = new Map(concepts.map((c) => [c.id, c]));

  // Build background retrieval links (for 1-hop query expansion ONLY)
  const retrievalLinks = buildBackgroundRetrievalLinks(concepts);

  // Build cohesive TopicModules via single-level Louvain (no d=1 junk shells)
  const commMap = buildClusterGraph(concepts, retrievalLinks);
  const rawGroups = new Map<number, string[]>();
  for (const c of concepts) {
    const comm = commMap[c.id] ?? 0;
    const list = rawGroups.get(comm) ?? [];
    list.push(c.id);
    rawGroups.set(comm, list);
  }

  const moduleBuckets: string[][] = [];
  for (const memberIds of rawGroups.values()) {
    if (memberIds.length <= 2 && rawGroups.size > 4) {
      // Fold tiny 1-2 concept dust into the largest connected module or keep if standalone
      const bestTarget = moduleBuckets
        .map((bucket, idx) => ({
          idx,
          score: retrievalLinks.filter(
            (l) =>
              (memberIds.includes(l.source_concept_id) && bucket.includes(l.target_concept_id)) ||
              (memberIds.includes(l.target_concept_id) && bucket.includes(l.source_concept_id)),
          ).length,
        }))
        .sort((a, b) => b.score - a.score)[0];
      if (bestTarget && bestTarget.score > 0) {
        moduleBuckets[bestTarget.idx]?.push(...memberIds);
        continue;
      }
    }
    moduleBuckets.push(...splitOversizedModule(memberIds, conceptById, retrievalLinks));
  }

  const draftModules: TopicModule[] = moduleBuckets.map((memberIds, idx) => {
    const id = `mod_${idx}`;
    const members = memberIds
      .map((cid) => conceptById.get(cid))
      .filter((c): c is SharedConcept => Boolean(c));
    const holeIds = [...new Set(members.flatMap((m) => m.inquiry_evidence.map((e) => e.hole_id)))];
    const topNames = members
      .slice()
      .sort((a, b) => b.engagement_score - a.engagement_score)
      .slice(0, 3)
      .map((m) => m.canonical);
    for (const m of members) {
      if (!m.module_ids.includes(id)) m.module_ids.push(id);
    }
    return {
      id,
      name: topNames.join(" · ") || `专题子岛 ${idx + 1}`,
      one_liner: `${members.length} 个共享概念 · 覆盖 ${holeIds.length} 个画布`,
      continent_ids: [],
      concept_ids: memberIds,
      frontier_ids: [],
      hole_ids: holeIds,
      causal_spine: [],
    };
  });

  // Candidate cross-branch / cross-hole bridges for Pass 2A
  const candidateBridges = buildCandidateBridges(concepts, retrievalLinks);

  // Build Frontiers (unexplored_mention across >=2 threads OR explicit_todo)
  const frontiers = buildRawFrontiers(allNodes, conceptById, resolver, overrides, stopwords, droppedIds);

  const pass2Modules: DagModuleInput[] = draftModules.map((mod) => {
    const members = mod.concept_ids
      .map((id) => conceptById.get(id))
      .filter((c): c is SharedConcept => Boolean(c));
    const holeTitles = [
      ...new Set(members.flatMap((c) => c.inquiry_evidence.map((e) => e.hole_title))),
    ].slice(0, 6);
    const folderNames = [
      ...new Set(
        digests
          .filter((d) => mod.hole_ids.includes(d.hole_id) && d.folder_name)
          .map((d) => d.folder_name as string),
      ),
    ];
    return {
      module_id: mod.id,
      hole_titles: holeTitles,
      folder_names: folderNames,
      top_concepts: members
        .slice()
        .sort((a, b) => b.engagement_score - a.engagement_score)
        .slice(0, 8)
        .map((c) => ({
          id: c.id,
          canonical: c.canonical,
          inquiry_count: c.inquiry_evidence.length,
          mechanisms: c.mechanisms.slice(0, 3),
        })),
    };
  });

  const exploredCatalog = concepts.slice(0, 140).map((c) => ({
    concept_id: c.id,
    canonical: c.canonical,
    module_id: c.module_ids[0] ?? "mod_0",
    hole_title: c.inquiry_evidence[0]?.hole_title ?? "",
    mechanisms: c.mechanisms.slice(0, 3),
    sample_question: c.inquiry_evidence[0]?.resolved_question ?? "",
  }));

  return {
    concepts,
    draftModules,
    retrievalLinks,
    candidateBridges,
    pass2Input: {
      draft_modules: pass2Modules,
      candidate_bridges: candidateBridges,
      pinned_continents: existingPinnedContinents,
      explored_mechanisms_catalog: exploredCatalog,
    },
    frontiers,
    threads: allThreads,
  };
}

function buildBackgroundRetrievalLinks(concepts: SharedConcept[]): RetrievalLink[] {
  // Third Brain-style inverted posting index over controlled mechanisms:
  // weight = 4 / df, dropping ubiquitous tags exceeding specificity cap.
  const postings = new Map<string, string[]>();
  for (const c of concepts) {
    for (const mech of new Set(c.mechanisms)) {
      const key = normalizeConceptKey(mech);
      if (!key) continue;
      const list = postings.get(key) ?? [];
      list.push(c.id);
      postings.set(key, list);
    }
  }
  const maxAllowedDf = Math.max(4, Math.min(32, Math.floor(concepts.length * 0.12)));

  const mechPairScores = new Map<string, { a: string; b: string; score: number }>();
  for (const ids of postings.values()) {
    if (ids.length < 2 || ids.length > maxAllowedDf) continue;
    const contrib = 4 / ids.length;
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i];
      if (!a) continue;
      for (let j = i + 1; j < ids.length; j += 1) {
        const b = ids[j];
        if (!b || a === b) continue;
        const key = canonicalBridgeKey(a, b);
        const cur = mechPairScores.get(key) ?? { a, b, score: 0 };
        cur.score += contrib;
        mechPairScores.set(key, cur);
      }
    }
  }

  const links: RetrievalLink[] = [];
  const perConceptCount = new Map<string, number>();
  const seenPairs = new Set<string>();
  const addLink = (a: string, b: string, kind: RetrievalLink["kind"], weight: number): void => {
    if (a === b) return;
    const key = canonicalBridgeKey(a, b);
    if (seenPairs.has(key)) return;
    if ((perConceptCount.get(a) ?? 0) >= MAX_RETRIEVAL_LINKS_PER_CONCEPT) return;
    if ((perConceptCount.get(b) ?? 0) >= MAX_RETRIEVAL_LINKS_PER_CONCEPT) return;
    seenPairs.add(key);
    links.push({
      id: `rl_${fnv1aHex(`${kind}:${key}`).slice(0, 10)}`,
      source_concept_id: a,
      target_concept_id: b,
      kind,
      weight: Math.round(weight * 1000) / 1000,
    });
    perConceptCount.set(a, (perConceptCount.get(a) ?? 0) + 1);
    perConceptCount.set(b, (perConceptCount.get(b) ?? 0) + 1);
  };

  // Prioritize highest-specificity mechanism collisions first
  const sortedMechPairs = [...mechPairScores.values()].sort((x, y) => y.score - x.score);
  for (const pair of sortedMechPairs) {
    addLink(pair.a, pair.b, "shared_mechanism", pair.score);
  }

  // Fill remaining slots with same-thread co-occurrence
  for (let i = 0; i < concepts.length; i += 1) {
    const a = concepts[i];
    if (!a) continue;
    const aThreads = new Set(a.inquiry_evidence.map((e) => e.thread_id));
    for (let j = i + 1; j < concepts.length; j += 1) {
      const b = concepts[j];
      if (!b) continue;
      let sharedThreads = 0;
      for (const e of b.inquiry_evidence) {
        if (aThreads.has(e.thread_id)) sharedThreads += 1;
      }
      if (sharedThreads > 0) {
        addLink(a.id, b.id, "same_thread", 1.0 + Math.min(sharedThreads, 3) * 0.35);
      }
    }
  }
  return links;
}

function buildCandidateBridges(
  concepts: SharedConcept[],
  retrievalLinks: RetrievalLink[],
): DagCandidateBridgeInput[] {
  const byId = new Map(concepts.map((c) => [c.id, c]));
  const ordered = [...retrievalLinks].sort(
    (a, b) =>
      Number(b.kind === "shared_mechanism") - Number(a.kind === "shared_mechanism") || b.weight - a.weight,
  );
  const out: DagCandidateBridgeInput[] = [];
  for (const l of ordered) {
    const s = byId.get(l.source_concept_id);
    const t = byId.get(l.target_concept_id);
    if (!s || !t) continue;
    const sHoles = new Set(s.inquiry_evidence.map((e) => e.hole_id));
    const tHoles = new Set(t.inquiry_evidence.map((e) => e.hole_id));
    const isCrossHole = [...sHoles].some((h) => !tHoles.has(h)) || [...tHoles].some((h) => !sHoles.has(h));
    if (!isCrossHole && l.kind === "same_thread") continue;
    const sMechKeys = new Set(s.mechanisms.map((m) => normalizeConceptKey(m)));
    const sharedMechanisms = t.mechanisms.filter((m) => sMechKeys.has(normalizeConceptKey(m)));
    out.push({
      candidate_id: l.id,
      source_concept_id: s.id,
      source_canonical: s.canonical,
      source_hole: s.inquiry_evidence[0]?.hole_title ?? "",
      source_question: s.inquiry_evidence[0]?.resolved_question ?? "",
      source_mechanisms: s.mechanisms.slice(0, 3),
      target_concept_id: t.id,
      target_canonical: t.canonical,
      target_hole: t.inquiry_evidence[0]?.hole_title ?? "",
      target_question: t.inquiry_evidence[0]?.resolved_question ?? "",
      target_mechanisms: t.mechanisms.slice(0, 3),
      shared_mechanisms: sharedMechanisms.slice(0, 3),
      is_cross_hole: isCrossHole,
    });
    if (out.length >= 40) break;
  }
  return out;
}

function buildRawFrontiers(
  allNodes: Array<{ digest: HoleDigestFile; node: NodeDigest }>,
  conceptById: Map<string, SharedConcept>,
  resolver: { resolve: (raw: string) => { id: string; canonical: string } },
  overrides: AtlasOverrides,
  stopwords: Set<string>,
  droppedIds: Set<string>,
): FrontierItem[] {
  const dismissed = new Set(overrides.dismissed_frontiers.map((d) => normalizeConceptKey(d.concept_key)));
  const mentionMap = new Map<
    string,
    {
      label: string;
      mentions: FrontierMention[];
      threads: Set<string>;
      holes: Set<string>;
      anchors: Set<string>;
    }
  >();

  const todos: FrontierItem[] = [];
  for (const { digest, node } of allNodes) {
    const anchorIds = node.inquiry.focus_concepts
      .map((fc) => resolver.resolve(fc.canonical).id)
      .filter((id) => conceptById.has(id));

    if (node.inquiry.inquiry_act === "explicit_todo") {
      todos.push({
        id: `todo::${digest.hole_id}::${node.node_id}`,
        kind: "explicit_todo",
        concept_id: anchorIds[0] ?? `todo-${node.node_id.slice(0, 8)}`,
        label: node.inquiry.resolved_question,
        continent_ids: [],
        module_ids: [],
        anchor_concept_ids: anchorIds,
        status: "frontier",
        branch_count: 1,
        hole_count: 1,
        score: 4.5,
        reason: "用户显式标记的待探索问题",
        suggested_questions: [node.inquiry.resolved_question],
        curated_by_llm: false,
        mentions: [
          {
            hole_id: digest.hole_id,
            hole_title: digest.hole_title,
            node_id: node.node_id,
            role: "todo",
            quote: node.raw_question || node.inquiry.resolved_question,
          },
        ],
      });
    }

    for (const exp of node.exposure.introduced_concepts) {
      const resolved = resolver.resolve(exp.canonical);
      const norm = normalizeConceptKey(resolved.canonical);
      if (!norm || stopwords.has(norm) || droppedIds.has(resolved.id) || dismissed.has(norm)) continue;
      if (conceptById.has(resolved.id)) continue;

      let entry = mentionMap.get(resolved.id);
      if (!entry) {
        entry = {
          label: resolved.canonical,
          mentions: [],
          threads: new Set(),
          holes: new Set(),
          anchors: new Set(),
        };
        mentionMap.set(resolved.id, entry);
      }
      entry.threads.add(node.thread_id);
      entry.holes.add(digest.hole_id);
      for (const a of anchorIds) entry.anchors.add(a);
      entry.mentions.push({
        hole_id: digest.hole_id,
        hole_title: digest.hole_title,
        node_id: node.node_id,
        role: exp.role,
        quote: exp.evidence_quote,
      });
    }
  }

  const mentionsList: FrontierItem[] = [];
  for (const [id, entry] of mentionMap.entries()) {
    if (entry.threads.size < 2) continue;
    mentionsList.push({
      id: `frontier::${id}`,
      kind: "unexplored_mention",
      concept_id: id,
      label: entry.label,
      continent_ids: [],
      module_ids: [],
      anchor_concept_ids: [...entry.anchors].slice(0, 6),
      status: "frontier",
      branch_count: entry.threads.size,
      hole_count: entry.holes.size,
      score: Math.round((entry.threads.size * 1.6 + entry.holes.size * 1.4) * 100) / 100,
      reason: `在 ${entry.threads.size} 条探索脉络（${entry.holes.size} 个画布）的 AI 材料中出现，尚无独立追问。`,
      suggested_questions: [],
      curated_by_llm: false,
      mentions: entry.mentions.slice(0, 8),
    });
  }

  mentionsList.sort((a, b) => b.score - a.score);
  return [...mentionsList.slice(0, 28), ...todos].slice(0, 40);
}

export function applyDagPass2Synthesis(
  draft: DraftDagGraphResult,
  pass2: DagPass2Response | null,
  overrides: AtlasOverrides,
  preservedPinnedContinents: Continent[] = [],
): {
  continents: Continent[];
  modules: TopicModule[];
  concepts: SharedConcept[];
  lateral_links: LateralLink[];
} {
  const conceptById = new Map(draft.concepts.map((c) => [c.id, { ...c, continent_ids: [] as string[] }]));
  const moduleById = new Map(draft.draftModules.map((m) => [m.id, { ...m, continent_ids: [] as string[] }]));
  const blocked = new Set(overrides.blocked_bridges.map((b) => b.bridge_key));

  const continents: Continent[] = [];
  const attachedModules = new Set<string>();
  const now = new Date().toISOString();

  const sourceContinents = pass2?.continents ?? [];
  sourceContinents.forEach((pc, idx) => {
    const id = pc.id || `continent_${fnv1aHex(pc.title).slice(0, 8)}`;
    const modIds = [...new Set(pc.module_ids.filter((mid) => moduleById.has(mid)))];
    const extraConceptIds = pc.extra_concept_ids.filter((cid) => conceptById.has(cid));
    if (modIds.length === 0 && extraConceptIds.length === 0) return;

    const conceptSet = new Set<string>(extraConceptIds);
    const holeSet = new Set<string>();
    for (const mid of modIds) {
      attachedModules.add(mid);
      const mod = moduleById.get(mid);
      if (!mod) continue;
      if (!mod.continent_ids.includes(id)) mod.continent_ids.push(id);
      for (const cid of mod.concept_ids) conceptSet.add(cid);
      for (const hid of mod.hole_ids) holeSet.add(hid);
    }
    for (const cid of conceptSet) {
      const c = conceptById.get(cid);
      if (!c) continue;
      if (!c.continent_ids.includes(id)) c.continent_ids.push(id);
      for (const ev of c.inquiry_evidence) holeSet.add(ev.hole_id);
    }

    const sourceRefs = collectSourceRefsForConcepts(conceptSet, conceptById);
    continents.push({
      id,
      title: overrides.territory_renames[id] ?? pc.title,
      description: pc.description,
      origin: "auto_continent",
      scope_prompt: `${pc.title}：${pc.description}`,
      pinned: false,
      color_index: idx % 8,
      module_ids: modIds,
      concept_ids: [...conceptSet],
      frontier_ids: [],
      hole_ids: [...holeSet],
      source_node_refs: sourceRefs,
      source_signature: fnv1aHex(
        sourceRefs.map((r) => `${r.hole_id}:${r.node_id}:${r.content_hash}`).join("|"),
      ),
      document_markdown: "",
      updated_at: now,
    });
  });

  // Fallback for any module not attached by Pass 2
  const unattached = [...moduleById.values()].filter((m) => !attachedModules.has(m.id));
  if (unattached.length > 0) {
    const id = `continent_general_${fnv1aHex(unattached.map((m) => m.id).join(",")).slice(0, 6)}`;
    const conceptSet = new Set<string>();
    const holeSet = new Set<string>();
    for (const mod of unattached) {
      mod.continent_ids.push(id);
      for (const cid of mod.concept_ids) conceptSet.add(cid);
      for (const hid of mod.hole_ids) holeSet.add(hid);
    }
    for (const cid of conceptSet) {
      const c = conceptById.get(cid);
      if (c && !c.continent_ids.includes(id)) c.continent_ids.push(id);
    }
    const sourceRefs = collectSourceRefsForConcepts(conceptSet, conceptById);
    continents.push({
      id,
      title: continents.length === 0 ? "综合知识探索大陆" : "待归类专题探索",
      description: "自动汇总尚未归入特定大陆的探索模块。",
      origin: "auto_continent",
      scope_prompt: "综合专题探索",
      pinned: false,
      color_index: continents.length % 8,
      module_ids: unattached.map((m) => m.id),
      concept_ids: [...conceptSet],
      frontier_ids: [],
      hole_ids: [...holeSet],
      source_node_refs: sourceRefs,
      source_signature: fnv1aHex(
        sourceRefs.map((r) => `${r.hole_id}:${r.node_id}:${r.content_hash}`).join("|"),
      ),
      document_markdown: "",
      updated_at: now,
    });
  }

  // Re-attach preserved pinned user Global Ask Continents cleanly onto current DAG
  // (re-matching via stable source_node_refs so --force recompiles keep pinned continents linked!)
  for (const pinned of preservedPinnedContinents) {
    const refKeys = new Set(pinned.source_node_refs.map((r) => `${r.hole_id}::${r.node_id}`));
    const matchedConceptIds = new Set(pinned.concept_ids.filter((cid) => conceptById.has(cid)));
    if (refKeys.size > 0) {
      for (const c of conceptById.values()) {
        if (c.inquiry_evidence.some((e) => refKeys.has(`${e.hole_id}::${e.node_id}`))) {
          matchedConceptIds.add(c.id);
        }
      }
    }
    const matchedModuleIds = new Set(pinned.module_ids.filter((mid) => moduleById.has(mid)));
    for (const m of moduleById.values()) {
      if (m.concept_ids.some((cid) => matchedConceptIds.has(cid))) {
        matchedModuleIds.add(m.id);
      }
    }
    const validModules = [...matchedModuleIds];
    const validConcepts = [...matchedConceptIds];
    for (const mid of validModules) {
      const m = moduleById.get(mid);
      if (m && !m.continent_ids.includes(pinned.id)) m.continent_ids.push(pinned.id);
    }
    for (const cid of validConcepts) {
      const c = conceptById.get(cid);
      if (c && !c.continent_ids.includes(pinned.id)) c.continent_ids.push(pinned.id);
    }
    continents.push({
      ...pinned,
      module_ids: validModules,
      concept_ids: validConcepts,
    });
  }

  // Lateral links: contrast & resonance from Pass 2A
  const lateralLinks: LateralLink[] = [];
  const seenKeys = new Set<string>();
  for (const link of pass2?.lateral_links ?? []) {
    const s = conceptById.get(link.source_concept_id);
    const t = conceptById.get(link.target_concept_id);
    if (!s || !t || s.id === t.id) continue;
    const key = canonicalBridgeKey(s.id, t.id);
    if (blocked.has(key) || seenKeys.has(`${link.kind}:${key}`)) continue;
    seenKeys.add(`${link.kind}:${key}`);
    lateralLinks.push({
      id: `lat_${fnv1aHex(`${link.kind}:${key}`).slice(0, 10)}`,
      source_concept_id: s.id,
      target_concept_id: t.id,
      kind: link.kind,
      label: link.label,
      explanation: link.explanation,
      weight: link.strength,
      verified_by_llm: true,
      ...(s.inquiry_evidence[0]
        ? {
            source_evidence: {
              hole_id: s.inquiry_evidence[0].hole_id,
              hole_title: s.inquiry_evidence[0].hole_title,
              node_id: s.inquiry_evidence[0].node_id,
              resolved_question: s.inquiry_evidence[0].resolved_question,
              quote: s.inquiry_evidence[0].selected_text || s.inquiry_evidence[0].resolved_question,
            },
          }
        : {}),
      ...(t.inquiry_evidence[0]
        ? {
            target_evidence: {
              hole_id: t.inquiry_evidence[0].hole_id,
              hole_title: t.inquiry_evidence[0].hole_title,
              node_id: t.inquiry_evidence[0].node_id,
              resolved_question: t.inquiry_evidence[0].resolved_question,
              quote: t.inquiry_evidence[0].selected_text || t.inquiry_evidence[0].resolved_question,
            },
          }
        : {}),
    });
  }

  // Convergence enrichment: concepts whose holes overlap strongly with another Continent also link to it
  const holeToContinents = new Map<string, string[]>();
  for (const cont of continents) {
    for (const hid of cont.hole_ids) {
      const list = holeToContinents.get(hid) ?? [];
      list.push(cont.id);
      holeToContinents.set(hid, list);
    }
  }

  for (const c of conceptById.values()) {
    if (c.inquiry_evidence.length >= 2) {
      const holeCounts = new Map<string, number>();
      for (const ev of c.inquiry_evidence) {
        holeCounts.set(ev.hole_id, (holeCounts.get(ev.hole_id) ?? 0) + 1);
      }
      for (const [hid, count] of holeCounts.entries()) {
        if (count < 2) continue;
        for (const contId of holeToContinents.get(hid) ?? []) {
          if (!c.continent_ids.includes(contId) && c.continent_ids.length < 4) {
            c.continent_ids.push(contId);
            const targetCont = continents.find((ct) => ct.id === contId);
            if (targetCont && !targetCont.concept_ids.includes(c.id)) {
              targetCont.concept_ids.push(c.id);
            }
          }
        }
      }
    }
    c.convergence_count = c.continent_ids.length;
  }

  return {
    continents,
    modules: [...moduleById.values()],
    concepts: [...conceptById.values()],
    lateral_links: lateralLinks,
  };
}

function collectSourceRefsForConcepts(
  conceptIds: Set<string>,
  conceptById: Map<string, SharedConcept>,
): ContinentSourceRef[] {
  const seen = new Set<string>();
  const refs: ContinentSourceRef[] = [];
  for (const cid of conceptIds) {
    const c = conceptById.get(cid);
    if (!c) continue;
    for (const ev of c.inquiry_evidence) {
      const key = `${ev.hole_id}::${ev.node_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({
        hole_id: ev.hole_id,
        hole_title: ev.hole_title,
        node_id: ev.node_id,
        resolved_question: ev.resolved_question,
        content_hash: "",
      });
    }
  }
  return refs.slice(0, 40);
}

export function buildModuleSpineInputs(
  modules: TopicModule[],
  concepts: SharedConcept[],
  continents: Continent[],
): ModuleSpinePromptInput[] {
  const conceptById = new Map(concepts.map((c) => [c.id, c]));
  const contById = new Map(continents.map((c) => [c.id, c]));
  return modules
    .filter((m) => m.concept_ids.length >= 2)
    .map((m) => ({
      module_id: m.id,
      continent_names: m.continent_ids.map((id) => contById.get(id)?.title ?? id),
      concepts: m.concept_ids
        .map((id) => conceptById.get(id))
        .filter((c): c is SharedConcept => Boolean(c))
        .slice(0, 18)
        .map((c) => ({
          id: c.id,
          canonical: c.canonical,
          mechanisms: c.mechanisms.slice(0, 3),
          sample_question: c.inquiry_evidence[0]?.resolved_question ?? "",
        })),
    }));
}

export function applyModuleSpines(
  modules: TopicModule[],
  concepts: SharedConcept[],
  existingLateralLinks: LateralLink[],
  response: ModuleSpineResponse | null,
): {
  modules: TopicModule[];
  concepts: SharedConcept[];
  lateral_links: LateralLink[];
} {
  const spineByMod = new Map((response?.modules ?? []).map((m) => [m.module_id, m]));
  const conceptMap = new Map(concepts.map((c) => [c.id, { ...c }]));
  const lateralLinks = [...existingLateralLinks];
  const seenCausal = new Set<string>();

  const updatedModules = modules.map((mod) => {
    const entry = spineByMod.get(mod.id);
    if (!entry) return mod;
    const validSteps: CausalSpineStep[] = [];
    let order = 0;
    for (const step of entry.causal_spine) {
      if (!conceptMap.has(step.concept_id)) continue;
      validSteps.push({
        order,
        concept_id: step.concept_id,
        role_label: step.role_label,
        ...(step.causal_link_to_next ? { causal_link_to_next: step.causal_link_to_next } : {}),
      });
      const c = conceptMap.get(step.concept_id);
      if (c) c.importance_tier = "hub";
      order += 1;
    }

    for (let i = 0; i + 1 < validSteps.length; i += 1) {
      const curr = validSteps[i];
      const next = validSteps[i + 1];
      if (!curr || !next || curr.concept_id === next.concept_id) continue;
      const key = `${curr.concept_id}->${next.concept_id}`;
      if (seenCausal.has(key)) continue;
      seenCausal.add(key);
      lateralLinks.push({
        id: `causal_${fnv1aHex(key).slice(0, 10)}`,
        source_concept_id: curr.concept_id,
        target_concept_id: next.concept_id,
        kind: "causal",
        label: curr.role_label,
        explanation: curr.causal_link_to_next ?? `${curr.role_label} → ${next.role_label}`,
        weight: 0.92,
        verified_by_llm: true,
      });
    }

    return {
      ...mod,
      name: entry.name || mod.name,
      one_liner: entry.one_liner || mod.one_liner,
      causal_spine: validSteps,
    };
  });

  return {
    modules: updatedModules,
    concepts: [...conceptMap.values()],
    lateral_links: lateralLinks,
  };
}

export function buildFrontierBriefingInputs(
  frontiers: FrontierItem[],
  concepts: SharedConcept[],
  digests: HoleDigestFile[],
): FrontierBriefingPromptInput[] {
  const conceptById = new Map(concepts.map((c) => [c.id, c]));
  const qByNode = new Map<string, string>();
  for (const d of digests) {
    for (const n of d.nodes) {
      qByNode.set(`${d.hole_id}::${n.node_id}`, n.inquiry.resolved_question);
    }
  }
  return frontiers
    .filter((f) => f.status === "frontier")
    .slice(0, 32)
    .map((f) => ({
      id: f.id,
      kind: f.kind,
      label: f.label,
      anchor_concepts: f.anchor_concept_ids.map((id) => conceptById.get(id)?.canonical ?? id),
      mentions: f.mentions.slice(0, 5).map((m) => ({
        hole_title: m.hole_title,
        node_question: qByNode.get(`${m.hole_id}::${m.node_id}`) ?? m.quote,
        role: m.role,
        quote: m.quote,
      })),
    }));
}

export function applyFrontierBriefings(
  frontiers: FrontierItem[],
  continents: Continent[],
  modules: TopicModule[],
  concepts: SharedConcept[],
  briefing: FrontierBriefingResponse | null,
): {
  frontiers: FrontierItem[];
  continents: Continent[];
  modules: TopicModule[];
} {
  const conceptById = new Map(concepts.map((c) => [c.id, c]));
  const curatedById = new Map((briefing?.frontiers ?? []).map((b) => [b.id, b]));
  const keptFrontiers: FrontierItem[] = [];

  for (const f of frontiers) {
    const cur = curatedById.get(f.id);
    if (cur && f.kind === "unexplored_mention" && cur.keep === false) {
      continue;
    }
    const modSet = new Set<string>();
    const contSet = new Set<string>();
    for (const aid of f.anchor_concept_ids) {
      const ac = conceptById.get(aid);
      if (!ac) continue;
      for (const mid of ac.module_ids) modSet.add(mid);
      for (const cid of ac.continent_ids) contSet.add(cid);
    }
    keptFrontiers.push({
      ...f,
      continent_ids: [...contSet],
      module_ids: [...modSet],
      ...(cur
        ? {
            label: cur.refined_label || f.label,
            context_overview: cur.context_overview,
            why_frontier: cur.why_frontier,
            suggested_questions: cur.suggested_questions,
            curated_by_llm: true,
          }
        : {}),
    });
  }

  const updatedModules = modules.map((m) => ({
    ...m,
    frontier_ids: keptFrontiers.filter((f) => f.module_ids.includes(m.id)).map((f) => f.id),
  }));
  const updatedContinents = continents.map((c) => ({
    ...c,
    frontier_ids: keptFrontiers.filter((f) => f.continent_ids.includes(c.id)).map((f) => f.id),
  }));

  return {
    frontiers: keptFrontiers,
    continents: updatedContinents,
    modules: updatedModules,
  };
}

export function computeAtlasStats(
  threads: ThreadSummary[],
  continents: Continent[],
  modules: TopicModule[],
  concepts: SharedConcept[],
  lateralLinks: LateralLink[],
  frontiers: FrontierItem[],
): AtlasStats {
  const holeIds = new Set(threads.map((t) => t.hole_id));
  const nodeIds = new Set(threads.flatMap((t) => t.node_ids));
  const activeFrontiers = frontiers.filter((f) => f.status === "frontier");

  return {
    hole_count: holeIds.size,
    node_count: nodeIds.size,
    thread_count: threads.length,
    continent_count: continents.length,
    module_count: modules.length,
    explored_concept_count: concepts.length,
    shared_bridge_concept_count: concepts.filter((c) => c.convergence_count >= 2).length,
    revisited_concept_count: concepts.filter((c) => c.revisit.is_revisited).length,
    lateral_link_count: lateralLinks.length,
    frontier_count: activeFrontiers.filter((f) => f.kind === "unexplored_mention").length,
    todo_count: activeFrontiers.filter((f) => f.kind === "explicit_todo").length,
  };
}

export function createEmptyAtlasStats(): AtlasStats {
  return {
    hole_count: 0,
    node_count: 0,
    thread_count: 0,
    continent_count: 0,
    module_count: 0,
    explored_concept_count: 0,
    shared_bridge_concept_count: 0,
    revisited_concept_count: 0,
    lateral_link_count: 0,
    frontier_count: 0,
    todo_count: 0,
  };
}

export { ATLAS_V3_SCHEMA_VERSION };
