import { describe, expect, it } from "vitest";
import { condenseAiAnswer } from "../../src/atlas/core/condense.js";
import type { RawHoleDocument } from "../../src/atlas/core/schema.js";
import { MAX_THREAD_NODES, segmentHoleIntoThreads } from "../../src/atlas/core/threads.js";

describe("condenseAiAnswer (anti-dilution structural condenser)", () => {
  it("compresses verbose AI prose while keeping headings, formulas, corrections, and branched anchors", () => {
    const longParagraph = "这是一段很长的背景铺垫说明，主要介绍神经网络历史沿革以及工程背景。".repeat(35);
    const markdown = [
      "这里的核心结论是：多层线性网络如果没有非线性变换，本质上等价于单层矩阵乘法。",
      "",
      "## 1. 为什么线性叠加会坍缩",
      longParagraph,
      "公式推导：$Y = W_2(W_1 X) = (W_2 W_1) X$",
      "",
      "## 2. 常见误区纠正与门控结构",
      "常见误区：很多人以为激活函数只是为了把输出限制在 0 到 1 之间，实际上不是这样，而是为了引入逐元素非线性。",
      longParagraph,
      "此外，现代模型常使用 **SwiGLU** 和 **LayerNorm** 来稳定深层训练，其中 **位置编码** 负责注入序列顺序。",
    ].join("\n");

    const condensed = condenseAiAnswer(markdown, {
      childSelectedTexts: ["门控结构"],
      maxChars: 750,
    });

    expect(condensed.originalChars).toBeGreaterThan(2000);
    expect(condensed.condensedChars).toBeLessThanOrEqual(750);
    expect(condensed.headings).toContain("1. 为什么线性叠加会坍缩");
    expect(condensed.emphasizedTerms).toContain("SwiGLU");
    expect(condensed.emphasizedTerms).toContain("LayerNorm");
    expect(condensed.skeleton).toContain("核心回应");
    expect(condensed.skeleton).toContain("结构小节");
    expect(condensed.skeleton).toContain("SwiGLU");
  });

  it("handles empty markdown cleanly", () => {
    const out = condenseAiAnswer("   ");
    expect(out.skeleton).toBe("");
    expect(out.originalChars).toBe(0);
  });
});

describe("segmentHoleIntoThreads", () => {
  it("splits large trees into <= MAX_THREAD_NODES threads and detects todo/correction acts", () => {
    const nodes: RawHoleDocument["nodes"] = [
      {
        id: "root",
        parent_id: null,
        title: "LLM 入门",
        markdown: "总览回答，提到 **LayerNorm**。",
        status: "answered",
        read: true,
        created_at: "2026-10-23T10:00:00Z",
        origin: { web_root_question: "我想从视频入门 LLM" },
      },
    ];

    for (let i = 1; i <= 14; i += 1) {
      nodes.push({
        id: `n${i}`,
        parent_id: i === 1 ? "root" : `n${i - 1}`,
        title: `问题 ${i}`,
        markdown: `回答内容 ${i}`,
        status: "answered",
        read: false,
        created_at: `2026-10-23T10:${String(i).padStart(2, "0")}:00Z`,
        origin: {
          question: i === 5 ? "这里我的理解对吗？是不是错了" : `这里深入讲一下 ${i}`,
          selected_text: `选区 ${i}`,
        },
      });
    }

    nodes.push({
      id: "todo1",
      parent_id: "n3",
      title: "Note",
      markdown: "todo",
      status: "answered",
      read: true,
      created_at: "2026-10-23T11:00:00Z",
      origin: { kind: "note", author: "human", selected_text: "残差连接" },
    });

    const hole: RawHoleDocument = {
      hole_id: "h-test",
      title: "LLM 入门",
      folderId: "f1",
      root_id: "root",
      created_at: "2026-10-23T10:00:00Z",
      updated_at: "2026-10-23T11:00:00Z",
      nodes,
    };

    const threads = segmentHoleIntoThreads(hole, "ML");
    expect(threads.length).toBeGreaterThanOrEqual(2);
    for (const t of threads) {
      expect(t.nodes.length).toBeLessThanOrEqual(MAX_THREAD_NODES);
      expect(t.folder_name).toBe("ML");
    }

    const allPrepared = threads.flatMap((t) => t.nodes);
    const todoNode = allPrepared.find((n) => n.node_id === "todo1");
    const corrNode = allPrepared.find((n) => n.node_id === "n5");
    expect(todoNode?.is_todo).toBe(true);
    expect(todoNode?.heuristic_act).toBe("explicit_todo");
    expect(corrNode?.heuristic_act).toBe("correction");
  });

  it("packs a 12-node linear chain into 2 cohesive threads instead of 1-node shards", () => {
    const nodes: RawHoleDocument["nodes"] = [];
    for (let i = 1; i <= 12; i += 1) {
      nodes.push({
        id: `c${i}`,
        parent_id: i === 1 ? null : `c${i - 1}`,
        title: `Step ${i}`,
        markdown: `Answer ${i}`,
        status: "answered",
        read: false,
        created_at: `2026-10-23T10:${String(i).padStart(2, "0")}:00Z`,
        origin: { question: `Question ${i}` },
      });
    }
    const threads = segmentHoleIntoThreads({
      hole_id: "linear-chain",
      title: "Linear",
      root_id: "c1",
      created_at: null,
      updated_at: null,
      nodes,
    });
    expect(threads.length).toBe(2);
    expect(threads[0]?.nodes.length).toBe(8);
    expect(threads[1]?.nodes.length).toBe(4);
  });

  it("keeps stable th_<lead> thread IDs when inserting a new sibling root branch", () => {
    const baseNodes: RawHoleDocument["nodes"] = [
      {
        id: "root_b",
        parent_id: null,
        title: "Branch B",
        markdown: "B",
        status: "answered",
        read: false,
        created_at: "2026-10-23T12:00:00Z",
        origin: { question: "Q B" },
      },
    ];
    const before = segmentHoleIntoThreads({
      hole_id: "h-stable",
      title: "Stable",
      root_id: "root_b",
      created_at: null,
      updated_at: null,
      nodes: baseNodes,
    });

    const after = segmentHoleIntoThreads({
      hole_id: "h-stable",
      title: "Stable",
      root_id: "root_b",
      created_at: null,
      updated_at: null,
      nodes: [
        {
          id: "root_a_earlier",
          parent_id: null,
          title: "Branch A",
          markdown: "A",
          status: "answered",
          read: false,
          created_at: "2026-10-23T09:00:00Z",
          origin: { question: "Q A" },
        },
        ...baseNodes,
      ],
    });

    const bBefore = before.find((t) => t.root_node_id === "root_b");
    const bAfter = after.find((t) => t.root_node_id === "root_b");
    expect(bBefore?.thread_id).toBe("h-stable::th_root_b");
    expect(bAfter?.thread_id).toBe(bBefore?.thread_id);
  });
});
