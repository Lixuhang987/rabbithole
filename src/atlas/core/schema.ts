import { z } from "zod";

export const ATLAS_SCHEMA_VERSION = 1 as const;

export const InquiryActSchema = z.enum([
  "concept_lookup",
  "mechanism_deepdive",
  "mental_model_check",
  "revisit_forgotten",
  "correction",
  "explicit_todo",
  "root_exploration",
]);
export type InquiryAct = z.infer<typeof InquiryActSchema>;

export const ExposureRoleSchema = z.enum(["prerequisite", "sibling", "extension"]);
export type ExposureRole = z.infer<typeof ExposureRoleSchema>;

export const ExtractedConceptSchema = z.object({
  canonical: z.string().min(1).max(80),
  aliases: z.array(z.string().min(1).max(80)).max(8).default([]),
});
export type ExtractedConcept = z.infer<typeof ExtractedConceptSchema>;

export const ExposureConceptSchema = z.object({
  canonical: z.string().min(1).max(80),
  aliases: z.array(z.string().min(1).max(80)).max(8).default([]),
  role: ExposureRoleSchema,
  evidence_quote: z.string().min(2).max(320),
});
export type ExposureConcept = z.infer<typeof ExposureConceptSchema>;

export const NodeDigestSchema = z.object({
  node_id: z.string().min(1),
  hole_id: z.string().min(1),
  thread_id: z.string().min(1),
  content_hash: z.string().min(8),
  created_at: z.string().nullable(),
  raw_question: z.string(),
  selected_text: z.string(),
  inquiry: z.object({
    resolved_question: z.string().min(1).max(260),
    thinking_step: z.string().min(1).max(260),
    focus_concepts: z.array(ExtractedConceptSchema).max(5),
    mechanisms: z.array(z.string().min(1).max(48)).max(3).default([]),
    inquiry_act: InquiryActSchema,
  }),
  exposure: z.object({
    introduced_concepts: z.array(ExposureConceptSchema).max(6),
  }),
});
export type NodeDigest = z.infer<typeof NodeDigestSchema>;

export const ThreadSummarySchema = z.object({
  thread_id: z.string().min(1),
  hole_id: z.string().min(1),
  hole_title: z.string(),
  folder_name: z.string().nullable(),
  title: z.string().min(1).max(140),
  arc_summary: z.string().min(1).max(360),
  node_ids: z.array(z.string().min(1)).min(1),
  root_node_id: z.string().min(1),
  depth: z.number().int().nonnegative(),
  has_correction: z.boolean(),
  has_todo: z.boolean(),
  distillation_mode: z.enum(["llm", "fallback"]).optional(),
  created_at: z.string().nullable(),
  updated_at: z.string().nullable(),
});
export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;

export const HoleDigestFileSchema = z.object({
  schema_version: z.literal(ATLAS_SCHEMA_VERSION),
  hole_id: z.string().min(1),
  hole_title: z.string(),
  folder_id: z.string().nullable(),
  folder_name: z.string().nullable(),
  compiler_signature: z.string().min(1),
  updated_at: z.string().min(1),
  threads: z.array(ThreadSummarySchema),
  nodes: z.array(NodeDigestSchema),
});
export type HoleDigestFile = z.infer<typeof HoleDigestFileSchema>;

export const InquiryEvidenceSchema = z.object({
  hole_id: z.string().min(1),
  hole_title: z.string(),
  node_id: z.string().min(1),
  thread_id: z.string().min(1),
  created_at: z.string().nullable(),
  raw_question: z.string(),
  resolved_question: z.string(),
  selected_text: z.string(),
  inquiry_act: InquiryActSchema,
  thinking_step: z.string(),
});
export type InquiryEvidence = z.infer<typeof InquiryEvidenceSchema>;

export const ExposureEvidenceSchema = z.object({
  hole_id: z.string().min(1),
  hole_title: z.string(),
  node_id: z.string().min(1),
  thread_id: z.string().min(1),
  role: ExposureRoleSchema,
  evidence_quote: z.string(),
});
export type ExposureEvidence = z.infer<typeof ExposureEvidenceSchema>;

export const RevisitProfileSchema = z.object({
  is_revisited: z.boolean(),
  distinct_holes: z.number().int().nonnegative(),
  distinct_days: z.number().int().nonnegative(),
  span_days: z.number().nonnegative(),
  has_forgotten_signal: z.boolean(),
  has_correction_signal: z.boolean(),
});
export type RevisitProfile = z.infer<typeof RevisitProfileSchema>;

export const ATLAS_V3_SCHEMA_VERSION = 3 as const;

export const ConceptImportanceTierSchema = z.enum(["hub", "standard", "detail"]);
export type ConceptImportanceTier = z.infer<typeof ConceptImportanceTierSchema>;

export const SharedConceptSchema = z.object({
  id: z.string().min(1),
  canonical: z.string().min(1),
  aliases: z.array(z.string()),
  continent_ids: z.array(z.string()).default([]),
  module_ids: z.array(z.string()).default([]),
  convergence_count: z.number().int().nonnegative().default(0),
  status: z.enum(["explored", "frontier", "dismissed"]),
  is_generic_territory_tag: z.boolean(),
  engagement_score: z.number().nonnegative(),
  importance_tier: ConceptImportanceTierSchema.default("standard"),
  revisit: RevisitProfileSchema,
  inquiry_evidence: z.array(InquiryEvidenceSchema),
  exposure_evidence: z.array(ExposureEvidenceSchema),
  mechanisms: z.array(z.string().min(1)).default([]),
});
export type SharedConcept = z.infer<typeof SharedConceptSchema>;

export const LateralLinkKindSchema = z.enum(["causal", "contrast", "resonance"]);
export type LateralLinkKind = z.infer<typeof LateralLinkKindSchema>;

export const BridgeEndpointEvidenceSchema = z.object({
  hole_id: z.string().min(1),
  hole_title: z.string(),
  node_id: z.string().min(1),
  resolved_question: z.string(),
  quote: z.string(),
});
export type BridgeEndpointEvidence = z.infer<typeof BridgeEndpointEvidenceSchema>;

export const LateralLinkSchema = z.object({
  id: z.string().min(1),
  source_concept_id: z.string().min(1),
  target_concept_id: z.string().min(1),
  kind: LateralLinkKindSchema,
  label: z.string().min(1),
  explanation: z.string().min(1),
  weight: z.number().nonnegative(),
  verified_by_llm: z.boolean().default(false),
  source_evidence: BridgeEndpointEvidenceSchema.optional(),
  target_evidence: BridgeEndpointEvidenceSchema.optional(),
});
export type LateralLink = z.infer<typeof LateralLinkSchema>;

export const RetrievalLinkSchema = z.object({
  id: z.string().min(1),
  source_concept_id: z.string().min(1),
  target_concept_id: z.string().min(1),
  kind: z.enum(["shared_mechanism", "same_thread"]),
  weight: z.number().nonnegative(),
});
export type RetrievalLink = z.infer<typeof RetrievalLinkSchema>;

export const FrontierMentionSchema = z.object({
  hole_id: z.string().min(1),
  hole_title: z.string(),
  node_id: z.string().min(1),
  role: z.union([ExposureRoleSchema, z.literal("todo")]),
  quote: z.string(),
});
export type FrontierMention = z.infer<typeof FrontierMentionSchema>;

export const FrontierItemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["unexplored_mention", "explicit_todo"]),
  concept_id: z.string().min(1),
  label: z.string().min(1),
  continent_ids: z.array(z.string()).default([]),
  module_ids: z.array(z.string()).default([]),
  anchor_concept_ids: z.array(z.string()),
  status: z.enum(["frontier", "explored", "dismissed"]),
  branch_count: z.number().int().nonnegative(),
  hole_count: z.number().int().nonnegative(),
  score: z.number().nonnegative(),
  reason: z.string().min(1),
  context_overview: z.string().max(480).optional(),
  why_frontier: z.string().max(360).optional(),
  suggested_questions: z.array(z.string().max(180)).max(3).default([]),
  curated_by_llm: z.boolean().default(false),
  mentions: z.array(FrontierMentionSchema),
});
export type FrontierItem = z.infer<typeof FrontierItemSchema>;

export const CausalSpineStepSchema = z.object({
  order: z.number().int().nonnegative(),
  concept_id: z.string().min(1),
  role_label: z.string().min(1).max(60),
  causal_link_to_next: z.string().max(160).optional(),
});
export type CausalSpineStep = z.infer<typeof CausalSpineStepSchema>;

export const TopicModuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  one_liner: z.string().default(""),
  continent_ids: z.array(z.string()).default([]),
  concept_ids: z.array(z.string()).default([]),
  frontier_ids: z.array(z.string()).default([]),
  hole_ids: z.array(z.string()).default([]),
  causal_spine: z.array(CausalSpineStepSchema).default([]),
});
export type TopicModule = z.infer<typeof TopicModuleSchema>;

export const ContinentOriginSchema = z.enum(["auto_continent", "user_global_ask"]);
export type ContinentOrigin = z.infer<typeof ContinentOriginSchema>;

export const ContinentSourceRefSchema = z.object({
  hole_id: z.string().min(1),
  hole_title: z.string(),
  node_id: z.string().min(1),
  resolved_question: z.string(),
  content_hash: z.string().default(""),
});
export type ContinentSourceRef = z.infer<typeof ContinentSourceRefSchema>;

export const RecallLogEntrySchema = z.object({
  query_terms: z.array(z.string()),
  hits: z.array(
    z.object({
      kind: z.string(),
      id: z.string(),
      score: z.number(),
    }),
  ),
});
export type RecallLogEntry = z.infer<typeof RecallLogEntrySchema>;

export const ContinentSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().default(""),
  origin: ContinentOriginSchema.default("auto_continent"),
  scope_prompt: z.string().default(""),
  pinned: z.boolean().default(false),
  color_index: z.number().int().nonnegative().default(0),
  module_ids: z.array(z.string()).default([]),
  concept_ids: z.array(z.string()).default([]),
  frontier_ids: z.array(z.string()).default([]),
  hole_ids: z.array(z.string()).default([]),
  source_node_refs: z.array(ContinentSourceRefSchema).default([]),
  source_signature: z.string().default(""),
  document_markdown: z.string().default(""),
  updated_at: z.string(),
  anchor_hole_id: z.string().optional(),
  steering_notes: z.string().optional(),
  recall_log: RecallLogEntrySchema.optional(),
});
export type Continent = z.infer<typeof ContinentSchema>;

export const ConceptConsolidationSchema = z.object({
  merges: z
    .array(
      z.object({
        from: z.string().min(1),
        into: z.string().min(1),
        reason: z.string().default(""),
      }),
    )
    .default([]),
  mechanism_merges: z
    .array(
      z.object({
        from: z.string().min(1),
        into: z.string().min(1),
      }),
    )
    .default([]),
  concept_mechanisms: z.record(z.string(), z.array(z.string())).default({}),
  drop_noise_ids: z.array(z.string()).default([]),
});
export type ConceptConsolidation = z.infer<typeof ConceptConsolidationSchema>;

export const DagPass2ResponseSchema = z.object({
  continents: z
    .array(
      z.object({
        id: z.string().min(1).max(80).optional(),
        title: z.string().min(1).max(80),
        description: z.string().min(1).max(240),
        module_ids: z.array(z.string().min(1)).default([]),
        extra_concept_ids: z.array(z.string().min(1)).default([]),
      }),
    )
    .default([]),
  concept_merges: z
    .array(
      z.object({
        from_concept_id: z.string().min(1),
        into_concept_id: z.string().min(1),
        reason: z.string().min(1).max(160),
      }),
    )
    .default([]),
  lateral_links: z
    .array(
      z.object({
        source_concept_id: z.string().min(1),
        target_concept_id: z.string().min(1),
        kind: z.enum(["contrast", "resonance"]),
        label: z.string().min(2).max(100),
        explanation: z.string().min(4).max(260),
        strength: z.number().min(0.4).max(1).default(0.75),
      }),
    )
    .default([]),
});
export type DagPass2Response = z.infer<typeof DagPass2ResponseSchema>;

export const ModuleSpineResponseSchema = z.object({
  modules: z
    .array(
      z.object({
        module_id: z.string().min(1),
        name: z.string().min(1).max(60),
        one_liner: z.string().min(1).max(200),
        causal_spine: z
          .array(
            z.object({
              concept_id: z.string().min(1),
              role_label: z.string().min(1).max(60),
              causal_link_to_next: z.string().max(160).optional(),
            }),
          )
          .max(8)
          .default([]),
      }),
    )
    .default([]),
});
export type ModuleSpineResponse = z.infer<typeof ModuleSpineResponseSchema>;

export const ContinentSteeringResponseSchema = z.object({
  continents: z
    .array(
      z.object({
        title: z.string().min(1).max(80),
        description: z.string().min(1).max(240),
        module_ids: z.array(z.string().min(1)).default([]),
        extra_concept_ids: z.array(z.string().min(1)).default([]),
      }),
    )
    .default([]),
  rule_text: z.string().min(4).max(240).optional(),
});
export type ContinentSteeringResponse = z.infer<typeof ContinentSteeringResponseSchema>;

export const FrontierBriefingResponseSchema = z.object({
  frontiers: z
    .array(
      z.object({
        id: z.string().min(1),
        keep: z.boolean().default(true),
        refined_label: z.string().max(80).optional(),
        context_overview: z.string().min(2).max(480),
        why_frontier: z.string().min(2).max(360),
        suggested_questions: z.array(z.string().min(2).max(180)).max(3).default([]),
      }),
    )
    .default([]),
});
export type FrontierBriefingResponse = z.infer<typeof FrontierBriefingResponseSchema>;

export const Point2DSchema = z.tuple([z.number(), z.number()]);
export type Point2D = z.infer<typeof Point2DSchema>;

export const NodePositionSchema = z.object({
  x: z.number(),
  y: z.number(),
  r: z.number().positive(),
  pinned: z.boolean().optional(),
});
export type NodePosition = z.infer<typeof NodePositionSchema>;

export const AtlasLayoutSchema = z.object({
  schema_version: z.literal(ATLAS_V3_SCHEMA_VERSION),
  continents: z.record(z.string(), NodePositionSchema),
  modules: z.record(z.string(), NodePositionSchema),
  concepts: z.record(z.string(), NodePositionSchema),
  frontiers: z.record(z.string(), NodePositionSchema),
});
export type AtlasLayout = z.infer<typeof AtlasLayoutSchema>;

export const AtlasOverridesSchema = z.object({
  schema_version: z.literal(ATLAS_SCHEMA_VERSION),
  merges: z
    .array(
      z.object({
        from: z.string().min(1),
        into: z.string().min(1),
        reason: z.string().optional(),
        created_at: z.string(),
      }),
    )
    .default([]),
  blocked_bridges: z
    .array(
      z.object({
        bridge_key: z.string().min(1),
        reason: z.string().optional(),
        created_at: z.string(),
      }),
    )
    .default([]),
  dismissed_frontiers: z
    .array(
      z.object({
        concept_key: z.string().min(1),
        reason: z.string().optional(),
        created_at: z.string(),
      }),
    )
    .default([]),
  generic_stopwords: z.array(z.string().min(1)).default([]),
  territory_pins: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).default({}),
  territory_renames: z.record(z.string(), z.string().min(1)).default({}),
});
export type AtlasOverrides = z.infer<typeof AtlasOverridesSchema>;

export const RuleScopeSchema = z.enum([
  "extraction_rules",
  "bridge_rules",
  "territory_rules",
  "frontier_rules",
]);
export type RuleScope = z.infer<typeof RuleScopeSchema>;

export const AtlasRuleEntrySchema = z.object({
  id: z.string().min(1),
  text: z.string().min(4).max(260),
  enabled: z.boolean().default(true),
  source_feedback_id: z.string().optional(),
  updated_at: z.string(),
});
export type AtlasRuleEntry = z.infer<typeof AtlasRuleEntrySchema>;

export const AtlasRulesSchema = z.object({
  schema_version: z.literal(ATLAS_SCHEMA_VERSION),
  max_per_scope: z.number().int().positive().default(10),
  extraction_rules: z.array(AtlasRuleEntrySchema).default([]),
  bridge_rules: z.array(AtlasRuleEntrySchema).default([]),
  territory_rules: z.array(AtlasRuleEntrySchema).default([]),
  frontier_rules: z.array(AtlasRuleEntrySchema).default([]),
});
export type AtlasRules = z.infer<typeof AtlasRulesSchema>;

export const FeedbackTargetKindSchema = z.enum([
  "continent",
  "module",
  "concept",
  "lateral_link",
  "frontier",
  "global",
]);
export type FeedbackTargetKind = z.infer<typeof FeedbackTargetKindSchema>;

export const FeedbackInputSchema = z.object({
  target_kind: FeedbackTargetKindSchema,
  target_id: z.string().min(1),
  target_label: z.string().min(1),
  tags: z.array(z.string().min(1)).max(6).default([]),
  comment: z.string().max(1000).default(""),
});
export type FeedbackInput = z.infer<typeof FeedbackInputSchema>;

export const FeedbackRecordSchema = FeedbackInputSchema.extend({
  id: z.string().min(1),
  created_at: z.string(),
  snapshot: z.record(z.string(), z.unknown()),
  reflection_summary: z.string(),
  applied_l1_count: z.number().int().nonnegative(),
  applied_l2_count: z.number().int().nonnegative(),
});
export type FeedbackRecord = z.infer<typeof FeedbackRecordSchema>;

export const AtlasStatsSchema = z.object({
  hole_count: z.number().int().nonnegative(),
  node_count: z.number().int().nonnegative(),
  thread_count: z.number().int().nonnegative(),
  continent_count: z.number().int().nonnegative(),
  module_count: z.number().int().nonnegative(),
  explored_concept_count: z.number().int().nonnegative(),
  shared_bridge_concept_count: z.number().int().nonnegative().default(0),
  revisited_concept_count: z.number().int().nonnegative(),
  lateral_link_count: z.number().int().nonnegative(),
  frontier_count: z.number().int().nonnegative(),
  todo_count: z.number().int().nonnegative(),
});
export type AtlasStats = z.infer<typeof AtlasStatsSchema>;

export const AtlasIndexSchema = z.object({
  schema_version: z.literal(ATLAS_V3_SCHEMA_VERSION),
  generated_at: z.string(),
  compiler_signature: z.string(),
  stats: AtlasStatsSchema,
  continents: z.array(ContinentSchema),
  modules: z.array(TopicModuleSchema),
  concepts: z.array(SharedConceptSchema),
  lateral_links: z.array(LateralLinkSchema),
  retrieval_links: z.array(RetrievalLinkSchema).default([]),
  frontiers: z.array(FrontierItemSchema),
  threads: z.array(ThreadSummarySchema),
  layout: AtlasLayoutSchema,
});
export type AtlasIndex = z.infer<typeof AtlasIndexSchema>;

export const BridgeBackendNameSchema = z.enum(["antigravity", "codex", "claude", "opencode", "copilot"]);
export type BridgeBackendName = z.infer<typeof BridgeBackendNameSchema>;

export const AtlasModelRoleConfigSchema = z.object({
  backend: BridgeBackendNameSchema.optional(),
  model: z.string().min(1).optional(),
  reasoning: z.string().min(1).optional(),
});
export type AtlasModelRoleConfig = z.infer<typeof AtlasModelRoleConfigSchema>;

export const AtlasModelConfigSchema = z.object({
  schema_version: z.literal(ATLAS_SCHEMA_VERSION).default(ATLAS_SCHEMA_VERSION),
  fast: AtlasModelRoleConfigSchema.default({}),
  strong: AtlasModelRoleConfigSchema.default({}),
});
export type AtlasModelConfig = z.infer<typeof AtlasModelConfigSchema>;

export function defaultAtlasModelConfig(): AtlasModelConfig {
  return {
    schema_version: ATLAS_SCHEMA_VERSION,
    fast: {
      backend: "antigravity",
      model: "gemini-4-neon",
      reasoning: "low",
    },
    strong: {
      backend: "antigravity",
      model: "gemini-4-neon",
      reasoning: "medium",
    },
  };
}

export const AtlasManifestSchema = z.object({
  schema_version: z.literal(ATLAS_SCHEMA_VERSION),
  compiler_signature: z.string(),
  last_compiled_at: z.string().nullable(),
  backend: z.string().nullable(),
  model: z.string().nullable(),
  strong_backend: z.string().nullable().optional(),
  strong_model: z.string().nullable().optional(),
  schedule: z
    .object({
      mode: z.enum(["manual", "daily", "weekly"]).default("manual"),
      last_auto_check_at: z.string().nullable().default(null),
    })
    .default({ mode: "manual", last_auto_check_at: null }),
  hole_hashes: z.record(z.string(), z.string()).default({}),
});
export type AtlasManifest = z.infer<typeof AtlasManifestSchema>;

/** Read-only structural projection of a persisted Rabbithole document node. */
export interface RawHoleNode {
  id: string;
  parent_id: string | null;
  title: string;
  markdown: string;
  status: "pending" | "answered";
  read: boolean;
  created_at: string | null;
  origin: {
    kind?: string;
    author?: string;
    question?: string;
    web_root_question?: string;
    selected_text?: string;
    lens?: string | null;
    instruction?: string | null;
  } | null;
  extensions?: Record<string, unknown>;
}

export interface RawHoleDocument {
  hole_id: string;
  title: string;
  folderId?: string | null;
  root_id: string;
  created_at: string | null;
  updated_at: string | null;
  nodes: RawHoleNode[];
}

export function emptyOverrides(): AtlasOverrides {
  return {
    schema_version: ATLAS_SCHEMA_VERSION,
    merges: [],
    blocked_bridges: [],
    dismissed_frontiers: [],
    generic_stopwords: [],
    territory_pins: {},
    territory_renames: {},
  };
}

export function emptyRules(): AtlasRules {
  return {
    schema_version: ATLAS_SCHEMA_VERSION,
    max_per_scope: 10,
    extraction_rules: [],
    bridge_rules: [],
    territory_rules: [],
    frontier_rules: [],
  };
}

export function emptyManifest(): AtlasManifest {
  return {
    schema_version: ATLAS_SCHEMA_VERSION,
    compiler_signature: "atlas-v1",
    last_compiled_at: null,
    backend: null,
    model: null,
    schedule: { mode: "manual", last_auto_check_at: null },
    hole_hashes: {},
  };
}

export function normalizeConceptKey(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\s_/-]+/g, " ")
    .replace(/^[`"'“”‘’()[\]{}<>]+|[`"'“”‘’()[\]{}<>]+$/g, "")
    .trim();
}

export function conceptIdFromKey(key: string): string {
  const normalized = normalizeConceptKey(key);
  const slug = normalized
    .replace(/[^a-z0-9\p{Script=Han}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || `concept-${fnv1aHex(normalized)}`;
}

export function canonicalBridgeKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

/** Deterministic pure-TS 64-bit FNV-1a hex hash (host-independent, zero Node deps). */
export function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}
