# 第四阶段 · 任务恢复与并发性能

2026-12-24，本机隔离环境。结论适用于这批测试，不能直接用作生产容量承诺。原始记录仅包含测试数据的标识、时间和状态。未运行付费模型压测。

## 恢复与重复提交

| 故障或竞争 | 实测行为 | 证据 |
| --- | --- | --- |
| 取消与旧快照竞争，准入过程中超过排队期限，心跳等待行锁时过期，发布者持旧令牌在过期后回写 | 新增 4 条回归在旧实现上全部失败。修复版并发提交 3/3，持久化恢复 29/29，未观察到失租后写入成功或重复推进 | [MySQL 对照](recovery.json) · [回归代码](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewRecoveryIT.java) |
| 两个 API 应用上下文同时接收同一用户、同一请求 8 次 | 8 个 202 返回同一个任务。仅 1 条 Outbox、1 个会话和 1 个 turn.committed。用户日额度前后均为 3 单位，即 1 次开场 | [独立验收](duplicates.json) · [任务快照](duplicates.jsonl) |
| MySQL 容器停止、容量已满、确认丢失、发布者失联、Broker 强制中断、Proxy 重启 | 数据库不可用时先转入延迟主题再确认原消息。恢复后首次领取约 28.84 秒。发布确认丢失场景记录 2 次发布尝试、1 次提交。延迟消息经历 Broker 重启后约 27.57 秒首次领取 | [12 个场景](faults.json) · [逐任务记录](faults.jsonl) |
| 排队期间取消或过期、非法消息、重投耗尽 | CANCELLED 和 EXPIRED 各 1 条，均未开始、未调模型、无提交。非法消息进入隔离主题，耗尽投递的消息进入消费组死信主题。后两者不生成业务任务 | [中间件测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/middleware/MiddlewareApplicationIT.java) |
| 缓存 Redis 与频控 Redis 分别不可用 | 让相应客户端连接本机不可达端口。缓存失效回源，仍能受理。频控失效时拒绝新命令，已缓存内容仍可读。两个 API 共用窗口，满额返回 429 和 Retry-After，已受理同键可取回 | [场景结果](faults.json) |
| pgvector 主动拒绝新连接 | 改后 48/48 返回与纯 BM25F 一致的内容与顺序，恢复后 24/24 回到混合检索 | [508 篇专项](search.md) |

Redis 统计进入频控的尝试。8 个请求都在首个事务可见前通过了检查，窗口计数为 8。首次测试误把频控数当成产品额度，修正后直接核对 MySQL 的 request_quotas。已能读到幂等记录时，重放不会再走频控。瞬时连点仍可能耗尽频控窗口。上述跨实例重放是开场任务，答题同轮互斥、终态重放、回滚和额度保留由数据库专项覆盖。

数据库对照使用 Docker MySQL 8.4.13、REPEATABLE READ 和真实行锁，时间边界由用例控制。默认 binlog 下原有回滚测试建触发器受限，仅在一次性容器关闭 binlog 后以同配置重跑两版。故障组为 Docker MySQL、Redis、RocketMQ，使用 Mock 模型。重启和断库专项延长了测试任务的等待预算以观察消息恢复。缓存、频控场景只核对受理边界，快照中的 ACCEPTED 未计为成功完成。

### 修复点

- [RunLease](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunLease.java) 在拿锁后以当前读复核取消和代次，领取更新再核对排队与总截止时间。心跳先锁行，再用下一条语句的数据库时间判断有效性，避免用等待前的时刻续租。
- [RunDispatchOutbox](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunDispatchOutbox.java) 确认和失败退避都先锁行核实发布令牌，再核对有效期。失租的回执不写回，发布器记录 lease_lost 并停止本批。允许同一事件再次投递，业务端用租约代次、命令和轮次约束防止二次推进。
- [公共检索](search.md) 在同一次查询内复用词项排序。BGE 仍串行推理，最多额外容纳 3 个请求，等推理许可最多 150 毫秒，慢请求读写不占推理许可。个人库仍使用原有授权路径。

## Mock 发布与受理

Windows 11，i7-14650HX，24 个逻辑处理器，32 GiB，JDK 21.0.12，Node 24.18.1。两组使用独立 Docker Redis 和 RocketMQ 5.3.2、客户端 5.2.2，以及脚本启动的本机临时 MySQL 8.0.46。单进程、消费并发 2、每次接收 1 条、排队期限 10 秒。发布间隔 500 毫秒，单批时间预算 100 毫秒，逐条等回执。只改变每批条数上限。每组预热 4 个，按 1/4/8 递增，再跑 3 轮各 12 个，另测暂停消费者后积压 6 个。下表分位只取中间 36 个，单位为毫秒。

| 单批上限 | 完成 / 未启动 / 超时 | 完成数每秒 | 受理 P95 | 发布 P95 | 排队 P95 | 执行 P95 | 端到端 P95 | 6 条恢复后清空 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [1](batch1.json) · [逐条](batch1.jsonl) | 36/0/0 | 1.90 | 120.6 | 6083.9 | 6093.1 | 85.7 | 6164.0 | 817.9 |
| [8](batch8.json) · [逐条](batch8.jsonl) | 36/0/0 | 6.70 | 170.8 | 1548.0 | 1881.4 | 96.1 | 1940.4 | 750.2 |

1/4/8 并发的端到端最大值，单批 1 条为 465/1956/4063 毫秒，单批 8 条为 155/804/1104 毫秒。12 并发三轮提交后清空分别为 6.18/6.18/6.20 秒和 1.99/1.43/1.43 秒。单批 1 条时平均发一条约 14 毫秒，发布 P95 却超过 6 秒，主要时间花在等待下一轮发布。现有默认 8 条已经缓解瓶颈。受理 P95 反而增加约 50 毫秒，不声称各环节都提速。两组运行时有其他本机测试负载，样本不足以单独归因该差异。

两组各有 59 个确认、59 个完成，队列与执行计时也各有 59 条。排队累计 169.764 → 51.160 秒，执行累计 4.094 → 4.955 秒。Hikari 连接获取最大约 34 毫秒，两组超时均为 0。没有连接池耗尽的证据，未据此调整池大小。

## 合成 HTTP 上游与独立 Worker

[分进程结果](split.json) · [逐任务样本](split.jsonl) · [执行脚本对应的用例](../../../backend/src/test/java/cn/edu/whu/zhizhida/middleware/SplitRuntimeIT.java)

1 个 API JVM，固定批次 8，单 Worker 两个执行槽，排队上限 90 秒。模型由本地 HTTP 服务响应，每任务一次 ACTION 和一次 FINAL，FINAL 延迟 600 毫秒。修正了夹具对新版开场协议的识别，按输出阶段匹配。两档各预热 2 个，然后各并发 8 个。下表 P95 为毫秒，样本小于 20 时最近秩 P95 就是最大值。

| Worker | 完成 / 未启动 / 超时 | 完成数每秒 | 上游并发峰值 | 受理 P95 | 发布 P95 | 排队 P95 | 执行 P95 | 模型合计 P95 | 端到端 P95 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 8/0/0 | 2.03 | 2 | 88.4 | 896.4 | 3076.1 | 724.2 | 643 | 3756.4 |
| 2 | 8/0/0 | 3.75 | 4 | 79.1 | 814.3 | 1335.4 | 742.8 | 643 | 2060.8 |

单任务执行时间变化很小。并发槽从 2 增到 4 后，更多任务可以较早开始。额外保持 4 个 Worker 模型请求和 2 个同步 API 请求时，共享上限为 6，第 7 个请求在进入上游前收到 503。未调整线上共享上限、队列期限或模型预算。

### 同一时刻强制结束测试 Worker

在两个模型请求已抵达合成上游而尚未返回响应体时，强制结束测试 JVM。API、数据库和消息服务继续工作，启动新 Worker，等 30 秒租约自然到期，未修改数据库时间。对照同一任务的两次采样，代次 1 为首次持有，2 为接管，3 为终态失效处理。

| 被中断的任务 ID | 检查点 | 首次与最终尝试数 | 结果 | 总时间 | UNKNOWN | 提交 |
| --- | --- | --- | --- | ---: | ---: | ---: |
| 4f1cb567-60fd-492f-bfcf-731ebacaf573 | MODEL → VALIDATE | 1 → 3 | ACTION 仍有预算，重新取证后生成成功 | 32.238 秒 | 1 | 1 |
| 4d396cfb-0c49-411b-830a-2501fe4b0be0 | MODEL → MODEL | 2 → 2 | FINAL 已发送，依照原有单次约束以 RUN_BUDGET 停止 | 31.519 秒 | 1 | 0 |

最初的测试假设 FINAL 也可重发。检查 [RunAttemptLedger](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunAttemptLedger.java) 和原有预算测试后，保留单次约束。外部调用可能已经发生，不能把未知记成免费，也不能借用修复次数。用户要再次生成需显式新建命令。此处验证的是业务提交幂等，无法保证模型服务只收到一次请求。

- 模型故障单独注入。非法 ACTION 尝试修复后仍不合规，返回 MODEL_ACTION_INVALID。ACTION 收到一次 HTTP 504 后出现 model.retry_scheduled，累计 3 次模型请求并成功提交。FINAL 收到同样的 504 直接失败，2 次请求、0 提交。注入的是网关超时响应，未模拟 TCP 读超时。
- 4 路在途请求中取消 1 个，终态 CANCELLED、提交 0 次，另 3 个各提交 1 次。SSE 首连 1/2 并发的 P95 为 334/1006 毫秒。4 个并发客户端分别首连并携带 Last-Event-ID 重新连接，4/4 按序读回下一阶段，整个两次连接 P95 为 2024 毫秒。未出现重复序号或内部推理标记。首轮连续复用同一账号触发每人 3 连接的 429，后续让前两档用不同账号，每人最多 3 次连接。仍保留原有限额和 1 秒轮询。
- [检索并发与向量故障](search.md) 单独计时，每版 168 次 HTTP 请求，健康时 8 并发改后 24/24 混合，P95 为 659 毫秒，吞吐 12.09 次/秒，低于此前 13.23。pgvector 拒绝连接时，4 并发故障回退 P95 从 572 降到 372 毫秒。最后收窄推理许可范围后另跑 9 次真实 BGE 请求，全通过。未对这一最后调整再跑 508 篇全量对照。MCP 的 2.5 秒期限短于向量库的 3 秒连接或读取期限，网络黑洞或慢查询仍可能先触发调用端超时。

## 真实生成模型，仅列历史参照

下表摘录自此前的本机 DeepSeek 开场压测，每组 3 轮各 12 个任务。该批次原始样本未随项目归档，无法用本目录脚本重算。本次没有重测 DeepSeek，不能将上方 Mock 或合成 HTTP 的改善外推到付费模型。

| 发布批次 | 成功 | 启动前排队超时 | 发布 P95 | 成功任务端到端 P95 |
| --- | --- | --- | ---: | ---: |
| 1 | 26/36 | 10 | 5.96 秒 | 11.38 秒 |
| 8 | 26/36 | 10 | 0.94 秒 | 11.80 秒 |

当时发布缩短但成功率未变。缺少同轮模型与领取细分，不能归因为单一瓶颈。若再测真实生成，先按未启动比例和模型耗时拆开，检查供应商限制和共享容量，再考虑调整并发。直接放宽队列期限会延长等待，无法增加处理能力。

## 如何读指标与复跑

1. HTTP 受理按客户端墙钟。发布按首条 Outbox 从创建到数据库确认。排队按任务创建到首次领取，通常包含发布等待。执行按首次领取到终态更新，包含退避与接管。端到端为创建到终态更新。各列 P95 不相加。吞吐按完成数除以各轮墙钟之和，包含客户端轮询。Mock 每 50 毫秒检查数据库，合成组通过 HTTP 查询终态。
2. 按 [RunObservation](../../../backend/src/test/java/cn/edu/whu/zhizhida/middleware/RunObservation.java) 的 id 查询 run.outbox.publish、run.claimed、run.model_started、run.model_returned 或 run.model_failed、run.tool_recorded、run.finished，结合 epoch 与 attemptId，再核对事件序号与 turn.committed。模型耗时为已知尝试的 elapsed_ms 之和。此次开场未调用工具，工具次数为 0。未取得独立的 SQL 查询 P95，数据库侧依据事务与锁回归、连接池指标和终态记录判断。
3. [终态计时](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunCommit.java) 用数据库时间，在事务提交成功后才写入 Micrometer。计时点在事务内写完事件后，不含物理提交和客户端轮询。zhizhida.run.duration 记录总时间，新增 queue.duration、execution.duration 和 never.started 均在 zhizhida.run 前缀下，按状态区分。未领取的任务只计总时间和未开始次数，两个分段保留空值。zhizhida.outbox.publish.duration 是单次发布动作的时间，与包括轮询等待的发布列口径不同。
4. 运行条件见 [中间件脚本](../../../scripts/verify-middleware-live.mjs)。在项目根依次执行以下 PowerShell 命令。故障套件本次按 12 个场景和新增 1 个并发场景分两次验收，当前 --phase4 默认全选。不要将测试连接指向开发数据库。

```powershell
node scripts/verify-run-retry-live.mjs --phase4
$previous = $env:BENCHMARK_PUBLISHER_BATCH_SIZE
try {
    foreach ($batch in 1,8) {
        $env:BENCHMARK_PUBLISHER_BATCH_SIZE = "$batch"
        node scripts/verify-middleware-live.mjs --offline --benchmark
    }
} finally {
    $env:BENCHMARK_PUBLISHER_BATCH_SIZE = $previous
}
node scripts/verify-middleware-live.mjs --offline --split-load
node scripts/evaluate-global-token-budget.mjs --phase4-search
node scripts/phase4-report.mjs
node --test scripts/phase4-report.test.mjs scripts/phase4-search.test.mjs
```

故障输出在 backend/target/mq-acceptance 下。压测在 backend/target/middleware-live 每次建立独立子目录。重算新结果时，将各次 middleware-benchmark.json 与 observations.jsonl 按批次分别命名为 batch1 或 batch8 加原扩展名，分进程组将 split-runtime-load.json 与 observations.jsonl 命名为 split.json 与 split.jsonl。放入同一新目录并作为 phase4-report.mjs 的参数。省略参数重算本次归档。脚本选取的单测可能重合，不能跨轮相加。发布组最终配置通过 74 条单测，分进程组 14 条，两组各自的集成测试通过。
