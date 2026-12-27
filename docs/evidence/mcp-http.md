# MCP HTTP 目录验收（历史关键词检索）

这批吞吐和耗时记录来自旧版静态目录。当前 MCP 转发到公共 RAG，需另行测量。可用 `node scripts/verify-public-rag-docker.mjs` 验证当前混合检索，导入方法见[公共资料指南](../公共资料导入.md)。

真实 HTTP 回环连接，独立服务进程。31 条查询全部取得预期首项，3 条无关查询均返回空结果。各并发执行三轮，共 18,600 次计时请求，协议错误 0 次。

| 并发 | 计时请求 | 吞吐（次/秒） | P50（ms） | P95（ms） | P99（ms） |
|---:|---:|---:|---:|---:|---:|
| 1 | 9300 | 117.71 | 6.27 | 16.15 | 17.90 |
| 8 | 9300 | 1846.45 | 1.98 | 15.25 | 17.45 |

当前版运行 `node scripts/benchmark-mcp-reference.mjs` 前需要先启动本机公共检索服务，默认连接 `http://127.0.0.1:18094/internal/public-rag/search`。每次报告写入 `outputs/evidence/mcp-http-<runId>.json`。
