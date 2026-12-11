import { describe, expect, it } from "vitest";
import {
  parseOverviewMarkdownBlocks,
  sanitizeContinentOverviewMarkdown,
} from "../../src/atlas/core/overview-markdown.js";

const SAMPLE_LIN_MERMAID = [
  "flowchart LR",
  "",
  'SW["上层逻辑通道 (如 LIN1 / DioChannel)"]',
  "",
  'PERIPH["片上外设实例 (如 ASCLIN1 / ASCLIN7)"]',
  "",
  'MUX["片内多路选择器 (Port 输出 MUX / 外设输入 MUX)"]',
  "",
  'PIN["MCU 物理引脚 (Pad)"]',
  "",
  'SW -->|"LinPeripheral (选哪套寄存器基址)"| PERIPH',
  "",
  'PERIPH <-->|"LinRxPin / Port 复用配置 (选通信号路径)"| MUX',
  "",
  "MUX <--> PIN",
].join("\n");

describe("overview-markdown fenced code & mermaid parsing", () => {
  it("parses mermaid fenced blocks with blank lines intact", () => {
    const md = [
      "# LIN 与外设引脚映射",
      "",
      "下面展示逻辑通道到物理引脚的映射链路：",
      "",
      "```mermaid",
      "",
      SAMPLE_LIN_MERMAID,
      "",
      "```",
      "",
      "总结完成。",
    ].join("\n");

    const blocks = parseOverviewMarkdownBlocks(md);
    expect(blocks).toEqual([
      { type: "heading", level: 1, text: "LIN 与外设引脚映射" },
      { type: "paragraph", text: "下面展示逻辑通道到物理引脚的映射链路：" },
      { type: "mermaid", code: SAMPLE_LIN_MERMAID },
      { type: "paragraph", text: "总结完成。" },
    ]);
  });

  it("preserves # and > lines inside fenced code blocks during sanitization", () => {
    const md = [
      "# 寄存器配置",
      "",
      "```c",
      "#define LIN_PERIPHERAL_BASE 0xF0000600U",
      "// > 新边界 · 尚无个人探索记录 should not be stripped inside code",
      "```",
      "",
      "> **新边界 · 尚无个人探索记录**：这段应当被过滤",
    ].join("\n");

    const sanitized = sanitizeContinentOverviewMarkdown(md);
    expect(sanitized).toContain("#define LIN_PERIPHERAL_BASE 0xF0000600U");
    expect(sanitized).toContain("should not be stripped inside code");
    expect(sanitized).not.toContain("这段应当被过滤");

    const blocks = parseOverviewMarkdownBlocks(md);
    expect(blocks).toEqual([
      { type: "heading", level: 1, text: "寄存器配置" },
      {
        type: "code",
        lang: "c",
        code: [
          "#define LIN_PERIPHERAL_BASE 0xF0000600U",
          "// > 新边界 · 尚无个人探索记录 should not be stripped inside code",
        ].join("\n"),
      },
    ]);
  });

  it("parses markdown pipe tables", () => {
    const md = ["| 层级 | 作用 |", "| --- | --- |", "| SW | 逻辑通道 |", "| PIN | 物理引脚 |"].join("\n");

    const blocks = parseOverviewMarkdownBlocks(md);
    expect(blocks).toEqual([
      {
        type: "table",
        headers: ["层级", "作用"],
        rows: [
          ["SW", "逻辑通道"],
          ["PIN", "物理引脚"],
        ],
      },
    ]);
  });
});
