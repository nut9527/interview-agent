# 预取到支付手册后，为什么还会提交失败？

2026-12-14 · 合成开发集 · deepseek-flash

**原始失败发生在证据检查阶段。** 手册已预取，模型却把去重键和重放窗口拆成两项技术正确性检查，修正时又重复了证据充分性维度。两次均未通过校验。

## 怎么复现和修正

1. 沿用[支付手册](development-v1.json)和[显式查证题](probe-v1.json)，初始摘录为空。服务端预取一次。E1 是候选人的作答，E2 是夜间规则，E3 是日间规则。[原两次 ACTION](prefetch/candidates.jsonl)均有逐字引文。原运行消耗 2 次请求、5,345 token，最终为 `MODEL_ACTION_INVALID`。
2. [校验器](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/EvidenceReview.java)记录每个合法维度的首次位置。首个冲突反馈为 `checks[0] 和 checks[1] 重复使用 TECHNICAL_CORRECTNESS`。模型应检查整个数组，每个重复维度选一个有依据的判断，保留其他合法维度。技术反证需要同时引用最新回答与独立资料。服务端不替模型合并、删项或改写引文。
3. 修正请求不开放工具。再次重复或返回 `REVISE` 会在写入修正结果前失败，不能继续进入 FINAL 或推进会话。[离线样本](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/execution/PrefetchActionReplayTest.java)同时覆盖两条原始输出、只留重放窗口、将夜间引文错指到日间段。
4. **全程生成**使用真实模型生成首个 ACTION。**旧错误回放**固定输入和首条旧响应的 SHA-256，仅本地注入该条错误，随后真实调用模型生成修正和 FINAL。回放单独记录，注入响应不计为新请求。两种方式都通过真实 Worker、校验和会话提交。

## 同一开发题的四次独立运行

| 版本与方式 | 通过检查的技术判断 | 提交后读到的追问 | 真实请求 | token | 整轮耗时 |
| --- | --- | --- | ---: | ---: | ---: |
| 第一版，全程生成 | 仍把去重键与窗口合在一条，FINAL 未选主张 | 对照两套去重键 | 2 | 7,116 | 5,628 ms |
| 第一版，旧错误回放 | 去重键 | 点名 NIGHT_FENCE，核对联合唯一键与选用理由 | 2 | 7,547 | 4,271 ms |
| 第二版，全程生成 | 重放窗口及超时处理 | 问窗口和超时路径，也问了去重键 | 2 | 7,121 | 5,309 ms |
| 第二版，旧错误回放 | 重放窗口及超时处理 | 问首次到达后的时限、超时处理及去重键 | 2 | 7,572 | 5,477 ms |

第一版回放的追问点名了手册独有的 `NIGHT_FENCE`。第二版要求每项只核对一个条件下的判断，入选主张引用了 47 分钟重放窗口和超时转 `PENDING_AUDIT` 的规定，但最终问题没有逐字引用这些信息。两次回放均修正一次。四次实验都由服务端预取一次，模型主动调用工具零次。

## FIXED 没有 ACTION 时如何评价

FIXED 固定检索后直接生成 FINAL，缺少逐项核对的检查记录。现在初次生成与修正都省略可选的 `assessment`，保留反馈、追问与路由。后端继续拒绝未经核对的确定性分项结论。[集成测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewFixedReviewIT.java)覆盖继续面试和末轮，也验证仅有真实引文不足以判定 SUPPORTED。

沿用 `redis-order` 和 `adequate-owner` 两道开发题，每版各跑 FIXED、TOOL 两路。没有重跑[原十道验证题](../agent-pairs-v6/README.md)。

| 版本 | FIXED 提交 / 无修正提交 | FIXED 请求 / token | TOOL 提交 / 无修正提交 | 两路总请求 / token |
| --- | --- | --- | --- | --- |
| 第一版 | 2 / 0 | 4 / 18,923 | 2 / 1 | 9 / 37,015 |
| 第二版 | 2 / 1 | 3 / 13,934 | 2 / 1 | 8 / 30,411 |

四次 FIXED 提交均未输出 `assessment`。第一版两题均漏填继续面试的路由字段 `agentDecision.action`。第二版明确区分该字段和模型检查阶段 ACTION，仍有 `adequate-owner` 首次缺字段，修正后通过。不能据此断言成本下降或路由问题已根治。

**六批合计**为 25 次真实请求、96,782 token，未知用量 0。原始失败和两次本地注入均未计入。部署时应先让旧任务结束，旧配置缺少新的 `fixedReviewSha256`，按现有指纹校验规则会被拒绝恢复。

## 复核

离线执行 `node --test scripts/audit-tool-choice.test.mjs scripts/summarize-agent-pairs.test.mjs`。若另有本地原始记录，可用 `node scripts/audit-tool-choice.mjs <批次>` 或 `node scripts/summarize-agent-pairs.mjs report <批次>` 核对。

下面三条运行命令会产生新的模型用量。先启动项目的 Docker 与 Redis，使用项目已有凭据。两次支付探针各限 6 次请求，双路线开发批次限 16 次。每次重新运行双路线前生成新的 Redis 命名空间。

```powershell
$env:REDIS_RATE_HOST='127.0.0.1'
$env:REDIS_RATE_PORT='6379'
node --use-system-ca scripts/evaluate-tool-choice.mjs --real --probe --prefetch
node --use-system-ca scripts/evaluate-tool-choice.mjs --real --probe --prefetch --replay-duplicate
$env:APP_REDIS_NAMESPACE='zhizhida:pair-'+[guid]::NewGuid().ToString('N')
$env:IT_MYSQL_PORT='13316'
node --use-system-ca scripts/evaluate-agent-pairs.mjs --development
```
