import { askOfNode, isNoteNode } from "../../../core/hole/ask.js";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stop = new Set(
  (
    "what when where which who whose how does did this that these those the are can could should would have with without from into explain please why and for about " +
    "什么 怎么 如何 为什么 这个 那个 这里 那里 这些 那些 可以 一个 以及 还是 他们 具体 解释 讲解 介绍 之间 关系 因为 所以 进行 通过 就是 是否 有什么 帮我 一下 理解 使用 不同 区别"
  ).split(/\s+/),
);

function facetsOf(text) {
  const topics = [...text.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]+)/gu)].map((match) => match[1]);
  // Treat named domains in ordinary prose the same as explicit topical tags.
  for (const match of text.matchAll(
    /分布式系统|机器学习|深度学习|神经网络|强化学习|计算机视觉|操作系统|数据库|编译器|自然语言处理|人工智能|多智能体|\b(?:agents?|distributed systems|machine learning|neural networks?|operating systems?|databases?)\b/giu,
  ))
    topics.push(match[0]);
  const mechanisms = [
    ...text.matchAll(
      /(?:[\p{Script=Han}]{2,6}(?:驱动|持久化|传播|同步|调度|回收)|\b[\w-]+[- ](?:driven|propagation|scheduling|persistence)\b)/giu,
    ),
  ].map((match) => match[0]);
  const concepts = [];
  for (const { segment, isWordLike } of segmenter.segment(text.slice(0, 600))) {
    if (!isWordLike || segment.length < 2 || stop.has(segment.toLowerCase()) || /^\d+$/.test(segment)) continue;
    if (!topics.includes(segment) && !mechanisms.includes(segment)) concepts.push(segment);
  }
  return {
    topics: [...new Set(topics)],
    concepts: [...new Set(concepts)].slice(0, 8),
    mechanisms: [...new Set(mechanisms)],
  };
}

// Use an explicit definition target or a named subject when the wording
// supplies one. Keep the original text as the label for ambiguous questions.
function focusOf(text, field, facets) {
  // Directly selected short terms and document titles already name the source.
  if (field === "title" || (field === "selected_text" && /^[\p{L}\p{N}+_.-]{2,24}$/u.test(text))) return text;
  if (field === "question") {
    const explicit = [
      /^(?:请问|请|你能|能否)?(?:什么是|何为|what (?:is|are)\s+)([^，。！？?！,;；\n]{1,48})[？?。.!！]*$/iu,
      /(?:讲解|解释|介绍)(?:一下|下)?\s*([^，。！？?；,;\n]{2,28})(?=[，。！？?；,;\n]|$)/u,
      /(?:为什么(?:需要|要有|要用)|以)\s*([A-Za-z][\w.+-]*)(?:为例|[？！?，,。]|$)/u,
      /([A-Za-z][\w.+-]*|[\p{Script=Han}]{2,10})(?:是什么|是指什么|是什么意思)[？?。]?$/u,
      /^(?:how (?:does|do|can)\s+)([A-Z][\w.-]*)\b/i,
    ];
    for (const pattern of explicit) {
      const candidate = pattern.exec(text)?.[1].trim();
      if (candidate && !/^(?:this|that|the|you|we|i|这个|一下|这里|这些)$/iu.test(candidate)) return candidate;
    }
  }
  // Prefer a named term only if the evidence supplies a single candidate.
  // A paragraph listing multiple names is insufficient to pick one.
  const named = text.match(/(?<![A-Za-z0-9_])(?:[A-Z][A-Za-z0-9_+-]*|[a-z]+[A-Z][A-Za-z0-9_]*)(?![A-Za-z0-9_])/g) || [];
  const terms = [...new Set(named.filter((t) => t.length > 1 && !stop.has(t.toLowerCase())))];
  if (terms.length === 1) return terms[0];
  if (terms.length === 0 && facets.topics.length + facets.mechanisms.length === 1)
    return [...facets.topics, ...facets.mechanisms][0];
  return null;
}

function questionKind(question) {
  if (/^(我发现|我观察到|I noticed\b)/i.test(question)) return "observation";
  if (/^(我认为|我的想法|I think\b)/i.test(question)) return "idea";
  if (/(如何|怎么做|怎样|\bhow (to|do|does|can)\b)/i.test(question)) return "method";
  if (/^(什么是|何为|what (is|are)\b)/i.test(question)) return "concept";
  return "question";
}

/** Build only from recorded Asks and their source context. Group membership
 * represents every shared-facet pair without materializing a clique. */
export async function buildAtlas(holes) {
  const nodes = new Map();
  const questions = [];
  const groups = new Map();
  for await (const hole of holes) {
    const byId = new Map(hole.nodes.map((n) => [n.id, n]));
    function add(node, field, label, kind) {
      const id = JSON.stringify([hole.hole_id, node.id, field]);
      if (nodes.has(id)) return id;
      const preset = field === "instruction" || field === "lens";
      const subject = preset ? node.origin?.selected_text?.trim() || "" : label;
      const facets = facetsOf(subject);
      nodes.set(id, {
        id,
        holeId: hole.hole_id,
        nodeId: node.id,
        field,
        kind,
        label,
        focus: focusOf(subject, preset ? "selected_text" : field, facets),
        facets,
        canvas: hole.title,
      });
      for (const [field, values] of Object.entries(facets)) {
        for (const value of values) {
          const key = JSON.stringify([field, value]);
          if (!groups.has(key)) groups.set(key, { field, value, members: [] });
          groups.get(key).members.push(id);
        }
      }
      return id;
    }
    function inquiry(node) {
      if (!node || isNoteNode(node)) return null;
      const ask = askOfNode(node);
      if (!ask) return null;
      const question = ask.question.trim();
      if (question) return add(node, "question", question, questionKind(question));
      // Preset Asks can have an empty typed question. The saved instruction
      // or lens is the evidence of the action the reader actually took.
      for (const field of ["instruction", "lens"]) {
        const label = ask[field]?.trim();
        if (label) return add(node, field, label, "question");
      }
      return null;
    }
    for (const node of hole.nodes) {
      if (isNoteNode(node)) continue;
      const target = inquiry(node);
      const selected = node.origin?.selected_text?.trim();
      if (!target && !selected) continue;
      const parent = byId.get(node.parent_id);
      let source = inquiry(parent);
      if (selected) {
        const kind = /^(?:>|[“「"])/u.test(selected) ? "quote" : "excerpt";
        const excerpt = add(node, "selected_text", selected, kind);
        if (target) questions.push({ from: excerpt, to: target });
      } else if (!source && parent?.title?.trim()) {
        source = add(parent, "title", parent.title.trim(), "concept");
      }
      if (source && target && source !== target) questions.push({ from: source, to: target });
    }
  }
  return { nodes: [...nodes.values()], questions, groups: [...groups.values()].filter((g) => g.members.length > 1) };
}
