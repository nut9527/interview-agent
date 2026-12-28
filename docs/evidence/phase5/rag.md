# 第五阶段 · 公共及全局资料检索、持久化与 MCP 隔离回归

## 公开目录基线（修复前）

2026-12-25，Windows 本机，14:53:24 至 14:55:57（UTC+8）。在候选副本运行[公共检索验收脚本](../../../scripts/verify-public-rag-docker.mjs)，耗时 153.25 秒，首次退出码 0。**48 道正例全部首位命中，3 道无关题全返回空。31 道目录题通过 MCP 与直接 HTTP 调用得到的引用数组逐条一致。** 使用本地 BGE 嵌入模型，未调用付费模型。

## 如何复跑

在副本根目录准备 `.runtime` 目录、已填充的 `.m2/repository`，本机需有 JDK 21、Maven、Docker 与下列已缓存镜像。主机 Node.js 为 24.18.1。本次使用 PowerShell，在独立进程内执行以下命令。

```powershell
$env:JAVA_TOOL_OPTIONS = '-XX:ActiveProcessorCount=2 -XX:-UsePerfData -Xmx1g'
$env:TEMP = (Resolve-Path -LiteralPath .runtime).Path
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
$env:DOCKER_CONFIG = Join-Path $env:TEMP 'p5-public-rag-client'
$env:PUBLIC_RAG_NODE_IMAGE = 'public.ecr.aws/docker/library/node:22.14.0-alpine'
node scripts/verify-public-rag-docker.mjs
```

| 镜像 | 本机镜像 ID 前 12 位 |
| --- | --- |
| `maven:3.9-eclipse-temurin-21` | `99e61abcff91` |
| `public.ecr.aws/docker/library/node:22.14.0-alpine` | `9bef0ef1e268` |

1. 脚本先核对镜像，再用 Maven 离线编译后端和探针，解析嵌入服务依赖。构建输出放在副本内随机临时目录，未执行 `clean`，未覆盖默认后端构建目录。
2. 用 `--internal` 建立独立网络，按本地镜像 ID 启动 Java、Node.js 两个容器，指定 `--pull=never`。只读挂载依赖、构建输出和脚本，不发布宿主端口，不接入已有数据库。容器内 BGE、公共检索、MCP 分别使用 18093、18094、18091。预期 URL 用作比对标签，无需访问外部网站。
3. [Java 探针](../../../backend/src/test/java/cn/edu/whu/zhizhida/knowledge/PublicRagDockerProbe.java)连接本地 `bge-small-zh-v1.5-q`，向量 512 维，阈值 0.55。等到公共索引进入 `hybrid` 模式并核对目录条目数、不同链接数后，运行[断言脚本](../../../scripts/public-rag-docker-check.mjs)及[固定题集](../../../scripts/mcp-reference-cases.mjs)。每题返回至多 3 条，每条只含标题、摘要与目录允许的 URL。
4. 在脚本退出后复查 `zhizhida.public-rag` 标签，14:56:25 临时容器和网络均为 0，副本内本次构建目录和临时 Docker 配置目录无残留。

## 数据与判定

每道正例指定一个预期 URL。Top1 看首个 URL 是否相等，Top3 看前三条是否含该 URL。统计按题目计数，同一题的两次接口调用只计一道。

| 题集 | 题数 | Top1 | Top3 | 额外检查 |
| --- | ---: | ---: | ---: | --- |
| 目录题 | 31 | 31/31 | 31/31 | MCP 与直接 HTTP 返回的数组内容及顺序 31/31 完全一致 |
| 回归题 | 17 | 17/17 | 17/17 | 仅走 MCP，首位错例 0 |
| 无关题 | 3 | — | — | 蛋糕烘焙、电影推荐和行星轨道均为空，误推荐 0/3 |

| 健康指标 | 预热后 | 题集跑完后 |
| --- | ---: | ---: |
| 目录条目 / 不同链接 / 文本块 | 35 / 31 / 480 | 35 / 31 / 480 |
| 混合检索次数 | 0 | 82 |
| 向量候选累计数 | 0 | 2460 |
| 降级次数 | 0 | 0 |

82 次来自 31 道目录题各查 2 次、17 道回归题与 3 道无关题各查 1 次。计数截至 Node.js 断言完成，后续 Java 客户端和独立导入检验单列。累计候选数可能包含重复条目。

- MCP 初始化协议版本为 `2025-06-18`，工具列表只有 `reference_search`。分别附加 `scope`、`ids`、`userId` 后，MCP 三次均返回 `-32602`，HTTP 三次均返回 400，混合检索计数未增加。
- LangChain4j 客户端查询“RocketMQ 消费确认和重试”，第一条为预期的 RocketMQ 消费重试策略文档。
- 独立导入一份临时 Markdown，只在正文中加入 `PublicImportSentinel`。预览可看到该标记，以标记检索首条命中导入来源，模式为 `hybrid`。

这次对照验证了同一套公共索引经两种入口返回结果的一致性。测试使用已知题集与固定来源，未衡量未知问题泛化、私有资料引文 Recall@6、单独向量召回增益或生成答案质量。

## 全局资料库发现的排序问题

在新的隔离副本中，仅向 35 份内置资料追加 1 份合成 Markdown。没有访问原始资料目录。复跑时应使用没有 `date/` 的空白候选副本，新建 `date/aqs.md`，以下内容按 UTF-8 无 BOM、LF 换行、末尾一个换行写入，共 329 字节。

```markdown
# AbstractQueuedSynchronizer AQS 队列同步器

AQS 用整数 state 表示同步状态。以独占锁为例，线程获取锁失败后可加入等待队列并挂起。持锁线程完全释放锁后，会唤醒符合条件的后继节点。醒来的线程需要再次尝试获取锁，唤醒动作本身不会把锁交给它。
```

文件 SHA-256 为 `87036ad8d354d8882862a788881485d61ca5f3a823f02d88e92b720aaac05324`。在上文环境下，清空 `GLOBAL_VERIFY_QUERY`，使用默认查询，执行 `node scripts/verify-global-library-docker.mjs --full`。[全量脚本](../../../scripts/verify-global-library-docker.mjs)每次都在独立内部网络中启动全新的 MySQL 8.4 与 PostgreSQL 17 + pgvector，数据库使用临时内存文件系统。将合成输入只读挂载到 Java 容器。应用[全局资料库迁移](../../../backend/src/main/resources/db/migration/V56__global_library.sql)和 [pgvector 初始化脚本](../../../services/embedding/init-vectors.sql)、[全局向量表脚本](../../../services/embedding/global-vectors.sql)，此项单独验证全局表及向量库。

1. 15:05:31 至 15:07:35，首次全量运行退出码 1。扫描 36 份、发布 36 份、入库 495 个向量，个人向量表 0 行。默认查询与合成文章的标题相同，[检索断言](../../../scripts/verify/global-library-docker-check.mjs)却报 `No local document in top three`，本次尚未执行重启步骤。
2. 单独复现时用正式扫描器读取这 36 份资料，按来源键降序构造 `PublicReferenceSearch`。用 `KnowledgeText.rank(index.candidates(), query, 30)` 检查词项召回，然后查看 `index.search(query, 3)` 的来源顺序。原文档在词项检索排第一，融合后前三变成缓存读写策略、RocketMQ 消费确认和重试、Java 线程池原理。6 个摘要候选匹配了“队列”或“同步”等词，摘要首位加分 1/5，高于片段首位原分 1/10。合成文档没有单列摘要。只查英文部分时摘要匹配数降至 0，其首位恢复。该诊断记录的是词项分支的具体名次，Docker 的混合检索只断言 Top3。
3. [修复](../../../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/PublicReferenceSearch.java)保留候选召回、证据门槛和原有分值。在通过证据过滤的结果中，完整标题与查询相同者优先，同组仍按原分值降序。两端做 NFKC 规范化、去首尾空白，忽略大小写。没有加入特定查询或更改验收题目。独立词项复查时，原查询的前三变成 AQS、缓存读写策略、RocketMQ 消费确认和重试。
4. [两项新增回归](../../../backend/src/test/java/cn/edu/whu/zhizhida/knowledge/PublicReferenceSearchTest.java)在原实现下先复现了排序失败，标题相同但正文只有一个通用词的拒答断言通过。改后两项都通过，部分词项碰巧相同的无关查询也返回空。Spotless 首检指出一处换行，调整后两份 Java 文件均通过。独立输出目录下 Surefire 跑完 `PublicReferenceSearchTest` 6 项、`PublicFallbackTest` 3 项、`GlobalLibraryScannerTest` 6 项，共 15 项，无失败、错误或跳过。

## 修复后全量验证

15:14:42 至 15:17:41，另建独立副本，用同一输入、命令和验收断言重新执行，耗时 179.61 秒，退出码 0。全量验收编译后仅对 Java 链式调用做了上述换行调整。重启范围为全局资料库 Java 进程，保留同一组临时数据库、嵌入服务及 MCP 容器。

| 检查项 | 首次索引 | 重启后 |
| --- | ---: | ---: |
| 资料 / 本地文件 / 重复项 | 36 / 1 / 0 | 36 / 1 / 0 |
| 新增 / 未变 | 36 / 0 | 0 / 36 |
| 已就绪 / 待处理 / 失败 | 36 / 0 / 0 | 36 / 0 / 0 |
| 总片段 / 本次新增索引向量 | 495 / 495 | 495 / 0 |
| SQL 实查已发布代际 / 计划片段 / 实际向量 | 36 / 495 / 495 | 36 / 495 / 495 |
| 个人向量表行数 | 0 | 0 |
| HTTP 与 MCP 混合查询 / 累计向量候选增量 | 4 / 120 | 4 / 120 |

- 有效查询为 RocketMQ 消费确认和重投、完整 AQS 标题，每道在两个入口各查一次。重启前后均命中 Top3，两个入口结果和顺序一致。三类越界参数在两轮都被两个入口拒绝，未增加检索计数。返回项检查了字段白名单、内部链接格式及宿主机路径泄露。
- 两轮 SQL 所查已发布代际集合摘要均为 `71f0e09ee6c7f2ecbe789399fd007048`。重启复用了 495 个已持久化的索引向量，查询时仍会运行本地 BGE。该结论不覆盖数据库进程重启或掉电恢复。
- [故障探针](../../../backend/src/test/java/cn/edu/whu/zhizhida/ai/PgGlobalVectorsProbe.java)另用合成向量在临时 PostgreSQL 中模拟 17 片段的第二批写入中断。中断时未发布，重新打开后只补最后 1 个片段，三次批量请求大小依次为 16、1、1。验证 1001 个范围、版本和指纹隔离以及清理旧代不影响新代。上表中的全量索引和语义检索均使用真实本地 BGE。

## 修复后公开目录复测与收尾

15:17:49 至 15:20:33，最终格式的两个文件与根目录逐字节一致。再次执行 `node scripts/verify-public-rag-docker.mjs`，耗时 163.34 秒，退出码 0。

| 公开目录指标 | 修复前 | 修复后 |
| --- | ---: | ---: |
| 目录题 Top1 / Top3 | 31 / 31 | 31 / 31 |
| 回归题 Top1 / Top3 | 17 / 17 | 17 / 17 |
| 负例误推荐 | 0/3 | 0/3 |
| HTTP 与 MCP 完全一致 | 31/31 | 31/31 |
| 混合检索次数 / 累计向量候选 / 降级次数 | 82 / 2460 / 0 | 82 / 2460 / 0 |
| 参数拒绝、LangChain4j 客户端、导入正文 | 均通过 | 均通过 |

本轮另外两份本地镜像为 `mysql:8.4`（ID 前缀 `a81d043930e5`）及 `pgvector/pgvector:pg17`（`7d0a41464797`）。15:20:56 复查两组专用标签 `zhizhida.public-rag`、`zhizhida.global-rag`，容器、网络和脚本临时构建目录均无残留。核验合成文件摘要和路径后移除临时输入、诊断程序及独立复测副本。本轮只覆盖 1 篇附加文档与内置资料，无法直接推断大规模资料库的排序收益。
