# Agent 追问质量证据

针对“下一问是否追到了候选人还没说清楚的事实”，目前有三类独立记录。分母取决于比较对象，不能把不同批次的成功数和评分相加。

| 比较对象 | 样本与评分 | 可以回答的问题 |
| --- | --- | --- |
| [简历项目追问第六批](project-followup-v6/README.md) | 4 个合成情境 × 3 种回答 × 2 版策略，24 次任务，21 条已提交问句由两个独立的 Codex 上下文盲评 | 新的证据判断策略是否让更多回答得到合适的追问 |
| [v6 固定检索与工具路线](agent-pairs-v6/README.md) | 10 题 × 2 条路线，17 条提交，7 对双方成功 | 同一输入下两条路线的实际问句与成本。该批工具路线没有主动调用工具，主动检索另看[专项记录](tool-choice/active/README.md) |
| [历史三路线计划](agent-quality-smoke/summary.json) | LEGACY、FIXED、TOOL 各 2 条成功输出，覆盖 6/90，人工评分 0 条 | 流程能否跑通及哪些输入尚未覆盖。AI 盲评不计入该人工评分表 |

## 项目追问的配对评测

每个情境固定简历、资料、面试计划和首问，分别构造候选人做法与资料冲突、做法一致但测试范围有限、缺少关键事实三类回答。两版策略使用同一份回答。预期应分别澄清冲突、验证风险边界或补问实际做法。只评价首答后的技术判断与下一问。该批使用 Java 后端项目合成题，初始输入已有摘录，双方没有额外调用工具。

1. [程序审计](../../scripts/summarize-agent-pairs.mjs)核对输入、引文、提交结果、证据分类、决策路线和用量。[预登记规则](project-followup-v6/protocol.json)明确哪些事实足以判定冲突或一致。
2. 两位同模型家族的 AI 只看[匿名题卡](project-followup-v6/cards.json)，分别评价是否命中预设缺口、是否只问一件事、前提是否有依据。评审看不到策略名、程序判定与费用。
3. [汇总脚本](../../scripts/review-project-followups.mjs)按映射还原配对。全流程通过要求提交成功、分类和路线正确、问句三项均获双评通过。未提交记失败，修正和失败尝试照计用量。

| 每版 12 题 | 提交成功 | 三类判对 | 路线正确 | 全流程通过 | 总 token |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原版 | 11 | 10 | 10 | 10 | 111,707 |
| 实验版 | 10 | 9 | 9 | 5 | 121,142 |

两版均识别出四条明确冲突，实验版全流程少通过五题，总用量增加 8.4%。因此保留原版，[差异短语校验](../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewRunModel.java)默认关闭。相同情境中的回答相关，且两版分批采样，不能将变化单独归因于某一句提示词，也不能外推为线上成功率。

可在项目根目录离线复算。第一条命令输出汇总，第二条检查归档与统计逻辑，均不调用模型。

```sh
node scripts/review-project-followups.mjs report --v6
node --test scripts/summarize-agent-pairs.test.mjs scripts/review-project-followups.test.mjs
```

## 历史三路线评测

以下材料仅对应三路线人工评测计划。[订单追问目标](material-agent/order-follow-up-goals.md)统计特定目标命中，[独立复核](evidence-review/README.md)核对评价与引文关系，两者均不填入该计划。

### 已准备的材料

`agent-quality-smoke/plan.json` 固定了现有数据集中的 30 个独立材料家族（20 开发、10 验证），记录完整 fixture 和材料的 SHA-256。10 个保留家族不进入该计划。历史 6 条输出保留原样，计划不是已执行实验，也不是新一轮调用授权。

`agent-quality-smoke/blind-review.json` 是现有 6 条输出的待评分材料：随机编号、打乱顺序，仅保留问题、回答、材料、追问和面向人的评估文本；不提供路线、运行 ID、工具回执、配置、时延。评分表均为空。组织者只把这个文件交给评分者；不要同时交付 `key.json`、`evidence.json` 或 `summary.json`。文本本身仍可能让人猜测路线，盲法不能保证不可识别。

人工按 1–5 分评“追问相关性、证据支撑、具体可回答性”，并标注无依据纠错、原问题重复，填写评分依据、评分者和时间。`method` 必须填写 `HUMAN_BLIND`；脚本只能验证声明和字段完整，不能认证评分者身份或保证实际盲评。建议由未参与实现的人独立评分，有条件时增加第二位评分者核对分歧。不要用自动评分冒充人工评分。

`agent-quality-smoke/summary.json` 按路线列出缺失、失败、已评分数量；比较同一案例上的 LEGACY→FIXED、FIXED→TOOL 分数差，开发/验证分开。配置不同的配对会被排除；失败和缺失运行保留在覆盖率分母中。当前所有语义均分差均为 `null`，状态为 `INCOMPLETE_NO_QUALITY_CLAIM`。

### 复现与后续评分

```powershell
node --test scripts/agent-quality-review.test.mjs

# 用新目录重新导出；目录已存在则拒绝，不覆盖人工工作。
node scripts/agent-quality-review.mjs prepare docs/evidence/agent-quality-review-2 docs/evidence/agent-evaluation-legacy.jsonl docs/evidence/agent-evaluation-fixed.jsonl docs/evidence/agent-evaluation-tool.jsonl

# 人工只修改 blind-review.json 的 review 字段，完成后汇总到新文件。
node scripts/agent-quality-review.mjs summarize docs/evidence/agent-quality-review-2 docs/evidence/agent-quality-reviewed-2.json
```

后续要补全 30 案例对照，应先冻结同一代码版本、模型与参数、提示词、工具配置、输入可见性和调用预算，按计划为每条路线导出新的 JSONL，再用上述 `prepare` 导入。三条路线必须覆盖相同案例；每个案例/路线只能有一条记录，不能挑选表现最好的重跑。现有真实运行入口可接收 `RUN_EVAL_IDS` 和独立的 `RUN_EVAL_REPORT`，但本工具不调用它，也不绕过既有预算机制。历史 6 条是冒烟证据，不应拼入不同候选版本的新实验当作同一轮结果。

补全后也应写成“在固定的 10 个验证家族上，人工盲评的某维度平均分由 X 到 Y，配对差值为 Z”，同时给出样本量、失败数和评分方法；开发集结果只用于诊断。单轮合成案例不足以外推生产、多轮追问或未见材料质量，也不能仅凭均分上升宣称统计显著。
