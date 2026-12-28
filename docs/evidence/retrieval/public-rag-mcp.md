# 公共 RAG 与 MCP 联调记录

本文记录内置清单模式的历史基线。启用[本地全局资料库](../../本地全局资料库.md)后，请使用[全局库 Docker 验收](../../../scripts/verify-global-library-docker.mjs)检查扩展语料和持久化索引。

[导入指南](../../公共资料导入.md) · [公共检索实现](../../../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/PublicReferenceSearch.java) · [Docker 验收入口](../../../scripts/verify-public-rag-docker.mjs) · [定向及回归问题](../../../scripts/mcp-reference-cases.mjs)

## 从资料到推荐

[一份目录](../../../backend/src/main/resources/reference-library/catalog.json)同时支持网页预览和 MCP 推荐。原 25 份正文中有 21 份关联到旧 MCP 来源，另有 10 份官方资料只有阅读摘要。共 35 项，31 项有 HTTPS 链接，可进入 MCP 检索。其余 4 份保留网页预览和个人入库功能。迁移测试按 URL 排序后核对原有标题、链接、摘要与关键词的整体 SHA-256。

本次公共索引包含 480 个片段，其中 31 个为目录摘要，449 个来自带链接的原文。分块、BM25F、BGE 向量召回、RRF 和章节多样化复用知识库代码。公共索引在独立的内存向量库中异步重建，不使用个人资料的 pgvector 表。未启用向量、正在建库或向量调用失败时允许词项检索，实际模式通过工具结果的 `_meta.mode` 返回。

MCP 每次最多返回 3 个来源的标题、链接和阅读摘要。先在前 30 个片段中按来源去重，再融合摘要的 BM25F 排名。两个排名从 0 开始计，来源分数为 `1/(10+片段去重后名次)` 加上命中摘要时的 `1/(5+摘要名次)`。摘要未命中的来源需有同一片段内的正文或标题词项支持。保留原有摘要便于阅读，用户仍需打开原文核实具体论断。面试工具将结果标记为 `UNTRUSTED_REFERENCE`，不能据此推断候选人的个人经历。

## 本机验证结果

使用本地 Docker 缓存镜像和独立内部网络，实际运行量化 BGE（512 维）、Java 公共检索、Node MCP 服务和 LangChain4j 客户端。主测试使用正式目录。导入样例使用另一份临时目录，未写入正式资源。

| 检查 | 结果 |
| --- | --- |
| 31 条原始来源的定向查询 | 31/31 预期链接排第一，MCP 与直接调用公共检索的响应顺序和内容一致 |
| 17 条原有概念回归查询 | 17/17 预期链接排第一 |
| 3 条无关查询 | 3/3 返回空数组 |
| 向量实际参与情况 | 82 次混合检索，共 2,460 个向量候选，降级 0 次 |
| 限定查询范围 | MCP 拒绝 `scope`、`ids`、`userId`，公共端口同样拒绝，未触发检索 |
| 导入后正文可检索 | 临时 Markdown 中仅在正文出现的标记，可在网页预览所用服务和混合检索中核对 |
| MCP Java 客户端 | 完成实际协议协商、工具清单校验与 RocketMQ 查询 |

82 次为 31 题的双路径对照、17 道回归题和 3 道反例之和，计数采样结束后另跑 Java 客户端和独立导入样例。初测发现两道首位偏差、两条无关推荐，随后调整了来源排序和词项支持条件。这些题参与了调试，不能当作独立盲测、问答准确率或生产吞吐测试。[旧目录 HTTP 测量](../mcp-http.md)仍保留历史口径。

另用独立 Docker MySQL 8.4 运行个人库和索引集成测试。本人导入后追加的随机标记仅本人能搜到，其他账号访问本人当前版和历史版均返回 404。两个账号的公共预览都未改变，公共检索也没有该标记。单测还覆盖同 ID 同版本的公私向量隔离、个人查询 5 份上限、部分索引构建失败、查询降级和严格参数校验。

题库入口另用本机临时 MySQL、打包的 Spring Boot 后端、Mock 对话模型和真实 MCP 验证。该轮关闭向量，覆盖 BM25F 路径。已发布题目的标题、标签和题干用于检索，未发送用户答案。未登录返回 401，未知题目返回 404，RocketMQ 消费重试文档排第一。停掉 MCP 后，延伸阅读返回 503，主问题详情仍返回 200。

## 复现

在项目根目录执行。Docker 脚本需要本机已有 JDK 21、Maven 离线依赖和缓存镜像，可用 `--help` 查看镜像名称。脚本只回收本次创建的容器、网络和临时目录。

```sh
node --test scripts/import-public-references.test.mjs scripts/eval/retrieval/rag-corpus.test.mjs services/mcp-reference/catalog.test.mjs services/mcp-reference/server.test.mjs
node scripts/verify-public-rag-docker.mjs
```

在 `backend` 下执行相关 Java 测试。集成测试只使用专用、可丢弃的 MySQL 测试库，通过 `IT_DATABASE_URL`、`IT_DATABASE_USERNAME`、`IT_DATABASE_PASSWORD` 指定，库名须符合项目测试保护规则。索引生命周期测试会清理测试表。

```sh
mvn -o -B -ntp "-Dtest=PublicReferenceSearchTest,ReferenceLibraryTest,HybridKnowledgeSearchTest,LangChain4jReferenceTest,LangChain4jVectorsTest" package
mvn -o -B -ntp "-Dtest=ReferenceLibraryIT,KnowledgeIT#uploadSearchLocateRenameDeleteAndAccountIsolation,KnowledgeIndexLifecycleIT" test
```

本机具备 MySQL 命令行程序且后端打包完成后，回到项目根目录运行 `node scripts/verify-mcp-reference-live.mjs`，可单独复核题库及服务中断行为。
