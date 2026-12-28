# A1 整场演练与回答恢复

2026-12-26 在 `6c63337` 加本轮工作区改动上验证。使用合成账号、岗位、简历、回答和参考资料，付费模型调用 0 次。[复跑条件与命令](../开发与验证.md#a1-整场与分进程演练) · [验证索引](README.md)

## 完成了多少场

| 部署 | 连续通过 | 核对任务 | 另一账号访问主场和复练 |
| --- | --- | --- | --- |
| 标准 Compose | 3/3 组 | 36/36 | 6 次均为 404 |
| API 与单 Worker 分进程 | 3/3 组 | 36/36 | 6 次均为 404 |

每组先用旧版岗位和简历开场，修订两份材料后新开一场，核对旧快照未动。新场开场加六次回答共 7 个任务。按复盘缺口创建训练，重复添加同一缺口仍是同一任务，复练开场加三次回答共 4 个任务。连同旧材料开场共 12 个，逐一检查成功终态、`TOOL`、`A1`、`phased-v2`、Mock 和唯一的 `turn.committed` 事件。核对复盘引文、原答、训练首问、前后对照与原场关联。每种部署在同一套临时服务中轮换新账号和浏览器上下文。

[浏览器用例](../../scripts/browser/phase1-interview.mjs)在桌面和 390 × 844 视口校验含换行的长草稿刷新、输入法组合键、清除再刷新与零发送。另一个标签页注入 `RUN_BUDGET` 失败回执，核对提示、保留原答且不自动重试，主标签推进后旧稿失效。中断首条 SSE 后按游标续读，第二次回答收到 202 后刷新，第三次在窄屏注入单次 503，手工核对后用原请求键重试。退出并重登、访问无效任务后仍能继续。

[CI 短流程](../../frontend/scripts/verify-demo-browser.mjs)另用一次性 MySQL、Redis 和数据库派发在本机执行。演示登录、编辑中刷新和三轮复盘通过，4 个任务均为 TOOL / A1。用同一构建再跑[原 B0 浏览器回归](../../scripts/verify-phase1-browser.mjs)，面试、训练、知识资料和账号隔离四组共 27 项检查通过。两项回归均不计入上表。没有在远端运行 CI。

## 进程故障与取证

- **独立检索**　两种拓扑各自将一份合成资料发布到 pgvector。按正文哈希核对已发布的向量，再在 MCP 服务内调用 `reference_search`，核对 `hybrid` 模式、标记词和站内来源。此检查独立发起，不能推断 Mock 面试会主动调用工具。
- **模型协议**　`InterviewActiveSearchIT` 与 `InterviewClaimBindingIT` 共 11 项通过。用受控模型响应和真实 MySQL 验证 ACTION 取证、回执、FINAL 校验与一次修复。普通追问的修复提示一度混入边界题条件，拆开后原集成断言通过。
- **强停与接管**　另跑 `node scripts/verify-middleware-live.mjs --offline --split-load`。本机合成 HTTP 上游、独立 API 与 Worker 进程下，强停 ACTION 后约 32.2 秒接管，最终只提交一次。强停 FINAL 后约 31.5 秒以 `RUN_BUDGET` 终止，未重发，提交 0 次。两项各有一笔 `UNKNOWN`。非法动作和 FINAL 504 均未提交，ACTION 504 重试后仅提交一次。四路 SSE 续读和在途取消通过。单 Worker、双 Worker 各 8/8 仅作功能检查，不能据此承诺容量。

## 构建与限制

[隔离配置](../../scripts/browser/a1-compose.mjs)沿用标准与分进程服务依赖，双 Redis、RocketMQ、BGE、pgvector、MCP 和 MySQL 使用本机镜像。只读挂载同一后端 JAR、前端 dist、当前 Nginx 配置和本地编译的嵌入服务。仅前端映射随机回环端口，应用位于内部网络。提高了测试账号配额、注册和提交频控上限，并给启动探活留出时间。并行启动期间观察到 Redis 初始化超时，随后就绪并完成演练。未验证干净镜像构建、生产限额或真实手机输入法。

| 标识 | SHA-256 |
| --- | --- |
| 后端 JAR | `002925147cf2f1a27dffbabe7155e2d4ecc914d61deed663ad42b6268b8678a8` |
| 前端 index.html | `05d67b22a1ca2004df7afbeca47b3b78c1f655a54759ab624f24a2c96b362303` |
| Mock 任务主模板 | `9554af75f2dc12a32eb9c016b740128f5dd20d9c8acdd5996f18d8fc8de82649` |

本机镜像 ID 前 12 位依次为 `mysql:8.4` / `a81d043930e5`、`redis:7.4.2` / `fbdbaea47b9a`、`apache/rocketmq:5.3.2` / `4a80ff5cd4b0`、`pgvector/pgvector:pg17` / `7d0a41464797`、`eclipse-temurin:21-jre` / `0b99b3376fbb`、`public.ecr.aws/docker/library/node:22.14.0-alpine` / `9bef0ef1e268`。本机设置 `A1_NGINX_IMAGE=zhizhida-frontend:acceptance-20261111` / `7a7b6779b0d4`，仅复用 Nginx 运行环境。脚本打印各镜像完整 ID。

**升级注意**　真实模型启用主张绑定时，追问修复文案会进入独立的 `claimBinding.templateSha256`。默认布局仍为 LEGACY，指纹从 `312f2a63…` 变为 `a78d3cb4…`。[配置测试](../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewRunConfigurationTest.java)确认旧配置会触发 `MODEL_CONFIG_CHANGED`。部署时先让旧任务完成，再同步切换 API 和 Worker。历史六轮完成 14/20 仍按[行为实验](behavior-study/README.md)原样保留，本次未测改动对真实模型完成率、语义正确率或费用的影响。
