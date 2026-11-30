import Graph from "graphology";
import louvain from "graphology-communities-louvain";
import type {
  FrontierBriefingPromptInput,
  Pass2CandidateBridgeInput,
  Pass2GlobalInput,
  Pass2Response,
  Pass2TerritoryInput,
  SubTerritoryPromptInput,
} from "./prompts.js";
import {
  ATLAS_SCHEMA_VERSION,
  type AtlasConcept,
  type AtlasOverrides,
  type AtlasStats,
  type AtlasTerritory,
  type CausalSpineStep,
  type ConceptConsolidation,
  type ConceptMechanism,
  canonicalBridgeKey,
  conceptIdFromKey,
  type ExposureEvidence,
  type FrontierBriefingResponse,
  type FrontierItem,
  type FrontierMention,
  type HoleDigestFile,
  type InquiryEvidence,
  type LocalLink,
  type LocalLinkBreadth,
  type MechanismBridge,
  type NodeDigest,
  normalizeConceptKey,
  type SubTerritorySynthesis,
  type ThreadSummary,
} from "./schema.js";

export const LEAF_CONCEPT_THRESHOLD = 18;
export const MAX_TERRITORY_DEPTH = 3;
const MAX_LOCAL_LINKS_PER_CONCEPT = 8;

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
  abstract_tags: Set<string>;
  inquiry_evidence: InquiryEvidence[];
  exposure_evidence: ExposureEvidence[];
  mechanisms: ConceptMechanism[];
  thread_ids: Set<string>;
  hole_ids: Set<string>;
  folder_names: Set<string>;
}

export interface DraftGraphResult {
  concepts: AtlasConcept[];
  draftTerritories: AtlasTerritory[];
  pass2Input: Pass2GlobalInput;
  deterministicBridges: MechanismBridge[];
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

  const bump = (rawName: string): string => {
    const key = normalizeConceptKey(rawName);
    if (!key) return "";
    let counts = canonicalCounts.get(key);
    if (!counts) {
      counts = new Map();
      canonicalCounts.set(key, counts);
    }
    counts.set(rawName.trim(), (counts.get(rawName.trim()) ?? 0) + 1);
    return key;
  };

  for (const file of digests) {
    for (const node of file.nodes) {
      for (const c of node.inquiry.focus_concepts) {
        const ck = bump(c.canonical);
        if (!ck) continue;
        for (const alias of c.aliases) {
          const ak = normalizeConceptKey(alias);
          if (ak && ak !== ck && !aliasLinks.has(ak)) {
            aliasLinks.set(ak, ck);
          }
        }
      }
      for (const e of node.exposure.introduced_concepts) {
        const ck = bump(e.canonical);
        if (!ck) continue;
        for (const alias of e.aliases) {
          const ak = normalizeConceptKey(alias);
          if (ak && ak !== ck && !aliasLinks.has(ak)) {
            aliasLinks.set(ak, ck);
          }
        }
      }
    }
  }

  // Apply Pass 1.5 consolidation merges, Pass 2 merges, and L1 user overrides (overrides win)
  const allMerges = [...(consolidation?.merges ?? []), ...extraMerges, ...overrides.merges];
  for (const m of allMerges) {
    const fromKey = normalizeConceptKey(m.from);
    const intoKey = normalizeConceptKey(m.into);
    if (fromKey && intoKey && fromKey !== intoKey) {
      aliasLinks.set(fromKey, intoKey);
      aliasLinks.set(conceptIdFromKey(fromKey), intoKey);
    }
  }

  const rootKey = (start: string): string => {
    let cur = start;
    const seen = new Set<string>();
    while (aliasLinks.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = aliasLinks.get(cur) ?? cur;
    }
    return cur;
  };

  for (const [key, variants] of canonicalCounts) {
    const root = rootKey(key);
    if (keyToPreferred.has(root)) continue;
    const rootVariants = canonicalCounts.get(root) ?? variants;
    let bestName = root;
    let bestCount = -1;
    for (const [display, count] of rootVariants) {
      const score = count * 10 + (/[\p{Script=Han}]/u.test(display) ? 1 : 0);
      if (score > bestCount) {
        bestCount = score;
        bestName = display;
      }
    }
    keyToPreferred.set(root, bestName);
  }

  const resolve = (raw: string): { id: string; canonical: string } => {
    const rawKey = normalizeConceptKey(raw);
    const byId = aliasLinks.get(conceptIdFromKey(rawKey));
    const root = rootKey(byId ?? rawKey);
    const canonical = keyToPreferred.get(root) ?? raw.trim();
    return { id: conceptIdFromKey(root), canonical };
  };

  return { resolve };
}

function daysBetween(isoA: string, isoB: string): number {
  const a = Date.parse(isoA);
  const b = Date.parse(isoB);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.abs(b - a) / (1000 * 60 * 60 * 24);
}

function tokenSet(text: string): Set<string> {
  const out = new Set<string>();
  const norm = text.normalize("NFKC").toLowerCase();
  for (const m of norm.matchAll(/[a-z0-9]{2,}/g)) {
    if (m[0]) out.add(m[0]);
  }
  for (const m of norm.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const chars = [...(m[0] ?? "")];
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bi = `${chars[i] ?? ""}${chars[i + 1] ?? ""}`;
      if (bi.length === 2) out.add(bi);
    }
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

export function buildDraftAtlasGraph(
  digests: HoleDigestFile[],
  overrides: AtlasOverrides,
  extraMerges: Array<{ from: string; into: string }> = [],
  consolidation?: ConceptConsolidation,
): DraftGraphResult {
  const { resolve } = buildAliasResolver(digests, overrides, extraMerges, consolidation);
  const allThreads: ThreadSummary[] = digests.flatMap((d) => d.threads);
  const totalThreads = Math.max(1, allThreads.length);
  const holeTitleById = new Map(digests.map((d) => [d.hole_id, d.hole_title || "Untitled"]));
  const folderByHoleId = new Map(digests.map((d) => [d.hole_id, d.folder_name]));

  const customStopwords = new Set([
    ...BUILTIN_GENERIC_STOPWORDS,
    ...overrides.generic_stopwords.map(normalizeConceptKey),
  ]);
  const dropNoiseIds = new Set((consolidation?.drop_noise_ids ?? []).map(conceptIdFromKey));
  const dismissedKeys = new Set(
    overrides.dismissed_frontiers.flatMap((d) => [
      normalizeConceptKey(d.concept_key),
      conceptIdFromKey(d.concept_key),
    ]),
  );
  const blockedBridgeKeys = new Set(overrides.blocked_bridges.map((b) => b.bridge_key));

  // Build resolved abstract_tags map across merged keys
  const tagsByResolvedId = new Map<string, Set<string>>();
  if (consolidation?.abstract_tags) {
    for (const [rawId, tags] of Object.entries(consolidation.abstract_tags)) {
      const { id } = resolve(rawId);
      let set = tagsByResolvedId.get(id);
      if (!set) {
        set = new Set();
        tagsByResolvedId.set(id, set);
      }
      for (const t of tags) {
        if (t.trim()) set.add(t.trim());
      }
    }
  }

  const conceptMap = new Map<string, MutableConcept>();
  const getOrCreate = (rawName: string): MutableConcept | null => {
    const cleaned = rawName.trim();
    if (!cleaned || cleaned.length < 2) return null;
    const norm = normalizeConceptKey(cleaned);
    if (!norm || BUILTIN_GENERIC_STOPWORDS.has(norm)) return null;
    const { id, canonical } = resolve(cleaned);
    let existing = conceptMap.get(id);
    if (!existing) {
      existing = {
        id,
        canonical,
        aliases: new Set<string>(),
        abstract_tags: new Set<string>(tagsByResolvedId.get(id) ?? []),
        inquiry_evidence: [],
        exposure_evidence: [],
        mechanisms: [],
        thread_ids: new Set<string>(),
        hole_ids: new Set<string>(),
        folder_names: new Set<string>(),
      };
      conceptMap.set(id, existing);
    }
    if (cleaned !== existing.canonical) existing.aliases.add(cleaned);
    return existing;
  };

  const threadConcepts = new Map<string, Set<string>>();
  const nodeFocusConcepts = new Map<string, string[]>();
  const explicitTodos: Array<{ file: HoleDigestFile; node: NodeDigest }> = [];

  for (const file of digests) {
    const holeTitle = holeTitleById.get(file.hole_id) ?? file.hole_title;
    const folderName = folderByHoleId.get(file.hole_id) ?? null;

    for (const node of file.nodes) {
      if (node.inquiry.inquiry_act === "explicit_todo") {
        explicitTodos.push({ file, node });
      }

      const focusIdsForNode: string[] = [];
      for (const fc of node.inquiry.focus_concepts) {
        const entry = getOrCreate(fc.canonical);
        if (!entry) continue;
        for (const a of fc.aliases) {
          if (a.trim() && a.trim() !== entry.canonical) entry.aliases.add(a.trim());
        }
        entry.thread_ids.add(node.thread_id);
        entry.hole_ids.add(file.hole_id);
        if (folderName) entry.folder_names.add(folderName);
        entry.inquiry_evidence.push({
          hole_id: file.hole_id,
          hole_title: holeTitle,
          node_id: node.node_id,
          thread_id: node.thread_id,
          created_at: node.created_at,
          raw_question: node.raw_question,
          resolved_question: node.inquiry.resolved_question,
          selected_text: node.selected_text,
          inquiry_act: node.inquiry.inquiry_act,
          thinking_step: node.inquiry.thinking_step,
        });
        for (const m of node.inquiry.mechanisms) {
          entry.mechanisms.push({
            label: m.label,
            summary: m.summary,
            hole_id: file.hole_id,
            hole_title: holeTitle,
            node_id: node.node_id,
            evidence_quote: m.evidence_quote,
          });
        }
        focusIdsForNode.push(entry.id);

        let tc = threadConcepts.get(node.thread_id);
        if (!tc) {
          tc = new Set();
          threadConcepts.set(node.thread_id, tc);
        }
        tc.add(entry.id);
      }
      nodeFocusConcepts.set(`${file.hole_id}::${node.node_id}`, focusIdsForNode);

      for (const ex of node.exposure.introduced_concepts) {
        const entry = getOrCreate(ex.canonical);
        if (!entry) continue;
        for (const a of ex.aliases) {
          if (a.trim() && a.trim() !== entry.canonical) entry.aliases.add(a.trim());
        }
        entry.exposure_evidence.push({
          hole_id: file.hole_id,
          hole_title: holeTitle,
          node_id: node.node_id,
          thread_id: node.thread_id,
          role: ex.role,
          evidence_quote: ex.evidence_quote,
        });
      }
    }
  }

  const genericDfThreshold = totalThreads >= 10 ? Math.max(4, Math.floor(totalThreads * 0.22)) : 999;
  const exploredConcepts: AtlasConcept[] = [];
  const exposureOnlyConcepts: MutableConcept[] = [];

  for (const raw of conceptMap.values()) {
    const isDismissed = dismissedKeys.has(raw.id) || dismissedKeys.has(normalizeConceptKey(raw.canonical));

    if (raw.inquiry_evidence.length === 0) {
      exposureOnlyConcepts.push(raw);
      continue;
    }

    const hasCorrection = raw.inquiry_evidence.some((e) => e.inquiry_act === "correction");
    if (dropNoiseIds.has(raw.id) && !hasCorrection && raw.inquiry_evidence.length < 3) {
      continue;
    }

    const distinctHoles = new Set(raw.inquiry_evidence.map((e) => e.hole_id)).size;
    const dates = raw.inquiry_evidence
      .map((e) => e.created_at)
      .filter((t): t is string => typeof t === "string" && t.length >= 10)
      .sort();
    const distinctDays = new Set(dates.map((d) => d.slice(0, 10))).size;
    const spanDays =
      dates.length >= 2 && dates[0] && dates[dates.length - 1]
        ? Number(daysBetween(dates[0], dates[dates.length - 1] ?? dates[0]).toFixed(1))
        : 0;
    const hasForgotten = raw.inquiry_evidence.some((e) => e.inquiry_act === "revisit_forgotten");

    const normKey = normalizeConceptKey(raw.canonical);
    const isGeneric =
      customStopwords.has(normKey) ||
      (raw.thread_ids.size > genericDfThreshold && raw.mechanisms.length === 0);

    const engagementScore = Number(
      (
        raw.inquiry_evidence.length * 1.4 +
        raw.mechanisms.length * 1.2 +
        (distinctHoles - 1) * 1.8 +
        (hasCorrection ? 1.5 : 0) +
        (hasForgotten ? 1.0 : 0)
      ).toFixed(2),
    );

    const dedupMechs = deduplicateMechanisms(raw.mechanisms);
    const importanceTier: AtlasConcept["importance_tier"] =
      raw.inquiry_evidence.length >= 3 || dedupMechs.length >= 2 || distinctHoles >= 2
        ? "hub"
        : raw.inquiry_evidence.length === 1 && dedupMechs.length === 0
          ? "detail"
          : "standard";

    exploredConcepts.push({
      id: raw.id,
      canonical: raw.canonical,
      aliases: [...raw.aliases].sort(),
      territory_id: "draft_0",
      status: isDismissed ? "dismissed" : "explored",
      is_generic_territory_tag: isGeneric,
      engagement_score: engagementScore,
      abstract_tags: [...raw.abstract_tags].slice(0, 4),
      importance_tier: importanceTier,
      revisit: {
        is_revisited: distinctHoles >= 2 || distinctDays >= 2 || hasForgotten || hasCorrection,
        distinct_holes: distinctHoles,
        distinct_days: distinctDays,
        span_days: spanDays,
        has_forgotten_signal: hasForgotten,
        has_correction_signal: hasCorrection,
      },
      inquiry_evidence: raw.inquiry_evidence.sort((a, b) =>
        String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")),
      ),
      exposure_evidence: raw.exposure_evidence,
      mechanisms: dedupMechs,
    });
  }

  exploredConcepts.sort((a, b) => b.engagement_score - a.engagement_score || a.id.localeCompare(b.id));
  const exploredById = new Map(exploredConcepts.map((c) => [c.id, c]));

  // Community detection via Graphology + Louvain
  const graph = new Graph({ type: "undirected", allowSelfLoops: false });
  for (const c of exploredConcepts) {
    graph.addNode(c.id, { engagement: c.engagement_score });
  }

  const addWeight = (u: string, v: string, w: number): void => {
    if (u === v || !graph.hasNode(u) || !graph.hasNode(v)) return;
    if (graph.hasEdge(u, v)) {
      const prev = Number(graph.getEdgeAttribute(u, v, "weight") ?? 0);
      graph.setEdgeAttribute(u, v, "weight", prev + w);
    } else {
      graph.addEdge(u, v, { weight: w });
    }
  };

  for (const conceptSet of threadConcepts.values()) {
    const arr = [...conceptSet].filter((id) => exploredById.has(id));
    for (let i = 0; i < arr.length; i += 1) {
      for (let j = i + 1; j < arr.length; j += 1) {
        const u = arr[i];
        const v = arr[j];
        if (u && v) addWeight(u, v, 3.0);
      }
    }
  }

  const conceptsByHole = new Map<string, string[]>();
  const conceptsByFolder = new Map<string, string[]>();
  for (const c of exploredConcepts) {
    const holes = new Set(c.inquiry_evidence.map((e) => e.hole_id));
    for (const hid of holes) {
      const list = conceptsByHole.get(hid) ?? [];
      list.push(c.id);
      conceptsByHole.set(hid, list);
      const folder = folderByHoleId.get(hid);
      if (folder) {
        const flist = conceptsByFolder.get(folder) ?? [];
        flist.push(c.id);
        conceptsByFolder.set(folder, flist);
      }
    }
  }

  for (const list of conceptsByHole.values()) {
    const capped = list.slice(0, 28);
    for (let i = 0; i < capped.length; i += 1) {
      for (let j = i + 1; j < capped.length; j += 1) {
        const u = capped[i];
        const v = capped[j];
        if (u && v) addWeight(u, v, 0.8);
      }
    }
  }

  for (const list of conceptsByFolder.values()) {
    const unique = [...new Set(list)].slice(0, 32);
    for (let i = 0; i < unique.length; i += 1) {
      for (let j = i + 1; j < unique.length; j += 1) {
        const u = unique[i];
        const v = unique[j];
        if (u && v) addWeight(u, v, 0.5);
      }
    }
  }

  const rng = createSeededRng();
  const communities: Record<string, number> =
    graph.order > 0 && graph.size > 0
      ? louvain(graph, { resolution: 1.05, rng, getEdgeWeight: "weight" })
      : Object.fromEntries(exploredConcepts.map((c) => [c.id, 0]));

  const commGroups = new Map<number, AtlasConcept[]>();
  for (const c of exploredConcepts) {
    const cid = communities[c.id] ?? 0;
    const arr = commGroups.get(cid) ?? [];
    arr.push(c);
    commGroups.set(cid, arr);
  }

  const sortedGroups = [...commGroups.entries()].sort(([, a], [, b]) => {
    const sumA = a.reduce((s, x) => s + x.engagement_score, 0);
    const sumB = b.reduce((s, x) => s + x.engagement_score, 0);
    return sumB - sumA || (a[0]?.id ?? "").localeCompare(b[0]?.id ?? "");
  });

  const draftTerritories: AtlasTerritory[] = sortedGroups.map(([, members], idx) => {
    const draftId = `draft_${idx}`;
    for (const m of members) m.territory_id = draftId;
    const holeIds = [...new Set(members.flatMap((m) => m.inquiry_evidence.map((e) => e.hole_id)))];
    const threadIds = new Set(members.flatMap((m) => m.inquiry_evidence.map((e) => e.thread_id)));
    const nodeIds = new Set(
      members.flatMap((m) => m.inquiry_evidence.map((e) => `${e.hole_id}:${e.node_id}`)),
    );
    const topKeywords = members.slice(0, 5).map((m) => m.canonical);
    const folderNames = [
      ...new Set(holeIds.map((id) => folderByHoleId.get(id)).filter((f): f is string => Boolean(f))),
    ];
    const defaultName = folderNames[0]
      ? `${folderNames[0]} · ${topKeywords.slice(0, 2).join(" / ")}`
      : topKeywords.slice(0, 3).join(" · ") || `探索领地 ${idx + 1}`;

    return {
      id: draftId,
      name: overrides.territory_renames[draftId] ?? defaultName,
      description: `汇集了 ${holeIds.length} 个画布、${threadIds.size} 条探索脉络的核心概念群。`,
      color_index: idx % 7,
      parent_id: null,
      children_ids: [],
      depth: 0,
      is_leaf: true,
      causal_spine: [],
      concept_ids: members.map((m) => m.id),
      frontier_ids: [],
      hole_ids: holeIds,
      thread_count: threadIds.size,
      node_count: nodeIds.size,
      top_keywords: topKeywords,
    };
  });

  // Frontier State Machine
  const frontiers: FrontierItem[] = [];

  for (const raw of exposureOnlyConcepts) {
    const norm = normalizeConceptKey(raw.canonical);
    if (customStopwords.has(norm)) continue;
    const isDismissed = dismissedKeys.has(raw.id) || dismissedKeys.has(norm);

    const distinctThreads = new Set(raw.exposure_evidence.map((e) => e.thread_id));
    const distinctHoles = new Set(raw.exposure_evidence.map((e) => e.hole_id));
    const hasPrerequisite = raw.exposure_evidence.some((e) => e.role === "prerequisite");

    if (distinctThreads.size < 2 && !(raw.exposure_evidence.length >= 2 && hasPrerequisite)) {
      continue;
    }

    const anchorScores = new Map<string, number>();
    for (const ev of raw.exposure_evidence) {
      const nodeConcepts = nodeFocusConcepts.get(`${ev.hole_id}::${ev.node_id}`) ?? [];
      for (const cid of nodeConcepts) {
        if (exploredById.has(cid)) {
          anchorScores.set(cid, (anchorScores.get(cid) ?? 0) + 2);
        }
      }
      for (const cid of threadConcepts.get(ev.thread_id) ?? []) {
        if (exploredById.has(cid)) {
          anchorScores.set(cid, (anchorScores.get(cid) ?? 0) + 1);
        }
      }
    }

    const anchors = [...anchorScores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([cid]) => cid);

    const primaryAnchor = anchors[0] ? exploredById.get(anchors[0]) : undefined;
    const territoryId = primaryAnchor?.territory_id ?? draftTerritories[0]?.id ?? "draft_0";

    const score = Number(
      (
        distinctThreads.size * 2.0 +
        distinctHoles.size * 1.5 +
        (hasPrerequisite ? 1.4 : 0) +
        Math.min(3, raw.exposure_evidence.length * 0.4)
      ).toFixed(2),
    );

    const mentions: FrontierMention[] = raw.exposure_evidence.slice(0, 6).map((e) => ({
      hole_id: e.hole_id,
      hole_title: e.hole_title,
      node_id: e.node_id,
      role: e.role,
      quote: e.evidence_quote,
    }));

    const reason =
      distinctHoles.size >= 2
        ? `在 ${distinctHoles.size} 个不同画布（${distinctThreads.size} 条探索分支）的回答材料中反复出现，尚未单独展开追问`
        : `在 ${distinctThreads.size} 条探索分支的材料中作为${hasPrerequisite ? "前置依赖" : "关键延伸"}出现，尚未单独展开追问`;

    frontiers.push({
      id: `frontier::${raw.id}`,
      kind: "unexplored_mention",
      concept_id: raw.id,
      label: raw.canonical,
      territory_id: territoryId,
      anchor_concept_ids: anchors,
      status: isDismissed ? "dismissed" : "frontier",
      branch_count: distinctThreads.size,
      hole_count: distinctHoles.size,
      score,
      reason,
      suggested_questions: [],
      curated_by_llm: false,
      mentions,
    });
  }

  for (const { file, node } of explicitTodos) {
    const fid = `todo::${file.hole_id}::${node.node_id}`;
    const todoConceptKey = conceptIdFromKey(fid);
    const isDismissed = dismissedKeys.has(fid) || dismissedKeys.has(todoConceptKey);

    const anchors = [...(threadConcepts.get(node.thread_id) ?? [])]
      .filter((cid) => exploredById.has(cid))
      .slice(0, 3);
    const primaryAnchor = anchors[0] ? exploredById.get(anchors[0]) : undefined;
    const territoryId = primaryAnchor?.territory_id ?? draftTerritories[0]?.id ?? "draft_0";

    const isBareTodo = /^(?:todo|待看|待学|待研究|稍后看|later|wip)$/i.test(
      node.inquiry.resolved_question.trim(),
    );
    const todoCtx =
      node.selected_text.slice(0, 36) || node.raw_question.slice(0, 36) || file.hole_title.slice(0, 36);
    const label = isBareTodo ? `Todo · ${todoCtx}` : node.inquiry.resolved_question.slice(0, 44);

    frontiers.push({
      id: fid,
      kind: "explicit_todo",
      concept_id: todoConceptKey,
      label,
      territory_id: territoryId,
      anchor_concept_ids: anchors,
      status: isDismissed ? "dismissed" : "frontier",
      branch_count: 1,
      hole_count: 1,
      score: 6.5,
      reason: "你在探索过程中亲手留下的 Todo / 选区批注线索",
      suggested_questions: [],
      curated_by_llm: false,
      mentions: [
        {
          hole_id: file.hole_id,
          hole_title: file.hole_title,
          node_id: node.node_id,
          role: "todo",
          quote: node.selected_text || node.raw_question || node.inquiry.resolved_question,
        },
      ],
    });
  }

  frontiers.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const territoryById = new Map(draftTerritories.map((t) => [t.id, t]));
  for (const f of frontiers) {
    if (f.status === "frontier") {
      territoryById.get(f.territory_id)?.frontier_ids.push(f.id);
    }
  }

  // Cross-Branch Bridge Candidate Selection
  const nonGeneric = exploredConcepts.filter((c) => !c.is_generic_territory_tag && c.status === "explored");
  const mechTokensById = new Map(
    nonGeneric.map((c) => [
      c.id,
      tokenSet(
        [
          ...c.mechanisms.map((m) => `${m.label} ${m.summary}`),
          ...c.inquiry_evidence.slice(0, 3).map((e) => e.resolved_question),
        ].join(" "),
      ),
    ]),
  );

  const candidateBridges: Pass2CandidateBridgeInput[] = [];
  const deterministicBridges: MechanismBridge[] = [];
  const seenPairs = new Set<string>();

  for (let i = 0; i < nonGeneric.length; i += 1) {
    const a = nonGeneric[i];
    if (!a) continue;
    const threadsA = new Set(a.inquiry_evidence.map((e) => e.thread_id));
    const holesA = new Set(a.inquiry_evidence.map((e) => e.hole_id));
    const tokA = mechTokensById.get(a.id) ?? new Set<string>();

    for (let j = i + 1; j < nonGeneric.length; j += 1) {
      const b = nonGeneric[j];
      if (!b) continue;

      const pairKey = canonicalBridgeKey(a.id, b.id);
      if (seenPairs.has(pairKey) || blockedBridgeKeys.has(pairKey)) continue;

      const threadsB = new Set(b.inquiry_evidence.map((e) => e.thread_id));
      const sharedThreads = [...threadsA].filter((t) => threadsB.has(t)).length;
      if (sharedThreads > 0 && threadsA.size === 1 && threadsB.size === 1) continue;

      const holesB = new Set(b.inquiry_evidence.map((e) => e.hole_id));
      const isCrossHole = ![...holesA].some((h) => holesB.has(h));
      const tokB = mechTokensById.get(b.id) ?? new Set<string>();
      const sim = jaccard(tokA, tokB);

      const exposureCross =
        a.exposure_evidence.some((e) => threadsB.has(e.thread_id)) ||
        b.exposure_evidence.some((e) => threadsA.has(e.thread_id));

      const hasBothMechs = a.mechanisms.length > 0 && b.mechanisms.length > 0;
      const noveltyBoost = isCrossHole ? 1.4 : 1.0;
      const rawScore = (sim * 3.5 + (exposureCross ? 0.35 : 0) + (hasBothMechs ? 0.25 : 0)) * noveltyBoost;

      if (rawScore < 0.42 && !(hasBothMechs && sim >= 0.08)) continue;
      seenPairs.add(pairKey);

      const evA = a.inquiry_evidence[0];
      const evB = b.inquiry_evidence[0];
      if (!evA || !evB) continue;

      candidateBridges.push({
        candidate_id: pairKey,
        source_concept_id: a.id,
        source_canonical: a.canonical,
        source_hole: evA.hole_title,
        source_question: evA.resolved_question,
        source_mechanisms: a.mechanisms.slice(0, 2).map((m) => m.label),
        target_concept_id: b.id,
        target_canonical: b.canonical,
        target_hole: evB.hole_title,
        target_question: evB.resolved_question,
        target_mechanisms: b.mechanisms.slice(0, 2).map((m) => m.label),
        is_cross_hole: isCrossHole,
      });

      if (sim >= 0.14 || exposureCross) {
        const mechLabel =
          a.mechanisms[0]?.label ?? b.mechanisms[0]?.label ?? `${a.canonical} ↔ ${b.canonical}`;
        deterministicBridges.push({
          id: `bridge::${pairKey}`,
          kind: exposureCross
            ? "inquiry_exposure_bridge"
            : isCrossHole
              ? "cross_hole_perspective"
              : "mechanism_resonance",
          source_concept_id: a.id,
          target_concept_id: b.id,
          label: mechLabel,
          explanation: isCrossHole
            ? `跨画布关联：分别在《${evA.hole_title}》与《${evB.hole_title}》两条独立脉络中触及相近机制。`
            : `跨分支关联：两条不同探索路径在底层机制上形成呼应。`,
          score: Number(rawScore.toFixed(3)),
          is_cross_hole: isCrossHole,
          is_cross_territory: a.territory_id !== b.territory_id,
          verified_by_llm: false,
          source_evidence: {
            hole_id: evA.hole_id,
            hole_title: evA.hole_title,
            node_id: evA.node_id,
            resolved_question: evA.resolved_question,
            quote: a.mechanisms[0]?.evidence_quote || evA.selected_text || evA.raw_question,
          },
          target_evidence: {
            hole_id: evB.hole_id,
            hole_title: evB.hole_title,
            node_id: evB.node_id,
            resolved_question: evB.resolved_question,
            quote: b.mechanisms[0]?.evidence_quote || evB.selected_text || evB.raw_question,
          },
        });
      }
    }
  }

  const prunedDeterministic = capBridgesByDiversity(deterministicBridges, 20, 3);

  const pass2Territories: Pass2TerritoryInput[] = draftTerritories.map((t) => ({
    draft_id: t.id,
    hole_titles: t.hole_ids.map((hid) => holeTitleById.get(hid) ?? hid),
    folder_names: [
      ...new Set(t.hole_ids.map((hid) => folderByHoleId.get(hid)).filter((f): f is string => Boolean(f))),
    ],
    top_concepts: t.concept_ids
      .slice(0, 12)
      .map((cid) => exploredById.get(cid))
      .filter((c): c is AtlasConcept => Boolean(c))
      .map((c) => ({
        id: c.id,
        canonical: c.canonical,
        inquiry_count: c.inquiry_evidence.length,
        mechanisms: c.mechanisms.slice(0, 2).map((m) => m.label),
      })),
  }));

  const exploredCatalog = nonGeneric.slice(0, 90).map((c) => ({
    concept_id: c.id,
    canonical: c.canonical,
    territory_draft_id: c.territory_id,
    hole_title: c.inquiry_evidence[0]?.hole_title ?? "",
    mechanisms: c.mechanisms.slice(0, 2).map((m) => `${m.label}: ${m.summary}`),
    sample_question: c.inquiry_evidence[0]?.resolved_question ?? "",
  }));

  return {
    concepts: exploredConcepts,
    draftTerritories,
    pass2Input: {
      draft_territories: pass2Territories,
      candidate_bridges: candidateBridges.slice(0, 35),
      explored_mechanisms_catalog: exploredCatalog,
    },
    deterministicBridges: prunedDeterministic,
    frontiers,
    threads: allThreads,
  };
}

/**
 * Recursively splits oversized territories (> LEAF_CONCEPT_THRESHOLD concepts) into
 * coherent nested sub-islands up to MAX_TERRITORY_DEPTH using induced-subgraph Louvain.
 */
function splitLargeTerritoriesRecursively(
  rootTerritories: AtlasTerritory[],
  concepts: AtlasConcept[],
  overrides: AtlasOverrides,
): AtlasTerritory[] {
  const conceptsById = new Map(concepts.map((c) => [c.id, c]));
  const allTerritories: AtlasTerritory[] = [];
  const rng = createSeededRng(0x2026a71a);

  const buildSubGraph = (memberIds: string[]): Graph => {
    const sub = new Graph({ type: "undirected", allowSelfLoops: false });
    const memberSet = new Set(memberIds);
    for (const id of memberIds) sub.addNode(id);

    const addEdgeW = (u: string, v: string, w: number): void => {
      if (u === v || !memberSet.has(u) || !memberSet.has(v)) return;
      if (sub.hasEdge(u, v)) {
        sub.setEdgeAttribute(u, v, "weight", Number(sub.getEdgeAttribute(u, v, "weight") ?? 0) + w);
      } else {
        sub.addEdge(u, v, { weight: w });
      }
    };

    const byThread = new Map<string, string[]>();
    const byHole = new Map<string, string[]>();
    const byTag = new Map<string, string[]>();
    const mechTokens = new Map<string, Set<string>>();

    for (const cid of memberIds) {
      const c = conceptsById.get(cid);
      if (!c) continue;
      mechTokens.set(cid, tokenSet(c.mechanisms.map((m) => m.label).join(" ")));
      for (const ev of c.inquiry_evidence) {
        const tl = byThread.get(ev.thread_id) ?? [];
        tl.push(cid);
        byThread.set(ev.thread_id, tl);
        const hl = byHole.get(ev.hole_id) ?? [];
        hl.push(cid);
        byHole.set(ev.hole_id, hl);
      }
      for (const tag of c.abstract_tags) {
        const al = byTag.get(tag) ?? [];
        al.push(cid);
        byTag.set(tag, al);
      }
    }

    for (const list of byThread.values()) {
      const uniq = [...new Set(list)];
      for (let i = 0; i < uniq.length; i += 1) {
        for (let j = i + 1; j < uniq.length; j += 1) addEdgeW(uniq[i]!, uniq[j]!, 3.0);
      }
    }
    for (const list of byTag.values()) {
      const uniq = [...new Set(list)];
      if (uniq.length > memberIds.length * 0.6) continue;
      for (let i = 0; i < uniq.length; i += 1) {
        for (let j = i + 1; j < uniq.length; j += 1) addEdgeW(uniq[i]!, uniq[j]!, 1.8);
      }
    }
    for (const list of byHole.values()) {
      const uniq = [...new Set(list)].slice(0, 30);
      for (let i = 0; i < uniq.length; i += 1) {
        for (let j = i + 1; j < uniq.length; j += 1) addEdgeW(uniq[i]!, uniq[j]!, 0.65);
      }
    }
    for (let i = 0; i < memberIds.length; i += 1) {
      const a = memberIds[i]!;
      const ta = mechTokens.get(a);
      if (!ta || ta.size === 0) continue;
      for (let j = i + 1; j < memberIds.length; j += 1) {
        const b = memberIds[j]!;
        const tb = mechTokens.get(b);
        if (!tb || tb.size === 0) continue;
        if (jaccard(ta, tb) >= 0.14) addEdgeW(a, b, 2.0);
      }
    }
    return sub;
  };

  const makeTerritoryFromMembers = (
    id: string,
    parentId: string | null,
    depth: number,
    colorIndex: number,
    members: AtlasConcept[],
    explicitName?: string,
    explicitDesc?: string,
  ): AtlasTerritory => {
    const sorted = [...members].sort(
      (a, b) => b.engagement_score - a.engagement_score || a.id.localeCompare(b.id),
    );
    const holeIds = [...new Set(sorted.flatMap((m) => m.inquiry_evidence.map((e) => e.hole_id)))];
    const threadCount = new Set(sorted.flatMap((m) => m.inquiry_evidence.map((e) => e.thread_id))).size;
    const nodeCount = new Set(
      sorted.flatMap((m) => m.inquiry_evidence.map((e) => `${e.hole_id}:${e.node_id}`)),
    ).size;
    const topKeywords = sorted.slice(0, 5).map((m) => m.canonical);
    const fallbackName = topKeywords.slice(0, 3).join(" · ") || "专题子岛";

    return {
      id,
      name: overrides.territory_renames[id] ?? explicitName ?? fallbackName,
      description:
        explicitDesc ?? `聚焦 ${topKeywords.slice(0, 3).join("、")} 等 ${sorted.length} 个核心概念。`,
      color_index: colorIndex,
      parent_id: parentId,
      children_ids: [],
      depth,
      is_leaf: true,
      causal_spine: [],
      concept_ids: sorted.map((m) => m.id),
      frontier_ids: [],
      hole_ids: holeIds,
      thread_count: threadCount,
      node_count: nodeCount,
      top_keywords: topKeywords,
    };
  };

  const processNode = (territory: AtlasTerritory): void => {
    allTerritories.push(territory);
    if (territory.concept_ids.length <= LEAF_CONCEPT_THRESHOLD || territory.depth >= MAX_TERRITORY_DEPTH) {
      territory.is_leaf = true;
      for (const cid of territory.concept_ids) {
        const c = conceptsById.get(cid);
        if (c) c.territory_id = territory.id;
      }
      return;
    }

    const sub = buildSubGraph(territory.concept_ids);
    if (sub.size === 0) {
      territory.is_leaf = true;
      for (const cid of territory.concept_ids) {
        const c = conceptsById.get(cid);
        if (c) c.territory_id = territory.id;
      }
      return;
    }

    const comm = louvain(sub, { resolution: 1.25, rng, getEdgeWeight: "weight" });
    const rawBuckets = new Map<number, AtlasConcept[]>();
    for (const cid of territory.concept_ids) {
      const c = conceptsById.get(cid);
      if (!c) continue;
      const b = comm[cid] ?? 0;
      const arr = rawBuckets.get(b) ?? [];
      arr.push(c);
      rawBuckets.set(b, arr);
    }

    // Separate viable clusters (>= 3 concepts) vs tiny scraps (< 3 concepts)
    const bucketList = [...rawBuckets.values()].sort(
      (a, b) => b.reduce((s, x) => s + x.engagement_score, 0) - a.reduce((s, x) => s + x.engagement_score, 0),
    );
    const viable = bucketList.filter((b) => b.length >= 3).slice(0, 6);
    const scraps = bucketList.filter((b) => b.length < 3 || !viable.includes(b)).flat();

    if (viable.length < 2) {
      territory.is_leaf = true;
      for (const cid of territory.concept_ids) {
        const c = conceptsById.get(cid);
        if (c) c.territory_id = territory.id;
      }
      return;
    }

    // Assign scraps into the strongest connected viable cluster (or smallest viable cluster)
    for (const scrap of scraps) {
      let bestTarget = viable[0]!;
      let bestConn = -1;
      for (const group of viable) {
        let conn = 0;
        for (const m of group) {
          if (sub.hasEdge(scrap.id, m.id)) {
            conn += Number(sub.getEdgeAttribute(scrap.id, m.id, "weight") ?? 0);
          }
        }
        // Slight bias toward balancing overly large groups
        const balanced = conn - group.length * 0.02;
        if (balanced > bestConn) {
          bestConn = balanced;
          bestTarget = group;
        }
      }
      bestTarget.push(scrap);
    }

    territory.is_leaf = false;
    territory.children_ids = [];
    for (let i = 0; i < viable.length; i += 1) {
      const members = viable[i];
      if (!members || members.length === 0) continue;
      const childId = `${territory.id}__sub${i}`;
      const child = makeTerritoryFromMembers(
        childId,
        territory.id,
        territory.depth + 1,
        territory.color_index,
        members,
      );
      territory.children_ids.push(childId);
      processNode(child);
    }
  };

  for (const root of rootTerritories) {
    processNode(root);
  }

  return allTerritories;
}

export function applyPass2Synthesis(
  draft: DraftGraphResult,
  pass2: Pass2Response | null,
  overrides: AtlasOverrides,
  options?: {
    conceptToOriginalDraft?: Map<string, string>;
    extraMerges?: Array<{ from: string; into: string }>;
  },
): {
  territories: AtlasTerritory[];
  concepts: AtlasConcept[];
  bridges: MechanismBridge[];
  frontiers: FrontierItem[];
  threads: ThreadSummary[];
  stats: AtlasStats;
} {
  const concepts = draft.concepts.map((c) => ({ ...c }));
  const conceptsById = new Map(concepts.map((c) => [c.id, c]));
  const frontiers = draft.frontiers.map((f) => ({ ...f }));
  const blockedBridgeKeys = new Set(overrides.blocked_bridges.map((b) => b.bridge_key));

  const originalDraftByConcept = new Map<string, string>(
    options?.conceptToOriginalDraft ?? concepts.map((c) => [c.id, c.territory_id]),
  );
  for (const m of options?.extraMerges ?? []) {
    const fromId = conceptIdFromKey(m.from);
    const intoId = conceptIdFromKey(m.into);
    if (!originalDraftByConcept.has(intoId) && originalDraftByConcept.has(fromId)) {
      const inherited = originalDraftByConcept.get(fromId);
      if (inherited) originalDraftByConcept.set(intoId, inherited);
    }
  }

  let macroRoots: AtlasTerritory[];
  if (pass2 && pass2.territories.length > 0) {
    const draftToTerritoryId = new Map<string, string>();
    const nextTerritories: AtlasTerritory[] = [];

    for (let idx = 0; idx < pass2.territories.length; idx += 1) {
      const spec = pass2.territories[idx];
      if (!spec) continue;
      const newDraftIds = spec.merge_draft_ids.filter((did) => !draftToTerritoryId.has(did));
      if (newDraftIds.length === 0) continue;

      const territoryId = `territory_${conceptIdFromKey(spec.name).slice(0, 32) || idx}`;
      for (const did of newDraftIds) {
        draftToTerritoryId.set(did, territoryId);
      }

      nextTerritories.push({
        id: territoryId,
        name: overrides.territory_renames[territoryId] ?? spec.name.trim(),
        description: spec.description.trim(),
        color_index: nextTerritories.length % 7,
        parent_id: null,
        children_ids: [],
        depth: 0,
        is_leaf: true,
        causal_spine: [],
        concept_ids: [],
        frontier_ids: [],
        hole_ids: [],
        thread_count: 0,
        node_count: 0,
        top_keywords: [],
      });
    }

    const territoryByIdDraft = new Map(nextTerritories.map((t) => [t.id, t]));
    const unmatchedConceptsByDraft = new Map<string, AtlasConcept[]>();

    for (const c of concepts) {
      const origDraft = originalDraftByConcept.get(c.id) ?? c.territory_id;
      const targetTid = draftToTerritoryId.get(origDraft);
      if (targetTid && territoryByIdDraft.has(targetTid)) {
        c.territory_id = targetTid;
        territoryByIdDraft.get(targetTid)?.concept_ids.push(c.id);
      } else {
        const list = unmatchedConceptsByDraft.get(origDraft) ?? [];
        list.push(c);
        unmatchedConceptsByDraft.set(origDraft, list);
      }
    }

    for (const [draftId, members] of unmatchedConceptsByDraft) {
      const tid = `territory_${draftId}`;
      for (const c of members) c.territory_id = tid;
      const existingDraft = draft.draftTerritories.find((d) => d.id === draftId);
      nextTerritories.push({
        id: tid,
        name:
          overrides.territory_renames[tid] ?? existingDraft?.name ?? `探索领地 ${nextTerritories.length + 1}`,
        description: existingDraft?.description ?? "独立探索概念群",
        color_index: nextTerritories.length % 7,
        parent_id: null,
        children_ids: [],
        depth: 0,
        is_leaf: true,
        causal_spine: [],
        concept_ids: members.map((m) => m.id),
        frontier_ids: [],
        hole_ids: [],
        thread_count: 0,
        node_count: 0,
        top_keywords: [],
      });
    }

    for (const t of nextTerritories) {
      const members = t.concept_ids
        .map((cid) => conceptsById.get(cid))
        .filter((c): c is AtlasConcept => Boolean(c))
        .sort((a, b) => b.engagement_score - a.engagement_score || a.id.localeCompare(b.id));
      t.concept_ids = members.map((m) => m.id);
      t.hole_ids = [...new Set(members.flatMap((m) => m.inquiry_evidence.map((e) => e.hole_id)))];
      t.thread_count = new Set(members.flatMap((m) => m.inquiry_evidence.map((e) => e.thread_id))).size;
      t.node_count = new Set(
        members.flatMap((m) => m.inquiry_evidence.map((e) => `${e.hole_id}:${e.node_id}`)),
      ).size;
      t.top_keywords = members.slice(0, 5).map((m) => m.canonical);
    }

    macroRoots = nextTerritories.filter((t) => t.concept_ids.length > 0);
  } else {
    macroRoots = draft.draftTerritories.map((t) => ({
      ...t,
      parent_id: null,
      children_ids: [],
      depth: 0,
      is_leaf: true,
      causal_spine: [],
      frontier_ids: [],
    }));
  }

  // Adaptive Recursive Splitting on large continents
  const territories = splitLargeTerritoriesRecursively(macroRoots, concepts, overrides);
  syncFrontierAssignments(frontiers, territories, conceptsById);

  // Merge LLM-verified bridges with deterministic fallback
  const finalBridges: MechanismBridge[] = [];
  const usedPairs = new Set<string>();

  if (pass2) {
    for (const vb of pass2.verified_bridges) {
      const a = conceptsById.get(vb.source_concept_id);
      const b = conceptsById.get(vb.target_concept_id);
      if (!a || !b || a.id === b.id) continue;
      const pairKey = canonicalBridgeKey(a.id, b.id);
      if (usedPairs.has(pairKey) || blockedBridgeKeys.has(pairKey)) continue;

      const evA = a.inquiry_evidence[0];
      const evB = b.inquiry_evidence[0];
      if (!evA || !evB) continue;

      const holesA = new Set(a.inquiry_evidence.map((e) => e.hole_id));
      const holesB = new Set(b.inquiry_evidence.map((e) => e.hole_id));
      const isCrossHole = ![...holesA].some((h) => holesB.has(h));

      usedPairs.add(pairKey);
      finalBridges.push({
        id: `bridge::${pairKey}`,
        kind: vb.kind,
        source_concept_id: a.id,
        target_concept_id: b.id,
        label: vb.label.trim(),
        explanation: vb.explanation.trim(),
        score: Number((vb.strength * (isCrossHole ? 1.25 : 1.0)).toFixed(3)),
        is_cross_hole: isCrossHole,
        is_cross_territory: a.territory_id !== b.territory_id,
        verified_by_llm: true,
        source_evidence: {
          hole_id: evA.hole_id,
          hole_title: evA.hole_title,
          node_id: evA.node_id,
          resolved_question: evA.resolved_question,
          quote: a.mechanisms[0]?.evidence_quote || evA.selected_text || evA.raw_question,
        },
        target_evidence: {
          hole_id: evB.hole_id,
          hole_title: evB.hole_title,
          node_id: evB.node_id,
          resolved_question: evB.resolved_question,
          quote: b.mechanisms[0]?.evidence_quote || evB.selected_text || evB.raw_question,
        },
      });
    }
  }

  if (finalBridges.length < 8) {
    for (const db of draft.deterministicBridges) {
      const pairKey = canonicalBridgeKey(db.source_concept_id, db.target_concept_id);
      if (usedPairs.has(pairKey) || blockedBridgeKeys.has(pairKey)) continue;
      const a = conceptsById.get(db.source_concept_id);
      const b = conceptsById.get(db.target_concept_id);
      if (!a || !b) continue;
      usedPairs.add(pairKey);
      finalBridges.push({
        ...db,
        is_cross_territory: a.territory_id !== b.territory_id,
      });
      if (finalBridges.length >= 20) break;
    }
  }

  const prunedBridges = capBridgesByDiversity(finalBridges, 32, 4);
  const stats = computeAtlasStats(draft.threads, territories, concepts, prunedBridges, [], frontiers);

  return {
    territories,
    concepts,
    bridges: prunedBridges,
    frontiers,
    threads: draft.threads,
    stats,
  };
}

function syncFrontierAssignments(
  frontiers: FrontierItem[],
  territories: AtlasTerritory[],
  conceptsById: Map<string, AtlasConcept>,
): void {
  const byId = new Map(territories.map((t) => [t.id, t]));
  for (const t of territories) t.frontier_ids = [];
  for (const f of frontiers) {
    const primary = f.anchor_concept_ids[0] ? conceptsById.get(f.anchor_concept_ids[0]) : undefined;
    const leafTid =
      primary?.territory_id ?? territories.find((t) => t.is_leaf)?.id ?? territories[0]?.id ?? "territory_0";
    f.territory_id = leafTid;
    if (f.status === "frontier") {
      // Attach to leaf AND propagate up to ancestors for macro badge counts
      let cur: AtlasTerritory | undefined = byId.get(leafTid);
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        cur.frontier_ids.push(f.id);
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
      }
    }
  }
}

export function buildSubTerritoryPromptInputs(
  territories: AtlasTerritory[],
  concepts: AtlasConcept[],
): SubTerritoryPromptInput[] {
  const conceptsById = new Map(concepts.map((c) => [c.id, c]));
  const byId = new Map(territories.map((t) => [t.id, t]));
  const leavesByRoot = new Map<string, AtlasTerritory[]>();

  for (const t of territories) {
    if (!t.is_leaf) continue;
    let root = t;
    while (root.parent_id && byId.has(root.parent_id)) {
      root = byId.get(root.parent_id)!;
    }
    const list = leavesByRoot.get(root.id) ?? [];
    list.push(t);
    leavesByRoot.set(root.id, list);
  }

  const prompts: SubTerritoryPromptInput[] = [];
  for (const [rootId, leaves] of leavesByRoot) {
    const root = byId.get(rootId);
    if (!root) continue;
    const eligibleLeaves = leaves.filter((l) => l.concept_ids.length >= 3);
    if (eligibleLeaves.length === 0) continue;

    prompts.push({
      continent_name: root.name,
      drafts: eligibleLeaves.map((leaf) => ({
        draft_id: leaf.id,
        concepts: leaf.concept_ids
          .slice(0, 22)
          .map((cid) => conceptsById.get(cid))
          .filter((c): c is AtlasConcept => Boolean(c))
          .map((c) => ({
            id: c.id,
            canonical: c.canonical,
            mechanisms: c.mechanisms.slice(0, 2).map((m) => m.label),
            sample_question: c.inquiry_evidence[0]?.resolved_question ?? "",
          })),
      })),
    });
  }

  return prompts;
}

export function applySubTerritorySynthesis(
  territories: AtlasTerritory[],
  concepts: AtlasConcept[],
  syntheses: SubTerritorySynthesis[],
  overrides: AtlasOverrides,
): { territories: AtlasTerritory[]; concepts: AtlasConcept[] } {
  const nextTerritories = territories.map((t) => ({ ...t }));
  const nextConcepts = concepts.map((c) => ({ ...c }));
  const tById = new Map(nextTerritories.map((t) => [t.id, t]));
  const cById = new Map(nextConcepts.map((c) => [c.id, c]));

  for (const syn of syntheses) {
    for (const item of syn.sub_territories) {
      const target = tById.get(item.draft_id);
      if (!target) continue;
      // Only overwrite sub-territory names (depth > 0); keep Pass 2A continent names on depth 0
      if (target.depth > 0) {
        target.name = overrides.territory_renames[target.id] ?? item.name;
        target.description = item.description;
      }

      const memberSet = new Set(target.concept_ids);
      const seenSpine = new Set<string>();
      const validSpine: CausalSpineStep[] = [];
      for (const step of item.causal_spine) {
        if (!memberSet.has(step.concept_id) || seenSpine.has(step.concept_id)) continue;
        seenSpine.add(step.concept_id);
        validSpine.push({
          order: validSpine.length,
          concept_id: step.concept_id,
          role_label: step.role_label,
          ...(step.causal_link_to_next ? { causal_link_to_next: step.causal_link_to_next } : {}),
        });
        const concept = cById.get(step.concept_id);
        if (concept) concept.importance_tier = "hub";
      }
      target.causal_spine = validSpine;
    }
  }

  return { territories: nextTerritories, concepts: nextConcepts };
}

/**
 * Builds the rich L2 local link network (hidden by default, lit on hover/click)
 * with Third-Brain-inspired anti-generic DF threshold and 3 breadth tiers.
 */
export function buildLocalLinks(concepts: AtlasConcept[], territories: AtlasTerritory[]): LocalLink[] {
  const activeConcepts = concepts.filter((c) => c.status === "explored" && !c.is_generic_territory_tag);
  const byId = new Map(activeConcepts.map((c) => [c.id, c]));
  const tById = new Map(territories.map((t) => [t.id, t]));

  const rootContinentOf = (tid: string): string => {
    let cur = tById.get(tid);
    while (cur?.parent_id && tById.has(cur.parent_id)) {
      cur = tById.get(cur.parent_id);
    }
    return cur?.id ?? tid;
  };

  // Document frequency guard for abstract_tags (ignore ubiquitous tags > 18%)
  const tagDf = new Map<string, number>();
  for (const c of activeConcepts) {
    for (const tag of new Set(c.abstract_tags)) {
      tagDf.set(tag, (tagDf.get(tag) ?? 0) + 1);
    }
  }
  const maxTagDf = activeConcepts.length >= 20 ? Math.max(4, Math.floor(activeConcepts.length * 0.18)) : 999;

  const pairBest = new Map<string, LocalLink>();
  const breadthRank: Record<LocalLinkBreadth, number> = { low: 0, medium: 1, high: 2 };

  const upsert = (
    u: string,
    v: string,
    breadth: LocalLinkBreadth,
    kind: LocalLink["kind"],
    label: string,
    weight: number,
  ): void => {
    if (u === v || !byId.has(u) || !byId.has(v)) return;
    const key = canonicalBridgeKey(u, v);
    const prev = pairBest.get(key);
    if (
      !prev ||
      breadthRank[breadth] < breadthRank[prev.breadth] ||
      (breadth === prev.breadth && weight > prev.weight)
    ) {
      const [a, b] = u < v ? [u, v] : [v, u];
      pairBest.set(key, {
        id: `local::${key}`,
        source_concept_id: a,
        target_concept_id: b,
        breadth,
        kind,
        label: label.slice(0, 120),
        weight: Number(weight.toFixed(3)),
      });
    }
  };

  // Channel 1 (low): Causal spine direct neighbors
  for (const t of territories) {
    if (!t.is_leaf || t.causal_spine.length < 2) continue;
    for (let i = 0; i < t.causal_spine.length - 1; i += 1) {
      const s = t.causal_spine[i];
      const next = t.causal_spine[i + 1];
      if (s && next) {
        upsert(
          s.concept_id,
          next.concept_id,
          "low",
          "causal_neighbor",
          s.causal_link_to_next || `${s.role_label} → ${next.role_label}`,
          3.2,
        );
      }
    }
  }

  // Channel 2 (low): Same thread co-occurrence
  const byThread = new Map<string, string[]>();
  for (const c of activeConcepts) {
    for (const ev of c.inquiry_evidence) {
      const list = byThread.get(ev.thread_id) ?? [];
      list.push(c.id);
      byThread.set(ev.thread_id, list);
    }
  }
  for (const list of byThread.values()) {
    const uniq = [...new Set(list)].slice(0, 12);
    for (let i = 0; i < uniq.length; i += 1) {
      for (let j = i + 1; j < uniq.length; j += 1) {
        upsert(uniq[i]!, uniq[j]!, "low", "same_thread", "同一探索脉络共现", 2.2);
      }
    }
  }

  // Channel 3 (medium/high): Shared abstract_tags (anti-generic DF guarded)
  const byTag = new Map<string, string[]>();
  for (const c of activeConcepts) {
    for (const tag of c.abstract_tags) {
      if ((tagDf.get(tag) ?? 0) > maxTagDf) continue;
      const list = byTag.get(tag) ?? [];
      list.push(c.id);
      byTag.set(tag, list);
    }
  }
  for (const [tag, list] of byTag) {
    const uniq = [...new Set(list)];
    if (uniq.length < 2) continue;
    const df = uniq.length;
    for (let i = 0; i < uniq.length; i += 1) {
      for (let j = i + 1; j < uniq.length; j += 1) {
        const a = byId.get(uniq[i]!);
        const b = byId.get(uniq[j]!);
        if (!a || !b) continue;
        const sameContinent = rootContinentOf(a.territory_id) === rootContinentOf(b.territory_id);
        const w = (sameContinent ? 2.1 : 1.55) / Math.log2(df + 1);
        upsert(
          a.id,
          b.id,
          sameContinent ? "medium" : "high",
          "shared_abstract_tag",
          `共享抽象维度：${tag}`,
          w,
        );
      }
    }
  }

  // Channel 4 (medium): Shared mechanism tokens
  const mechToks = new Map(
    activeConcepts.map((c) => [c.id, tokenSet(c.mechanisms.map((m) => `${m.label} ${m.summary}`).join(" "))]),
  );
  for (let i = 0; i < activeConcepts.length; i += 1) {
    const a = activeConcepts[i]!;
    const ta = mechToks.get(a.id);
    if (!ta || ta.size === 0) continue;
    for (let j = i + 1; j < activeConcepts.length; j += 1) {
      const b = activeConcepts[j]!;
      const tb = mechToks.get(b.id);
      if (!tb || tb.size === 0) continue;
      const sim = jaccard(ta, tb);
      if (sim >= 0.16) {
        upsert(a.id, b.id, "medium", "shared_mechanism", a.mechanisms[0]?.label ?? "相近底层机制", 1.7 + sim);
      }
    }
  }

  // Channel 5 (high): Inquiry <-> Exposure cross-reference
  const threadPrimary = new Map<string, string[]>();
  for (const [tid, cids] of byThread) {
    threadPrimary.set(tid, [...new Set(cids)].slice(0, 3));
  }
  for (const c of activeConcepts) {
    for (const ex of c.exposure_evidence) {
      for (const anchorId of threadPrimary.get(ex.thread_id) ?? []) {
        if (anchorId !== c.id) {
          upsert(c.id, anchorId, "high", "inquiry_exposure", "回答材料呼应（跨分支出现）", 1.3);
        }
      }
    }
  }

  // Cap per-concept degree to MAX_LOCAL_LINKS_PER_CONCEPT with per-kind diversity
  const candidates = [...pairBest.values()].sort(
    (a, b) =>
      breadthRank[a.breadth] - breadthRank[b.breadth] || b.weight - a.weight || a.id.localeCompare(b.id),
  );
  const degree = new Map<string, number>();
  const kindDegree = new Map<string, number>();
  const maxPerKind = 3;
  const kept: LocalLink[] = [];
  for (const link of candidates) {
    const da = degree.get(link.source_concept_id) ?? 0;
    const db = degree.get(link.target_concept_id) ?? 0;
    if (da >= MAX_LOCAL_LINKS_PER_CONCEPT || db >= MAX_LOCAL_LINKS_PER_CONCEPT) continue;
    const ka = `${link.source_concept_id}:${link.kind}`;
    const kb = `${link.target_concept_id}:${link.kind}`;
    const kda = kindDegree.get(ka) ?? 0;
    const kdb = kindDegree.get(kb) ?? 0;
    if (link.kind !== "causal_neighbor" && (kda >= maxPerKind || kdb >= maxPerKind)) continue;
    degree.set(link.source_concept_id, da + 1);
    degree.set(link.target_concept_id, db + 1);
    kindDegree.set(ka, kda + 1);
    kindDegree.set(kb, kdb + 1);
    kept.push(link);
  }
  return kept;
}

export function buildFrontierBriefingInputs(
  frontiers: FrontierItem[],
  concepts: AtlasConcept[],
  digests: HoleDigestFile[],
): FrontierBriefingPromptInput[] {
  const conceptsById = new Map(concepts.map((c) => [c.id, c]));
  const nodeQuestionMap = new Map<string, string>();
  for (const d of digests) {
    for (const n of d.nodes) {
      nodeQuestionMap.set(`${d.hole_id}::${n.node_id}`, n.inquiry.resolved_question);
    }
  }

  return frontiers
    .filter((f) => f.status === "frontier")
    .slice(0, 30)
    .map((f) => ({
      id: f.id,
      kind: f.kind,
      label: f.label,
      anchor_concepts: f.anchor_concept_ids
        .map((cid) => conceptsById.get(cid)?.canonical)
        .filter((name): name is string => Boolean(name)),
      mentions: f.mentions.slice(0, 4).map((m) => ({
        hole_title: m.hole_title,
        node_question: nodeQuestionMap.get(`${m.hole_id}::${m.node_id}`) ?? "",
        role: m.role,
        quote: m.quote.slice(0, 180),
      })),
    }));
}

export function applyFrontierBriefings(
  frontiers: FrontierItem[],
  territories: AtlasTerritory[],
  concepts: AtlasConcept[],
  briefing: FrontierBriefingResponse | null,
): { frontiers: FrontierItem[]; territories: AtlasTerritory[] } {
  if (!briefing || briefing.frontiers.length === 0) {
    return { frontiers, territories };
  }
  const map = new Map(briefing.frontiers.map((b) => [b.id, b]));
  const nextFrontiers: FrontierItem[] = [];

  for (const f of frontiers) {
    const cur = map.get(f.id);
    if (!cur) {
      nextFrontiers.push(f);
      continue;
    }
    if (f.kind === "unexplored_mention" && cur.keep === false) {
      continue;
    }
    nextFrontiers.push({
      ...f,
      label: cur.refined_label && f.kind === "unexplored_mention" ? cur.refined_label : f.label,
      context_overview: cur.context_overview,
      why_frontier: cur.why_frontier,
      suggested_questions: cur.suggested_questions,
      curated_by_llm: true,
    });
  }

  const nextTerritories = territories.map((t) => ({ ...t }));
  const cById = new Map(concepts.map((c) => [c.id, c]));
  syncFrontierAssignments(nextFrontiers, nextTerritories, cById);
  return { frontiers: nextFrontiers, territories: nextTerritories };
}

export function computeAtlasStats(
  threads: ThreadSummary[],
  territories: AtlasTerritory[],
  concepts: AtlasConcept[],
  bridges: MechanismBridge[],
  localLinks: LocalLink[],
  frontiers: FrontierItem[],
): AtlasStats {
  const uniqueHoles = new Set(threads.map((t) => t.hole_id));
  const uniqueNodes = new Set(threads.flatMap((t) => t.node_ids.map((nid) => `${t.hole_id}:${nid}`)));
  const activeFrontiers = frontiers.filter((f) => f.status === "frontier");

  return {
    hole_count: uniqueHoles.size,
    node_count: uniqueNodes.size,
    thread_count: threads.length,
    territory_count: territories.length,
    leaf_territory_count: territories.filter((t) => t.is_leaf).length,
    explored_concept_count: concepts.filter((c) => c.status === "explored").length,
    revisited_concept_count: concepts.filter((c) => c.status === "explored" && c.revisit.is_revisited).length,
    bridge_count: bridges.length,
    local_link_count: localLinks.length,
    frontier_count: activeFrontiers.filter((f) => f.kind === "unexplored_mention").length,
    todo_count: activeFrontiers.filter((f) => f.kind === "explicit_todo").length,
  };
}

function capBridgesByDiversity(
  bridges: MechanismBridge[],
  maxTotal: number,
  maxPerConcept: number,
): MechanismBridge[] {
  const sorted = [...bridges].sort(
    (a, b) =>
      Number(b.verified_by_llm) - Number(a.verified_by_llm) || b.score - a.score || a.id.localeCompare(b.id),
  );
  const degree = new Map<string, number>();
  const out: MechanismBridge[] = [];
  for (const b of sorted) {
    const da = degree.get(b.source_concept_id) ?? 0;
    const db = degree.get(b.target_concept_id) ?? 0;
    if (da >= maxPerConcept || db >= maxPerConcept) continue;
    degree.set(b.source_concept_id, da + 1);
    degree.set(b.target_concept_id, db + 1);
    out.push(b);
    if (out.length >= maxTotal) break;
  }
  return out;
}

function deduplicateMechanisms(list: ConceptMechanism[]): ConceptMechanism[] {
  const seen = new Set<string>();
  const out: ConceptMechanism[] = [];
  for (const item of list) {
    const key = `${normalizeConceptKey(item.label)}::${item.hole_id}::${item.node_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function createEmptyAtlasStats(): AtlasStats {
  return {
    hole_count: 0,
    node_count: 0,
    thread_count: 0,
    territory_count: 0,
    leaf_territory_count: 0,
    explored_concept_count: 0,
    revisited_concept_count: 0,
    bridge_count: 0,
    local_link_count: 0,
    frontier_count: 0,
    todo_count: 0,
  };
}

export { ATLAS_SCHEMA_VERSION };
