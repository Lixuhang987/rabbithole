# Rabbithole Learning Atlas V2 升级实施计划

> 本计划将 Learning Atlas V1 原型升级为面向“统一机制视角 + 自适应递归地图浏览 + 按需关联探索 + AI 边界导览”的 V2 版本。
> 延续既有工程原则：仅演进 `src/atlas/` 与 `test/atlas/`（严格 TypeScript + Zod + Biome + Vitest），零侵入 Rabbithole 旧代码；并复用 `~/.rabbithole/atlas/digests/` 现有 Pass 1 缓存，无需重新等待全量重跑即可增量验证效果。

---

## 一、V2 总体流水线（5 大支柱）

```mermaid
flowchart TB
    D["已有 Pass 1 Digests 缓存 (~/.rabbithole/atlas/digests/*.json)"] --> P15["1. Pass 1.5 概念实体提纯 (2-4 次 LLM 调用): 伪碎片归拢 + 同义合并 + abstract_tags"]
    P15 --> LINK["2. 确定性递归链接器: Sub-Louvain 自适应分裂 (<=18 概念/叶岛) + L2 局部关联网"]
    LINK --> P2AB["3. Pass 2A/2B 全局与子岛综合: 命名大陆/子岛 + 叶子岛有向机制因果主线 + L1 共振桥"]
    LINK --> P2C["4. Pass 2C Frontier 探索简报 (1 次批量 LLM 调用): 筛除伪边界 + 概览/桥接理由/切入问句"]
    P2AB --> LAY["5. 自底向上递归地理布局 + 屏幕投影自适应缩放 UI + 点击/悬停点亮 L2 局部星图"]
    P2C --> LAY
```

---

## 二、五大核心改造细项

### 1. 概念实体提纯（Pass 1 源头约束 + Pass 1.5 批量归拢）

- **现状痛点**：当前 303 节点拆出 507 个概念（80.9% 只出现 1 次），同一提问拆出 `缓存维护时机` / `缓存职责分工` / `软件缓存维护接口` 等伪概念碎片，既制造平铺噪音又割裂跨时空回访与因果主线。
- **改造方案**：
  - `src/atlas/core/schema.ts`：
    - `AtlasConceptSchema` 新增 `abstract_tags: z.array(z.string()).default([])`（1–3 个跨领域抽象机制标签，如 `存储层次与一致性`、`异步解耦与中断`、`非线性与表达能力`）与 `importance_tier: z.enum(["hub", "standard", "detail"]).default("standard")`。
    - 新增 `ConceptConsolidationSchema`（缓存至 `~/.rabbithole/atlas/consolidation.json`）：包含 `merges`（伪碎片归拢进稳态术语实体 + 中英同义合并，原 `inquiry_evidence` 完整挂载保留、信息零丢失）、`abstract_tags` 映射、以及 `drop_noise_ids`。
  - `src/atlas/core/prompts.ts`：
    - 收紧 Pass 1 Prompt：明确“稳态术语实体判据”（能放进技术术语表的名词实体才进 `focus_concepts`，单节点严格聚焦 1–2 个核心实体）。
    - 新增 Pass 1.5 `buildConceptConsolidationPrompt` 与宽容解析器：按社区分批把概念清单与代表性追问交由 LLM 批量提纯。
  - **预期效果**：507 碎片收敛至 **~130–180 个“真·原子概念”**（保住 `KV Cache`、`缓存行`、`Patch Embedding` 等真实细知识点，消灭 1 问 4 点伪碎片）。

### 2. 自适应递归岛屿 + 岛内有向机制因果主线

- **现状痛点**：固定三段式导致 `LIN 全栈实战` 一岛平铺 177 个圆点，缺少专题子岛层，也无法把跨天学的 `DMA / DSPR / Cache / 中断` 真正串成一条线。
- **改造方案**：
  - `src/atlas/core/schema.ts`：
    - 新增 `CausalSpineStepSchema`（`order`、`concept_id`、`role_label`、`causal_link_to_next`）。
    - 扩展 `AtlasTerritorySchema`：`parent_id`、`children_ids`、`depth`（`0` 为大陆，`1` 为子岛，`2` 为细专题簇）、`is_leaf`、`causal_spine`。
  - `src/atlas/core/linker.ts`：
    - **自适应递归分裂**（`LEAF_CONCEPT_THRESHOLD = 18`，`MAX_TERRITORY_DEPTH = 3`）：顶层先形成 3–5 块大陆；凡概念数 > 18 的领地在其诱导子图（同脉络共现 + 共享机制 + 共享 `abstract_tags`）上运行确定性 Sub-Louvain 拆成 2–6 个子岛，递归直至所有叶子岛 ≤ 18 个概念；小领地（如 `具身智能`）保持 1 层不强行嵌套。
  - `src/atlas/core/prompts.ts`：
    - 新增 **Pass 2B**（按需子岛命名 + 机制因果主线综合）：为子岛赋予清晰专题名，并为每个叶子岛梳理 **3–7 步有向 `causal_spine`**（例如 `DSPR/PSPR → ICache/DCache → DMA → CPU Cache 一致性维护 → Interrupt Router`），主线骨干标为 `importance_tier: "hub"`。

### 3. 双层连线网络（L1 常驻主干 + L2 局部按需星图）

- **现状痛点**：全库仅 18 条连线导致节点显得孤立；直接全屏画数百条边又会变成毛线球。
- **改造方案**：
  - `src/atlas/core/schema.ts`：新增 `LocalLinkSchema`（`id`、`source_concept_id`、`target_concept_id`、`breadth: "low" | "medium" | "high"`、`kind`、`label`、`weight`）与 `AtlasIndexSchema.local_links`。
  - `src/atlas/core/linker.ts`：
    - **L1 常驻层（全局可见）**：跨分支/跨岛深层机制共振桥（`bridges`，上限适度放宽至 32 条）+ 叶子岛内的有向机制因果主线（`causal_spine`）。
    - **L2 局部按需层（`local_links`，平时隐藏，点击/悬停即刻点亮）**：引入 DF > 18% 反泛化护栏，为每个概念确定性保留最多 8 条关联边，分为 `low`（同脉络强共现 + 因果主线直连邻居）、`medium`（共享高区分度 `abstract_tags` 或底层机制）、`high`（跨大陆共享抽象机制标签 + `inquiry ↔ exposure` 远距呼应）。

### 4. AI 驱动的 Frontier 探索简报

- **现状痛点**：Frontier 节点仅有模板句，缺少此前出现场景的综合概览与桥接价值说明。
- **改造方案**：
  - `src/atlas/core/schema.ts`：`FrontierItemSchema` 新增 `context_overview`、`why_frontier`（严格保持中立，绝不评价掌握度）、`suggested_questions`（1–2 个顺着历史思路长出的潜在切入问句）、`curated_by_llm`。
  - `src/atlas/core/prompts.ts` & `src/atlas/node/compiler.ts`：新增 **Pass 2C**（将 15–30 个活跃候选 Frontier 打包 **1 次批量 LLM 调用**，结果缓存至 `~/.rabbithole/atlas/frontiers-pass2.json`），同时筛除低信息量伪边界。
  - `src/atlas/ui/InspectorDrawer.tsx`：置顶展示「此前出现概览」「为什么它是一个 Frontier（桥接视角）」与带一键复制的「潜在探索切入问题」。

### 5. 自底向上递归嵌套 2D 布局与屏幕投影自适应缩放 UI

- **`src/atlas/core/layout.ts`**：
  - 实现 **Bottom-Up 递归嵌套布局**：先在叶子子岛内排布概念（对 `causal_spine` 施加从左到右温和弧形引导力）并生成海岸线；再将同一大陆下的子岛按半径做非重叠力导向排布并同步平移内部概念，外层包裹严密的父大陆等高线（保证子岛 100% 落在父大陆边界内、零穿模）；顶层继续兼容 `layout.json` 软锚点与 `Shift+拖拽` 固定位置；Frontier 礁石环绕所属叶子子岛海岸外圈。
- **`src/atlas/ui/SemanticMap.tsx`、`src/atlas/ui/InspectorDrawer.tsx`、`src/atlas/ui/App.tsx`、`src/atlas/ui/styles.css`**：
  - **屏幕投影直径自适应缩放**（取代固定三段式）：根据每个领地的实时屏幕直径 `screenDia = 2 * radius * transform.k` 动态切换细节——放大某块大陆后轮廓退化为柔和国界并浮现子岛；继续放大子岛后浮现 `hub / standard` 核心地标、有向因果主线与海岸 Frontier 礁石；再放大或聚焦后显出 `detail` 级细概念。
  - 新增**双击下钻**、顶部**地理面包屑导航**、**因果主线开关**、**L2 关联广度切换（低 / 中 / 高）**，以及悬停/点击概念时即时点亮 1-hop `local_links` 星图。

---

## 三、增量缓存机制与增删边界修复

### 1. 当前缓存是如何计算的？

Atlas 的缓存粒度**不是整张画布**，而是 **「探索脉络（Thread）+ 节点语义 `content_hash`」**：

- **`computeNodeContentHash` 仅纳入语义字段**：`[id, parent_id, parentTitle, title, rawQuestion, selected_text, kind, markdown]`。
- **纯画布交互零重算**：拖拽卡片坐标（`position`）、缩放平移视角（`view_state`）、折叠（`collapsed`）、字体缩放（`font_scale`）、已读标记（`read`）等操作**不会**改变任何 `content_hash`，因此不会触发 LLM 重新编译。
- **修改或新增节点**：仅受影响的那条（或几条）探索脉络会失效并重跑 Pass 1，同画布内其余未修改脉络 100% 命中 `digests/<hole_id>.json` 缓存；下游 Pass 1.5 / Pass 2A / 2B / 2C 各自按签名缓存，只有上游产出变动时才增量刷新。

### 2. V2 同步补齐的 3 个增删边界修复

结合对 `src/atlas/core/threads.ts` 与 `src/atlas/node/compiler.ts` 的排查，V2 在编译管线中同步修补以下 3 个增删缓存边界：

1. **稳定脉络 ID（避免增删分支连带失效）**：
   - 将 `segmentHoleIntoThreads` 中的 `thread_id` 从带位置序号的 `${hole_id}::t${idx + 1}_${lead.id.slice(0, 6)}` 改为稳定的 `${hole_id}::th_${lead.id.slice(0, 8)}`（冲突时再追加短后缀）。这样在画布里新增或删除一条分支时，后续未修改的脉络不会因为序号平移而错失缓存。
2. **删除单节点精确失效**：
   - 将 `src/atlas/node/compiler.ts` 中的缓存命中条件从 `thread.nodes.every(...)` 收紧为「`cachedThread.node_ids` 与当前 `thread.nodes` 的集合长度与成员完全一致」，确保删除脉络中的某个节点后精确重算该脉络并清除旧节点摘要残留，同时触发下游 Pass 2 更新。
3. **删除整张画布（Hole）清理**：
   - `incremental` 编译时自动清理 `~/.rabbithole/atlas/digests/` 中已不存在于 `library.holes` 的孤儿 digest 文件（防止 `relink` 模式复活已删画布），并在画布集合发生变化时自动失效 Pass 1.5 与 Pass 2 缓存。

---

## 四、涉及文件清单与实施顺序

1. **Step 1 · 契约层**：`src/atlas/core/schema.ts`
2. **Step 2 · 脉络分片与缓存稳定性**：`src/atlas/core/threads.ts`
3. **Step 3 · 提纯与综合 Prompt**：`src/atlas/core/prompts.ts`
4. **Step 4 · 递归链接与 L2 网络**：`src/atlas/core/linker.ts`
5. **Step 5 · 自底向上递归地理布局**：`src/atlas/core/layout.ts`
6. **Step 6 · 增量编译与原子存储**：`src/atlas/node/store.ts`、`src/atlas/node/compiler.ts`
7. **Step 7 · 递归地图与抽屉 UI**：`src/atlas/ui/SemanticMap.tsx`、`src/atlas/ui/InspectorDrawer.tsx`、`src/atlas/ui/App.tsx`、`src/atlas/ui/styles.css`
8. **Step 8 · 单测与真实语料验收**：`test/atlas/condense-and-threads.test.ts`、`test/atlas/linker-and-layout.test.ts`、`test/atlas/compiler-and-reflection.test.ts`

---

## 五、验收标准

1. **工程门禁全绿**：`npm run atlas:typecheck`、`npm run atlas:lint`、`npm run atlas:test`、`npm run atlas:build` 以及 `npm run check:types`、`npm run check:purity`、`npm run check:docs` 全部通过。
2. **概念提纯指标**：真实 22 个 Hole 的概念数从 507 收敛至 **~130–200 个**，不再出现 1 问 4 点的伪碎片，`DMA` / `DSPR` / `Cache` 跨画布回访识别更准确。
3. **递归岛屿与因果主线**：大领地自动分裂为清晰嵌套子岛（叶子岛均 ≤ 20 核心概念），小领地保持简洁单层；钻进 `CPU 内存、Cache 与 DMA` 类叶子岛可看到有向机制因果主线串起相关核心概念。
4. **双层连线体验**：默认画布清爽无毛线球；点击或悬停任意概念时按 `低 / 中 / 高` 广度即时点亮局部星图（底层 `local_links` ≥ 150 条）。
5. **AI Frontier 简报**：每个活跃 Frontier 抽屉展示 AI 生成的「此前出现概览」「桥接理由」和「潜在切入问句」，且泛词伪边界被有效筛除。
6. **增量编译与缓存边界**：复用已有 `~/.rabbithole/atlas/digests/` 缓存完成 V2 编译；单测覆盖增删节点与删除整张画布的精确缓存失效与清理行为。
