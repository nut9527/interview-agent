# 面试模型看到两份资料的分歧后，下一问有什么变化？

2026-12-14 在订单重复消费开发题上做了两批对照。模型看到资料疑点后，曾从追问并发去重转向核对 ACK 时机。候选人主动澄清版本后，两组也曾追问同一类并发问题。**两批都没有得到双方均提交的两轮配对。** 可以说明疑点怎样进入面试、模型怎样处置，尚不能据此认定开启资料分析会改善追问。

## 固定条件

两批用[同一对笔记](cases.json)，每批独立分析一次，都判为 `CONFLICT`。两组均能检索原文，只有开启组可见并处置 ACK 时机的分歧。先跑关闭组，再跑开启组。使用 v6 TOOL 并发专项、`deepseek-flash`、关闭思考、A1 预算和 `evidence-claims-v2`，关闭订单专用问句。

固定问“订单服务收到重复消息时，你怎么处理？”仅当[匹配规则](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/OrderReplayFollowUps.java)判断预登记补答能回应已提交的追问时继续。两组均提交相同补答才算配对。由 Codex 判读，未作独立人评。

## 追问与补答

使用[补答卡 v2](order-round-two-v2.json)时，两组的首轮均提交 2/2，第二轮均未尝试，配对 0/2。

| 首答 | 关闭组实际追问 | 开启组实际追问 | 没有使用补答的原因 |
| --- | --- | --- | --- |
| A 只说 Redis 记消息 ID，重复跳过 | 两个消费者同时查不到 Redis 时，怎样避免重复更新？ | 记为 `ASK`，核对先更新再 ACK 还是立即 ACK，还问是否有版本变化或按消息类型区分 | A 卡交代了事务、ACK 和重投，没交代并发冲突、版本变化与消息类型 |
| B 说明早 ACK 是旧写法，现网事务提交后 ACK | 两个消费者都通过预筛，靠什么保证一次写入，冲突方怎么处理？ | 引用首答并记为 `CLARIFIED`，继续问并发时的机制和冲突处理 | B 卡覆盖事务已提交后 ACK 丢失的重投和验证，未覆盖并发插入冲突 |

随后用[补答卡 v3](order-round-two-v3.json)单独复测 B，补答涵盖唯一索引及并发回滚。关闭组提交补答后追问 ACK 丢失，开启组首轮就询问 ACK 失败或 Redis 与数据库不一致，v3 无法覆盖，配对 0/1。固定补答可能错过合理的其他追问方向。

## 成本和时延

| 批次 | 首轮关闭组 / 开启组耗时范围 | 资料分析用量 | 总请求 | 总 token |
| --- | --- | ---: | ---: | ---: |
| v2 | 3,503–3,724 / 3,902–4,733 ms | 711 | 10 | 30,710 |
| v3 | 5,358 / 3,775 ms | 725 | 8 | 26,873 |

合计 18 次请求、57,583 token，含分析和修正，未知用量 0。7 次作答尝试均提交，另 5 个计划轮次未运行。每组仅一两个样本，不能据此估计线上时延。

## 复跑

按[资料分析实验](README.md#实验如何运行)准备临时 MySQL 和独立的 Redis 命名空间。两条命令分别执行付费批次，上限独立。若共用预算，按第一批实际用量调整第二批上限。

```powershell
node --use-system-ca scripts/evaluate-material-agent.mjs --adaptive --case order-idempotency --tool-only --branch A --branch B --max-requests 24 --record-candidates
node --use-system-ca scripts/evaluate-material-agent.mjs --adaptive --case order-idempotency --tool-only --branch B --order-facts-version 3 --max-requests 14 --record-candidates
```
