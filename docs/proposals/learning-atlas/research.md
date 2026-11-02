# 研究与取舍

2026-10-30；本文是设计依据，不是算法效果或部署性能的验证报告。以下对 Rabbithole 的适用性判断属于本方案的推论。

## 本地 Third Brain 实际提供了什么

检查了本地克隆的 `cb57eb7`，包括 core 的 types、model、extraction、retrieval、connections 和工程约束。[项目](https://github.com/Yueyue673/obsidian-third-brain)采用 MIT；本方案只借鉴设计，未复制实现。

| 源码事实 | 可以借鉴 | Rabbithole 需要新增 |
| --- | --- | --- |
| Evidence 保存 sourceHash、quote、start/end | 原文校验、过期检测、回源 | 证据来自问题、选择、Note 还是回答，以及是否具有主动语义 |
| parseExtraction 严格校验结构、逐字引文和条件 | 模型只能提供候选，程序验证边界 | Inquiry 对象、材料暴露与行为分离 |
| Facet 按规范化字符串复用已有词汇，提取允许新增 | 词汇候选复用、受限扩展 | 带定义的概念 ID、消歧、人工拆分与合并 |
| retrieval 使用词项 TF-IDF cosine、局部词窗和 Facet 加分 | 中英文词法基线、可解释理由 | 独立 Inquiry/Content 索引和语义检索 |
| connections 用共享机制/概念/主题倒排建边 | 限制 posting、候选数和每项边数 | 树路径语境、重复提问、Frontier 和不同关系类型 |
| 机制/概念/主题共享标签分别以 4/3/2 除以 posting 大小计分 | 通用标签抑制、稳定排序 | 这些权重没有证明适合学习探索 |
| 当前每 Fragment 最多六条有向边，高发散只展开有界一跳 | 不让弱关联扩散为整张图 | 跨 Hole 资格、双端行为证据、关系语义校验 |

它不是现成的 Embedding 知识图谱或学习状态模型。尤其不能把共享 mechanism 标签理解为已经证实共同机制。

## 外部路线比较

| 路线与一手资料 | 原方法解决的问题 | 对 Atlas 的建议 |
| --- | --- | --- |
| [Contextual Retrieval](https://www.anthropic.com/research/contextual-retrieval) | 为 Chunk 补充语境，并结合词法与向量检索 | 借鉴局部语境；先使用已有问题、标题和路径，避免每块都生成自由摘要 |
| [GraphRAG 论文](https://arxiv.org/abs/2404.16130)、[官方数据流](https://microsoft.github.io/graphrag/index/default_dataflow/) | 实体关系图、社区和社区摘要支持全局查询 | 借鉴全局组织与来源链接；不直接在全部 AI 回答上聚类后称为用户主题 |
| [LazyGraphRAG](https://www.microsoft.com/en-us/research/blog/lazygraphrag-setting-a-new-standard-for-quality-and-cost/) | 延后 LLM 工作，减少预先全量摘要 | 借鉴先廉价建候选、再有界语义处理；不以文章中的成本数字承诺本项目效果 |
| [LightRAG](https://arxiv.org/abs/2410.05779) | 图和向量结合的双层检索、增量更新 | 借鉴局部/高层检索与更新；不能代替行为证据和结果选择 |
| [HippoRAG](https://proceedings.nips.cc/paper_files/paper/2024/hash/6ddc001d07ca4f319af96a3024f6dbd1-Abstract-Conference.html) | 借助知识图谱和 Personalized PageRank 关联检索 | 保留为以后多跳召回基线；首版不让多跳传播放大弱关系 |
| [RAPTOR](https://arxiv.org/abs/2401.18059) | 递归聚类、摘要，构造多层检索树 | 适合抽象层次检索；暂不增加一棵模型摘要树和全量摘要成本 |
| [BERTopic](https://arxiv.org/abs/2203.05794) | Embedding 聚类后用 c-TF-IDF 表达主题 | 适合作主题标签对照；聚类输入必须是 Inquiry，不能把二维投影距离当语义证据 |
| [SKOS](https://www.w3.org/TR/skos-reference/) | 区分首选标签、别名、等价与相关等语义关系 | 借鉴身份和关系的区分，不要求部署 RDF；不自动把 close/related 关系做传递合并 |

这些工作主要评估文档检索或问答，不能证明「学习兴趣还原」「潜在入口」或「再次遇到」有效；这些需要项目自己的评测集。

## 检索与排序组件

[RRF 原论文](https://cormack.uwaterloo.ca/cormack/cormacksigir09-rrf.pdf)提供基于名次的融合，适合量纲不同的候选列表。只融合召回名次，不把融合分数当语义正确率。MMR 只在已合格结果中去重和增加多样性，不负责关系判定或构图；[原作者课程材料](https://www.cs.cmu.edu/afs/cs.cmu.edu/academic/class/15381-s01/public/www/lec/ir/jgc-ir-handout.pdf)可作定义参考。

[Leiden 论文](https://doi.org/10.1038/s41598-019-41695-z)可作较大 Inquiry 图的社区发现参考。社区只意味着这一版本图中的组织结果，不是唯一知识体系；小样本先用主动概念和代表问题导航。

## 模型选择应如何落地

| 候选 | 已确认能力 | 实验角色 |
| --- | --- | --- |
| [Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B) | 多语种、指令化检索、最高 1024 维，可缩短维数 | 首个本地多语种候选；先用完整维数，另测短维数的召回损失 |
| [BGE-M3](https://bge-model.com/bge/bge_m3) | 多语种，dense/sparse/multi-vector，最长 8192 tokens | 稳定对照；先比较 dense，不一次接入全部模式 |
| 当前配置的 Codex 后端 | 项目已实现文本生成 | 提供受限提取/判定；需先扩展语义协议和严格验证，不能假定现有接口支持 |

先比较词法基线与一个 Embedding 模型；只有出现明确召回失败才增加第二模型。公开榜单不能替代中英混合术语、含糊追问和跨机制案例的本地评测。

首版允许没有模型时只展示词法结果和原始探索记录。独立 Embedding 服务是 Atlas 的可选能力，不因安装 Atlas 迫使所有 Rabbithole 用户安装 Python 或 GPU 环境。是否用远程服务应显式配置，索引默认不外发。

## 选择依据

推荐自建薄的 Atlas 流水线，复用现有文档和后端边界。当前最难的部分是定义证据、维持状态和评价有用性；完整接入某个 RAG 框架仍要自行实现这些部分，同时增加部署和调试成本。
