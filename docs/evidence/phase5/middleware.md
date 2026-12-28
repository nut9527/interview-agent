# 第五阶段 · 默认中间件联合回归

2026-12-25，Windows 本机，15:05:29 至 15:27:42（UTC+8）。**首次执行 211 通过，4 项条件跳过，1 项启动报错。第 5 组经两处测试夹具修复后定向通过，按用例合并为 212 通过、4 项条件跳过。** 未重跑前 4 组。结果与全量后端、专项故障验收有重叠，不应相加。

## 复现条件

使用源码副本和项目内 Maven 缓存，启动前核对后端源码及脚本。使用 Node.js 24.18.1、JDK 21、Maven、本机 MySQL Server 8.0.46 的 `mysqld`、`mysql`、`mysqladmin` 和已有 Docker 镜像 `redis:7.4.2`、`apache/rocketmq:5.3.2`。脚本不下载镜像，Maven 以 `-o` 离线运行。未加载个人配置，模型为 Mock，未调用付费模型。

在项目根目录运行 `node scripts/verify-middleware-live.mjs --offline`。本轮将 `IT_MYSQL_PORT` 设为 13317，`RUN_REAL_AGENT_EVAL`、`RUN_BROKER_FAULT_TESTS` 和 `RUN_PHASE4_FAULTS` 均为 `false`，清空模型密钥。临时目录和 Java 用户目录设在副本内，Java 选项含 `-XX:-UsePerfData -XX:ActiveProcessorCount=3`。脚本先启动临时中间件，再依次完成 1 组打包和 4 组 Failsafe 验证，每组限时 300 秒，定向验证关闭 JaCoCo。

| 分组 | 通过 | 条件跳过 | Maven 耗时 | 检查范围 |
| --- | ---: | ---: | ---: | --- |
| Surefire 与打包 | 122 | 0 | 1 分 47 秒 | 16 个测试类，包括 2 项真实中间件测试，核验独立 Redis 客户端共享窗口、未确认的 MQ 消息重投。 |
| 面试、题库与额度 | 51 | 0 | 1 分 42 秒 | 训练来源 9，持久化任务与并发提交 33，题库 6，额度 3。 |
| 资料导入和消息 | 23 | 0 | 1 分 47 秒 | 导入 7，索引生命周期 6，共享文件和真实 MQ 10。 |
| 应用及故障 | 15 | 4 | 3 分 42 秒 | 14 项应用测试和 1 项降级测试通过，含题目下架及版本改变后拒绝使用旧快照。 |
| 分进程启动与重启（定向复验） | 1 | 0 | 1 分 35 秒 | 单项耗时 85.00 秒，另计重新打包 1 分 19 秒。 |

首组编译期间同步了后端 Failsafe 总超时预算配置。4 组 Failsafe 在其后启动，中间件脚本的 300 秒分组上限保持不变。

## 第 5 组失败与修复

1. 首次运行第 5 组耗时 11.708 秒，Windows 创建 API 子 JVM 时返回 `CreateProcess error=206`。报告中类路径包含 231 段，共 32,574 个字符，加上其余 JVM 与应用参数后命令过长。将 `-cp` 与转义后的类路径移入 JUnit 临时目录内的 JDK 参数文件，避免将完整类路径直接放进启动命令。
2. 首次定向复验用时 49.063 秒。API 成功启动，Worker 报告预选端口 58160 已被占用。测试原先由父进程先绑定再释放空闲端口，子进程启动前存在竞争窗口。改为子进程通过 `--server.port=0` 直接绑定系统分配的端口，启动完成后将实际端口写入实例专属临时文件，父进程读取后再检查就绪状态。
3. 第二次定向复验通过。两次定向复验均重新创建隔离集群，沿用离线入口，仅在副本临时限定 Maven 为 `-DskipTests package` 和 `-Dit.test=SplitRuntimeIT#apiQueuesWithoutWorkerThenIndependentWorkerExecutesAndCanRestart failsafe:integration-test failsafe:verify`，完整复现可运行上述默认入口。修复只涉及测试代码。定向 Spotless 在该文件上仍报告既有导入和排版差异。在临时副本比较格式化结果，新增及变更行与格式化结果一致，保留了其余代码原有格式。

## 关键观测

- **Redis 限流与缓存隔离。** [两个客户端](../../../backend/src/test/java/cn/edu/whu/zhizhida/middleware/MiddlewareLiveTest.java)用 8 个线程共发出 40 次限流请求，同一 60 秒窗口放行 10 次，超额拒绝没有延长窗口。应用测试对 8 MiB 的缓存 Redis 施压至出现淘汰，另一台频控 Redis 的计数仍是预置值 99，剩余期限未增加，后续两次提交依次返回 HTTP 202 和 429。
- **知识导入和消费恢复。** 真实 Broker 验证业务提交后未 ACK 可重投，同一导入没有重复解析。资料删除后收到索引消息只移除向量。共享文件测试覆盖租约过期换代、旧执行者不可提交、取消任务不可复活。
- **[独立 API 和 Worker](../../../backend/src/test/java/cn/edu/whu/zhizhida/middleware/SplitRuntimeIT.java)。** 无 Worker 时，面试任务保持 `ACCEPTED`，导入任务保持 `QUEUED`。启动 Worker 后任务完成，Worker 对演示登录接口返回 404。正常停止 Worker 后再次提交，重新启动 Worker 后第二批任务也完成。这组未做强杀或吞吐压测。
- **[条件跳过的 4 项](../../../backend/src/test/java/cn/edu/whu/zhizhida/middleware/MiddlewareApplicationIT.java)。** 默认入口不开启停库、全局容量不足、Broker 重启、Proxy 重启四项故障测试。4 项均在另行运行的 [RocketMQ 故障验收](rocketmq.md) 中通过，那里使用独立 MySQL 8.4 容器及单独测试配置。

## 核对与清理

对照 [测试分组](../../../scripts/verify/verify-middleware.mjs) 与独立构建目录下的 Surefire、Failsafe XML，逐组核对 Maven 汇总。原始报告包含运行环境信息，仅保留本页的脱敏统计。三次运行均由脚本关闭独立 MySQL、清理数据库目录和容器。逐次按本轮资源标签和临时卷名称复查，未遗留测试容器、网络或卷，端口 13317 已释放，定向脚本已移除。
