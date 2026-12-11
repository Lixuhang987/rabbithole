import { z } from "zod";
import {
  type AtlasRules,
  type ConceptConsolidation,
  ConceptConsolidationSchema,
  type ContinentSourceRef,
  type ContinentSteeringResponse,
  ContinentSteeringResponseSchema,
  type DagPass2Response,
  DagPass2ResponseSchema,
  type ExposureConcept,
  ExposureConceptSchema,
  ExtractedConceptSchema,
  type FrontierBriefingResponse,
  FrontierBriefingResponseSchema,
  InquiryActSchema,
  type ModuleSpineResponse,
  ModuleSpineResponseSchema,
  type NodeDigest,
  RuleScopeSchema,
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
      mechanisms: z.array(z.string().min(1).max(48)).max(3).default([]),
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
  mechanismVocabulary: string[] = [],
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas 的语义蒸馏编译器（Pass 1）。",
    "核心铁律（反稀释原则）：",
    "1. 你的第一优先级是还原【用户真实的好奇心、提问、选区锚点和思考轨迹】，绝不能被 AI 大段科普回答冲淡或带偏。",
    "2. 严格物理隔离两个槽位：",
    "   - `focus_concepts` 与 `mechanisms`：只能来自【用户主动提问、选区文本、笔记或对该提问的直接回应】。如果某个术语只是 AI 在回复中顺带提及或作为背景扩展、用户并未追问它，严禁放进 `focus_concepts`！",
    "   - `focus_concepts` 必须是**稳态技术术语/规范名词实体**（例如 `DMA`、`DCache`、`Transformer`、`激活函数`、`缓存一致性`），每节点严格聚焦 1–2 个核心实体；切勿把临时的动宾短语或切面（如'缓存维护时机'、'软件缓存维护接口'、'PSPR取指流程'）当成独立概念，这些切面请写入 `thinking_step`。",
    "   - `exposure_concepts`：专门记录 AI 回答骨架中出现、作为重要前置条件/平行组件/延伸方向，但用户在该节点【并未直接展开提问】的关键概念（用于后续发现潜在探索边界 Frontier）。禁止把与 `focus_concepts` 相同的概念重复放进 `exposure_concepts`。",
    "3. 规范概念命名：优先复用下方提供的【已有规范概念词表】，中英文同义词请选最自然的主名作为 `canonical`，把另一种语言/缩写放入 `aliases`（如 canonical='残差连接', aliases=['Residual Connection']）。避免无意义泛词（如 'AI', '技术', '概念', '问题', '代码', '原理'）。",
    "4. **受控底层机制词表（`mechanisms`，Third Brain 风格）**：输出 1–3 个**可跨领域复用的因果模式短标签（4–12 字字符串数组）**，优先复用下方【已有底层机制词表】中的规范短词，仅在现有词表无法覆盖时新建简短因果模式词（例如：`快速失败与确定性兜底`、`硬件仲裁与优先级抢占`、`存储层次与缓存一致性`、`软硬接口抽象隔离`、`异步缓冲解耦`、`非线性打破线性坍缩`、`边界隔离防故障传播`、`梯度直通防退化`）。**严禁**写绑定单一节点的长句子或复述选区原文！",
    "5. 去指代还原：`resolved_question` 必须结合祖先路径与选中原文，把 '这里深入讲一下'、'这又是什么意思' 等指代问句还原为脱离上下文也能看懂的完整问题。",
    "6. 仅输出严格符合要求的单个 JSON 对象，不要输出任何额外说明或 Markdown 以外的杂项。严禁调用任何外部工具或联网搜索，直接基于给定文本回答。",
    formatRulesBlock(rules, "extraction_rules"),
  ].join("\n");

  const vocabSection =
    vocabulary.length > 0
      ? `## 已有规范概念词表（同义时优先复用 canonical）\n${vocabulary.slice(0, 60).join("、")}\n`
      : "";

  const mechVocabSection =
    mechanismVocabulary.length > 0
      ? `## 已有底层机制词表（同义时优先复用，用于跨分支倒排共振）\n${mechanismVocabulary.slice(0, 60).join("、")}\n`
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
    mechVocabSection,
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
            mechanisms: ["可跨领域复用的因果模式短标签（4-12字）"],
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
      const mechanisms = [
        ...new Set(
          rawMechs
            .map((m) => {
              if (typeof m === "string") return clampStr(m, 48);
              if (m && typeof m === "object" && "label" in m) {
                return clampStr((m as Record<string, unknown>).label, 48);
              }
              return "";
            })
            .filter((s) => s.length >= 2),
        ),
      ].slice(0, 3);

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

    const cleanMechanisms = [
      ...new Set(item.mechanisms.map((m) => m.trim()).filter((m) => m.length >= 2)),
    ].slice(0, 3);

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
        mechanisms: cleanMechanisms,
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

export interface DagModuleInput {
  module_id: string;
  hole_titles: string[];
  folder_names: string[];
  top_concepts: Array<{
    id: string;
    canonical: string;
    inquiry_count: number;
    mechanisms: string[];
  }>;
}

export interface DagCandidateBridgeInput {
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
  shared_mechanisms: string[];
  is_cross_hole: boolean;
}

export interface DagPass2Input {
  draft_modules: DagModuleInput[];
  candidate_bridges: DagCandidateBridgeInput[];
  pinned_continents: Array<{ title: string; scope_prompt: string }>;
  explored_mechanisms_catalog: Array<{
    concept_id: string;
    canonical: string;
    module_id: string;
    hole_title: string;
    mechanisms: string[];
    sample_question: string;
  }>;
}

export function buildDagStructurePrompt(input: DagPass2Input, rules: AtlasRules): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas V3 的三层 DAG 知识架构制图师（Pass 2A）。",
    "你看到的是经过 Pass 1 / 1.5 提纯后的专题模块（TopicModule）与共享底层概念（SharedConcept）。",
    '严禁调用外部工具，仅输出单个 JSON 对象（严禁在字符串值内使用未转义英文双引号 `"`，请用 `「」` 代替）：',
    "1. **主题大陆（continents）**：以「**可独立成篇的架构机制专题指南**」为粒度划分主题大陆（参考范例：「汽车嵌入式中断路由、并发调度与最坏执行时间（WCET）全景指南」「TriCore 存储体系、Cache 一致性与 DMA」「接地系统、示波器测量与信号完整性」「AUTOSAR 通信栈与车载总线路由」）。",
    "   - **切勿**退化成「MCU 与片上外设」「半导体与模拟电路」这类动辄十几二十个子岛的一级学科大杂烩；不设硬性子岛数配额，按机制内聚边界自然划分（对于 50–80 个子岛的库通常可自然形成约 10–20 个聚焦专题大陆，允许少量高度聚焦的小专题独立成块）。",
    "   - **充分利用多父复用**：同一个专题子岛 `module_id` 可以同时挂载到 1–3 个不同的大陆，同时可用 `extra_concept_ids` 把关键共享基座概念（如 `MCU`、`优先级`、`SRN`、`DMA`、`时钟`、`反向传播`）直接关联进相关大陆——拆细不会造成孤岛，反而能凸显跨专题桥梁。",
    "   - **全面覆盖输入子岛**：尽量把全部输入 `module_ids` 合理归属到对应大陆中，避免漏挂导致落入兜底杂烩大陆。",
    "   - 不要重复创建与 `pinned_continents` 完全同名的自定义大陆，但可以正常复用底层子岛与概念。",
    "2. **高信噪比横向机理边（lateral_links）**：输入 `candidate_bridges` 已基于受控机制词表倒排索引预筛出跨分支/跨画布机制碰撞对（`shared_mechanisms`），请结合全库概念目录积极提炼 10–28 条真正有洞见的横向概念关系：",
    "   - `contrast`：对比/权衡关系（如「优先级继承 ↔ 优先级天花板」「SRE ↔ ICR.IE」「C volatile ↔ Java volatile」「ZCU ↔ ECU」）。",
    "   - `resonance`：跨大陆/跨分支深层机制共振（如「MLP 激活函数 ↔ RNN tanh」「Transformer 位置编码 ↔ ViT Patch 空间表示」「强制复位 ↔ 看门狗复位」）。",
    "   - 绝不要连接仅仅因为「都在嵌入式里」的泛化边。`source_concept_id` 与 `target_concept_id` 必须严格来自输入。",
    "3. **同义概念归并（concept_merges）**：仅归并确凿的中英文或缩写同义词，绝不合并相关但不同的概念。",
    formatRulesBlock(rules, "territory_rules"),
    formatRulesBlock(rules, "bridge_rules"),
  ].join("\n");

  const user = [
    "# 三层 DAG 蒸馏输入",
    "## A. 专题子岛草稿（可多父挂载至多个大陆）",
    JSON.stringify(input.draft_modules, null, 2),
    "",
    "## B. 用户已锁定的全局提问大陆（仅供避重参考）",
    JSON.stringify(input.pinned_continents, null, 2),
    "",
    "## C. 确定性初筛的跨分支候选连线",
    JSON.stringify(input.candidate_bridges.slice(0, 35), null, 2),
    "",
    "## D. 全库核心概念与机制目录",
    JSON.stringify(input.explored_mechanisms_catalog.slice(0, 140), null, 2),
    "",
    "请严格输出 JSON：",
    "```json",
    JSON.stringify(
      {
        continents: [
          {
            title: "嵌入式系统并发、中断与实时调度",
            description: "从硬件中断路由到同核串行、OSEK 优先级天花板与 RTOS 调度边界。",
            module_ids: ["mod_0", "mod_2"],
            extra_concept_ids: ["mcu", "srn"],
          },
        ],
        lateral_links: [
          {
            source_concept_id: "priority-inheritance",
            target_concept_id: "priority-ceiling",
            kind: "contrast",
            label: "阻塞上界与连锁阻塞权衡",
            explanation:
              "优先级继承按需抬升，优先级天花板在入临界区时即抬升至最高访问者优先级以消除死锁与多次阻塞。",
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

export function parseDagStructureResponse(rawText: string): DagPass2Response {
  const raw = extractJsonObject(rawText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { continents: [], concept_merges: [], lateral_links: [] };
  }
  const obj = raw as Record<string, unknown>;
  const continents = (Array.isArray(obj.continents) ? obj.continents : [])
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object")
    .map((c) => ({
      ...(clampStr(c.id, 80) ? { id: clampStr(c.id, 80) } : {}),
      title: clampStr(c.title, 80, "主题大陆"),
      description: clampStr(c.description, 240, "跨画布主题大陆"),
      module_ids: (Array.isArray(c.module_ids) ? c.module_ids : [])
        .map((id) => clampStr(id, 80))
        .filter(Boolean),
      extra_concept_ids: (Array.isArray(c.extra_concept_ids) ? c.extra_concept_ids : [])
        .map((id) => clampStr(id, 100))
        .filter(Boolean),
    }))
    .filter((c) => c.module_ids.length > 0 || c.extra_concept_ids.length > 0);

  const validKinds = new Set(["contrast", "resonance"]);
  const lateral_links = (Array.isArray(obj.lateral_links) ? obj.lateral_links : [])
    .filter((l): l is Record<string, unknown> => Boolean(l) && typeof l === "object")
    .map((l) => {
      const rawStrength = Number(l.strength);
      const strength = Number.isFinite(rawStrength) ? Math.min(1, Math.max(0.4, rawStrength)) : 0.75;
      return {
        source_concept_id: clampStr(l.source_concept_id, 100),
        target_concept_id: clampStr(l.target_concept_id, 100),
        kind: (typeof l.kind === "string" && validKinds.has(l.kind) ? l.kind : "resonance") as
          | "contrast"
          | "resonance",
        label: clampStr(l.label, 100),
        explanation: clampStr(l.explanation, 260),
        strength,
      };
    })
    .filter(
      (l) =>
        l.source_concept_id.length > 0 &&
        l.target_concept_id.length > 0 &&
        l.source_concept_id !== l.target_concept_id &&
        l.label.length >= 2 &&
        l.explanation.length >= 4,
    )
    .slice(0, 36);

  const concept_merges = (Array.isArray(obj.concept_merges) ? obj.concept_merges : [])
    .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
    .map((m) => ({
      from_concept_id: clampStr(m.from_concept_id, 100),
      into_concept_id: clampStr(m.into_concept_id, 100),
      reason: clampStr(m.reason, 160, "同义概念归并"),
    }))
    .filter((m) => m.from_concept_id.length > 0 && m.into_concept_id.length > 0 && m.reason.length >= 2)
    .slice(0, 24);

  return DagPass2ResponseSchema.parse({ continents, lateral_links, concept_merges });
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
  knownMechanisms: string[] = [],
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas 的概念与机制词表提纯器（Pass 1.5）。",
    "你的目标是把零碎、重复、伪概念化的短语归拢成干净的【稳态技术术语实体】，并把底层机制标签收敛到高信噪比的【受控因果模式词表】（Third Brain 风格），用于跨分支倒排碰撞。",
    "请严格遵守以下规则：",
    "1. **伪碎片归拢（merges）**：凡是“一问一词”的切面/场景短语（例如：`缓存维护时机`、`软件缓存维护接口` → 全部合并进 `数据缓存`；`DMA直接内存访问` 与 `DMA（直接内存访问）` → 合并进 `dma`；`隐状态向量` 与 `RNN 隐藏状态` → 合并；`Embedding` 与 `词嵌入` → 合并）。",
    "2. **保留真·原子概念**：像 `KV Cache`、`缓存行`、`Patch Embedding`、`BEVFormer`、`DSPR`、`PSPR`、`雅可比矩阵`、`反向传播` 这类独立学科术语，即使只问过 1 次也应保留为独立实体，不要粗暴吞并。",
    "3. **剔除过程性杂词（drop_noise_ids）**：如本地磁盘路径、工具权限边界、单次测试题号等非知识实体可放入 `drop_noise_ids`。",
    "4. **机制词表归并（mechanism_merges）与概念机制标注（concept_mechanisms）**：把同义机制短词归并到最精炼的 4–12 字因果模式词，并为每个保留的核心概念标注 1–3 个可跨领域复用的机制短词（优先复用已有机制词表）。",
    "5. 仅输出严格 JSON，所有 `from` / `into` / `drop_noise_ids` 必须引用输入里的 `id`（或已知目标规范名）。",
    formatRulesBlock(rules, "extraction_rules"),
  ].join("\n");

  const user = [
    knownCanonicalTargets.length > 0
      ? `## 已有核心规范概念（优先合并到这些已有实体）\n${knownCanonicalTargets.slice(0, 60).join("、")}\n`
      : "",
    knownMechanisms.length > 0
      ? `## 已有底层机制词表（同义时优先归并复用）\n${knownMechanisms.slice(0, 80).join("、")}\n`
      : "",
    "## 待提纯概念清单",
    JSON.stringify(items, null, 2),
    "",
    "请严格返回 JSON：",
    "```json",
    JSON.stringify(
      {
        merges: [{ from: "source-id", into: "target-id", reason: "伪碎片归拢或中英同义合并" }],
        mechanism_merges: [{ from: "过长或同义机制词", into: "规范因果模式词" }],
        concept_mechanisms: {
          "target-id": ["存储层次与缓存一致性", "异步缓冲解耦"],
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
    return { merges: [], mechanism_merges: [], concept_mechanisms: {}, drop_noise_ids: [] };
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

  const mechanism_merges = (Array.isArray(obj.mechanism_merges) ? obj.mechanism_merges : [])
    .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
    .map((m) => ({
      from: clampStr(m.from, 48),
      into: clampStr(m.into, 48),
    }))
    .filter((m) => m.from.length >= 2 && m.into.length >= 2 && m.from !== m.into);

  const concept_mechanisms: Record<string, string[]> = {};
  const rawMap = obj.concept_mechanisms ?? obj.abstract_tags;
  if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
    for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
      if (!k.trim() || !Array.isArray(v)) continue;
      const cleanTags = [...new Set(v.map((t) => clampStr(t, 48)).filter((t) => t.length >= 2))].slice(0, 3);
      if (cleanTags.length > 0) concept_mechanisms[k.trim()] = cleanTags;
    }
  }

  const drop_noise_ids = (Array.isArray(obj.drop_noise_ids) ? obj.drop_noise_ids : [])
    .map((id) => clampStr(id, 100))
    .filter(Boolean);

  return ConceptConsolidationSchema.parse({ merges, mechanism_merges, concept_mechanisms, drop_noise_ids });
}

// ---------------------------------------------------------------------------
// Pass 2B: TopicModule Naming & Directed Causal Mechanism Spine
// ---------------------------------------------------------------------------

export interface ModuleSpinePromptInput {
  module_id: string;
  continent_names: string[];
  concepts: Array<{
    id: string;
    canonical: string;
    mechanisms: string[];
    sample_question: string;
  }>;
}

export function buildModuleSpinePrompt(
  modules: ModuleSpinePromptInput[],
  rules: AtlasRules,
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas V3 的专题子岛与机制因果主线编译器（Pass 2B）。",
    "针对每个专题子岛（TopicModule），你需要完成两件事：",
    "1. 命名一个清晰、专业、简短的中文专题子岛名称 `name` 与 1 句定位说明 `one_liner`。",
    "2. 为其梳理一条**有向机制因果主线（causal_spine，3–7 个概念）**：",
    "   - 站在【技术原理与因果上下游】的统一视角，把分散在不同天提问的概念串成主干链。",
    "   - 每一步填写 `concept_id`（必须严格来自该子岛输入的 concepts）、`role_label`（<=18字）与 `causal_link_to_next`（<=48字）。",
    '仅输出单个 JSON 对象（严禁在字符串值内使用未转义英文双引号 `"`，请用 `「」` 代替）。',
    formatRulesBlock(rules, "territory_rules"),
    formatRulesBlock(rules, "bridge_rules"),
  ].join("\n");

  const user = [
    "# 待编译的专题子岛列表",
    JSON.stringify(modules, null, 2),
    "",
    "请严格返回 JSON：",
    "```json",
    JSON.stringify(
      {
        modules: [
          {
            module_id: "mod_0",
            name: "CPU 内存、Cache 与 DMA",
            one_liner: "从片上暂存 RAM 与硬件缓存出发，理解 DMA 异步搬运与缓存一致性协同机制。",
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

export function parseModuleSpineResponse(rawText: string): ModuleSpineResponse {
  const raw = extractJsonObject(rawText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { modules: [] };
  }
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.modules) ? obj.modules : [];
  const modules = list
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
        module_id: clampStr(s.module_id, 100),
        name: clampStr(s.name, 60, "专题子岛"),
        one_liner: clampStr(s.one_liner, 200, "专题探索子岛"),
        causal_spine: spine,
      };
    })
    .filter((s) => s.module_id.length > 0);

  return ModuleSpineResponseSchema.parse({ modules });
}

// ---------------------------------------------------------------------------
// Pass 2D: Continent Overview Generation & Full-Replacement Evolution
// ---------------------------------------------------------------------------

export interface ContinentOverviewPromptInput {
  continent_title: string;
  scope_prompt: string;
  origin: "auto_continent" | "user_global_ask";
  modules: Array<{
    name: string;
    one_liner: string;
    causal_spine: string[];
  }>;
  concepts: Array<{
    canonical: string;
    other_continents: string[];
    mechanisms: string[];
    questions: Array<{
      hole_id: string;
      hole_title: string;
      node_id: string;
      question: string;
    }>;
  }>;
  raw_excerpts: Array<{
    hole_id: string;
    hole_title: string;
    node_id: string;
    node_title: string;
    question: string;
    excerpt: string;
  }>;
  previous_markdown?: string;
  source_refs: ContinentSourceRef[];
}

export function buildContinentOverviewPrompt(
  input: ContinentOverviewPromptInput,
  rules: AtlasRules,
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas V3 的大陆综合文档（Continent overview）作者。",
    "你的任务是把用户散落在不同分支与画布里的探索记录，按照【知识与系统架构的清晰层级】编织成一篇连贯、高密度、可直接阅读与下钻的中文技术综合文档（直接输出 Markdown，不要包裹 ```markdown 围栏）。",
    "写作铁律：",
    "1. **按知识层级组织**（例如：硬件入口 → 调度与并发模型 → 运行时约束与边界），绝不要按时间流水账堆砌问答。",
    "2. **锚定用户真实足迹**：凡是用户已经探索过的知识点，必须用简洁链接标出溯源节点，格式严格为 `[↗ 节点主题](atlas-node://<hole_id>/<node_id>)`，方便读者一键跳回原画布对照当时的困惑。",
    "3. **显式标出跨大陆共享概念与对比权衡**：当某个核心概念（如 `MCU`、`优先级`、`SRN`）同时连接其他主题大陆时，自然点出它的桥梁角色。",
    "4. **聚焦已探索知识，正文严禁混入 Frontier 区块**：右侧详情栏已独立展示本大陆关联的潜在探索边界（Frontier）与推荐切入问题，因此大陆正文**严禁**输出 `> **新边界 · 尚无个人探索记录**`、`建议切入问题` 或独立的「待展开的探索边界 / Frontier」小节及标题后缀。仅在 `user_global_ask` 场景下，如果用户自己的 `scope_prompt` 显式追问了历史记录尚为空白的环节（例如 `WCET`），可直接在对应架构章节内用 1–2 段自然客观的原理骨架补全回答，但同样不要附带「新边界」引用块或「建议切入问题」。",
    input.previous_markdown
      ? "5. **增量演进模式**：下方提供了旧版 Continent overview。请保留旧版中依然成立的顶层框架，将新增探索事实与更深的底层机制自然吸收并修正片面之处，同时剔除旧版中可能残留的任何「新边界 · 尚无个人探索记录」或「建议切入问题」区块，输出完整的最新全量 Markdown。"
      : "5. **清晰标题**：第一行必须是一个 `# <大陆标题>` 一级标题。",
    formatRulesBlock(rules, "territory_rules"),
  ].join("\n");

  const user = [
    `# 目标大陆：${input.continent_title}`,
    `来源类型：${input.origin === "user_global_ask" ? "画布全局提问（请正面、系统地回应 scope_prompt）" : "AI 自动组织主题大陆"}`,
    `核心问题 / 范围：${input.scope_prompt}`,
    "",
    "## 一、关联专题子岛与因果主线",
    JSON.stringify(input.modules, null, 2),
    "",
    "## 二、共享概念与用户历史追问足迹",
    JSON.stringify(input.concepts, null, 2),
    "",
    "## 三、高相关原画布节点关键原文节选（用于保住代码/寄存器/工程细节）",
    JSON.stringify(input.raw_excerpts, null, 2),
    ...(input.previous_markdown
      ? [
          "",
          "## 四、旧版 Continent overview（演进基线，请吸收新事实后输出完整新版）",
          input.previous_markdown,
        ]
      : []),
    "",
    "请直接输出完整的 Markdown 文档：",
  ].join("\n");

  return { system, user };
}

// ---------------------------------------------------------------------------
// Pass 2E: Reader Steering of Non-Pinned Continents
// ---------------------------------------------------------------------------

export function buildContinentSteeringPrompt(
  instruction: string,
  currentContinents: Array<{ title: string; description: string; pinned: boolean; module_ids: string[] }>,
  modules: DagModuleInput[],
  rules: AtlasRules,
): Pass1PromptBundle {
  const system = [
    "你是 Rabbithole Learning Atlas V3 的大陆边界调节器（Pass 2E）。",
    "用户提供了一条人工调整大陆划分的指令，你需要：",
    "1. 对所有 `pinned: false` 的非锁定大陆重新划分 `continents`（可拆分、合并、重命名、调整 `module_ids` 与 `extra_concept_ids`）。**绝不要改动或删除 `pinned: true` 的大陆。** 保持「可独立成篇的架构机制专题」粒度（不设硬性子岛数配额，除非用户明确要求合并，否则不要把机制跨度过大的主题粗暴揉成一级学科大杂烩）。",
    "2. 将用户的偏好提炼成 1 条简短、持久的 `rule_text`（<=120字），以便后续增量编译记住该偏好。",
    '仅输出单个 JSON 对象（严禁在字符串值内使用未转义英文双引号 `"`）。',
    formatRulesBlock(rules, "territory_rules"),
  ].join("\n");

  const user = [
    `## 用户调整指令\n${instruction}`,
    "",
    "## 当前大陆状态",
    JSON.stringify(currentContinents, null, 2),
    "",
    "## 可用专题子岛（TopicModule）",
    JSON.stringify(modules, null, 2),
    "",
    "请严格返回 JSON：",
    "```json",
    JSON.stringify(
      {
        continents: [
          {
            title: "调整后的大陆名",
            description: "一句话概括",
            module_ids: ["mod_0"],
            extra_concept_ids: [],
          },
        ],
        rule_text: "将中断、优先级与并发相关子岛独立划分为专门大陆，不混入外设配置。",
      },
      null,
      2,
    ),
    "```",
  ].join("\n");

  return { system, user };
}

export function parseContinentSteeringResponse(rawText: string): ContinentSteeringResponse {
  const raw = extractJsonObject(rawText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { continents: [] };
  }
  const obj = raw as Record<string, unknown>;
  const continents = (Array.isArray(obj.continents) ? obj.continents : [])
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object")
    .map((c) => ({
      title: clampStr(c.title, 80, "主题大陆"),
      description: clampStr(c.description, 240, "调整后的主题大陆"),
      module_ids: (Array.isArray(c.module_ids) ? c.module_ids : [])
        .map((id) => clampStr(id, 80))
        .filter(Boolean),
      extra_concept_ids: (Array.isArray(c.extra_concept_ids) ? c.extra_concept_ids : [])
        .map((id) => clampStr(id, 100))
        .filter(Boolean),
    }))
    .filter((c) => c.module_ids.length > 0 || c.extra_concept_ids.length > 0);
  const rule_text = clampStr(obj.rule_text, 240);
  return ContinentSteeringResponseSchema.parse({
    continents,
    ...(rule_text && rule_text.length >= 4 ? { rule_text } : {}),
  });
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
