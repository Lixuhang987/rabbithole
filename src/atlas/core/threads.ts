import { condenseAiAnswer } from "./condense.js";
import { fnv1aHex, type InquiryAct, type RawHoleDocument, type RawHoleNode } from "./schema.js";

export const MAX_THREAD_NODES = 8;

export interface PreparedNode {
  node_id: string;
  parent_id: string | null;
  hole_id: string;
  hole_title: string;
  folder_id: string | null;
  folder_name: string | null;
  thread_id: string;
  depth: number;
  is_note: boolean;
  is_todo: boolean;
  created_at: string | null;
  title: string;
  raw_question: string;
  selected_text: string;
  human_note: string;
  ancestor_titles: string[];
  /** Structurally condensed AI prose — strictly separated from user signals. */
  ai_skeleton: string;
  ai_headings: string[];
  ai_terms: string[];
  /** Full original markdown kept strictly for local quote verification, never dumped raw into global context. */
  raw_markdown: string;
  child_count: number;
  heuristic_act: InquiryAct;
  content_hash: string;
}

export interface PreparedThread {
  thread_id: string;
  hole_id: string;
  hole_title: string;
  folder_id: string | null;
  folder_name: string | null;
  root_node_id: string;
  ancestor_context: string[];
  nodes: PreparedNode[];
  thread_hash: string;
  max_depth: number;
  has_todo: boolean;
  has_correction: boolean;
}

const TODO_RE = /^(?:todo|待看|待学|待研究|稍后看|later|wip)\b/i;
const FORGOTTEN_RE = /(忘了|有点忘|记不清|不记得|回忆一下|重新理一下|复习)/;
const CORRECTION_RE = /(纠正|纠错|review|有没有错误|理解对吗|我的理解对吗|不是.*吗|怎么可能)/i;
const LOOKUP_RE = /(是什么|什么意思|什么缩写|干什么的|定义|区别是什么|长什么样)/;

export function isNoteNode(node: RawHoleNode): boolean {
  return node.origin?.kind === "note";
}

export function rawQuestionOf(node: RawHoleNode): string {
  if (isNoteNode(node)) return "";
  return String(node.origin?.question ?? node.origin?.web_root_question ?? "").trim();
}

export function isTodoNote(node: RawHoleNode): boolean {
  if (!isNoteNode(node)) return false;
  const text = node.markdown.trim();
  if (!text) return false;
  if (TODO_RE.test(text)) return true;
  // Short margin bookmark notes attached to a selection (e.g. "电压处理的机制", "具体的内部机制")
  if (node.parent_id !== null && text.length <= 40 && !text.includes("\n")) return true;
  return false;
}

export function detectHeuristicAct(node: RawHoleNode, rawQuestion: string, depth: number): InquiryAct {
  if (isTodoNote(node)) return "explicit_todo";
  if (isNoteNode(node)) return "root_exploration";
  if (depth === 0 && !rawQuestion) return "root_exploration";
  if (FORGOTTEN_RE.test(rawQuestion)) return "revisit_forgotten";
  if (CORRECTION_RE.test(rawQuestion)) return "correction";
  if (rawQuestion.includes("对吗") || rawQuestion.includes("是不是")) return "mental_model_check";
  if (LOOKUP_RE.test(rawQuestion) && rawQuestion.length <= 45) return "concept_lookup";
  return depth === 0 ? "root_exploration" : "mechanism_deepdive";
}

export function computeNodeContentHash(node: RawHoleNode, parentTitle: string): string {
  const payload = JSON.stringify([
    node.id,
    node.parent_id,
    parentTitle,
    node.title,
    rawQuestionOf(node),
    node.origin?.selected_text ?? "",
    node.origin?.kind ?? "",
    node.markdown,
  ]);
  return `n1_${fnv1aHex(payload)}`;
}

export function computeHoleContentHash(hole: RawHoleDocument): string {
  const parts = hole.nodes
    .map(
      (n) =>
        `${n.id}:${n.parent_id ?? ""}:${n.title}:${rawQuestionOf(n)}:${n.markdown.length}:${fnv1aHex(n.markdown)}`,
    )
    .sort();
  return `h1_${fnv1aHex(`${hole.hole_id}|${hole.title}|${hole.folderId ?? ""}|${parts.join("|")}`)}`;
}

/**
 * Segments a Rabbithole document (possibly multi-root forest) into cohesive
 * Exploration Threads of <= MAX_THREAD_NODES nodes while preserving each
 * thread's ancestor chain and child-selection anchors.
 */
export function segmentHoleIntoThreads(
  hole: RawHoleDocument,
  folderName: string | null = null,
): PreparedThread[] {
  const byId = new Map<string, RawHoleNode>();
  const childrenMap = new Map<string, RawHoleNode[]>();
  for (const node of hole.nodes) {
    byId.set(node.id, node);
    childrenMap.set(node.id, []);
  }

  const roots: RawHoleNode[] = [];
  for (const node of hole.nodes) {
    if (node.parent_id && byId.has(node.parent_id)) {
      childrenMap.get(node.parent_id)?.push(node);
    } else {
      roots.push(node);
    }
  }

  // Deterministic ordering by created_at then id
  const sortNodes = (list: RawHoleNode[]): RawHoleNode[] =>
    [...list].sort(
      (a, b) =>
        String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) || a.id.localeCompare(b.id),
    );

  const depthOf = (node: RawHoleNode): number => {
    let d = 0;
    let cur: RawHoleNode | undefined = node;
    const seen = new Set<string>();
    while (cur?.parent_id && byId.has(cur.parent_id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.parent_id);
      d += 1;
    }
    return d;
  };

  const ancestorsOf = (node: RawHoleNode): string[] => {
    const chain: string[] = [];
    let cur: RawHoleNode | undefined = node.parent_id ? byId.get(node.parent_id) : undefined;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id) && chain.length < 4) {
      seen.add(cur.id);
      const q = rawQuestionOf(cur);
      const label = (q || cur.title || "").replace(/\s+/g, " ").trim().slice(0, 72);
      if (label) chain.unshift(label);
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    return chain;
  };

  // Partition each root subtree into bounded coherent chunks (DFS pre-order,
  // splitting children into separate threads when a subtree exceeds MAX_THREAD_NODES).
  const rawGroups: RawHoleNode[][] = [];

  const collectSubtree = (root: RawHoleNode): RawHoleNode[] => {
    const out: RawHoleNode[] = [];
    const stack: RawHoleNode[] = [root];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || visited.has(cur.id)) continue;
      visited.add(cur.id);
      out.push(cur);
      const kids = sortNodes(childrenMap.get(cur.id) ?? []);
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        const kid = kids[i];
        if (kid) stack.push(kid);
      }
    }
    return out;
  };

  const partitionSubtree = (node: RawHoleNode): void => {
    const full = collectSubtree(node);
    if (full.length <= MAX_THREAD_NODES) {
      rawGroups.push(full);
      return;
    }

    // Walk down single-child spines so linear chains pack into cohesive chunks
    // of up to MAX_THREAD_NODES instead of emitting 1-node shards at every step.
    const currentPack: RawHoleNode[] = [node];
    let frontierNode = node;
    while (currentPack.length < MAX_THREAD_NODES) {
      const kids = sortNodes(childrenMap.get(frontierNode.id) ?? []);
      if (kids.length !== 1) break;
      const onlyChild = kids[0];
      if (!onlyChild) break;
      currentPack.push(onlyChild);
      frontierNode = onlyChild;
    }

    const remainingKids = sortNodes(childrenMap.get(frontierNode.id) ?? []);
    const deferred: RawHoleNode[] = [];
    for (const kid of remainingKids) {
      const kidSubtree = collectSubtree(kid);
      if (currentPack.length + kidSubtree.length <= MAX_THREAD_NODES) {
        currentPack.push(...kidSubtree);
      } else {
        deferred.push(kid);
      }
    }

    rawGroups.push(currentPack);
    for (const kid of deferred) {
      partitionSubtree(kid);
    }
  };

  for (const root of sortNodes(roots)) {
    partitionSubtree(root);
  }

  // Merge tiny standalone 1-node roots ONLY if they are pure notes without children
  // No — keeping each root's identity clean prevents cross-topic mixing.

  const usedThreadIds = new Set<string>();
  const threads: PreparedThread[] = rawGroups.map((group) => {
    const lead = group[0];
    if (!lead) throw new Error("Empty thread group");
    const baseThreadId = `${hole.hole_id}::th_${lead.id.slice(0, 8)}`;
    let threadId = baseThreadId;
    let suffix = 2;
    while (usedThreadIds.has(threadId)) {
      threadId = `${baseThreadId}_${suffix}`;
      suffix += 1;
    }
    usedThreadIds.add(threadId);
    const ancestorContext = ancestorsOf(lead);

    const preparedNodes: PreparedNode[] = group.map((node) => {
      const parent = node.parent_id ? byId.get(node.parent_id) : undefined;
      const parentTitle = parent ? (rawQuestionOf(parent) || parent.title).slice(0, 80) : hole.title;
      const kids = childrenMap.get(node.id) ?? [];
      const childSelectedTexts = kids
        .map((k) => String(k.origin?.selected_text ?? "").trim())
        .filter((s) => s.length > 0);

      const noteFlag = isNoteNode(node);
      const todoFlag = isTodoNote(node);
      const rawQuestion = rawQuestionOf(node);
      const selectedText = String(node.origin?.selected_text ?? "").trim();
      const depth = depthOf(node);
      const condensed = noteFlag
        ? { skeleton: "", headings: [], emphasizedTerms: [] }
        : condenseAiAnswer(node.markdown, {
            childSelectedTexts,
            maxChars: depth === 0 ? 1100 : 780,
          });

      return {
        node_id: node.id,
        parent_id: node.parent_id,
        hole_id: hole.hole_id,
        hole_title: hole.title || "Untitled",
        folder_id: hole.folderId ?? null,
        folder_name: folderName,
        thread_id: threadId,
        depth,
        is_note: noteFlag,
        is_todo: todoFlag,
        created_at: node.created_at ?? null,
        title: node.title,
        raw_question: rawQuestion,
        selected_text: selectedText,
        human_note: noteFlag ? node.markdown.trim().slice(0, 1200) : "",
        ancestor_titles: ancestorsOf(node),
        ai_skeleton: condensed.skeleton,
        ai_headings: condensed.headings,
        ai_terms: condensed.emphasizedTerms,
        raw_markdown: node.markdown,
        child_count: kids.length,
        heuristic_act: detectHeuristicAct(node, rawQuestion, depth),
        content_hash: computeNodeContentHash(node, parentTitle),
      };
    });

    const threadHash = `th1_${fnv1aHex(
      `${threadId}|${ancestorContext.join(">")}|${preparedNodes.map((n) => n.content_hash).join(",")}`,
    )}`;

    return {
      thread_id: threadId,
      hole_id: hole.hole_id,
      hole_title: hole.title || "Untitled",
      folder_id: hole.folderId ?? null,
      folder_name: folderName,
      root_node_id: lead.id,
      ancestor_context: ancestorContext,
      nodes: preparedNodes,
      thread_hash: threadHash,
      max_depth: Math.max(...preparedNodes.map((n) => n.depth)),
      has_todo: preparedNodes.some((n) => n.is_todo),
      has_correction: preparedNodes.some((n) => n.heuristic_act === "correction"),
    };
  });

  return threads;
}
