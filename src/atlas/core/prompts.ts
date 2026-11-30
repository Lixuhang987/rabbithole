import { z } from "zod";
import {
  type AtlasRules,
  type ConceptConsolidation,
  ConceptConsolidationSchema,
  type ExposureConcept,
  ExposureConceptSchema,
  ExtractedConceptSchema,
  ExtractedMechanismSchema,
  type FrontierBriefingResponse,
  FrontierBriefingResponseSchema,
  InquiryActSchema,
  type NodeDigest,
  RuleScopeSchema,
  type SubTerritorySynthesis,
  SubTerritorySynthesisSchema,
  type ThreadSummary,
} from "./schema.js";
import type { PreparedNode, PreparedThread } from "./threads.js";

/**
 * Extracts a JSON object from an LLM text response, tolerating markdown code
 * fences or short preamble/epilogue prose.
 */
export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error("Model response did not contain a valid JSON object.");
  }
}

function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Verifies whether an extracted quote is grounded in the node's real text. */
export function groundEvidenceQuote(quote: string, node: PreparedNode): string {
  const cleaned = quote.replace(/\s+/g, " ").trim().slice(0, 280);
  const corpus = [node.raw_question, node.selected_text, node.human_note, node.raw_markdown].join("\n");
  const normCorpus = normalizeForMatch(corpus);
  const normQuote = normalizeForMatch(cleaned);
  if (normQuote.length >= 4 && normCorpus.includes(normQuote)) {
    return cleaned;
  }
  // Check shorter 16-char anchor slice in case the model paraphrased punctuation
  const slice = normQuote.slice(0, 20);
  if (slice.length >= 6 && normCorpus.includes(slice)) {
    return cleaned;
  }
  // Safe deterministic fallback grounded directly in real node text
  const fallback =
    node.selected_text.slice(0, 140) ||
    node.raw_question.slice(0, 140) ||
    node.human_note.slice(0, 140) ||
    node.ai_skeleton.slice(0, 140) ||
    node.title.slice(0, 140) ||
    "原文节点";
  return fallback.replace(/\s+/g, " ").trim();
}

function formatRulesBlock(
  rules: AtlasRules,
  scope: keyof Pick<AtlasRules, "extraction_rules" | "bridge_rules" | "territory_rules" | "frontier_rules">,
): string {
  const active = rules[scope].filter((r) => r.enabled);
  if (active.length === 0) return "";
  return `\n## 用户历史反馈沉淀的规则（必须优先遵守）\n${active.map((r, i) => `${i + 1}. ${r.text}`).join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Pass 1: Inquiry-First Anti-Dilution Thread Distillation
// ---------------------------------------------------------------------------

const Pass1ResponseSchema = z.object({
  thread_title: z.string().min(1).max(140),
  arc_summary: z.string().min(1).max(360),
  nodes: z.array(
    z.object({
      node_id: z.string().min(1),
      resolved_question: z.string().min(1).max(260),
      thinking_step: z.string().min(1).max(260),
      inquiry_act: InquiryActSchema,
      focus_concepts: z.array(ExtractedConceptSchema).max(5).default([]),
      mechanisms: z.array(ExtractedMechanismSchema).max(3).default([]),
      exposure_concepts: z.array(ExposureConceptSchema).max(6).default([]),
    }),
  ),
});

export interface Pass1PromptBundle {
  system: string;
  user: string;
}

export function buildThreadDistillationPrompt(
  thread: PreparedThread,
  vocabulary: string[],
  rules: AtlasRules,
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas 的语义蒸馏编译器（Pass 1）。",
    "核心铁律（反稀释原则）：",
    "1. 你的第一优先级是还原【用户真实的好奇心、提问、选区锚点和思考轨迹】，绝不能被 AI 大段科普回答冲淡或带偏。",
    "2. 严格物理隔离两个槽位：",
    "   - `focus_concepts` 与 `mechanisms`：只能来自【用户主动提问、选区文本、笔记或对该提问的直接回应】。如果某个术语只是 AI 在回复中顺带提及或作为背景扩展、用户并未追问它，严禁放进 `focus_concepts`！",
    "   - `focus_concepts` 必须是**稳态技术术语/规范名词实体**（例如 `DMA`、`DCache`、`Transformer`、`激活函数`、`缓存一致性`），每节点严格聚焦 1–2 个核心实体；切勿把临时的动宾短语或切面（如'缓存维护时机'、'软件缓存维护接口'、'PSPR取指流程'）当成独立概念，这些切面请写入 `thinking_step` 或 `mechanisms`。",
    "   - `exposure_concepts`：专门记录 AI 回答骨架中出现、作为重要前置条件/平行组件/延伸方向，但用户在该节点【并未直接展开提问】的关键概念（用于后续发现潜在探索边界 Frontier）。禁止把与 `focus_concepts` 相同的概念重复放进 `exposure_concepts`。",
    "3. 规范概念命名：优先复用下方提供的【已有规范概念词表】，中英文同义词请选最自然的主名作为 `canonical`，把另一种语言/缩写放入 `aliases`（如 canonical='残差连接', aliases=['Residual Connection']）。避免无意义泛词（如 'AI', '技术', '概念', '问题', '代码', '原理'）。",
    "4. `mechanisms` 必须写具体、可跨分支共鸣的底层机制短语（例如 '逐元素非线性打破多层线性坍缩'、'DMA 绕过 CPU 缓存引发一致性问题'），不要写泛泛的领域名。",
    "5. 去指代还原：`resolved_question` 必须结合祖先路径与选中原文，把 '这里深入讲一下'、'这又是什么意思' 等指代问句还原为脱离上下文也能看懂的完整问题。",
    "6. 仅输出严格符合要求的单个 JSON 对象，不要输出任何额外说明或 Markdown 以外的杂项。严禁调用任何外部工具或联网搜索，直接基于给定文本回答。",
    formatRulesBlock(rules, "extraction_rules"),
  ].join("\n");

  const vocabSection =
    vocabulary.length > 0
      ? `## 已有规范概念词表（同义时优先复用 canonical）\n${vocabulary.slice(0, 60).join("、")}\n`
      : "";

  const ancestorSection =
    thread.ancestor_context.length > 0 ? `## 祖先探索路径\n${thread.ancestor_context.join(" → ")}\n` : "";

  const nodeBlocks = thread.nodes
    .map((n, index) => {
      const lines: string[] = [
        `### 节点 ${index + 1} [node_id=${n.node_id}] (parent=${n.parent_id ?? "ROOT"}, depth=${n.depth}, type=${n.is_note ? (n.is_todo ? "USER_TODO_NOTE" : "USER_NOTE") : "ASK_NODE"})`,
      ];
      if (n.selected_text) lines.push(`[USER SELECTED ANCHOR]: ${n.selected_text.slice(0, 260)}`);
      if (n.raw_question) lines.push(`[USER QUESTION]: ${n.raw_question.slice(0, 320)}`);
      if (n.human_note) lines.push(`[USER NOTE]: ${n.human_note.slice(0, 400)}`);
      if (!n.raw_question && !n.human_note) lines.push(`[ROOT TITLE]: ${n.title.slice(0, 140)}`);
      if (n.ai_skeleton) {
        lines.push('<ai_answer_skeleton role="reference_only_do_not_dilute_user_inquiry">');
        lines.push(n.ai_skeleton);
        lines.push("</ai_answer_skeleton>");
      }
      return lines.join("\n");
    })
    .join("\n\n");

  const user = [
    `# 待蒸馏探索脉络`,
    `- Hole: ${thread.hole_title} (folder=${thread.folder_name ?? "无"})`,
    `- Thread ID: ${thread.thread_id}`,
    vocabSection,
    ancestorSection,
    nodeBlocks,
    "",
    "请严格返回如下 JSON 结构（为上述每一个 node_id 输出一条记录）：",
    "```json",
    JSON.stringify(
      {
        thread_title: "用一句话概括这条探索脉络的主题（<=30字）",
        arc_summary: "用 1-2 句概括用户在这条脉络中的思考演进弧线（含误解纠偏或关键转折）",
        nodes: [
          {
            node_id: "必须精确匹配输入 node_id",
            resolved_question: "去指代后的完整自包含问题",
            thinking_step: "这一步在用户思考路径中起什么作用（1句）",
            inquiry_act:
              "concept_lookup | mechanism_deepdive | mental_model_check | revisit_forgotten | correction | explicit_todo | root_exploration",
            focus_concepts: [{ canonical: "规范主名", aliases: ["英文或别名"] }],
            mechanisms: [
              {
                label: "具体底层机制名（8-28字）",
                summary: "该机制在本节点中的核心逻辑（1句）",
                evidence_quote: "来自本节点原文的短引语",
              },
            ],
            exposure_concepts: [
              {
                canonical: "AI骨架中出现但用户未直接追问的重要概念",
                aliases: [],
                role: "prerequisite | sibling | extension",
                evidence_quote: "来自本节点原文/骨架的短引语",
              },
            ],
          },
        ],
      },
      null,
      2,
    ),
    "```",
  ].join("\n");

  return { system, user };
}

export interface ParsedThreadDistillation {
  summary: ThreadSummary;
  nodes: NodeDigest[];
}

const BOILERPLATE_EXPOSURE = new Set([
  "original question",
  "基本正确",
  "核心结论",
  "总结",
  "补充说明",
  "参考",
  "示例",
  "注意",
]);

function clampStr(val: unknown, max: number, fallback = ""): string {
  const s = typeof val === "string" ? val.replace(/\s+/g, " ").trim() : "";
  if (!s) return fallback;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function sanitizePass1Raw(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const validActs = new Set<string>(InquiryActSchema.options);
  const validRoles = new Set<string>(["prerequisite", "sibling", "extension"]);

  const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : [];
  const sanitizedNodes = rawNodes
    .filter((n): n is Record<string, unknown> => Boolean(n) && typeof n === "object" && !Array.isArray(n))
    .map((n) => {
      const rawFocus = Array.isArray(n.focus_concepts) ? n.focus_concepts : [];
      const focus_concepts = rawFocus
        .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object")
        .map((c) => ({
          canonical: clampStr(c.canonical, 80),
          aliases: (Array.isArray(c.aliases) ? c.aliases : [])
            .map((a) => clampStr(a, 80))
            .filter(Boolean)
            .slice(0, 8),
        }))
        .filter((c) => c.canonical.length > 0)
        .slice(0, 5);

      const rawMechs = Array.isArray(n.mechanisms) ? n.mechanisms : [];
      const mechanisms = rawMechs
        .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
        .map((m) => ({
          label: clampStr(m.label, 120),
          summary: clampStr(m.summary, 280),
          evidence_quote: clampStr(m.evidence_quote, 320, "原文"),
        }))
        .filter((m) => m.label.length >= 2 && m.summary.length >= 2)
        .slice(0, 3);

      const rawExp = Array.isArray(n.exposure_concepts) ? n.exposure_concepts : [];
      const exposure_concepts = rawExp
        .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object")
        .map((e) => ({
          canonical: clampStr(e.canonical, 80),
          aliases: (Array.isArray(e.aliases) ? e.aliases : [])
            .map((a) => clampStr(a, 80))
            .filter(Boolean)
            .slice(0, 8),
          role: typeof e.role === "string" && validRoles.has(e.role) ? e.role : "extension",
          evidence_quote: clampStr(e.evidence_quote, 320, "原文"),
        }))
        .filter((e) => e.canonical.length > 0 && !BOILERPLATE_EXPOSURE.has(e.canonical.toLowerCase()))
        .slice(0, 6);

      const act =
        typeof n.inquiry_act === "string" && validActs.has(n.inquiry_act)
          ? n.inquiry_act
          : "mechanism_deepdive";

      return {
        node_id: clampStr(n.node_id, 128),
        resolved_question: clampStr(n.resolved_question, 260, "探索节点"),
        thinking_step: clampStr(n.thinking_step, 260, "继续追问"),
        inquiry_act: act,
        focus_concepts,
        mechanisms,
        exposure_concepts,
      };
    })
    .filter((n) => n.node_id.length > 0);

  return {
    thread_title: clampStr(obj.thread_title, 140, "探索脉络"),
    arc_summary: clampStr(obj.arc_summary, 360, "围绕当前主题展开追问。"),
    nodes: sanitizedNodes,
  };
}

function sanitizePass2Raw(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const validKinds = new Set(["mechanism_resonance", "cross_hole_perspective"]);

  const territories = (Array.isArray(obj.territories) ? obj.territories : [])
    .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === "object")
    .map((t) => ({
      name: clampStr(t.name, 60, "探索领地"),
      description: clampStr(t.description, 200, "跨画布主题领地"),
      merge_draft_ids: (Array.isArray(t.merge_draft_ids) ? t.merge_draft_ids : [])
        .map((id) => clampStr(id, 80))
        .filter(Boolean),
    }))
    .filter((t) => t.merge_draft_ids.length > 0);

  const verified_bridges = (Array.isArray(obj.verified_bridges) ? obj.verified_bridges : [])
    .filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === "object")
    .map((b) => {
      const rawStrength = Number(b.strength);
      const strength = Number.isFinite(rawStrength) ? Math.min(1, Math.max(0.4, rawStrength)) : 0.75;
      return {
        source_concept_id: clampStr(b.source_concept_id, 100),
        target_concept_id: clampStr(b.target_concept_id, 100),
        kind: typeof b.kind === "string" && validKinds.has(b.kind) ? b.kind : "mechanism_resonance",
        label: clampStr(b.label, 80),
        explanation: clampStr(b.explanation, 260),
        strength,
      };
    })
    .filter(
      (b) =>
        b.source_concept_id.length > 0 &&
        b.target_concept_id.length > 0 &&
        b.label.length >= 2 &&
        b.explanation.length >= 4,
    )
    .slice(0, 32);

  const verified_bridges_expanded = verified_bridges;
  const concept_merges = (Array.isArray(obj.concept_merges) ? obj.concept_merges : [])
    .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
    .map((m) => ({
      from_concept_id: clampStr(m.from_concept_id, 100),
      into_concept_id: clampStr(m.into_concept_id, 100),
      reason: clampStr(m.reason, 140, "同义概念归并"),
    }))
    .filter((m) => m.from_concept_id.length > 0 && m.into_concept_id.length > 0 && m.reason.length >= 2)
    .slice(0, 20);

  return { territories, verified_bridges: verified_bridges_expanded, concept_merges };
}

export function parseThreadDistillationResponse(
  rawText: string,
  thread: PreparedThread,
): ParsedThreadDistillation {
  const parsed = Pass1ResponseSchema.parse(sanitizePass1Raw(extractJsonObject(rawText)));
  const preparedById = new Map(thread.nodes.map((n) => [n.node_id, n]));
  const returnedById = new Map(parsed.nodes.map((n) => [n.node_id, n]));

  const nodes: NodeDigest[] = thread.nodes.map((prep) => {
    const item = returnedById.get(prep.node_id);
    if (!item) {
      // Deterministic safe fallback if model skipped a node
      return buildFallbackNodeDigest(prep);
    }

    const focusKeys = new Set(
      item.focus_concepts.flatMap((c) => [c.canonical, ...c.aliases].map((s) => s.toLowerCase().trim())),
    );

    const groundedMechanisms = item.mechanisms.map((m) => ({
      label: m.label.trim(),
      summary: m.summary.trim(),
      evidence_quote: groundEvidenceQuote(m.evidence_quote, prep),
    }));

    // Enforce anti-dilution separation: strip any exposure concept that duplicates a focus concept
    const groundedExposure: ExposureConcept[] = item.exposure_concepts
      .filter((e) => !focusKeys.has(e.canonical.toLowerCase().trim()))
      .map((e) => ({
        canonical: e.canonical.trim(),
        aliases: e.aliases.map((a) => a.trim()).filter(Boolean),
        role: e.role,
        evidence_quote: groundEvidenceQuote(e.evidence_quote, prep),
      }));

    return {
      node_id: prep.node_id,
      hole_id: prep.hole_id,
      thread_id: thread.thread_id,
      content_hash: prep.content_hash,
      created_at: prep.created_at,
      raw_question: prep.raw_question,
      selected_text: prep.selected_text,
      inquiry: {
        resolved_question: item.resolved_question.trim(),
        thinking_step: item.thinking_step.trim(),
        focus_concepts: item.focus_concepts.map((c) => ({
          canonical: c.canonical.trim(),
          aliases: c.aliases.map((a) => a.trim()).filter(Boolean),
        })),
        mechanisms: groundedMechanisms,
        inquiry_act: prep.is_todo ? "explicit_todo" : item.inquiry_act,
      },
      exposure: {
        introduced_concepts: groundedExposure,
      },
    };
  });

  const timestamps = thread.nodes
    .map((n) => n.created_at)
    .filter((t): t is string => typeof t === "string" && t.length > 0)
    .sort();

  const summary: ThreadSummary = {
    thread_id: thread.thread_id,
    hole_id: thread.hole_id,
    hole_title: thread.hole_title,
    folder_name: thread.folder_name,
    title: parsed.thread_title.trim(),
    arc_summary: parsed.arc_summary.trim(),
    node_ids: thread.nodes.map((n) => n.node_id),
    root_node_id: thread.root_node_id,
    depth: thread.max_depth,
    has_correction: thread.has_correction || nodes.some((n) => n.inquiry.inquiry_act === "correction"),
    has_todo: thread.has_todo || nodes.some((n) => n.inquiry.inquiry_act === "explicit_todo"),
    distillation_mode: "llm",
    created_at: timestamps[0] ?? null,
    updated_at: timestamps[timestamps.length - 1] ?? null,
  };

  // Validate against preparedById size invariant
  if (nodes.length !== preparedById.size) {
    throw new Error("Node digest count mismatch after distillation.");
  }

  return { summary, nodes };
}

export function buildFallbackNodeDigest(prep: PreparedNode): NodeDigest {
  const isBareTodo =
    prep.is_todo && /^(?:todo|待看|待学|待研究|稍后看|later|wip)$/i.test(prep.human_note.trim());
  const todoContext =
    prep.selected_text.slice(0, 80) || prep.ancestor_titles.at(-1)?.slice(0, 60) || prep.hole_title;

  const resolved = isBareTodo
    ? `Todo · ${todoContext}`
    : prep.raw_question && prep.selected_text
      ? `${prep.raw_question}（围绕：${prep.selected_text.slice(0, 80)}）`
      : prep.raw_question || prep.human_note.slice(0, 120) || prep.title || "探索节点";

  const candidateTerms = extractQuickTerms(`${prep.raw_question} ${prep.selected_text} ${prep.title}`);
  const focus = candidateTerms.slice(0, 3).map((t) => ({ canonical: t, aliases: [] }));
  const focusSet = new Set(candidateTerms.map((t) => t.toLowerCase()));
  const exposure: ExposureConcept[] = prep.ai_terms
    .filter((t) => !focusSet.has(t.toLowerCase()) && !BOILERPLATE_EXPOSURE.has(t.toLowerCase()))
    .slice(0, 4)
    .map((t) => ({
      canonical: t,
      aliases: [],
      role: "extension",
      evidence_quote: groundEvidenceQuote(t, prep),
    }));

  return {
    node_id: prep.node_id,
    hole_id: prep.hole_id,
    thread_id: prep.thread_id,
    content_hash: prep.content_hash,
    created_at: prep.created_at,
    raw_question: prep.raw_question,
    selected_text: prep.selected_text,
    inquiry: {
      resolved_question: resolved.slice(0, 240),
      thinking_step: prep.is_todo ? "用户标记的待深入线索" : "沿着当前探索树继续追问",
      focus_concepts: focus,
      mechanisms: [],
      inquiry_act: prep.heuristic_act,
    },
    exposure: {
      introduced_concepts: exposure,
    },
  };
}

function extractQuickTerms(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const techRe = /\b[A-Z][A-Za-z0-9_+-]{1,18}\b/g;
  for (const m of text.matchAll(techRe)) {
    const token = m[0];
    if (!token || /^(HTTP|HTTPS|WWW|COM|ORG|TODO|NOTE|PDF|PAGE)$/i.test(token)) continue;
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(token);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Pass 2: Global Territory Synthesis & Deep Mechanism Resonance Verification
// ---------------------------------------------------------------------------

export interface Pass2TerritoryInput {
  draft_id: string;
  hole_titles: string[];
  folder_names: string[];
  top_concepts: Array<{
    id: string;
    canonical: string;
    inquiry_count: number;
    mechanisms: string[];
  }>;
}

export interface Pass2CandidateBridgeInput {
  candidate_id: string;
  source_concept_id: string;
  source_canonical: string;
  source_hole: string;
  source_question: string;
  source_mechanisms: string[];
  target_concept_id: string;
  target_canonical: string;
  target_hole: string;
  target_question: string;
  target_mechanisms: string[];
  is_cross_hole: boolean;
}

export interface Pass2GlobalInput {
  draft_territories: Pass2TerritoryInput[];
  candidate_bridges: Pass2CandidateBridgeInput[];
  explored_mechanisms_catalog: Array<{
    concept_id: string;
    canonical: string;
    territory_draft_id: string;
    hole_title: string;
    mechanisms: string[];
    sample_question: string;
  }>;
}

export const Pass2ResponseSchema = z.object({
  territories: z.array(
    z.object({
      name: z.string().min(1).max(60),
      description: z.string().min(1).max(200),
      merge_draft_ids: z.array(z.string().min(1)).min(1),
    }),
  ),
  verified_bridges: z
    .array(
      z.object({
        source_concept_id: z.string().min(1),
        target_concept_id: z.string().min(1),
        kind: z.enum(["mechanism_resonance", "cross_hole_perspective"]),
        label: z.string().min(2).max(80),
        explanation: z.string().min(4).max(260),
        strength: z.number().min(0.4).max(1),
      }),
    )
    .max(32),
  concept_merges: z
    .array(
      z.object({
        from_concept_id: z.string().min(1),
        into_concept_id: z.string().min(1),
        reason: z.string().min(2).max(140),
      }),
    )
    .max(20)
    .default([]),
});
export type Pass2Response = z.infer<typeof Pass2ResponseSchema>;

export function buildGlobalSynthesisPrompt(input: Pass2GlobalInput, rules: AtlasRules): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas 的全局制图与深层机制共振引擎（Pass 2）。",
    "你看到的是经过 Pass 1 去稀释蒸馏后的高纯度学习骨架（不含冗长 AI 百科正文）。严禁调用任何外部工具或联网搜索，直接输出单个 JSON 对象：",
    "你需要完成三件事，严格输出单个 JSON 对象：",
    "1. **跨画布岛屿组织（territories）**：把语义上属于同一大探索版图的草稿社区合并并赋予有地理/主题辨识度的中文岛屿名（目标控制在 3–7 座清晰岛屿，把零碎的 1–2 节点小簇并入最相关的岛屿，除非它确实是独立学习方向）。确保每一个 `draft_id` 都且仅出现一次。",
    "2. **深层机制共振发现（verified_bridges）**：从候选对和全库概念机制目录中，挑选出**真正有认知启发价值的跨分支/跨画布机制桥梁**（8–20 条为宜）：",
    "   - 绝不要连接仅仅因为属于同一个泛领域的概念（如'它们都属于机器学习'或'都在BSW里'）。",
    "   - 优先发现：① **共同底层机制**（如 MLP 激活函数 ↔ RNN tanh 共享'逐元素非线性打破多层线性坍缩'；神经元临时激活值 ↔ RNN 隐藏状态共享'参数与运行态状态分离'）；② **跨画布互补视角**（如 DMA 在总线地址译码视角 ↔ CPU DCache 缓存一致性视角；Embedding 在 Transformer 向量表征视角 ↔ Agent RAG 检索视角）。",
    "   - `source_concept_id` 和 `target_concept_id` 必须严格从输入已提供的 `concept_id` 中选取。",
    "3. **严格同义概念归并建议（concept_merges）**：只合并真正的同义词/中英对应（如 `residual-connection` → `残差连接`），绝不合并'相关但不同'的概念（如 RNN 和 LSTM 绝不能合并）。",
    formatRulesBlock(rules, "territory_rules"),
    formatRulesBlock(rules, "bridge_rules"),
  ].join("\n");

  const user = [
    "# 全局蒸馏骨架输入",
    "## A. 草稿社区（请合并并命名成清晰的主题岛屿）",
    JSON.stringify(input.draft_territories, null, 2),
    "",
    "## B. 确定性初筛的跨分支候选连线",
    JSON.stringify(input.candidate_bridges.slice(0, 35), null, 2),
    "",
    "## C. 全库已探索核心概念与机制目录（可从中发掘额外的深层跨分支机制共振与同义归并）",
    JSON.stringify(input.explored_mechanisms_catalog.slice(0, 90), null, 2),
    "",
    "请严格输出 JSON：",
    "```json",
    JSON.stringify(
      {
        territories: [
          {
            name: "岛屿名称（简洁有辨识度，如 'LLM 与神经网络计算机制'）",
            description: "一句话说明你在这个岛屿探索了什么核心问题",
            merge_draft_ids: ["draft_0", "draft_2"],
          },
        ],
        verified_bridges: [
          {
            source_concept_id: "concept-id-a",
            target_concept_id: "concept-id-b",
            kind: "mechanism_resonance",
            label: "简洁机制桥标题（<=22字）",
            explanation: "1-2 句解释两条独立探索路径如何在底层机制上产生共鸣或互补",
            strength: 0.9,
          },
        ],
        concept_merges: [
          {
            from_concept_id: "synonym-id",
            into_concept_id: "canonical-id",
            reason: "中英文同义表述",
          },
        ],
      },
      null,
      2,
    ),
    "```",
  ].join("\n");

  return { system, user };
}

export function parseGlobalSynthesisResponse(rawText: string): Pass2Response {
  return Pass2ResponseSchema.parse(sanitizePass2Raw(extractJsonObject(rawText)));
}

// ---------------------------------------------------------------------------
// Reflection Engine: Self-Evolving Feedback → L1 Overrides + L2 Bounded Rules
// ---------------------------------------------------------------------------

export const ReflectionResponseSchema = z.object({
  summary: z.string().min(2).max(280),
  l1_overrides: z
    .object({
      merges: z
        .array(z.object({ from: z.string().min(1), into: z.string().min(1), reason: z.string() }))
        .default([]),
      blocked_bridges: z.array(z.object({ bridge_key: z.string().min(1), reason: z.string() })).default([]),
      dismissed_frontiers: z
        .array(z.object({ concept_key: z.string().min(1), reason: z.string() }))
        .default([]),
      generic_stopwords: z.array(z.string().min(1)).default([]),
      territory_renames: z.record(z.string(), z.string().min(1)).default({}),
    })
    .default({
      merges: [],
      blocked_bridges: [],
      dismissed_frontiers: [],
      generic_stopwords: [],
      territory_renames: {},
    }),
  l2_rule_ops: z
    .array(
      z.object({
        scope: RuleScopeSchema,
        action: z.enum(["add", "replace", "remove"]),
        target_rule_id: z.string().optional(),
        text: z.string().min(4).max(240).optional(),
      }),
    )
    .max(4)
    .default([]),
});
export type ReflectionResponse = z.infer<typeof ReflectionResponseSchema>;

export function buildFeedbackReflectionPrompt(
  feedback: {
    target_kind: string;
    target_id: string;
    target_label: string;
    tags: string[];
    comment: string;
    snapshot: Record<string, unknown>;
  },
  currentRules: AtlasRules,
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas 的自进化反思路由器。",
    "读者对地图上的某个生成结果给出了批评或改进建议。你的职责是把反馈精准路由到两层持久化记忆，防止规则膨胀或过度纠偏：",
    "1. **L1 确定性硬覆盖（l1_overrides）**：凡是针对具体实例的问题（例如合并具体某两个概念、屏蔽具体某条牵强连线、忽略某个已知 Frontier、把某个高频泛词加入停用桥接表、重命名某个岛屿），优先写进 L1，立刻生效且 100% 确定性。",
    "2. **L2 有界软规则（l2_rule_ops）**：只有当反馈反映出**可泛化的长期偏好原则**（如'少提取缩写词，聚焦底层硬件机制'、'跳过基础电学概念作为 Frontier'）时，才生成或更新 L2 规则。如果现有规则里已有相近规则，必须用 `replace` 精炼合并而不是无脑 `add`！每个 scope 上限为 10 条。",
    "仅输出单个 JSON 对象。",
  ].join("\n");

  const user = [
    "## 读者反馈",
    JSON.stringify(feedback, null, 2),
    "",
    "## 当前 L2 规则库",
    JSON.stringify(currentRules, null, 2),
    "",
    "请严格返回 JSON：",
    "```json",
    JSON.stringify(
      {
        summary: "用一句话向用户反馈系统学到了什么并做了哪些调整",
        l1_overrides: {
          merges: [],
          blocked_bridges: [],
          dismissed_frontiers: [],
          generic_stopwords: [],
          territory_renames: {},
        },
        l2_rule_ops: [
          {
            scope: "bridge_rules",
            action: "add",
            text: "精炼、可执行的一条规则",
          },
        ],
      },
      null,
      2,
    ),
    "```",
  ].join("\n");

  return { system, user };
}

export function parseFeedbackReflectionResponse(rawText: string): ReflectionResponse {
  return ReflectionResponseSchema.parse(extractJsonObject(rawText));
}

// ---------------------------------------------------------------------------
// Pass 1.5: Concept Entity Consolidation & Abstract Mechanism Tagging
// ---------------------------------------------------------------------------

export interface ConceptConsolidationInputItem {
  id: string;
  canonical: string;
  inquiry_count: number;
  hole_titles: string[];
  sample_question: string;
}

export function buildConceptConsolidationPrompt(
  items: ConceptConsolidationInputItem[],
  knownCanonicalTargets: string[],
  rules: AtlasRules,
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas 的概念实体提纯器（Pass 1.5）。",
    "你的目标是把零碎、重复、伪概念化的短语归拢成干净的【稳态技术术语实体】，绝不丢失原有追问证据，并给每个实体打上跨领域抽象机制标签。",
    "请严格遵守以下规则：",
    "1. **伪碎片归拢（merges）**：凡是“一问一词”的切面/场景短语（例如：`缓存维护时机`、`软件缓存维护接口`、`缓存职责分工` → 全部合并进 `cpu-cache-一致性维护` 或 `数据缓存`；`DMA直接内存访问` 与 `DMA（直接内存访问）` → 合并进 `dma`；`隐状态向量` 与 `RNN 隐藏状态` → 合并；`Embedding` 与 `词嵌入` → 合并）。",
    "2. **保留真·原子概念**：像 `KV Cache`、`缓存行`、`Patch Embedding`、`BEVFormer`、`DSPR`、`PSPR`、`雅可比矩阵`、`反向传播` 这类独立学科术语，即使只问过 1 次也应保留为独立实体，不要粗暴吞并。",
    "3. **剔除过程性杂词（drop_noise_ids）**：如本地磁盘路径、工具权限边界、单次测试题号等非知识实体可放入 `drop_noise_ids`。",
    "4. **跨领域抽象机制标签（abstract_tags）**：为每个保留的核心实体标注 1–3 个高抽象机制维度标签（尽量复用统一维度，如 `存储层次与一致性`、`硬件抽象与接口隔离`、`异步解耦与中断`、`总线通信与仲裁`、`状态机与协议时序`、`非线性与表达能力`、`梯度传播与优化`、`空间与位置表征`、`外部知识检索与验证`），用于驱动跨分支局部按需连线。",
    "5. 仅输出严格 JSON，所有 `from` / `into` / `drop_noise_ids` 必须引用输入里的 `id`（或已知目标规范名）。",
    formatRulesBlock(rules, "extraction_rules"),
  ].join("\n");

  const user = [
    knownCanonicalTargets.length > 0
      ? `## 已有核心规范概念（优先合并到这些已有实体）\n${knownCanonicalTargets.slice(0, 60).join("、")}\n`
      : "",
    "## 待提纯概念清单",
    JSON.stringify(items, null, 2),
    "",
    "请严格返回 JSON：",
    "```json",
    JSON.stringify(
      {
        merges: [{ from: "source-id", into: "target-id", reason: "伪碎片归拢或中英同义合并" }],
        abstract_tags: {
          "target-id": ["存储层次与一致性", "异步解耦与中断"],
        },
        drop_noise_ids: ["noise-id"],
      },
      null,
      2,
    ),
    "```",
  ].join("\n");

  return { system, user };
}

export function parseConceptConsolidationResponse(rawText: string): ConceptConsolidation {
  const raw = extractJsonObject(rawText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { merges: [], abstract_tags: {}, drop_noise_ids: [] };
  }
  const obj = raw as Record<string, unknown>;
  const merges = (Array.isArray(obj.merges) ? obj.merges : [])
    .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
    .map((m) => ({
      from: clampStr(m.from, 100),
      into: clampStr(m.into, 100),
      reason: clampStr(m.reason, 140),
    }))
    .filter((m) => m.from.length > 0 && m.into.length > 0 && m.from !== m.into);

  const abstract_tags: Record<string, string[]> = {};
  if (obj.abstract_tags && typeof obj.abstract_tags === "object" && !Array.isArray(obj.abstract_tags)) {
    for (const [k, v] of Object.entries(obj.abstract_tags as Record<string, unknown>)) {
      if (!k.trim() || !Array.isArray(v)) continue;
      const cleanTags = v
        .map((t) => clampStr(t, 40))
        .filter((t) => t.length >= 2)
        .slice(0, 3);
      if (cleanTags.length > 0) abstract_tags[k.trim()] = cleanTags;
    }
  }

  const drop_noise_ids = (Array.isArray(obj.drop_noise_ids) ? obj.drop_noise_ids : [])
    .map((id) => clampStr(id, 100))
    .filter(Boolean);

  return ConceptConsolidationSchema.parse({ merges, abstract_tags, drop_noise_ids });
}

// ---------------------------------------------------------------------------
// Pass 2B: Recursive Sub-Territory Naming & Directed Causal Mechanism Spine
// ---------------------------------------------------------------------------

export interface SubTerritoryPromptInput {
  continent_name: string;
  drafts: Array<{
    draft_id: string;
    concepts: Array<{
      id: string;
      canonical: string;
      mechanisms: string[];
      sample_question: string;
    }>;
  }>;
}

export function buildSubTerritorySynthesisPrompt(
  input: SubTerritoryPromptInput,
  rules: AtlasRules,
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas 的专题子岛与机制因果主线编译器（Pass 2B）。",
    "针对同一个大陆内部已经拆分的叶子专题子岛，你需要完成两件事：",
    "1. 为每个 `draft_id` 命名一个清晰、专业、简短的中文专题子岛名称与 1 句综述。",
    "2. 为每个叶子子岛梳理一条**有向机制因果主线（causal_spine，3–7 个概念）**：",
    "   - 站在【技术原理与因果上下游】的统一视角，把分散在不同天提问的概念串成一条清晰主干链（例如：`DSPR/PSPR（绕过 Cache）` → `ICache/DCache（CPU 硬件缓存）` → `DMA（独立搬运引发一致性缺口）` → `软件 Cache 维护（Invalidate/Flush）` → `Interrupt Router（完成中断通知）`）。",
    "   - 每一步填写 `concept_id`（必须严格来自该子岛输入的 concepts）、`role_label`（<=18字，点明该节点在系统中的角色）、以及 `causal_link_to_next`（<=48字，说明为何流向或制约下一步）。",
    "仅输出单个 JSON 对象。",
    formatRulesBlock(rules, "territory_rules"),
    formatRulesBlock(rules, "bridge_rules"),
  ].join("\n");

  const user = [
    `# 所属大陆：${input.continent_name}`,
    JSON.stringify(input.drafts, null, 2),
    "",
    "请严格返回 JSON：",
    "```json",
    JSON.stringify(
      {
        sub_territories: [
          {
            draft_id: "sub_0",
            name: "CPU 内存、Cache 与 DMA",
            description: "从片上暂存 RAM 与硬件缓存出发，理解 DMA 异步搬运与缓存一致性协同机制。",
            causal_spine: [
              {
                concept_id: "dspr",
                role_label: "片上暂存 · 绕过Cache",
                causal_link_to_next: "高频核心数据直访暂存区，其余主存访问经由硬件 Cache",
              },
            ],
          },
        ],
      },
      null,
      2,
    ),
    "```",
  ].join("\n");

  return { system, user };
}

export function parseSubTerritorySynthesisResponse(rawText: string): SubTerritorySynthesis {
  const raw = extractJsonObject(rawText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { sub_territories: [] };
  }
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.sub_territories) ? obj.sub_territories : [];
  const sub_territories = list
    .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === "object")
    .map((s) => {
      const spine = (Array.isArray(s.causal_spine) ? s.causal_spine : [])
        .filter((step): step is Record<string, unknown> => Boolean(step) && typeof step === "object")
        .map((step) => {
          const link = clampStr(step.causal_link_to_next, 160);
          return {
            concept_id: clampStr(step.concept_id, 100),
            role_label: clampStr(step.role_label, 60, "核心环节"),
            ...(link ? { causal_link_to_next: link } : {}),
          };
        })
        .filter((step) => step.concept_id.length > 0)
        .slice(0, 8);

      return {
        draft_id: clampStr(s.draft_id, 100),
        name: clampStr(s.name, 60, "专题子岛"),
        description: clampStr(s.description, 200, "专题探索子岛"),
        causal_spine: spine,
      };
    })
    .filter((s) => s.draft_id.length > 0);

  return SubTerritorySynthesisSchema.parse({ sub_territories });
}

// ---------------------------------------------------------------------------
// Pass 2C: AI-Driven Frontier Contextual Briefing
// ---------------------------------------------------------------------------

export interface FrontierBriefingPromptInput {
  id: string;
  kind: "unexplored_mention" | "explicit_todo";
  label: string;
  anchor_concepts: string[];
  mentions: Array<{
    hole_title: string;
    node_question: string;
    role: string;
    quote: string;
  }>;
}

export function buildFrontierBriefingPrompt(
  items: FrontierBriefingPromptInput[],
  rules: AtlasRules,
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas 的探索边界导览师（Pass 2C）。",
    "用户希望在点击每个 Frontier 节点时，看到：",
    "1. `context_overview`：此前它大概出现在哪些学习场景/画布里（综合概览，2 句话以内，点出当时你在研究什么问题）。",
    "2. `why_frontier`：为什么它是一个值得注意的 Frontier（它卡在哪些已探索知识的交界处、能把哪两段拼图连起来）。**铁律：保持绝对中立，绝不评价用户“还没掌握/不理解”，仅陈述它作为潜伏交界点的客观价值。**",
    "3. `suggested_questions`：1–2 个顺着用户历史思路自然生长出的潜在追问入口。",
    "4. `keep`：如果某个 `unexplored_mention` 只是过于宽泛的日常背景词（如孤立的“寄存器”“系统”“参数”且没有明确桥接价值），设 `keep: false` 过滤掉；`explicit_todo` 必须始终设 `keep: true`。",
    '仅输出单个 JSON 对象。严禁在 JSON 字符串值内部使用未转义的英文双引号 `"`（请用 `「」` 或 `‘’` 代替），且字符串值保持单行不换行。',
    formatRulesBlock(rules, "frontier_rules"),
  ].join("\n");

  const user = [
    "## 候选 Frontier 列表",
    JSON.stringify(items, null, 2),
    "",
    "请严格返回 JSON：",
    "```json",
    JSON.stringify(
      {
        frontiers: [
          {
            id: "frontier::ahb-apb-总线",
            keep: true,
            refined_label: "AHB / APB 总线分层",
            context_overview:
              "你在《BSW》追问 DMA 访问 DSPR 时出现过高速 AHB 总线，在《AUTOSAR BSW Learn》研究 PREADY 握手时又遇到 APB 外设总线。",
            why_frontier:
              "你已分别探索了数据搬运（DMA）与外设寄存器配置，AHB/APB 总线桥接恰好是串联两者的硬件中枢，尚未单独展开追问。",
            suggested_questions: ["DMA 走 AHB 与 CPU 经 APB 配寄存器在总线上如何协同仲裁？"],
          },
        ],
      },
      null,
      2,
    ),
    "```",
  ].join("\n");

  return { system, user };
}

export function parseFrontierBriefingResponse(rawText: string): FrontierBriefingResponse {
  const raw = extractJsonObject(rawText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { frontiers: [] };
  }
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.frontiers) ? obj.frontiers : [];
  const frontiers = list
    .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === "object")
    .map((f) => {
      const refined = clampStr(f.refined_label, 80);
      const questions = (Array.isArray(f.suggested_questions) ? f.suggested_questions : [])
        .map((q) => clampStr(q, 180))
        .filter((q) => q.length >= 2)
        .slice(0, 3);
      return {
        id: clampStr(f.id, 140),
        keep: f.keep !== false,
        ...(refined ? { refined_label: refined } : {}),
        context_overview: clampStr(f.context_overview, 480, "曾在多个探索分支的材料中出现。"),
        why_frontier: clampStr(f.why_frontier, 360, "处于多条已探索路径的交界处，尚未单独展开追问。"),
        suggested_questions: questions,
      };
    })
    .filter((f) => f.id.length > 0);

  return FrontierBriefingResponseSchema.parse({ frontiers });
}
