# 搜到相似规则时，怎么避免问错场景？

2026-12-14 · 支付手册合成开发题 · deepseek-flash · v6 TOOL · A1

**跨境退款在手册中没有对应规则。** [上一次实验](../active/README.md)的反馈已承认这一点，但下一问仍要求解释跨境退款和夜间补偿 47 分钟窗口的关系。本轮保留相同的[首问、手册与三条作答](../development-v1.json)，让检索继续返回相似原文，检查它在什么时候被排除。

## 关键改动

过去，取证和生成共享整个对话。即使 ACTION 已判证据不足，FINAL 仍能看到预取、原始工具消息、证据目录和模型的检索理由。现在，启用主张绑定且选有知识库的面试在进入 FINAL 时[重新组装消息](../../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewRunModel.java)。

- ACTION 先判断场景、触发条件和规则是否匹配。服务端用冻结快照验证编号、版本和原文位置。[规则选择](../../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewClaimBinding.java)只取最后一次 COMPLETE 中技术维度有依据的知识库引文。仅有资料的规则可以作为追问背景，不生成候选人的评价编号。
- FINAL 保留面试上下文、对话、路由和经核对的自述引文。知识库规则通过 `checkedRules` 单独传递。未选中的初始摘录、取证对话和模型对规则的自由转述不再随同发送，输出修正也不重新注入它们。原始工具回执和检查历史仍保留供复核。
- 规则是否适用仍由模型判断。若它在 ACTION 就选错了范围，逐字校验无法证明该规则适用。此次没有按“跨境退款”或“47 分钟”在生产代码中写专项拦截。

## 同一反例的前后对照

[新运行的第三条记录](controlled/turns.jsonl)显示，模型主动搜索跨境退款，回执状态为 `FOUND`。后续 ACTION 可见 `NIGHT_FENCE`、`47 分钟`、`PENDING_AUDIT`，但只提交了一条证据不足的检查，未引用其他场景。FINAL 的规则列表为空，三个标记均不可见，已提交的下一问如下。

> 请具体说明跨境退款回调与补偿同时到达时，你设计的幂等键是什么字段、用什么并发控制手段保证不重复入账，以及这一做法中是项目手册规定还是你确定的？

[第一版](first-attempt/turns.jsonl)和最终版在这道题上都没有复用夜间阈值。两次使用相同开发题，不是两个独立场景。问句仍一次问了多个问题，且“你设计的”预设了候选人的设计职责，后续可改为先问实际依据。

## 最终版的五次运行

| 输入 | 模型搜索 / 预取 | 生成时可见的知识规则 | 真实请求 | token | 耗时 |
| --- | ---: | --- | ---: | ---: | ---: |
| [夜间补偿，未明确要求查证](controlled/turns.jsonl) | 1 / 0 | 夜间去重与重放条款，作为追问背景 | 3 | 8,762 | 5,553 ms |
| [日间交易，摘录已充分](controlled/turns.jsonl) | 0 / 0 | 日间唯一约束与冲突处理 | 3 | 10,809 | 6,000 ms |
| [跨境退款，只有相似规则](controlled/turns.jsonl) | 1 / 0 | 无 | 3 | 8,550 | 3,315 ms |
| [明确要求查证](probe/turns.jsonl) | 1 / 0 | 夜间去重与重放条款，用于核对自述 | 3 | 9,121 | 5,445 ms |
| [同一查证题，清空摘录](prefetch/turns.jsonl) | 0 / 1 | 仅重放窗口与超时处理 | 3 | 9,279 | 5,830 ms |

最终版三批源码指纹前缀为 `45d9a4f18e`，均提交成功。日间题有一次 FINAL 修正，预取对照有一次 ACTION 修正。合计 15 次真实模型请求，46,521 token。主要区别如下。

- 普通夜间题只引用了资料，FINAL 没有选候选人主张，追问仍用到了三个夜间标记。显式查证题同时引用自述和原文，选中 C1，实际追问逐字出现了 `NIGHT_FENCE` 与 `PENDING_AUDIT`，但仍同时问了去重键、时限和超时处理。
- 预取组在首个模型请求前已取回夜间段。最终只保留重放和超时的引文，`NIGHT_FENCE` 没有进入 FINAL。能过滤同一段中未引用的字段，不能由此推断模型主动发起了搜索。
- 日间题虽然不需要检索，仍沿用了原回答关于金额不一致转人工的事实。跨境退款题检索有返回，最终未采用任何知识库规则。搜索结果的条数不作为命中依据。

## 保留首版失败

[首版三题](first-attempt/candidates.jsonl)提交两题，9 次请求，28,479 token。日间题两次 FINAL 都被拒绝，日志只给出 `SEMANTIC_MISMATCH` 和根路径。复查两条问句，均涉及事务提交前崩溃、另一方冲突后读取结果。旧主题校验能识别“事务”，无法识别这里的并发冲突。现在将明确有竞争双方的读写冲突纳入并发主题，[测试](../../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewAgentGuardrailsTest.java)同时保留纯存储问题的拒绝样本。复跑的实际问句有变化，不能将提交成功完全归因于这项校验修改。

**本次四批共 24 次真实模型请求，75,000 token，未知用量 0。** 无新验证题和留出集结果。提示指纹已更新，切换版本前应先结束旧任务，旧配置不能直接恢复。

## 离线复核

```sh
node scripts/audit-tool-choice.mjs --scoped --first-attempt
node scripts/audit-tool-choice.mjs --scoped
node scripts/audit-tool-choice.mjs --scoped --probe
node scripts/audit-tool-choice.mjs --scoped --probe --prefetch
node --test scripts/audit-tool-choice.test.mjs
```

[审计脚本](../../../../scripts/audit-tool-choice.mjs)逐条关联模型响应、工具回执、引文、首次 FINAL 的可见标记和会话读回结果。越界检查忽略数字与单位间的空格，主动取证的正向归因仍要求逐字命中。这些标记只能检查本题已知短语，无法检出全部改写。[集成测试](../../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewActiveSearchIT.java)另用模拟模型验证了未取回的引文不能通过，以及无关规则在 FINAL 首次生成与修正时均不可见。
