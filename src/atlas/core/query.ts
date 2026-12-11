import type {
  AtlasIndex,
  ContinentSourceRef,
  FrontierItem,
  HoleDigestFile,
  RecallLogEntry,
  SharedConcept,
  TopicModule,
} from "./schema.js";

const SYNONYM_GROUPS: string[][] = [
  ["wcet", "最坏执行", "最坏执行时间", "最坏执行分析", "阻塞上界", "关中断时间"],
  ["中断", "interrupt", "isr", "ir", "srn", "sre", "icr", "icr.ie", "中断向量", "中断路由"],
  ["优先级", "priority", "优先级天花板", "优先级继承", "ceiling", "inheritance", "osek", "resource"],
  ["并发", "concurrency", "临界区", "关中断", "自旋锁", "mutex", "volatile", "同核", "串行", "抢占"],
  ["os", "rtos", "autosar os", "调度", "scheduler", "任务", "task", "上下文切换"],
  ["cache", "缓存", "缓存一致性", "dma", "dspr", "pspr", "flash", "内存"],
  ["lin", "can", "asclin", "通信", "pdu", "com", "mcal", "bsw", "eb tresos"],
  ["transformer", "attention", "注意力", "位置编码", "mlp", "rnn", "vit", "激活函数"],
];

export function tokenizeBilingual(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();

  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9._-]{1,40}/g)) {
    const t = match[0].replace(/^[._-]+|[._-]+$/g, "");
    if (t.length >= 2) {
      tokens.add(t);
      if (t.includes(".")) {
        for (const part of t.split(".")) {
          if (part.length >= 2) tokens.add(part);
        }
      }
    }
  }

  for (const match of normalized.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const seq = match[0];
    if (seq.length <= 6) tokens.add(seq);
    for (let i = 0; i < seq.length - 1; i += 1) {
      tokens.add(seq.slice(i, i + 2));
      if (i + 3 <= seq.length) tokens.add(seq.slice(i, i + 3));
    }
  }

  return [...tokens];
}

export function expandQueryTerms(query: string): {
  baseTerms: string[];
  expandedTerms: string[];
  boostMap: Map<string, number>;
} {
  const baseTerms = tokenizeBilingual(query);
  const boostMap = new Map<string, number>();
  for (const t of baseTerms) boostMap.set(t, 1.0);

  const lower = query.normalize("NFKC").toLowerCase();
  for (const group of SYNONYM_GROUPS) {
    const hit = group.some((kw) => lower.includes(kw) || baseTerms.includes(kw));
    if (!hit) continue;
    for (const kw of group) {
      for (const tok of tokenizeBilingual(kw)) {
        if (!boostMap.has(tok)) boostMap.set(tok, 0.65);
      }
      if (!boostMap.has(kw)) boostMap.set(kw, 0.75);
    }
  }

  return {
    baseTerms,
    expandedTerms: [...boostMap.keys()],
    boostMap,
  };
}

export interface QueryAtlasOptions {
  query: string;
  anchorHoleId?: string;
  maxConcepts?: number;
  maxSourceRefs?: number;
  maxExcerptTargets?: number;
}

export interface AtlasRecallPack {
  query: string;
  query_terms: string[];
  concepts: Array<SharedConcept & { score: number }>;
  modules: Array<TopicModule & { score: number }>;
  frontiers: Array<FrontierItem & { score_hit: number }>;
  source_refs: ContinentSourceRef[];
  top_excerpt_targets: ContinentSourceRef[];
  recall_log: RecallLogEntry;
}

function scoreTokens(
  docTokens: string[],
  boostMap: Map<string, number>,
  idf: Map<string, number>,
  avgLen: number,
): number {
  if (docTokens.length === 0) return 0;
  const tf = new Map<string, number>();
  for (const tok of docTokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);

  const k1 = 1.4;
  const b = 0.6;
  let total = 0;
  for (const [term, weight] of boostMap.entries()) {
    const freq = tf.get(term) ?? 0;
    if (freq === 0) continue;
    const termIdf = idf.get(term) ?? 1.0;
    const denom = freq + k1 * (1 - b + b * (docTokens.length / Math.max(avgLen, 1)));
    total += weight * termIdf * ((freq * (k1 + 1)) / denom);
  }
  return total;
}

export function queryAtlas(
  index: AtlasIndex,
  digests: HoleDigestFile[],
  options: QueryAtlasOptions,
): AtlasRecallPack {
  const maxConcepts = options.maxConcepts ?? 16;
  const maxSourceRefs = options.maxSourceRefs ?? 18;
  const maxExcerptTargets = options.maxExcerptTargets ?? 6;

  const { expandedTerms, boostMap } = expandQueryTerms(options.query);

  // Build BM25 corpus over concepts
  const conceptDocs = index.concepts.map((c) => {
    const text = [
      c.canonical,
      c.canonical,
      ...c.aliases,
      ...c.abstract_tags,
      ...c.mechanisms.map((m) => `${m.label} ${m.summary}`),
      ...c.inquiry_evidence.map((e) => `${e.resolved_question} ${e.raw_question} ${e.thinking_step}`),
    ].join(" ");
    return { concept: c, tokens: tokenizeBilingual(text) };
  });

  const df = new Map<string, number>();
  let totalLen = 0;
  for (const doc of conceptDocs) {
    totalLen += doc.tokens.length;
    for (const tok of new Set(doc.tokens)) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
  }
  const N = Math.max(conceptDocs.length, 1);
  const avgLen = totalLen / N;
  const idf = new Map<string, number>();
  for (const [tok, count] of df.entries()) {
    idf.set(tok, Math.log(1 + (N - count + 0.5) / (count + 0.5)));
  }

  // Channel 1 + 2: Multi-field BM25 + anchor hole affinity
  const conceptScores = new Map<string, number>();
  for (const { concept, tokens } of conceptDocs) {
    let score = scoreTokens(tokens, boostMap, idf, avgLen);
    if (score > 0) {
      if (options.anchorHoleId && concept.inquiry_evidence.some((e) => e.hole_id === options.anchorHoleId)) {
        score *= 1.25;
      }
      if (concept.convergence_count >= 2) {
        score *= 1.08;
      }
      conceptScores.set(concept.id, score);
    }
  }

  // Channel 3: 1-hop graph expansion via lateral_links + retrieval_links
  const expandedScores = new Map(conceptScores);
  const seedTop = [...conceptScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const seedMap = new Map(seedTop);

  for (const link of index.lateral_links) {
    const sScore = seedMap.get(link.source_concept_id);
    const tScore = seedMap.get(link.target_concept_id);
    const factor = link.kind === "contrast" ? 0.55 : link.kind === "causal" ? 0.45 : 0.4;
    if (sScore) {
      expandedScores.set(
        link.target_concept_id,
        Math.max(expandedScores.get(link.target_concept_id) ?? 0, sScore * factor),
      );
    }
    if (tScore) {
      expandedScores.set(
        link.source_concept_id,
        Math.max(expandedScores.get(link.source_concept_id) ?? 0, tScore * factor),
      );
    }
  }

  for (const link of index.retrieval_links) {
    const sScore = seedMap.get(link.source_concept_id);
    const tScore = seedMap.get(link.target_concept_id);
    if (sScore) {
      expandedScores.set(
        link.target_concept_id,
        Math.max(expandedScores.get(link.target_concept_id) ?? 0, sScore * 0.3),
      );
    }
    if (tScore) {
      expandedScores.set(
        link.source_concept_id,
        Math.max(expandedScores.get(link.source_concept_id) ?? 0, tScore * 0.3),
      );
    }
  }

  const conceptById = new Map(index.concepts.map((c) => [c.id, c]));
  const matchedConcepts = [...expandedScores.entries()]
    .map(([id, score]) => {
      const c = conceptById.get(id);
      return c ? { ...c, score: Math.round(score * 100) / 100 } : null;
    })
    .filter((c): c is SharedConcept & { score: number } => c !== null && c.score > 0.1)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxConcepts);

  // Score TopicModules
  const topConceptScoreMap = new Map(matchedConcepts.map((c) => [c.id, c.score]));
  const matchedModules = index.modules
    .map((m) => {
      const memberScore = m.concept_ids.reduce((acc, cid) => acc + (topConceptScoreMap.get(cid) ?? 0), 0);
      const nameScore = scoreTokens(tokenizeBilingual(`${m.name} ${m.one_liner}`), boostMap, idf, 12);
      const total = memberScore * 0.6 + nameScore * 1.2;
      return { ...m, score: Math.round(total * 100) / 100 };
    })
    .filter((m) => m.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);

  // Score Frontiers
  const matchedFrontiers = index.frontiers
    .filter((f) => f.status === "frontier")
    .map((f) => {
      const text = `${f.label} ${f.why_frontier ?? ""} ${f.context_overview ?? ""} ${f.suggested_questions.join(" ")}`;
      const textScore = scoreTokens(tokenizeBilingual(text), boostMap, idf, 16);
      const anchorScore = f.anchor_concept_ids.reduce(
        (acc, cid) => acc + (topConceptScoreMap.get(cid) ?? 0) * 0.25,
        0,
      );
      return { ...f, score_hit: Math.round((textScore + anchorScore) * 100) / 100 };
    })
    .filter((f) => f.score_hit > 0.1)
    .sort((a, b) => b.score_hit - a.score_hit)
    .slice(0, 6);

  // Channel 4: Rank node refs with cross-hole diversity quota (MMR-style)
  const nodeDigestMap = new Map<
    string,
    { hole_id: string; hole_title: string; content_hash: string; question: string }
  >();
  for (const d of digests) {
    for (const n of d.nodes) {
      nodeDigestMap.set(`${d.hole_id}::${n.node_id}`, {
        hole_id: d.hole_id,
        hole_title: d.hole_title,
        content_hash: n.content_hash,
        question: n.inquiry.resolved_question,
      });
    }
  }

  const candidateNodeScores = new Map<string, { ref: ContinentSourceRef; score: number }>();
  for (const c of matchedConcepts) {
    for (const ev of c.inquiry_evidence) {
      const key = `${ev.hole_id}::${ev.node_id}`;
      const meta = nodeDigestMap.get(key);
      const qScore = scoreTokens(
        tokenizeBilingual(`${ev.resolved_question} ${ev.raw_question}`),
        boostMap,
        idf,
        14,
      );
      const holeBoost = options.anchorHoleId && ev.hole_id === options.anchorHoleId ? 1.25 : 1.0;
      const score = (c.score * 0.6 + qScore * 0.8) * holeBoost;
      const prev = candidateNodeScores.get(key);
      if (!prev || score > prev.score) {
        candidateNodeScores.set(key, {
          ref: {
            hole_id: ev.hole_id,
            hole_title: ev.hole_title,
            node_id: ev.node_id,
            resolved_question: meta?.question ?? ev.resolved_question,
            content_hash: meta?.content_hash ?? "",
          },
          score,
        });
      }
    }
  }

  const rankedNodes = [...candidateNodeScores.values()].sort((a, b) => b.score - a.score);
  const perHoleCap = Math.max(4, Math.ceil(maxSourceRefs / 2));
  const holeCounts = new Map<string, number>();
  const sourceRefs: ContinentSourceRef[] = [];
  for (const item of rankedNodes) {
    if (sourceRefs.length >= maxSourceRefs) break;
    const count = holeCounts.get(item.ref.hole_id) ?? 0;
    if (count >= perHoleCap) continue;
    holeCounts.set(item.ref.hole_id, count + 1);
    sourceRefs.push(item.ref);
  }

  const recallLog: RecallLogEntry = {
    query_terms: expandedTerms.slice(0, 24),
    hits: [
      ...matchedConcepts.slice(0, 8).map((c) => ({ kind: "concept", id: c.id, score: c.score })),
      ...matchedModules.slice(0, 4).map((m) => ({ kind: "module", id: m.id, score: m.score })),
      ...matchedFrontiers.slice(0, 3).map((f) => ({ kind: "frontier", id: f.id, score: f.score_hit })),
    ],
  };

  return {
    query: options.query,
    query_terms: expandedTerms,
    concepts: matchedConcepts,
    modules: matchedModules,
    frontiers: matchedFrontiers,
    source_refs: sourceRefs,
    top_excerpt_targets: sourceRefs.slice(0, maxExcerptTargets),
    recall_log: recallLog,
  };
}
