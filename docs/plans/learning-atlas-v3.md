# Rabbithole Learning Atlas V3 架构与实施计划

> 本计划将 Learning Atlas 与 Rabbithole 画布的「全局提问」彻底统一为同一套 **三层 DAG + 活综合文档（Continent overview）+ 统一增量编译与检索引擎** 架构。
> 延续既有工程原则：严格遵守单向事实源边界（见 ADR `0006`）；本项目未上线，允许直接破坏性演进 `src/atlas/` 数据结构，同时复用 `~/.rabbithole/atlas/digests/` 现有 Pass 1 缓存，避免重复全量重编译。

---

## 一、定位与核心原则

1. **统一「画布全局提问」与「Atlas 主题大陆」**：
   - 两者在数据模型上是完全相同的派生视图实体（**Continent / 大陆**）。
   - 唯一差异在于入口：一类由 Atlas 在编译阶段自动划分（并可由人工输入提示词微调边界），另一类由用户在任意画布通过「全局提问」直接创建（默认 `pinned: true`，不参与自动重划合并，除非用户显式删除或要求合并）。
2. **统一增量编译机制（取消旁路，纯主动触发）**：
   - 画布点击「全局提问」或手动触发「刷新 Atlas」均走同一套正常增量编译管线，不单独维护旁路扫描，也不在平时编辑/保存画布时后台静默编译。
   - **画布全局提问前置同步**：仅增量同步新脉络与共享概念池/子岛 DAG（`syncGraphOnly: true`，不重生成其他无关旧大陆的 `Continent overview`），随后立即基于最新图谱生成本次提问的新大陆综合文档，全程提供分阶段进度与随时取消能力（已同步的脉络缓存保留）。
   - **Atlas 手动全量刷新**：触发完整增量编译，对底层概念发生变化的非锁定大陆自动带上「旧版 Continent overview + 最新全库事实源」进行原地全量替换更新。
3. **演进与划词隔离铁律**：
   - Rabbithole Canvas（`~/.rabbithole/documents/*/hole.json`）是**唯一事实源（Source of Truth）**。
   - `Continent overview` 统一存于 `~/.rabbithole/atlas/`，**绝不进入 Pass 1 索引**，也**绝不作为普通 Ask 的 `fork` 对话历史**。
   - 在画布综合面板中划词提问，直接在当前画布**新建一棵独立根树**（仅携带划中文本片段与新问题），零父子耦合，且不会更改 `Continent overview` 本身；在独立 Atlas 页面划词或从 Frontier 发起新探索时，默认**一键新建画布**（并可选追加到已有画布）。
4. **固定三层 DAG 取代 V2 无上限递归硬聚类**：
   - V3 采用清晰的 **三层有向无环图（DAG）**：**主题大陆（Continent） → 专题子岛（Topic module） → 共享底层概念（Shared concept）**。

---

## 二、三层 DAG 知识架构

```mermaid
flowchart TB
    C["Rabbithole Canvas 原始探索树 (唯一事实源)"] -->|"手动增量编译 / 全局提问前置同步"| P["Layer 2: 共享底层概念池 (Shared concept)"]
    P -->|"多对多收敛挂载 + 3 类横向机理边 (causal / contrast / resonance)"| M["Layer 3: 专题子岛 (Topic module · 因果主线 · 无长文档)"]
    M -->|"多父复用"| K["Layer 4: 主题大陆 (Continent · Continent overview · 全局提问默认 Pinned)"]
    P -->|"跨大陆直接引用"| K
    K -.->|"划词新建独立根树 / 独立页默认新建画布"| C
```

### 1. 核心实体契约（`src/atlas/core/schema.ts`）

- **主题大陆（`Continent`）**：唯一配备长篇 `Continent overview` 的层级。
  - 核心字段：`id`、`title`、`origin`（`"auto_continent" | "user_global_ask"`）、`scope_prompt`、`pinned`（`user_global_ask` 默认 `true`）、`module_ids[]`（多对多）、`concept_ids[]`（多对多）、`frontier_ids[]`、`source_node_refs[]`（含 `hole_id`、`node_id`、`content_hash`）、`document_markdown`、`updated_at`、`anchor_hole_id?`、`steering_notes?`。
- **专题子岛（`TopicModule`）**：位于大陆与底层概念之间的平滑过渡与复用单元，**不生成独立长文档**。
  - 核心字段：`id`、`name`、`one_liner`、`continent_ids[]`（多父）、`concept_ids[]`（多对多）、`causal_spine[]`（3–7 步有向因果主线）。
- **共享底层概念（`SharedConcept`）**：复用 Pass 1.5 提纯机制形成的去重唯一本体，不再强行绑定单一领地，自动统计被多少个 `TopicModule` 与 `Continent` 共同引用（收敛度）。
- **高信噪比横向机理边（`LateralLink`，仅保留 3 类）**：
  1. `causal`：子岛内部有向因果/上下游关系（如 `ASCLINx → IR → SRN → 中断向量表`）。
  2. `contrast`：对比/权衡关系（如 `优先级继承 ↔ 优先级天花板`、`SRE ↔ ICR.IE`、`C volatile ↔ Java volatile`）。
  3. `resonance`：跨大陆深层机制共振桥（如 `MLP 激活函数 ↔ RNN tanh`、`Transformer 位置编码 ↔ ViT Patch 空间表示`）。
  - 原有的 `shared_abstract_tag` 与 `same_thread` 边不再画在用户主图上，退居幕后专职服务于底层检索引擎的 1-hop 扩散召回。

---

## 三、统一增量编译与检索引擎（Bridge 托管，全自动一步召回）

1. **前置增量同步 + 全自动四路融合召回（无前置人工筛选 UI）**：
   - 在画布点击「全局提问」时，先执行 `syncGraphOnly: true` 的正常增量编译使概念池与子岛图谱保持最新，再执行全自动检索：
     - **Query 关键词与同义技术词展开**：将长问句拆解为多组技术概念与同义词（如“最坏执行分析” ↔ `WCET / 阻塞上界 / 关中断`）。
     - **多字段双语 BM25**：覆盖概念名、别名、`abstract_tags`、机制摘要与用户历史追问 `inquiry_evidence`。
     - **1-hop 概念图邻域扩散**：沿 `causal`、`contrast`、`resonance` 及后台 `shared_abstract_tag` / `same_thread` 拉出字面不重合但机制相连的同画布/跨画布节点。
     - **当前画布亲和加权 + 跨画布 MMR 配额**：优先拉出同画布的独立探索树，同时限制单画布配额确保跨画布视角不被淹没。
2. **精简记忆 + 原文回源 + 工具与工作目录（`cwd`）边界**：
   - 以用户真实提问足迹、机制摘要与因果主线为认知骨架，同时自动抽取 Top 4–6 高相关节点的精简关键原文段，并记录召回得分日志供开发调优。
   - **画布全局提问**：走 Bridge 正常生成管线，继承**当前画布所属 Folder 的工作目录（`cwd`）**、配置的后端/模型/推理强度以及**全部已启用的 Bridge 工具**（含联网、`haiku.rag`、`ego-browser` 与本地项目文件读取）。
   - **独立 Atlas 批量自动更新**：使用**无特定项目目录的中性 `cwd`**，避免跨文件夹综合大陆被某个单一仓库代码混入干扰。
   - **正文纯净规范**：右侧详情栏已独立展示本大陆关联的潜在探索边界（Frontier）与推荐切入问题，大陆正文严禁混入 `新边界 · 尚无个人探索记录` 引用块或独立 Frontier 小节；仅在全局提问本身显式追问尚未覆盖的环节（如 `WCET`）时，直接在对应架构章节内以自然原理骨架作答。
3. **Bridge 集成（`src/node/bridge/server.js` & `scripts/build-atlas.mjs`）**：
   - 通过 `scripts/build-atlas.mjs` 将 Atlas Node 运行时额外打包为可被普通 Node ESM 直接导入的 bundle（供无 `tsx` 的 Bridge 进程加载）。
   - 在 `src/node/bridge/` 新增 `atlas.js`，于 `src/node/bridge/server.js` 暴露认证路由：
     - `POST /bridge/atlas/query`
     - `GET /bridge/atlas/continents`
     - `POST /bridge/atlas/global-ask`
     - `POST /bridge/atlas/continents/:id/evolve`
     - `POST /bridge/atlas/steer`
     - `POST /bridge/atlas/compile`

---

## 四、两大前端体验面

### 1. Rabbithole 画布集成（`src/web/`）
- **全局提问入口**：在 `src/web/shell/shell.js` 与 `src/web/app.js` 顶部工具栏增加「全局提问 / 综合视图」按钮。
- **可收起综合阅读面板**：输入全局问题后展示分阶段进度（`同步最新脉络 → 检索图谱 → 生成大陆总览`，支持取消），生成或打开对应的 `Continent overview` 并在侧边面板中展示（不占用 2D 探索画布节点坐标，保持探索画布纯净）。
- **溯源跳转与演进更新**：文档顶部显示本次引用的跨分支/跨画布节点胶囊（点击即跳至原节点）与「重新演进」入口。
- **划词新建独立根树**：在综合面板中划词提问时，直接复用 `src/web/provider/bridge-provider.js` 的 `explain`（独立新会话）通路，在当前画布生成一棵**独立新根树**（仅传入划中片段与新问题，不污染 `fork` 上下文，也不修改 `Continent overview` 本身）。

### 2. Atlas 独立总览与桥梁拓扑图（`src/atlas/ui/`）
- **Continent overview 阅读主视图**：
  - 左栏：全部大陆列表（AI 自动大陆 + 画布全局提问大陆）+「输入提示词调整大陆」输入框 + 全局高频收敛基座概念；
  - 中栏：当前大陆的完整 `Continent overview`（带原画布节点溯源跳转与手动增量编译自动更新结果）；
  - 右栏：本大陆挂载的专题子岛、共享底层概念（清晰标出同时被哪几个其他大陆引用）与 Frontier 导览（支持一键新建画布或追加到已有画布）。
- **DAG 桥梁拓扑地图（三层汇聚布局，重构 `src/atlas/core/layout.ts`）**：
  - 空间布局自上而下呈现「大陆 → 专题子岛 → 共享底层概念汇聚核心」。
  - **渐进焦点高亮**：默认显示干净骨架与跨大陆 `resonance` 桥；点击大陆高亮其子岛与概念并区分专属 vs 跨大陆共享桥梁；点击子岛点亮 `causal` 因果主线；点击底层概念同时点亮**纵向多大陆归属**与**横向 `causal / contrast / resonance` 三类机理边**。

---

## 五、分阶段实施路径

1. **Phase 1 · 数据模型与统一增量检索/编译引擎**：
   - 演进 `src/atlas/core/schema.ts`、`src/atlas/core/prompts.ts`、`src/atlas/core/linker.ts`；
   - 在 `src/atlas/core/` 新增 `query.ts`，在 `src/atlas/node/` 新增 `query-service.ts`、`views-store.ts`；
   - 更新 `src/atlas/node/compiler.ts` 支持三层 DAG 编译（含 `syncGraphOnly` 快速模式）、大陆 `Continent overview` 自动生成/增量自动更新、人工提示词重划（Steering）与单大陆带旧版全量替换。
2. **Phase 2 · Bridge 托管与画布「全局提问」闭环**：
   - 更新 `scripts/build-atlas.mjs` 产出 Bridge 可直接加载的运行时 bundle；
   - 在 `src/node/bridge/` 新增 `atlas.js` 并挂载至 `src/node/bridge/server.js`；
   - 在 `src/web/` 实现全局提问弹窗（分阶段进度 + 可取消）、综合阅读面板、引用溯源跳转与划词新建独立根树。
3. **Phase 3 · Atlas V3 双焦点 UI**：
   - 重构 `src/atlas/core/layout.ts` 为三层汇聚 DAG 布局；
   - 更新 `src/atlas/ui/App.tsx`、`src/atlas/ui/SemanticMap.tsx`、`src/atlas/ui/InspectorDrawer.tsx` 实现 `Continent overview` 阅读、提示词调大陆、新建画布入口与桥梁拓扑高亮交互。
4. **Phase 4 · 单测、门禁与真实语料验收**：
   - 补充 `test/atlas/` 单测（统一检索、DAG 多父挂载、划词建树零污染、带旧版演进替换与 Bridge API 联调）；
   - 全量通过 `atlas:typecheck`、`atlas:lint`、`atlas:test`、`atlas:build` 与仓库原有 `check:types`、`check:purity`、`check:docs`；
   - 在 `wise-picnic-eajgw1` 真实 72 节点语料上实测「中断、优先级、并发、OS、WCET」全局提问效果。

---

## 六、已封版决策与 Future TODO

### 已封版核心决策
- **实体统一与锁定**：全局提问创建的大陆与 AI 自动大陆共享 `Continent` 结构，全局提问大陆默认 `pinned: true`。
- **增量同步边界**：全局提问前置增量编译仅更新至共享概念与子岛图谱（`syncGraphOnly: true`），不等待无关旧大陆文档重生成；手动刷新 Atlas 时再对受影响的非锁定大陆自动带旧版更新。
- **工具与工作目录**：画布全局提问继承当前 Folder 的 `cwd` 与全部 Bridge 工具，正文不混入 Frontier 引用块（Frontier 统一由右侧详情栏承载）；独立 Atlas 批量自动更新使用中性 `cwd`。
- **单向隔离（ADR 0006）**：`Continent overview` 不进 Pass 1 索引、不参与普通 Ask `fork`，划词提问直接新建独立根树（画布内）或默认新建画布（独立 Atlas）。

### Future TODO（暂不纳入本版）
- **普通提问时的无感上下文联想与 Atlas 入口前置**：在每次普通画布提问时自动检索相似跨分支/跨画布足迹并呈现轻量跳转入口，将进入 Atlas 的路径自然融入日常每一次提问，降低用户主动打开 Atlas 的心智负担（届时再评估配套的后台轻量增量同步机制）。
