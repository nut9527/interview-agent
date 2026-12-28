# 第五阶段 · 投递前工程联合回归

2026-12-25，Windows 本机，时间均为 UTC+8。以 `main` 的 `2750a6aefe15` 和当时工作树为输入。**本次没有调用付费模型，没有改简历，没有暂存、提交或推送。** 面试生成使用 Mock，检索另用本地 BGE，消息、数据库、Redis 和浏览器按表中范围实际运行。历史供应商数据仅作离线复算。

## 验证结论

**最终后端构建、原有两项覆盖门槛、前端、脚本和浏览器主流程通过。格式检查还未通过，未完成正式发布验收。** 详见[逐类测试、覆盖率与失败记录](verification.json)和[候选文件清单](payload.tsv)。

| 检查 | 最终结果 | 说明 |
| --- | --- | --- |
| 后端单元测试 | 1,486 通过 / 14 条件跳过 / 0 失败 | 1,500 项，含本轮新增的 144 项 |
| 后端集成测试 | 380 通过 / 30 条件跳过 / 0 失败 | 410 项，普通构建与额外开关测试分别统计 |
| JaCoCo 行、分支 | 14,463/15,513 = 93.23%，7,802/9,540 = 81.78% | 两项要求均为 80%，分支由首个完成集成的版本提升约 4.97 个百分点。代码有变动，分母同步列出 |
| 工具脚本、文档、MCP | 447/447 | 当时按三个目录的顶层文件执行，`--test-concurrency=3`。当前复跑用 `node scripts/test-scripts.mjs`，包含子目录中的脚本测试 |
| 中间件 | 212 通过、4 条件跳过 | [常规 5 组](middleware.md)最后一组单独复验。另跑 [14 项故障实验](rocketmq.md)，不累加 |
| 本地检索 | 公开正例 48/48 首位命中，3/3 负例为空。追加合成资料后重启重算 0 | [公共与全局库回归](rag.md)、[消融与 91 题诊断](diagnostics.md)。合成小集 P03 排名回落一位，Recall@6 不变 |

15:30:51–15:39:42，独立副本运行 `node scripts/verify-backend.mjs --offline`，进程退出码 0，使用本机 MySQL 8.0.46 临时空库和端口 13347。验证进程设置 `-XX:ActiveProcessorCount=4 -XX:TieredStopAtLevel=1 -XX:ReservedCodeCacheSize=256m -XX:-UsePerfData`。主构建执行后端全部 372 个源文件与 269 个测试文件的编译。核对该副本与清单中的后端文件零差异。此前独立的 `--integration-only` 复跑 410 项同样无断言失败，沿用旧单测数据时覆盖率仍未过。

初次 Node 检查暴露 5 份文档缺失链接，修完后又遇到历史实验的代码指纹差异，第二次为 443/444。修订[历史复算](../../../scripts/eval/interview/history/history-study.mjs)后保留原始摘要的固定哈希，归档使用当时指纹，实跑另按[版本记录](../history-study/source-baseline.json)校验当前 6 份源码。按[原复跑命令](../history-study/README.md)执行 381 项定向 Java 测试和 `--check`，322 条、1,288 次探针、消息及汇总一致。`node scripts/scope-audit.mjs --check --build offline-study-long` 通过。最终 Node 数量增加也包含本报告新增的 Markdown 文件检查。

同一修订内按依赖范围复验。最终 JAR 再跑第一阶段 24 个浏览器检查和空目录 35 条资料校验，前后两次均通过。演示、六轮接三轮、首次迁移、容器冒烟及消息故障等先行项目没有在最后一次打包后全部重跑。检索排序修改后重跑两套 Docker 检索实验，Windows 分进程用例修复后只重跑受影响组。没有同一冻结镜像的全链路验收。

## 交付范围

- [初始盘点与敏感信息检查](audit.md)按文件展开了 126 份已修改和 1,041 份未跟踪文件。初始候选为 2,100 份、57,295,835 字节。未跟踪内容包含业务代码、测试、三份 SQL 和大量实验依据。只取 HEAD 无法复现这次结果。
- 本轮结束时共 134 份已修改、1,064 份未跟踪，未暂存。候选共 2,123 份。为避免摘要自引用，`payload.tsv` 排除本目录 12 份报告文件，记录其余 2,111 份、57,382,539 字节。第一列 `=`、`M`、`??` 代表与基线一致、工作树修改和新增未跟踪。第二列 `1` 表示相对本轮开始的字节发生变化或新增，共 39 份。私人规划文件不在候选内。
- 对清单各行按相对路径的 Unicode 码点排序，依次拼接小写 SHA-256、两个空格、路径和 LF，UTF-8 编码后求 SHA-256，结果为 `1f549757f2f0653bf8292b495f15f6e061de7971978a08586e40b28a130c0e5f`。使用原始字节，换行转换会改变指纹。可在全新副本运行 `node scripts/release-candidate.mjs create phase5-local`，再执行 `node scripts/release-candidate.mjs verify outputs/release/phase5-local` 核对包含报告的导出包。ID 必须未占用。
- [配置与迁移清单](config.md)记录默认链路、可选功能、向量维度、Compose 透传范围和旧库风险。[升级探针](migration.md)附 Java 源码。
- [格式门禁](style.md)仍有 122 份 Java 和 12 份前端文件不合规。本轮没有对现有改动做批量格式化。`git diff --check` 只检查空白问题，不能代替这两项检查。
- [CI 工作流](../../../.github/workflows/verify.yml)用于确定本轮检查范围。没有调用线上 Actions，也没有修改[发布登记](../../../contracts/release-v1.0.json)或重新验收真实模型。状态保留 `EVIDENCE_INVENTORY_ONLY`、`CANDIDATE_NOT_ACCEPTED`、`PENDING_FINAL_FREEZE`。

## 发现和修复

| 现象 | 处理 | 如何验证 |
| --- | --- | --- |
| `1/` 与 `date/` 只受本机 Git 排除规则保护。前端 Docker 会拷入整个上下文，后端会复制资源目录 | 仓库根固定忽略这两个目录。前后端构建上下文排除常见环境文件、密钥和证书，后端另外排除本地 Spring 配置 | 对照 Git 与白名单清单，检查副本没有私人资料和真实环境文件。运行时挂载仍要单独控制 |
| [导出器](../../../scripts/release-candidate.mjs)把 `docs/.ENV.local`、`backend/src/main/resources/APPLICATION-LOCAL.yaml`、`scripts/probe.pyc` 判为可交付 | 排除规则统一忽略大小写，排除 Python 编译文件和编辑器交换文件。环境文件例外只给根目录 `.env.example` | [导出回归](../../../scripts/release-candidate.test.mjs)实写合成文件、核对清单，另查私钥、目录链接、篡改和拒绝覆盖，10/10 通过 |
| 脱离原工作树首次运行 Node，435 项中 430 通过，5 项失败 | [质量实验](../quality-study/README.md)、[跨分支实验](../scope-study/README.md)及[协作实验](../material-agent/README.md)等 5 份文档中 24 处链接依赖个人材料或本机运行目录。改用候选内证据或标明本机记录 | 副本不复制缺失资料，保留文档测试原有断言，复跑全套 |
| 512 维 BGE 手工部署说明混用 384 维个人表示例。空目录测试只抽查部分来源 | 修订[环境样例](../../../.env.example)，区分默认布局与实验开关。[全局库验收](../../../scripts/verify-global-library-live.mjs)新增清单去重和全部 ID 对照 | 独立空目录起库，接口返回 35 个 ID 与清单完全一致。试扫、去重、同步、更新、重试、预览及 MCP 站内链接通过 |
| 全部集成测试共用一台 JVM。原 300 秒限制到时继续有测试进度，却被 Failsafe 终止 | [后端 POM](../../../backend/pom.xml)把整个 fork 的预算改为可配置的 `zhizhida.it.fork.timeout.seconds`，默认 600 秒。JUnit 普通测试方法另设 300 秒默认上限 | 原有断言、测试选择、行覆盖与分支覆盖 80% 门槛均保留。见下方失败时间线 |

## 运行环境和顺序

1. Git 2.55.0.windows.2、Java 21.0.12、Node.js 24.18.1、pnpm 9.15.9、Chromium 158.0.8127.18。项目内 Maven 与 pnpm 缓存已预热。复用本机浏览器和 Docker 镜像，未向外部模型发送数据。空缓存首次拉依赖和镜像不在本次验证范围。
2. 在 Git 工作树执行 `git --no-optional-locks -c core.excludesFile=.gitignore status --porcelain -uall`、`node scripts/release-candidate.mjs list`、`node scripts/api-contract.mjs check HEAD`、`node scripts/release-status.mjs check` 和格式检查。把已跟踪文件与不受忽略规则限制的新文件按原始字节复制到全新目录，和白名单双向核对。另复制项目缓存到隔离路径。开始时没有 `.git`、`1/`、`date/`、`.env`、`target/`、`dist/`、`node_modules/`、`outputs/`。后续只同步调整的代码、配置与文档，另在需要的步骤生成测试数据。
3. 隔离进程设置 `AI_PROVIDER=mock`、清空两类模型密钥、关闭 Corepack 联网和浏览器下载。前端在 `frontend` 运行 `pnpm install --offline --frozen-lockfile --store-dir <副本缓存> --package-import-method=copy`、`pnpm lint`、`pnpm test` 和 `pnpm build`。安装复用 311 个包，下载 0 个。安装时有 Node 的 `DEP0169` 弃用提示。
4. 临时 MySQL 8.4 仅绑定回环地址，数据目录使用 tmpfs，测试账号限独立库，开启 `log_bin_trust_function_creators` 供故障触发器使用。按工作流指定 `IT_DATABASE_URL`、`IT_DATABASE_USERNAME`、`IT_DATABASE_PASSWORD`。两套临时 Redis 7.4.2 用 26379 和 26380。浏览器组共用 13308、16379、18080、15173，依次启动，每组独立数据。RocketMQ 故障组与常规组使用自己的临时资源。
5. 在 `backend` 目录执行 `mvn -o -B -ntp verify`，兼容套件为 `mvn -o -B -ntp -f compatibility/langchain4j/pom.xml test -Dmaven.repo.local=<副本根>/.m2/repository`。Docker Compose 在副本运行 `docker compose --env-file .env.example --profile "*" -f docker-compose.yml … config --quiet`，依次不叠加、叠加 split、叠加 middleware、依次叠加 middleware 与 split。后两文件名分别为 `docker-compose.middleware.yml` 与 `docker-compose.split.yml`。
6. 真实模型和需要操作者数据的专项保持关闭。执行 `node scripts/scope-report.mjs --check`、`node scripts/offline-study.mjs --archive`、`node scripts/eval/interview/history/history-study.mjs --archive`，三项均通过。归档显示历史错段拦截 106/120 → 115/120，不能据此推断本轮实时成本或缓存命中率。

## 后端失败时间线

- 14:46:56–14:57:14，首轮与其他构建并行，单元 1,356 项中跳过 14。集成执行至知识库组时 fork 超时。报告记录 268 项、5 跳过，错误和断言失败都是 0。进程仍有输出，未完成部分不计通过。
- 14:58:25–15:06:02，降低并发并给验证进程加 `-XX:TieredStopAtLevel=1 -XX:ActiveProcessorCount=4`。单元结果相同。集成报告 332 项、8 跳过、6 错误、1 失败，再次触发 300 秒上限。此时 JVM 明确报告 `Out of space in CodeCache for adapters`，导致 `KnowledgeIndexLifecycleIT` 无法装载上下文。另有 `KnowledgeIT.capacityUsesCurrentReadWhenAnOuterTransactionAlreadyHasASnapshot` 等待事务快照 10 秒失败。没有单独证据把该等待失败归因于代码缓存。
- 15:07:04 起，在全新 MySQL 8.4 空库重新运行修复后的整套构建。本轮验证进程另加 `-XX:ReservedCodeCacheSize=256m`，保留上述两个本机参数。没有把这些 JVM 优化参数写入生产配置。
- 15:21:20，MySQL 8.4 完成 410 项集成测试，其中 380 通过、30 条件跳过。`KnowledgeIndexLifecycleIT` 6/6、`KnowledgeIT` 9/9，原失败全部恢复。构建最后在覆盖率检查处失败。行覆盖 14,200/15,505（91.58%），分支覆盖 7,325/9,536（76.81%）。此前补跑的 Redis 和 pgvector 专项未并入本次覆盖率。
- 15:18:53 起，另一个目录更深的副本运行修复后的 `node scripts/verify-backend.mjs --offline`。此时已加入公共检索 2 项回归。1,358 项单测出现 1 项错误、14 跳过。`InterviewRunConfigurationTest` 启动跨进程指纹探针也触发 Windows 的 206 错误。改用 `@TempDir` 和 JDK 参数文件，保留原有四次子进程比对。首次定向复核在只复制后端的临时目录中执行，指纹探针通过，同类另 2 项模板测试找不到历史清单。最终构建补齐候选中的 docs，不从本机私有目录借用文件。
- 对上一步的长路径副本单独运行 `node scripts/verify-backend.mjs --offline --integration-only`，保留该次单测失败的原始记录。该次 410 项集成仍为 380 通过、30 跳过，复用旧单测数据时分支覆盖率未过。最终使用含全部测试和历史清单的工作副本、隔离本机 MySQL 8.0.46 重新运行完整 `node scripts/verify-backend.mjs --offline`，未复用之前的测试覆盖率。Maven 启用 JaCoCo 的两次采集均为 `append=false`。

## 为何增加这些用例

- 同时交换资料标题顺序并加入跨商品、跨渠道、否定和歧义负例。首测发现“线上订单我翻了三页”能识别，“翻了两页”匹配失败。[别名规则](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewBranchAliases.java)只扩充页数中的汉字“两”。其他限制保持，包含“线上商品我翻了两页”仍不可当作订单证据。[适用性回归](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewBranchApplicabilityTest.java)不计入历史独立题集。
- 新增全局库生命周期、向量代际、导入与索引通知分配、无效消息隔离、公开资料元数据和链接校验。向量模拟测试曾因结果集读取次序错误失败，修复夹具后与全局库生命周期测试合计 8/8。真实 pgvector 持久化和两套混合检索另外验证。
- 新增独立复核候选、引文约束、撤销授权、跨用户及历史版本失效的测试，并校验 Token 账本中缺失、负数、整型极值和命中拆分不平衡的处理。只计算 JaCoCo 实际命中的分支。没有排除低覆盖类、合并其他专项的覆盖数据或降低检查比例。

最终检查只保留汇总、断言和文件指纹。临时凭据、完整控制台日志、测试账号、原始数据库及包含环境变量的报告不进入交付。原有工作目录、历史报告和开发服务均予保留。

## 条件测试的去向

| 主构建条件跳过 | 额外执行或保留原因 |
| --- | --- |
| 单测 14 | 5 项 Redis 保护和 1 项个人向量库另启。`MiddlewareLiveTest` 的 2 项见[中间件报告](middleware.md)。消融和诊断各 1 项见[独立复算](diagnostics.md)。其余 4 项为供应商接入、业务回答、预检、知识问答，均未开启 |
| 集成 30 | `KnowledgeMqIT` 3、`MiddlewareApplicationIT` 17、`RocketDiagnosticsIT` 2、`SplitRuntimeIT` 3。标准组实跑知识消息和独立 Worker，涉及破坏性故障的用例仅在临时集群运行。未另开压测和基准两组。另 5 项由分支生成、真实决策、工具选择、材料评测和供应商生命周期等专用变量控制，保留关闭 |

各组可能重叠。标准组 4 项条件跳过对应故障专项，不能把专项通过数再加回主构建。离线档案复算不等于重新执行供应商生成。

## 专项实测

| 环节 | 本轮结果 | 复跑入口 |
| --- | --- | --- |
| 配置、契约与登记 | 4 种 Compose 解析均通过。OpenAPI 快照、生成的类型、与 HEAD 的兼容检查通过。登记自检成功 | 见上文工作树命令。Compose 解析不启动服务 |
| 前端 | ESLint 零警告门槛通过，140/140 单测通过，两份 tsconfig 类型检查及 Vite 8.1.4 生产打包通过 | `pnpm lint`、`pnpm test`、`pnpm build` |
| LangChain4j | 独立协议兼容套件 45/45 | `backend/compatibility/langchain4j/pom.xml` |
| 演示入口 | 8 个检查点。匿名分支对照、演示空间、三轮持久化、刷新不重发、复盘和真实 SSE 连接通过 | `node frontend/scripts/verify-demo-browser.mjs --ci-services`，仅在 `CI=true` 且预先创建专属回环 MySQL 和 Redis 时使用 |
| JD 到复练 | 7 个检查点。六轮后再练三轮、刷新、390px 页面、资料出题、切换账号通过。模拟 503 后回答保留且数据库未新增 | `node scripts/verify-closeout-browser.mjs`，独立构建、临时 MySQL |
| 四组业务流程 | 24 个检查点。面试、训练、知识库与跨账号隔离全部通过，日志抽查没有私有标记 | `node scripts/verify-phase1-browser.mjs`，MySQL 与 Redis 为独立容器 |
| 升级与空目录 | V53 → V56 共 3 条增量，7 表 7 外键，重跑 0 条，旧记录保留。内置资料 35/35 | [迁移验证](migration.md)、`node scripts/verify-global-library-live.mjs` |
| 协调与个人向量库 | 5 项 Redis 调用保护与 1 项 pgvector 真实持久化通过。PostgreSQL 17.11、pgvector 0.8.7，18 次本地合成 HTTP 嵌入 | 新建测试库 `agent_vector_test` 并安装 vector 扩展，传入临时端口和口令。`RUN_MIDDLEWARE_TESTS=true`、`RUN_PGVECTOR_ACCEPTANCE=true` 配合 `mvn -o -Dtest=AiCallGuardRedisTest,PgvectorAcceptanceTest -Djacoco.skip=true surefire:test`。仅该补测独立于主覆盖率统计，原拉镜像脚本未调用 |
| 消息故障 | 14/14。双 API 同一开场请求重放 8 次只提交一次。首次通知丢失、代理与 Broker 重启、死信均验证 | [RocketMQ 故障记录](rocketmq.md)。`--phase4` 包含 CI 常规 9 项，不能重复累计 |
| 公共库和全局库 | 见[两套 BGE 和 MCP 实测](rag.md)。原 35 条内置资料与追加 1 份合成笔记的结果分开记录 | `node scripts/verify-public-rag-docker.mjs`、`node scripts/verify-global-library-docker.mjs --full` |
| 容器运行时 | 本地 Temurin 21.0.13 JRE 挂载生产 JAR 及 Healthcheck。首次只连接 MySQL，缺少协调 Redis 导致未就绪。加回协调 Redis 后原进程探针返回 200。Nginx 1.27.5 的 `nginx -t`、`/healthz`、首页及首页文件哈希核对通过 | 后端与升级库共享本轮容器网络命名空间。前端用本机现有 Nginx 运行时、只读挂载 dist 和 nginx.conf，验证静态入口。没有通过 Nginx 代理进行浏览器回归 |

原 Dockerfile 的构建阶段会拉取依赖，本机缺少前端基础镜像的原始标签。为保持离线，未执行 CI 的两次原版 `docker build`，也未以完整 Compose 集群启动。上表的容器验证只针对本次宿主机离线构建的产物和已有运行时。没有据此认定镜像可从空缓存重建。

## 复现中发现的其他问题

- 启动器原来把一次完整 Maven 调用的总时长也限制为 300 秒。现在[本地入口](../../../scripts/verify-backend.mjs)在全量构建使用与后端 CI 相同的 20 分钟总上限，连续 300 秒没有子进程输出就终止，定向多阶段脚本每阶段仍限 300 秒。外层心跳不重置静默计时。[子进程测试](../../../scripts/dev.test.mjs)覆盖持续输出、静默、绝对超时及取消，19/19 通过。
- Windows 下，深层副本里重复出现的本地依赖路径导致 `javac` 或子 JVM 无法启动。[检索诊断脚本](../../../scripts/evaluate-reference-retrieval.mjs)与[独立进程测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/middleware/SplitRuntimeIT.java)改为传 JDK 参数文件。文件只放本次测试目录，路径按 JDK 引号规则处理。 分进程测试在修复启动参数后还遇到预选端口被占用。改成子进程直接绑定端口 0，回写实际端口，再核对就绪和任务执行。
- 在 35 条内置来源之外加一份合成笔记，原检索按正文把它排到第一，随后其他来源的摘要凭“队列”等通用词获得额外分数，将完整同名笔记挤出前三。[公共检索](../../../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/PublicReferenceSearch.java)现在仅在已满足证据条件的候选中将完整标题匹配排在前面，其余沿用原分数。同名但缺证据仍拒绝，新增[回归测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/knowledge/PublicReferenceSearchTest.java)。该改动只涉及公共来源排序，个人资料的 Recall@6 与正式面试模型均单独评价。
