# 第五阶段 · 配置与迁移核对

2026-12-25 在工作树核对，以 `2750a6aefe15` 为代码基线。这里只记录静态检查结果，未读取本机 `.env`、数据库内容或个人资料。动态构建、迁移和浏览器结果以第五阶段联合验证记录为准。

## 1. 哪种启动方式对应哪种能力

依据 [Spring 默认配置](../../../backend/src/main/resources/application.yml)、[启动器](../../../scripts/dev.mjs)、[配置样例](../../../.env.example)、[主 Compose](../../../docker-compose.yml)、[中间件覆盖](../../../docker-compose.middleware.yml)和[分进程覆盖](../../../docker-compose.split.yml)核对。下表假定没有额外环境覆盖。

| 入口 | 面试派发 / 知识任务 | 缓存和提交频控 | 资料与向量 |
| --- | --- | --- | --- |
| 单独运行 JAR，无 profile | database / local | 两者关 | MCP、全局库、向量均未启用。向量参数备用值为 384 维 |
| `node scripts/dev.mjs --mock-ai` | rocketmq / rocketmq | 两者开 | 托管本地 MCP 和公共检索，启用全局库。启用 BGE 另需[本地配置](../../启动与故障排查.md#混合检索) |
| 启动器另加 `--external-db` | database / local | 两者默认关 | 全局库仍默认开。指定外部 MCP 地址后，服务由操作者管理 |
| 标准 Compose 的 app 组合 | rocketmq / rocketmq | 两者开 | MCP、全局库、BGE 和 pgvector 默认开，嵌入维度 512 |
| 叠加 split | API 派发，Worker 领取、恢复 | API 开频控，Worker 关频控 | API 同步全局资料，Worker 关闭公共检索与全局库。两进程共享导入目录 |

- 表中“关”指题目缓存和提交限流开关。协调 Redis 仍是正常应用的就绪依赖。挂载本轮 JAR 时仅有 MySQL，探针未就绪并报告连接 Redis 失败。原进程补齐协调 Redis 后就绪探针返回 200。详见[外部数据库模式](../../启动与故障排查.md)。
- 模型默认为 Mock。`--mock-ai` 强制源码启动器选用 Mock。Compose 没有这个启动参数，运行时需核对 `AI_PROVIDER` 和最终配置。首次构建镜像与获取向量模型可能需要下载依赖，Mock 无法保证整个环境断网可装。
- [面试运行模型](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewRunModel.java)默认使用 `A1`、`phased-v2`、`LEGACY` 提示布局。循环策略、协议和提示布局分属三项设置。默认允许主张绑定，是否启用还取决于真实模型、内置模板和工具路由。Mock 联合回归不能证明真实模型评价质量。启用历史练习工具仍须用户授权。
- 双资料对照、读取对照结果、专项追问目标、独立复核、六轮项目深挖教学策略默认关闭。资料分析执行开关默认开，但[调度器](../../../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/KnowledgeMaterialAnalysisScheduling.java)还检查资料对照总开关。复核启用后普通对照的默认抽样比例为 10%，可能额外调用模型。
- 主 Compose 只消费显式映射的变量。`INTERVIEW_RUNS_PROMPT_LAYOUT`、`INTERVIEW_PROJECT_DEEP_DIVE_ENABLED`、`INTERVIEW_RUNS_CLAIM_BINDING_ENABLED`、`INTERVIEW_RUNS_MAX_ACTIVE` 及 `INTERVIEW_SSE_MAX_CONNECTIONS` 等只写进 `.env` 不会改变容器进程。需要时用覆盖文件同时更新 API 和 Worker，变更前处理在途任务，避免恢复时报 `MODEL_CONFIG_CHANGED`。[真实模型对照启动器](../../../scripts/phase2-runtime.mjs)的布局白名单仅到 `scoped_prefix`，`CONTEXTUAL` 和 `HISTORY` 的现有证据来自离线探针。
- Compose 前端默认监听全部网络接口。仅本机试用可将 `FRONTEND_BIND_ADDRESS` 限制在回环地址。源码启动器和 Compose 默认将 `date/` 中支持的资料提供给部署内登录用户。隔离副本不得携带该目录原文。停用共享可关闭 `AGENT_GLOBAL_LIBRARY_ENABLED`，核对空目录初始化时则保留开启。
- [内置清单](../../../backend/src/main/resources/reference-library/catalog.json)实际为 **35 个唯一 ID，25 个正文路径全部存在，10 条无独立正文，31 条含链接**。新环境按来源计数，旧环境记录的 508 篇属于带本地原文的历史快照。[扫描器](../../../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/GlobalLibraryScanner.java)先读内置清单再扫描目录。空目录和目录不可访问对旧文件缺失标记的语义不同。验证时创建独立空目录并使用独立库。公开项目之前复核[第三方原文来源](../../../backend/src/main/resources/reference-library/README.md)和再分发范围。

## 2. MySQL 版本与依赖

两个 Flyway 目录共 **56 条迁移，V1 至 V56 连续且无重号**。其中 55 个 SQL、1 个 [Java V17](../../../backend/src/main/java/db/migration/V17__backfill_job_list_fields.java)。同目录的 `JobListingFields.java` 是辅助类。将换行规范成 LF 后逐个比较，基线 V1–V53 内容一致，辅助类在 Git 对照中也无变动。新增三份 SQL 在盘点时均未跟踪，新版本交付必须纳入这三份文件。

| 新增迁移 | 建表及依赖 | 文件 SHA-256，LF |
| --- | --- | --- |
| [V54](../../../backend/src/main/resources/db/migration/V54__interview_shadow_reviews.sql) | `interview_shadow_reviews` 以运行编号为主键，外键回指 V33 任务与 V1 面试会话，随父记录删除 | `ef7b84d9b509235201643f13bec0f3f9afb794827f704749a1eeb44ec6334688` |
| [V55](../../../backend/src/main/resources/db/migration/V55__knowledge_material_analyses.sql) | `knowledge_material_analyses` 的左右版本分别引用 V28 资料版本复合主键，按所有者、两份资料及版本、配置去重 | `da942909dfe0ac95f4bf52fd327f1cc0ac175bbe1f762d989b0055798c3db40d` |
| [V56](../../../backend/src/main/resources/db/migration/V56__global_library.sql) | 创建全局库状态、正文、版本、来源、索引任务五表，写入一条初始状态。正文按哈希去重，任务按代际去重 | `b3500e64740ff61b5aa86d1e8880a145c30acb657ceb08815e876bc103d1a4d8` |

- 三份增量合计 7 张表和 7 个外键，未修改或删除既有表。V56 只建立结构和初始状态，35 条来源由应用启动后异步同步。上述摘要用于确认源码，Flyway 校验仍查自己的历史记录。
- Spring SQL 初始化关闭，Flyway 启用，位置为 `classpath:db/migration`，启用迁移前校验和自动基线，基线版本 0。新库应为空。已有表却缺少 Flyway 历史的库不会因此获得正确的旧版本号，应先核对实际结构、历史和备份。不得直接将未知旧库接到试跑应用。
- 从 V53 迁移时应只新增 V54、V55、V56。历史低于 V49 时还会执行[退役表删除](../../../backend/src/main/resources/db/migration/V49__drop_retired_tables.sql)，涉及旧岗位、申请、报告和任务数据。升级前需明确保留范围并先在恢复副本验证。遇到部分建表失败时先比对结构与历史，避免直接反复执行非幂等建表语句。
- [个人向量表脚本](../../../scripts/sql/knowledge-vectors.sql)仅创建个人向量表和扩展。标准 Compose 用 [init-vectors.sql](../../../services/embedding/init-vectors.sql)在空 PostgreSQL 数据目录建立角色及 512 维个人表，再用 [global-vectors.sql](../../../services/embedding/global-vectors.sql)建立两张全局表。已有数据卷可由 `global-vector-init` 执行第二个脚本。它校验全局列维度，要求扩展和专用角色已就绪，不会改造既有个人表。手工部署需同时核对角色授权、两类表维度和嵌入配置。

## 3. 只读复核入口

在项目根目录执行。Git 对照同时检查两个迁移目录，单独列出未跟踪文件。清单统计不读取资料正文。`Get-FileHash` 使用本地字节，若签出时切换行尾，应先在内存中还原 LF 再与上表比较。

```powershell
$paths = 'backend/src/main/resources/db/migration', 'backend/src/main/java/db/migration'
git diff --name-status 2750a6aefe15 -- $paths
git ls-files --others --exclude-standard -- $paths
$versions = Get-ChildItem -LiteralPath $paths -File |
    Where-Object Name -Match '^V[0-9]+__' |
    ForEach-Object { [int]($_.Name.Split('_')[0].Substring(1)) }
Compare-Object (1..56) ($versions | Sort-Object)
Get-FileHash -Path 'backend/src/main/resources/db/migration/V5[456]__*.sql'
$folder = 'backend/src/main/resources/reference-library'
$catalog = Get-Content "$folder/catalog.json" -Encoding utf8 -Raw | ConvertFrom-Json
$catalog.Count
($catalog.id | Sort-Object -Unique).Count
($catalog | Where-Object resource).Count
($catalog | Where-Object url).Count
$catalog | Where-Object { $_.resource -and !(Test-Path -LiteralPath (Join-Path $folder $_.resource)) } |
    Select-Object -ExpandProperty id
```
