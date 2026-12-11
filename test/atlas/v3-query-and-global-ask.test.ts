import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sanitizeContinentOverviewMarkdown } from "../../src/atlas/core/overview-markdown.js";
import { buildContinentOverviewPrompt, buildDagStructurePrompt } from "../../src/atlas/core/prompts.js";
import { emptyRules } from "../../src/atlas/core/schema.js";
import type { AtlasModelPort } from "../../src/atlas/node/bridge-model-port.js";
import { compileLearningAtlas } from "../../src/atlas/node/compiler.js";
import { evolveContinent, runGlobalAsk, steerContinents } from "../../src/atlas/node/global-ask-service.js";
import {
  buildFallbackOverviewMarkdown,
  generateOverviewMarkdown,
} from "../../src/atlas/node/overview-builder.js";
import { AtlasStore } from "../../src/atlas/node/store.js";

const tempDirs: string[] = [];

async function seedTwoCanvasCorpus(): Promise<{ dir: string; store: AtlasStore }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-atlas-v3-"));
  tempDirs.push(dir);

  // Canvas 1: two separate root trees (interrupt hardware + OSEK priority ceiling)
  await fs.mkdir(path.join(dir, "documents", "wise-picnic-eajgw1"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "documents", "wise-picnic-eajgw1", "hole.json"),
    JSON.stringify({
      hole_id: "wise-picnic-eajgw1",
      title: "LIN 全栈与并发实践",
      folderId: null,
      root_id: "n-ir",
      created_at: "2026-12-01T10:00:00Z",
      updated_at: "2026-12-01T12:00:00Z",
      nodes: [
        {
          id: "n-ir",
          parent_id: null,
          title: "中断路由器 SRN",
          markdown: "ASCLIN 外设触发线经由 IR 的 SRN 与 SRE 寄存器仲裁后送入 CPU 中断向量表。",
          status: "answered",
          read: true,
          created_at: "2026-12-01T10:00:00Z",
          origin: { web_root_question: "深入讲解一下 interrupt 与 SRN 的整体机制" },
        },
        {
          id: "n-osek",
          parent_id: null,
          title: "OSEK 中断资源与优先级天花板",
          markdown:
            "OSEK Resource 在进入临界区时直接将任务优先级抬升到天花板，从而避免优先级反转与多次阻塞。需要评估关中断对 WCET 的影响。",
          status: "answered",
          read: true,
          created_at: "2026-12-01T11:00:00Z",
          origin: { web_root_question: "OSEK 优先级天花板机制如何实现无锁并发？" },
        },
      ],
    }),
    "utf8",
  );

  // Canvas 2: another hole covering TriCore multi-core & RTOS
  await fs.mkdir(path.join(dir, "documents", "autosar-learn"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "documents", "autosar-learn", "hole.json"),
    JSON.stringify({
      hole_id: "autosar-learn",
      title: "AUTOSAR BSW Learn",
      folderId: null,
      root_id: "n-rtos",
      created_at: "2026-11-20T10:00:00Z",
      updated_at: "2026-11-20T10:00:00Z",
      nodes: [
        {
          id: "n-rtos",
          parent_id: null,
          title: "RTOS 调度与多核绑定",
          markdown: "AUTOSAR OS 将任务静态绑定到特定 TriCore 核心，通过中断触发调度器。",
          status: "answered",
          read: true,
          created_at: "2026-11-20T10:00:00Z",
          origin: { web_root_question: "OS 如何依赖中断进行多核任务调度？" },
        },
      ],
    }),
    "utf8",
  );

  return { dir, store: new AtlasStore(dir) };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe("V3 Global Ask, cross-canvas retrieval, steering & overview isolation", () => {
  it("runs graph-only sync, retrieves across branches/holes, creates pinned Continent overview, and isolates it from Pass 1", async () => {
    const { store } = await seedTwoCanvasCorpus();

    const overviewDeltas: string[] = [];
    const mockPort: AtlasModelPort = {
      backend: "mock",
      model: "mock-1",
      async completeJson({ user }) {
        if (user.includes("待蒸馏探索脉络")) {
          if (user.includes("SRN")) {
            return JSON.stringify({
              thread_title: "硬件中断路由",
              arc_summary: "ASCLIN 到 SRN 中断仲裁。",
              nodes: [
                {
                  node_id: "n-ir",
                  resolved_question: "深入讲解一下 interrupt 与 SRN 的整体机制",
                  thinking_step: "理解中断路由",
                  inquiry_act: "mechanism_deepdive",
                  focus_concepts: [{ canonical: "SRN 中断路由", aliases: ["SRN", "中断"] }],
                  mechanisms: ["硬件仲裁与优先级抢占"],
                  exposure_concepts: [],
                },
              ],
            });
          }
          if (user.includes("OSEK")) {
            return JSON.stringify({
              thread_title: "OSEK 并发策略",
              arc_summary: "优先级天花板机制。",
              nodes: [
                {
                  node_id: "n-osek",
                  resolved_question: "OSEK 优先级天花板机制如何实现无锁并发？",
                  thinking_step: "理解优先级天花板",
                  inquiry_act: "mechanism_deepdive",
                  focus_concepts: [{ canonical: "OSEK 优先级天花板", aliases: ["优先级", "OSEK"] }],
                  mechanisms: ["有界阻塞与死锁消除"],
                  exposure_concepts: [
                    { canonical: "WCET", aliases: [], role: "extension", evidence_quote: "WCET" },
                  ],
                },
              ],
            });
          }
          return JSON.stringify({
            thread_title: "RTOS 多核调度",
            arc_summary: "AUTOSAR OS 调度。",
            nodes: [
              {
                node_id: "n-rtos",
                resolved_question: "OS 如何依赖中断进行多核任务调度？",
                thinking_step: "理解 OS 调度",
                inquiry_act: "mechanism_deepdive",
                focus_concepts: [{ canonical: "AUTOSAR OS 调度", aliases: ["OS", "RTOS"] }],
                mechanisms: ["硬件仲裁与优先级抢占"],
                exposure_concepts: [],
              },
            ],
          });
        }
        if (user.includes("三层 DAG 蒸馏输入")) {
          return JSON.stringify({
            continents: [
              {
                title: "嵌入式硬件与 OS",
                description: "硬件中断与 OS。",
                module_ids: ["mod_0"],
                extra_concept_ids: [],
              },
            ],
            lateral_links: [],
            concept_merges: [],
          });
        }
        return JSON.stringify({
          merges: [],
          mechanism_merges: [],
          concept_mechanisms: {},
          drop_noise_ids: [],
          modules: [],
          frontiers: [],
        });
      },
      async completeText({ user, onDelta }) {
        if (user.includes("来源类型：画布全局提问")) {
          expect(user).toContain("SRN 中断路由");
          expect(user).toContain("OSEK 优先级天花板");
          expect(user).toContain("AUTOSAR OS 调度");
        }
        const doc =
          "# 中断、优先级、并发与 WCET 整体架构\n\n" +
          "1. 硬件入口：[↗ SRN](atlas-node://wise-picnic-eajgw1/n-ir)\n" +
          "2. 并发策略：[↗ OSEK](atlas-node://wise-picnic-eajgw1/n-osek)\n" +
          "3. OS 调度：[↗ RTOS](atlas-node://autosar-learn/n-rtos)\n";
        onDelta?.("# 中断");
        return doc;
      },
      async close() {},
    };

    const res = await runGlobalAsk({
      store,
      syncPort: mockPort,
      overviewPort: mockPort,
      question: "我想从整体理解中断、优先级策略，对汽车嵌入式并发、OS 和 WCET 建立整体认知",
      anchorHoleId: "wise-picnic-eajgw1",
      onProgress(p) {
        if (p.delta) overviewDeltas.push(p.delta);
      },
    });

    expect(overviewDeltas.length).toBeGreaterThan(0);
    expect(res.continent.origin).toBe("user_global_ask");
    expect(res.continent.pinned).toBe(true);
    expect(res.continent.anchor_hole_id).toBe("wise-picnic-eajgw1");
    expect(res.continent.hole_ids).toContain("wise-picnic-eajgw1");
    expect(res.continent.hole_ids).toContain("autosar-learn");
    expect(res.continent.document_markdown).toContain("atlas-node://autosar-learn/n-rtos");

    // Verify isolation: a subsequent incremental compile keeps only the 2 real holes (never indexes Continent overview)
    // AND preserves the pinned Global Ask Continent
    const recompiled = await compileLearningAtlas({ store, modelPort: mockPort });
    expect(recompiled.index.stats.hole_count).toBe(2);
    expect(recompiled.index.continents.some((c) => c.id === res.continent.id && c.pinned)).toBe(true);
  });

  it("steers non-pinned Continents while preserving pinned ones, and evolves overview using prior markdown", async () => {
    const { store } = await seedTwoCanvasCorpus();

    const mockPort: AtlasModelPort = {
      backend: "mock",
      model: "mock-1",
      async completeJson({ user }) {
        if (user.includes("用户调整指令")) {
          return JSON.stringify({
            continents: [
              {
                title: "汽车实时并发与中断专题",
                description: "按用户指令单独划出并发与中断大陆。",
                module_ids: ["mod_0"],
                extra_concept_ids: [],
              },
            ],
            rule_text: "将中断与并发单独划为独立大陆。",
          });
        }
        return JSON.stringify({
          merges: [],
          mechanism_merges: [],
          concept_mechanisms: {},
          drop_noise_ids: [],
          modules: [],
          frontiers: [],
        });
      },
      async completeText({ user }) {
        if (user.includes("旧版 Continent overview")) {
          return `${user.includes("整体认知") ? "# 演进版全局认知" : "# 演进版"}\n\n已吸收最新探索事实。`;
        }
        return "# 初始文档\n\n初始内容。";
      },
      async close() {},
    };

    // Baseline local compile + 1 pinned Global Ask Continent
    await compileLearningAtlas({ store, mode: "local-only" });
    const ask = await runGlobalAsk({
      store,
      syncPort: null,
      overviewPort: mockPort,
      question: "整体认知测试",
      anchorHoleId: "wise-picnic-eajgw1",
    });

    const steered = await steerContinents({
      store,
      modelPort: mockPort,
      instruction: "把中断和并发单独拆出来",
    });

    expect(steered.addedRule).toBe("将中断与并发单独划为独立大陆。");
    expect(steered.index.continents.some((c) => c.id === ask.continent.id && c.pinned)).toBe(true);
    expect(steered.index.continents.some((c) => c.title === "汽车实时并发与中断专题" && !c.pinned)).toBe(
      true,
    );

    // Evolve the pinned Continent using its prior markdown
    const evolved = await evolveContinent({
      store,
      syncPort: null,
      overviewPort: mockPort,
      continentId: ask.continent.id,
    });
    expect(evolved.continent.document_markdown).toContain("已吸收最新探索事实");
  });

  it("strips Frontier callouts from overview markdown/prompts, uses finer DAG prompt, and routes fast vs strong ports", async () => {
    // 1. Overview sanitizer strips single-line, multi-line, standalone Frontier sections, and heading suffixes
    const dirtyMd = [
      "# 中断与并发总览",
      "",
      "> **跨大陆桥梁**：`SRN` 同时连接多个大陆。",
      "",
      "### 2. 最坏情况执行时间（WCET）分析",
      "WCET 用于评估单任务在最极端条件下的执行上界 [↗ OSEK](atlas-node://wise-picnic-eajgw1/n-osek)。",
      "",
      "> **新边界 · 尚无个人探索记录**：建议切入问题：在 TriCore 架构下，Cache 未命中、总线仲裁以及关中断时间窗口是如何影响单个任务 WCET 与系统级响应时间分析（RTA）的？工程中通常使用哪些静态分析或实测工具（如 aiT、RTA-OS 时序分析）来验证任务不会错过 Deadline？",
      "",
      "### 3. 通信路由与诊断服务边界（Frontier）",
      "PduR 负责在 COM 与底层驱动间转发 I-PDU。",
      "",
      "> **新边界 · 尚无个人探索记录**：**注意力机制** 处于交界处。",
      "> 建议切入问题：",
      "> 1. 注意力模块与 MLP 的职责分工？",
      "",
      "## 待展开的探索边界（Frontier）",
      "- **WCET**：尚未深入追问。",
    ].join("\n");

    const cleaned = sanitizeContinentOverviewMarkdown(dirtyMd);
    expect(cleaned).not.toContain("新边界");
    expect(cleaned).not.toContain("尚无个人探索记录");
    expect(cleaned).not.toContain("建议切入问题");
    expect(cleaned).not.toContain("待展开的探索边界");
    expect(cleaned).not.toContain("（Frontier）");
    expect(cleaned).toContain("> **跨大陆桥梁**：`SRN` 同时连接多个大陆。");
    expect(cleaned).toContain("### 3. 通信路由与诊断服务边界");
    expect(cleaned).toContain("atlas-node://wise-picnic-eajgw1/n-osek");

    // 2. Overview prompt & fallback never emit Frontier sections
    const overviewPrompt = buildContinentOverviewPrompt(
      {
        continent_title: "中断与并发",
        scope_prompt: "理解中断与并发",
        origin: "auto_continent",
        modules: [],
        concepts: [],
        raw_excerpts: [],
        source_refs: [],
      },
      emptyRules(),
    );
    expect(overviewPrompt.user).not.toContain("关联 Frontier");
    expect(overviewPrompt.system).toContain("严禁");

    const fallbackMd = buildFallbackOverviewMarkdown({
      continent_title: "中断与并发",
      scope_prompt: "理解中断与并发",
      origin: "auto_continent",
      modules: [],
      concepts: [],
      raw_excerpts: [],
      source_refs: [],
    });
    expect(fallbackMd).not.toContain("Frontier");

    const generated = await generateOverviewMarkdown({
      modelPort: {
        backend: "mock",
        model: "strong-1",
        async completeJson() {
          return dirtyMd;
        },
        async completeText() {
          return dirtyMd;
        },
        async close() {},
      },
      promptInput: {
        continent_title: "中断与并发",
        scope_prompt: "理解中断与并发",
        origin: "auto_continent",
        modules: [],
        concepts: [],
        raw_excerpts: [],
        source_refs: [],
      },
      rules: emptyRules(),
    });
    expect(generated).not.toContain("新边界 · 尚无个人探索记录");

    // 3. Pass 2A DAG prompt uses architectural-topic granularity without rigid 4-9 cap
    const dagPrompt = buildDagStructurePrompt(
      {
        draft_modules: [],
        candidate_bridges: [],
        pinned_continents: [],
        explored_mechanisms_catalog: [],
      },
      emptyRules(),
    );
    expect(dagPrompt.system).not.toContain("组织 4–9 个");
    expect(dagPrompt.system).toContain("可独立成篇的架构机制专题指南");

    // 4. Dual-port routing & AtlasStore modelConfig defaults
    const { store } = await seedTwoCanvasCorpus();
    const defaultCfg = await store.loadModelConfig();
    expect(defaultCfg.fast.model).toBe("gemini-4-neon");
    expect(defaultCfg.fast.reasoning).toBe("low");
    expect(defaultCfg.strong.model).toBe("gemini-4-neon");
    expect(defaultCfg.strong.reasoning).toBe("medium");

    const fastCalls: string[] = [];
    const strongCalls: string[] = [];
    const fastPort: AtlasModelPort = {
      backend: "antigravity",
      model: "gemini-4-neon",
      reasoning: "low",
      async completeJson({ user }) {
        fastCalls.push(user.slice(0, 24));
        if (user.includes("待蒸馏探索脉络")) {
          const idMatch = /\[node_id=([^\]]+)\]/.exec(user);
          const nid = idMatch?.[1] ?? "n-ir";
          return JSON.stringify({
            thread_title: "脉络",
            arc_summary: "摘要",
            nodes: [
              {
                node_id: nid,
                resolved_question: "问题",
                thinking_step: "步骤",
                inquiry_act: "mechanism_deepdive",
                focus_concepts: [{ canonical: `概念-${nid}`, aliases: [] }],
                mechanisms: [],
                exposure_concepts: [],
              },
            ],
          });
        }
        return JSON.stringify({
          merges: [],
          mechanism_merges: [],
          concept_mechanisms: {},
          drop_noise_ids: [],
          modules: [],
          frontiers: [],
        });
      },
      async close() {},
    };
    const strongPort: AtlasModelPort = {
      backend: "antigravity",
      model: "gemini-4-neon",
      reasoning: "medium",
      async completeJson({ user }) {
        strongCalls.push(user.slice(0, 24));
        if (user.includes("三层 DAG 蒸馏输入")) {
          return JSON.stringify({
            continents: [
              {
                title: "中断与实时调度专题",
                description: "聚焦中断与调度。",
                module_ids: ["mod_0"],
                extra_concept_ids: [],
              },
            ],
            lateral_links: [],
            concept_merges: [],
          });
        }
        return JSON.stringify({});
      },
      async completeText() {
        strongCalls.push("overview");
        return "# 中断与实时调度专题\n\n聚焦中断与调度。";
      },
      async close() {},
    };

    await compileLearningAtlas({ store, modelPort: fastPort, strongModelPort: strongPort });
    expect(fastCalls.some((c) => c.includes("待蒸馏探索脉络"))).toBe(true);
    expect(fastCalls.some((c) => c.includes("三层 DAG 蒸馏输入"))).toBe(false);
    expect(strongCalls.some((c) => c.includes("三层 DAG 蒸馏输入"))).toBe(true);
    expect(strongCalls).toContain("overview");
  });
});
