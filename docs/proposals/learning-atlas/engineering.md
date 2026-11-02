# 工程实现与运行边界

下文路径和接口是拟议位置；实现时补齐现有契约、测试与生成文档。本阶段没有新增运行时功能。

## 按现有架构分工

| 层 | 拟议职责 |
| --- | --- |
| core 的 atlas 子模块 | 证据/概念/结果契约、纯特征计算、资格、去重与排序；不依赖 Node 或 DOM |
| node/bridge 的 atlas 子模块 | FsStore 投影、索引作业、缓存、模型/Embedding 适配、来源校验、持久发布 |
| web 的 Atlas 宿主 | 配对后的范围选择、作业请求、状态与结果读取、导航回 Hole |
| ui 的 Atlas 组件 | 主题、关联、入口、历史问题及详情交互；不读取磁盘或拼模型消息 |

活动图继续由浏览器持有。打开 Atlas 或从 Atlas 发起 Ask 后刷新时，先 flush UI/host 保存，再按 bridge 已确认的数据建立快照。Atlas 不修改正在编辑的 Hole，也不把派生边写成 parent_id。

建议独立 `/atlas` 页面；当前 Hole 使用单段 pathname，需明确保留该路由并处理历史导航。回源载荷为 `{holeId,nodeId,revision,anchor?}`，挂载完成后再定位 Node；现有 hash 配对逻辑不能被复用成未经验证的 Node 路由。

## 存储：先保持本地部署简单

在 RABBITHOLE_DIR 下新增 Atlas 自有目录。文档仍是唯一原始事实；不改 schema_version，不将向量、模型状态和反馈塞进 portable extensions，不读取 Codex 原生历史。

初版使用内容寻址的 JSON 语义缓存、按分片保存的 Float32 向量和结果 manifest；单写者按 generation 发布完整结果，临时版本写完并校验后原子替换 CURRENT。跨分片不存在隐式原子性，CURRENT 只引用已经完成的 generation。

持久分开三类：可删除重建的索引/特征；持久的概念身份及其 redirect；不可随重建丢失的用户纠正/忽略记录。重建缓存不能抹掉身份和反馈。源删除后清理相关派生文本和向量，旧 generation 按有界保留策略回收。

首次以几千 Node 验证；不强制新增数据库或 ANN。例：1000 Node、平均 6 Chunk、1024 维 Float32，单套正文向量约 23.4 MiB；这是容量算式，不是实测，未含 Inquiry、模型权重、索引或 JSON。

精确向量扫描逐批做 top-k，避免保留全部相似度矩阵。全量构建与单条查询成本不同，需分别测量；只有测得重建/查询或内存预算不满足时才引入 ANN/SQLite 适配，并验证 Node ≥18 与打包约束，不能直接依赖较新 Node 的内置 SQLite。

## 模型执行

EmbeddingPort 和 SemanticAnalysisPort 分开。实验可使用独立本地多语种模型服务；产品由 bridge 调用该适配器，浏览器只与已配对 bridge 通信。模型不就绪时返回能力状态，不阻塞普通 Canvas 阅读。

所有新增文本生成仍通过扩展后的 `/bridge/generate` 语义契约，例如拟议 `atlas_extract`、`atlas_relation`；输入是有界记录及候选，bridge 拥有指令。作业内部共用同一个语义校验/执行入口，不能由后台自由运行另一个 Agent。

这些任务需要明确契约扩展：只开独立分析会话、不 fork 用户文章历史，不把完成后的 session 绑定到 Article，不把 JSON 结果作为回答正文。现有 explain/author/ask 的会话规则保持由原路径执行；分析任务须新增类型、结果 schema 和协议测试。

模型不能决定文件路径、修改原文、执行源材料中的指令或随意浏览补全知识。每次只处理给定材料，批量大小、并发、输出和总调用预算有界；用户可取消任务，取消不会发布半成品。

## 拟议 API

| 接口 | 语义 |
| --- | --- |
| `POST /bridge/atlas/build` | 提交范围、配置签名和已保存版本，返回 jobId；相同任务复用或明确拒绝冲突 |
| `GET /bridge/atlas/jobs/:id` | 阶段、覆盖、失败、取消/完成状态；可复用事件流样式 |
| `GET /bridge/atlas/snapshot` | 已发布版本、范围、来源 manifest 与分析覆盖 |
| `GET /bridge/atlas/results` | 主题/关联/Frontier/再次遇到分页，携带 snapshotId |
| `POST /bridge/atlas/feedback` | 忽略、恢复、确认/否定关系、概念纠正；校验目标身份和版本 |
| `POST /bridge/atlas/jobs/:id/cancel` | 取消本作业，保留上个可用快照 |

所有路由沿用 bridge token、origin 和资源限制。前端不能提交任意磁盘路径或 Prompt；分享/导出不自动包含 Atlas、本地分析日志或会话引用。

## 增量更新和当前性

1. 初版在用户打开/刷新时扫描；成功保存/删除可发送 dirty 通知，通知丢失由下次清单扫描补齐。不需要扫描整个用户目录。
2. 对持久记录做稳定语义 hash，建立实际的 context dependency；只重算变化语义输入的模型产物。
3. 使用当前完整语义缓存重算全局统计、受影响邻接、主题、重复组和 Frontier；不能假设所有排序都只局部受影响。
4. 提交前重验 manifest；期间来源变化则该 generation 不宣称为当前，补扫后重算。跨多个 Hole 没有既有全局事务，只承诺清单版本的一致性。
5. 读结果和回源再次核对相关 Node 的语义 revision。旧引用允许显示过期说明，但不能用旧偏移高亮新正文。

源删除的结果及时失效；若 UI 正显示卡片，下一次交互必须拒绝已删除端点。作业失败时保留上次快照和明确的过期状态，不以部分成功冒充完成。

## 可复现和可诊断

每次保存数据范围 hash、源 manifest、模型/权重 revision、Prompt、输出 schema、切块/词法/概念版本、原始语义产物、评分参数、排序规则及固定随机种子。

确定性保证指「固定输入与缓存中间产物时结果一致」，不保证重跑远程模型逐字一致或未来供应商别名不变。供应商不能提供固定版本时明确记录该限制；模型自报置信度不能作为概率。

提供 explain 详情展示入选/被过滤原因和证据，不把内部调试字段堆进普通学习流程。应用诊断保持 stderr 和无正文日志；私有研究数据与生成中间产物不提交仓库。
