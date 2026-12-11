import { randomUUID } from "node:crypto";
import {
  buildFeedbackReflectionPrompt,
  parseFeedbackReflectionResponse,
  type ReflectionResponse,
} from "../core/prompts.js";
import {
  type AtlasIndex,
  type AtlasOverrides,
  type AtlasRules,
  canonicalBridgeKey,
  type FeedbackInput,
  FeedbackInputSchema,
  type FeedbackRecord,
  normalizeConceptKey,
  type RuleScope,
} from "../core/schema.js";
import type { AtlasModelPort } from "./bridge-model-port.js";
import { compileLearningAtlas } from "./compiler.js";
import type { AtlasStore } from "./store.js";

export interface FeedbackApplyResult {
  record: FeedbackRecord;
  overrides: AtlasOverrides;
  rules: AtlasRules;
  index: AtlasIndex | null;
}

function buildTargetSnapshot(index: AtlasIndex | null, input: FeedbackInput): Record<string, unknown> {
  if (!index) return { note: "Atlas index not loaded" };
  if (input.target_kind === "concept") {
    const c = index.concepts.find((x) => x.id === input.target_id);
    if (c) {
      return {
        id: c.id,
        canonical: c.canonical,
        aliases: c.aliases,
        continent_ids: c.continent_ids,
        module_ids: c.module_ids,
        mechanisms: c.mechanisms.slice(0, 4),
        sample_questions: c.inquiry_evidence.slice(0, 4).map((e) => e.resolved_question),
      };
    }
  }
  if (input.target_kind === "lateral_link") {
    const b = index.lateral_links.find((x) => x.id === input.target_id);
    if (b) {
      return {
        id: b.id,
        kind: b.kind,
        bridge_key: canonicalBridgeKey(b.source_concept_id, b.target_concept_id),
        label: b.label,
        explanation: b.explanation,
        source_concept_id: b.source_concept_id,
        target_concept_id: b.target_concept_id,
        source_question: b.source_evidence?.resolved_question ?? "",
        target_question: b.target_evidence?.resolved_question ?? "",
      };
    }
  }
  if (input.target_kind === "frontier") {
    const f = index.frontiers.find((x) => x.id === input.target_id);
    if (f) {
      return {
        id: f.id,
        concept_id: f.concept_id,
        label: f.label,
        kind: f.kind,
        reason: f.reason,
        mentions: f.mentions.slice(0, 3),
      };
    }
  }
  if (input.target_kind === "continent") {
    const t = index.continents.find((x) => x.id === input.target_id);
    if (t) {
      return {
        id: t.id,
        title: t.title,
        description: t.description,
        module_count: t.module_ids.length,
      };
    }
  }
  if (input.target_kind === "module") {
    const m = index.modules.find((x) => x.id === input.target_id);
    if (m) {
      return {
        id: m.id,
        name: m.name,
        one_liner: m.one_liner,
        continent_ids: m.continent_ids,
      };
    }
  }
  return { target_id: input.target_id, target_label: input.target_label };
}

function heuristicReflectionFallback(
  input: FeedbackInput,
  snapshot: Record<string, unknown>,
): ReflectionResponse {
  const tagsJoined = input.tags.join(" ");
  const comment = input.comment.trim();
  const l1 = {
    merges: [] as Array<{ from: string; into: string; reason: string }>,
    blocked_bridges: [] as Array<{ bridge_key: string; reason: string }>,
    dismissed_frontiers: [] as Array<{ concept_key: string; reason: string }>,
    generic_stopwords: [] as string[],
    territory_renames: {} as Record<string, string>,
  };
  const l2: ReflectionResponse["l2_rule_ops"] = [];

  if (input.target_kind === "lateral_link" && (tagsJoined.includes("牵强") || tagsJoined.includes("太泛"))) {
    const bridgeKey = typeof snapshot.bridge_key === "string" ? snapshot.bridge_key : input.target_id;
    l1.blocked_bridges.push({ bridge_key: bridgeKey, reason: comment || tagsJoined || "用户反馈连线牵强" });
  }
  if (
    input.target_kind === "frontier" &&
    (tagsJoined.includes("已知") || tagsJoined.includes("基础") || tagsJoined.includes("不关心"))
  ) {
    const ckey = typeof snapshot.concept_id === "string" ? snapshot.concept_id : input.target_id;
    l1.dismissed_frontiers.push({
      concept_key: ckey,
      reason: comment || tagsJoined || "用户标记为已知或暂不关注",
    });
  }
  if (input.target_kind === "concept" && tagsJoined.includes("太泛")) {
    l1.generic_stopwords.push(input.target_label);
  }
  if (comment.length >= 6) {
    const scope: RuleScope =
      input.target_kind === "lateral_link"
        ? "bridge_rules"
        : input.target_kind === "frontier"
          ? "frontier_rules"
          : input.target_kind === "continent" || input.target_kind === "module"
            ? "territory_rules"
            : "extraction_rules";
    l2.push({ scope, action: "add", text: comment.slice(0, 200) });
  }

  return {
    summary:
      l1.blocked_bridges.length || l1.dismissed_frontiers.length || l1.generic_stopwords.length
        ? `已将反馈写入确定性覆盖层（L1），并${l2.length ? "提炼了 1 条偏好规则" : "即时更新地图"}。`
        : l2.length
          ? "已将你的改进建议沉淀为 L2 规则，将在后续编译中生效。"
          : "已记录你的反馈到评测案例集。",
    l1_overrides: l1,
    l2_rule_ops: l2,
  };
}

export function applyReflectionToState(params: {
  reflection: ReflectionResponse;
  overrides: AtlasOverrides;
  rules: AtlasRules;
  feedbackId: string;
  now: string;
}): {
  overrides: AtlasOverrides;
  rules: AtlasRules;
  appliedL1Count: number;
  appliedL2Count: number;
} {
  const { reflection, feedbackId, now } = params;
  const overrides: AtlasOverrides = structuredClone(params.overrides);
  const rules: AtlasRules = structuredClone(params.rules);
  let appliedL1Count = 0;
  let appliedL2Count = 0;

  // Apply L1 deterministic overrides (idempotent deduplication)
  for (const m of reflection.l1_overrides.merges) {
    const fromK = normalizeConceptKey(m.from);
    const intoK = normalizeConceptKey(m.into);
    if (!fromK || !intoK || fromK === intoK) continue;
    if (
      !overrides.merges.some(
        (x) => normalizeConceptKey(x.from) === fromK && normalizeConceptKey(x.into) === intoK,
      )
    ) {
      overrides.merges.push({ from: m.from, into: m.into, reason: m.reason, created_at: now });
      appliedL1Count += 1;
    }
  }
  for (const b of reflection.l1_overrides.blocked_bridges) {
    if (!overrides.blocked_bridges.some((x) => x.bridge_key === b.bridge_key)) {
      overrides.blocked_bridges.push({ bridge_key: b.bridge_key, reason: b.reason, created_at: now });
      appliedL1Count += 1;
    }
  }
  for (const f of reflection.l1_overrides.dismissed_frontiers) {
    const ck = normalizeConceptKey(f.concept_key);
    if (!overrides.dismissed_frontiers.some((x) => normalizeConceptKey(x.concept_key) === ck)) {
      overrides.dismissed_frontiers.push({ concept_key: f.concept_key, reason: f.reason, created_at: now });
      appliedL1Count += 1;
    }
  }
  for (const sw of reflection.l1_overrides.generic_stopwords) {
    const norm = normalizeConceptKey(sw);
    if (norm && !overrides.generic_stopwords.some((x) => normalizeConceptKey(x) === norm)) {
      overrides.generic_stopwords.push(sw.trim());
      appliedL1Count += 1;
    }
  }
  for (const [tid, name] of Object.entries(reflection.l1_overrides.territory_renames)) {
    if (tid && name.trim()) {
      overrides.territory_renames[tid] = name.trim();
      appliedL1Count += 1;
    }
  }

  // Apply L2 bounded soft rules (max_per_scope strictly enforced to prevent rule bloat!)
  const cap = rules.max_per_scope;
  for (const op of reflection.l2_rule_ops) {
    const list = rules[op.scope];
    if (op.action === "remove" && op.target_rule_id) {
      const before = list.length;
      rules[op.scope] = list.filter((r) => r.id !== op.target_rule_id);
      if (rules[op.scope].length !== before) appliedL2Count += 1;
      continue;
    }
    if (op.action === "replace" && op.target_rule_id && op.text) {
      const target = list.find((r) => r.id === op.target_rule_id);
      if (target) {
        target.text = op.text.trim();
        target.source_feedback_id = feedbackId;
        target.updated_at = now;
        appliedL2Count += 1;
        continue;
      }
    }
    if (op.text) {
      const trimmed = op.text.trim();
      if (!list.some((r) => r.text === trimmed)) {
        if (list.length >= cap) {
          // Evict oldest rule to keep the rule book concise and conflict-free
          list.shift();
        }
        list.push({
          id: `rule_${randomUUID().slice(0, 8)}`,
          text: trimmed,
          enabled: true,
          source_feedback_id: feedbackId,
          updated_at: now,
        });
        appliedL2Count += 1;
      }
    }
  }

  return { overrides, rules, appliedL1Count, appliedL2Count };
}

export async function processReaderFeedback(params: {
  store: AtlasStore;
  input: FeedbackInput;
  modelPort?: AtlasModelPort | null;
}): Promise<FeedbackApplyResult> {
  const validated = FeedbackInputSchema.parse(params.input);
  const [index, overrides, rules] = await Promise.all([
    params.store.loadIndex(),
    params.store.loadOverrides(),
    params.store.loadRules(),
  ]);

  const snapshot = buildTargetSnapshot(index, validated);
  let reflection: ReflectionResponse;

  if (params.modelPort) {
    const prompt = buildFeedbackReflectionPrompt({ ...validated, snapshot }, rules);
    try {
      const raw = await params.modelPort.completeJson({ system: prompt.system, user: prompt.user });
      reflection = parseFeedbackReflectionResponse(raw);
    } catch {
      reflection = heuristicReflectionFallback(validated, snapshot);
    }
  } else {
    reflection = heuristicReflectionFallback(validated, snapshot);
  }

  const now = new Date().toISOString();
  const feedbackId = `fb_${randomUUID().slice(0, 8)}`;
  const updated = applyReflectionToState({
    reflection,
    overrides,
    rules,
    feedbackId,
    now,
  });

  const record: FeedbackRecord = {
    ...validated,
    id: feedbackId,
    created_at: now,
    snapshot,
    reflection_summary: reflection.summary,
    applied_l1_count: updated.appliedL1Count,
    applied_l2_count: updated.appliedL2Count,
  };

  await Promise.all([
    params.store.saveOverrides(updated.overrides),
    params.store.saveRules(updated.rules),
    params.store.appendFeedbackRecord(record),
  ]);

  let nextIndex = index;
  if (updated.appliedL1Count > 0) {
    try {
      const relinked = await compileLearningAtlas({ store: params.store, mode: "relink" });
      nextIndex = relinked.index;
    } catch {
      // Keep prior index if digests aren't present yet
    }
  }

  return {
    record,
    overrides: updated.overrides,
    rules: updated.rules,
    index: nextIndex,
  };
}
