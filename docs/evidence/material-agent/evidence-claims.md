# 面试 Agent 的短证据编号和主张绑定

2026-12-14，订单幂等开发集。使用项目配置的 DeepSeek `deepseek-flash`，关闭思考模式。固定开场、首答、v6 教学策略和每批预算。数据来自真实模型调用和已提交会话，材料及候选人回答均为合成内容。[冻结题目](cases.json) · [六个分支](order-follow-up-goals-v1.json)

**结论**　首答无需协议修正即可提交的次数从 6/12 变为 11/12，最终提交均为 11/12。新协议减少了重复生成和修正，仍不能保证所有合法事实组合都能提交。两批的上游资料判定不同，优先看关闭资料分析的六个对照。

## 为什么要拆成两步

旧版可能保留同一句引文，却把“提交后确认”改写成“提交前确认”。新版在 ACTION 用短编号选取证据，服务端检查逐字引文与来源，将通过校验的主张编号交给 FINAL。模型仅选择 `result.claimIds`，后端还原主张和引文，未选维度保持未知。未知、重复编号与额外评价对象会被拒绝。

编号能防止最终阶段改写主张，无法纠正取证阶段已发生的误判。例如，候选人说负责订单消费，模型仍可能扩大为独立实现并验证全部功能。语义需要另行复核。

[编号与主张实现](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewClaimBinding.java) · [旧版失败复现](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/execution/EvidenceReviewTest.java) · [新协议反例](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewClaimBindingTest.java) · [修正和事务提交](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewClaimBindingIT.java)

## 首答对照

每批 6 个分支各跑两次，分别隐藏和展示资料分析。只要 ACTION 或 FINAL 触发过协议修正，就不算首次通过。首答平均 token 和端到端耗时包括失败与修正，排除独立的资料分析和条件补答。耗时从提交作答命令开始，到读到终态为止，P95 按最近秩统计，12 个样本时就是最大值。

| 版本 | 首次通过 | 修正后提交 | 最终失败 | ACTION / FINAL 触发修正 | 请求 | 平均 token | P50 / P95 秒 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 旧版 | 6 | 5 | 1 | 4 / 2 | 30 | 15,206 | 4.720 / 7.059 |
| v1 初版 | 7 | 3 | 2 | 1 / 4 | 31 | 10,089 | 3.511 / 4.475 |
| v1 调整 FINAL 层级提示 | 6 | 2 | 4 | 3 / 3 | 28 | 8,601 | 2.864 / 4.835 |
| v2 | 11 | 0 | 1 | 1 / 0 | 24 | 6,869 | 3.652 / 4.909 |

每轮超出两次的模型请求合计分别为 6、7、4、0 次。v2 的失败轮次两次请求都用在 ACTION，没有进入 FINAL。早期失败也会降低平均用量。

| 组别和版本 | 首次通过 | 最终提交 | 有带引文观察的轮次 | 请求总 token | 平均 token | P50 / P95 秒 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 关闭资料分析，旧版 | 3/6 | 6/6 | 6/6 | 87,802 | 14,634 | 5.084 / 7.059 |
| 关闭资料分析，v2 | 6/6 | 6/6 | 6/6 | 38,968 | 6,495 | 3.639 / 4.909 |
| 开启资料分析，旧版 | 3/6 | 5/6 | 1/6 | 94,666 | 15,778 | 3.228 / 5.295 |
| 开启资料分析，v2 | 5/6 | 5/6 | 5/6 | 43,456 | 7,243 | 3.652 / 4.820 |

**引文复算。** 已提交、带引文的观察项中，旧版 10 条的主张逐字一致 0 条、引文集合一致 5 条、回答定位正确 10 条。v2 的 21 条全部满足三项。逐字一致衡量交接稳定性，旧版改写也可能只是同义表达。

**剩余失败。** v2 的 `B_ACK_FIRST_IN_SENTENCE` 连续两次把 ACK 时机和同事务去重分别放进 `EVIDENCE_SUFFICIENCY`，违反同维度最多一项的规则。

**上游变化。** 前三批资料分析判为 `CONFLICT`，最后一批为 `DIFFERENT_CONDITIONS`，未触发[订单专用目标](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/OrderFollowUpPolicy.java)。开启组预设目标命中从 5/6 变为 0/6。关闭组的六个首答都能提交，平均用量下降约 55.6%。同题开发实验不能外推到其他场景。

## 批次与复算

四批含资料分析与条件补答，合计 146 次模型请求、650,780 token，未知用量 0。旧版与 v2 没有同分支、同组别都运行的第二轮，不能比较连续追问。未作独立人工评分。

可用 `node --test scripts/summarize-evidence-protocol.test.mjs` 离线验证汇总逻辑。有本地原始记录时，在 `node scripts/summarize-evidence-protocol.mjs` 后依次传入旧版、v2、v1 初版、v1 提示修订四个批次目录。

如需重做真实实验，使用新的隔离 Redis 命名空间和项目已配置的模型。以下两次运行会产生新的 API 费用。每批请求上限 72，每次输出上限 3,000 token。上游分析与模型回答会变化。

```powershell
$env:REDIS_RATE_HOST = '127.0.0.1'
$env:REDIS_RATE_PORT = '6379'
$env:APP_REDIS_NAMESPACE = 'zhizhida:eval-' + [guid]::NewGuid().ToString('N')
node --use-system-ca scripts/evaluate-material-agent.mjs --adaptive --follow-up-goals --max-requests 72 --record-candidates --legacy-evidence
$env:APP_REDIS_NAMESPACE = 'zhizhida:eval-' + [guid]::NewGuid().ToString('N')
node --use-system-ca scripts/evaluate-material-agent.mjs --adaptive --follow-up-goals --max-requests 72 --record-candidates
```
