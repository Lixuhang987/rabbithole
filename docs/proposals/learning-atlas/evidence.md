# 证据与状态模型

所有类型均为拟议的 Atlas 派生模型，不修改当前文档格式。这里的「出现」只指保存在材料中；没有阅读或理解的含义。

## 先分开三个维度

1. **文本作者/来源**：human、generated、imported、unknown。选择了一段 AI 原文，不会改变这段文字的作者。
2. **动作**：提问、选择并提问、写 Note、导入材料。保存的 Ask 可以证明记录中的动作，导入的探索树不能证明动作由当前用户完成。
3. **语义角色**：此次明确关注的对象、用于消歧的上下文、回答中的补充材料。作者是 human 的问题也可能只是「这里再讲一下」。

「用户选择过」是参与证据，但不代表选择中的每个术语都成为主动探索对象。整段复制、翻译或格式调整也不等同于逐项研究内容。

现有记录对历史作者/导入来源的支持不完整。证据应保存 attributionStatus，区分可观察字段、规则推断、用户确认和未知；不能通过 Ask.author 或「不是 Note」直接证明所有问题由本人提出、所有正文均由 AI 生成。

## 核心实体

| 实体 | 身份与字段 | 责任 |
| --- | --- | --- |
| SourceRevision | holeId/nodeId、semanticHash、来源类型 | 当前保存的原始记录；与布局/阅读状态变化分开 |
| Inquiry | sourceNodeId、question、selected refs、context refs、resolvedFocus、resolutionStatus | 一次记录中的关注对象；始终保留原问题，不以改写替换原文 |
| Chunk | nodeId、revision、block range、text、context refs | 回答或材料的局部检索单元；正文和背景分开 |
| Concept | opaque ID、label、definition、domain、aliases、status | 跨语言导航身份；不以 label 的 hash 当永久身份 |
| Mention | conceptId、source ref、role、focusType、resolverVersion | 概念在问题、选择、Note 或正文中的实际依据 |
| RelationCandidate | endpoints、type、support refs、conditions、decision、features | 一条关联假设及其来源，不直接变成真实 Canvas 边 |
| AtlasSnapshot | source manifest、pipeline signature、results、createdAt | 有界输入集合上的一次可回放结果 |
| Feedback | target identity、action、revision scope、createdAt | 明确的保留、忽略、纠正等用户决策；独立保存 |

Inquiry 的 resolutionStatus 为 resolved、ambiguous、insufficient；缺少语境时保留原动作，暂停建立明确主题归属。Note 单独标为记录证据，不把它计成一次问答。

## 证据引用

最小引用包含 `{holeId, nodeId, revisionHash, field, start, end, quote}`；field 区分 question、selected_text、markdown 等。偏移统一为该字段字符串的 UTF-16 code units，采用左闭右开区间；验证对应 slice 等于 quote。

Chunk 需保存解析器给出的原 Markdown 范围，以及检索纯文本到原文的映射。现有 Canvas anchor 可以用于导航，但不能未经验证就当成 Markdown 偏移；找不到精确位置时回到 Node 并明确取消高亮，不能伪造定位。

证据角色至少区分 `question_target`、`selected_focus`、`human_note`、`context_only`、`answer_support`、`material_mention`、`ambiguous`。前两项需要关注对象判定；裸字符串命中只能得到 mention。

## Concept 身份与规范化

- Registry 由程序创建 ID。模型只能从候选 ID 中选择，或提交「新概念提案」，不能自行执行合并。
- alias 是在定义与领域一致时可互换的名称，例如明确语境下的中英文名称；缩写必须消歧。
- broad/narrow、related、contrast 是关系，不是同义词。状态协调、状态收敛、外部同步不能只因向量接近就合并。
- 机制允许保存「对象—作用—条件」的短定义，例如非线性变换在不同网络结构中的作用；不能用「都是神经网络」充当机制解释。
- 合并建立 redirect，拆分重链 Mention，保留原始引用和纠正记录；用户已纠正的映射优先于后续模型提案。
- 被引用概念的身份在索引重建时保留。无人引用、无反馈的候选可以回收；原文不可被规范化结果覆盖。

## 重复提问与再次遇到

先区分同一数据的重复导入/重试与真实的多次提问。前者不增加独立证据，后者保留各自 Node、日期、路径和问题目的；语义相近不是删除原记录的理由。

以「概念 + 关注侧面」聚合发生记录：定义、为什么成立、如何计算、与另一概念比较等。只有确认关注侧面相同时才标「类似问题再次出现」；换视角或继续深化显示为同概念下不同问题。跨日期重问不等于遗忘，短时间重试不等于新的学习阶段。

不强制把相似关系做传递聚类：A≈B、B≈C 不保证 A≈C。首版每条重复建议必须能与代表问题直接比较，低把握时只显示「相关的历史问题」。

## Frontier 是证据状态，不是掌握状态

```text
材料出现 → 被选为潜在入口 → 发起明确追问 → 得到有效回答记录
                         ↘ 失败/取消：保留尝试状态，可重试
```

发起追问后移出「尚无明确提问」集合，进入「正在展开」；只有当前有效回答保存成功，才显示「已有展开记录」。有明确问题但失败，也不能继续称为「从未提问」。

展开的对象必须匹配 Frontier 的 Concept 和关注侧面：研究了 LayerNorm 的定义，不代表研究了它与残差路径的关系。概念级卡片可以更新为「已有提问」，仍允许独立的角度级入口出现，必须解释差异。

「暂不感兴趣」属于展示偏好，「我已熟悉」属于用户自述，「概念识别错误」属于映射纠正；三者不能混用。忽略入口不制造探索证据。

用户可以主动标记「想再看一次」，据此提供回看入口；不默认运行遗忘模型或安排复习任务。仅打开卡片、接受问题预填或点击继续按钮不改变探索状态，明确 Ask 实际创建并保存后才记录发起。

重新扫描由当前有效来源决定状态；删除回答、撤销导入、纠正概念归属后需要重算。失效记录不保留为当前探索，但明确反馈不能因为重建而丢失。Atlas 不声称记录完整覆盖用户的站外知识。
