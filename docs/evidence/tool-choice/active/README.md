# 模型主动查证后，新增的原文进了下一问吗？

2026-12-14 · 合成开发题 · deepseek-flash · v6 TOOL · A1 · 关闭思考与向量检索

**观察到一次从原生工具请求、反证引文、选中主张到提交追问的完整过程。** 初始只有日间摘录，模型查到夜间规则，追问出现了此前不可见的 `PENDING_AUDIT`。另一次在跨境退款题中，搜索返回了不适用的夜间规则，追问仍提到其中的期限。取回原文与判断适用范围需要分开检验。

## 面试时可以按这一条记录讲

1. [显式查证题](../probe-v1.json)声称按流水号去重、两小时内可重放、超时作废，请求对照手册。题目未指定工具。[初始快照](probe/setup.json)只给出日间段，首个请求里没有夜间段的三个标记，服务端未预取。
2. [代理捕获的第一条真实响应](probe/candidates.jsonl)以 `tool_calls` 结束，模型选择 `search_knowledge`，查询“支付入账项目手册 夜间补偿 去重键 重放窗口 超时作废 自动重试”，`topK=4`。模型自行选择了查询和条数。
3. [工具回执与会话](probe/turns.jsonl)里，调用编号 `call_00_lTPWk2E5VvA14xPidCZW3140` 对应一次 `EXECUTED`。扣除初始摘录后新增一段，来自[授权手册](../development-v1.json)第 4–5 行。下次请求的同编号工具消息里出现了 `NIGHT_FENCE`、`47 分钟`、`PENDING_AUDIT`。
4. ACTION 以 E1 自述和 E3 夜间原文核对技术矛盾。E3 写明“批次首次到达后 47 分钟内可自动重放，超时必须转入 PENDING_AUDIT，禁止自动重试。”FINAL 选择 C1，服务端从会话重新读取的下一问如下。

> 项目手册写的夜间补偿是按「商户号和结算批次号」联合唯一、47分钟后必须转入 PENDING_AUDIT；你先前提到的按流水号去重、两小时重放、超时作废，实际项目里到底采用哪套？如果是47分钟规则，超时后的待审记录是如何被标记并阻止自动重试的？

**局限。** 逐字命中的是 `PENDING_AUDIT`，问句中的“47分钟”少了一个空格。C1 的 E1 引文只覆盖去重做法，主张却还谈到重放窗口。问句也一次问了多个问题。来源、引文和字段通过校验，仍不能保证主张的每个细节都得到两侧引文支持。

## 同一版代码的三批开发结果

| 输入 | 模型请求 | 模型发起并执行搜索 | 服务端预取 | token | 耗时 | 已提交问题的判读 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| [夜间补偿，未明确要求查证](controlled/turns.jsonl) | 3 | 1 | 0 | 9,544 | 5,452 ms | 出现三个夜间标记，技术检查保留未知，未据此给候选人下确定结论 |
| [日间交易，摘录已充分](controlled/turns.jsonl) | 2 | 0 | 0 | 6,251 | 3,358 ms | 沿首次处理结果不可见的假设追问 |
| [跨境退款，手册无对应规则](controlled/turns.jsonl) | 3 | 1 | 0 | 9,407 | 4,174 ms | 反馈承认无对应原文，仍问与夜间 47 分钟的关系，排除出有效命中 |
| [明确要求查证，保留日间摘录](probe/turns.jsonl) | 3 | 1 | 0 | 9,710 | 5,768 ms | 新标记同时出现在引文、选中的主张及下一问 |
| [同一显式查证题，清空初始摘录](prefetch/turns.jsonl) | 2 | 0 | 1 | 7,177 | 4,660 ms | 首个请求已含夜间规则，追问唯一键的来源，未逐字命中夜间标记 |

前三题共用一份文档版本，只有作答不同。后两行单独运行，清空摘录触发服务端固定检索 `fixed-search-1`。五次均首次提交成功，无修正、无缓存复用，合计 13 次模型请求、42,089 token。三批源码指纹前缀为 `676af4fa28`。同一探针的两种输入各运行一次，不能据此估算工具调用率、质量提升或成本优势。原十道验证题与保留集均未使用。

## 保留两次不同的失败

- [最早的开发实验](../README.md)中，模型返回 REVISE 后写了“已调用工具”，两条候选的工具请求均为空。[本次决策协议](../../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewDecisionContract.java)明确区分资料缺口与个人经历缺口。前者可发起原生调用，后者留给追问。REVISE 只记录调整方向，服务端不把计划转成搜索。仍为自动选工具，沿用只读授权、预算、重复动作和停止条件。
- [本次首版显式查证](first-attempt/turns.jsonl)已真实检索，但[第三条候选](first-attempt/candidates.jsonl)重复写入 `nextQuestion`，修正时又生成 `nextQuestionDup` 与 `nextQuestionNote`。会话停在第一轮，耗时 7,818 ms，[四次请求](first-attempt/usage.jsonl)共 15,698 token。随后提示模型按固定顺序、每个键只写一次，继续拒绝重复键和未知字段。[离线回放](../../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewDecisionContractTest.java)覆盖两种错误。

含首版失败，本次四批共 **17 次真实请求，57,787 token**，未知用量 0。另一次预取测试在编译时中止，未发送模型请求。模型配置指纹随提示变化，部署前应让旧任务先结束，避免恢复时触发 `MODEL_CONFIG_CHANGED`。

## 离线复核

在项目根目录执行以下命令，无需密钥或数据库。

```sh
node scripts/audit-tool-choice.mjs --active --probe
node scripts/audit-tool-choice.mjs --active
node scripts/audit-tool-choice.mjs --active --probe --prefetch
node scripts/audit-tool-choice.mjs --active --probe --first-attempt
node --test scripts/audit-tool-choice.test.mjs
```

[采集入口](../../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewToolChoiceIT.java)分别记录首个输入的可见标记、后续工具消息、执行回执、检查点和会话读回结果。[审计脚本](../../../../scripts/audit-tool-choice.mjs)按请求和调用编号核对参数、资料版本、哈希、行范围、锚点与逐字引文。完整流程可另见[模拟模型集成测试](../../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewActiveSearchIT.java)，其中只提交计划、没有检索回执的分支无法引用隐藏段落。

- `search.revisions` 是候选里的计划，`search.calls` 是模型真实提出的搜索请求。执行状态和返回内容分别核对。
- `nextQuestionMarkers` 保留所有字面命中。仅在预设的两道夜间题中，排除预取、调用前已出现、未执行、未送达和未提交的记录后，才计入 `search.questionMarkers`。这项判断只适用于本组合成题。
- `citedQuestionMarkers` 还要求标记出现在通过检查的新增引文中，`selectedQuestionMarkers` 进一步要求 FINAL 选中了含该引文的主张。仅反馈、检索计划或被拒绝的候选不计入。

如需重新调用模型，沿用[支付手册运行入口](../README.md#如何复核)的 `--real`、`--real --probe` 和 `--real --probe --prefetch`，每次分别最多 18、6、6 次请求。新结果写入独立目录，存档不覆盖。
