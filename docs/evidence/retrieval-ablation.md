# 检索向量与章节配额消融

在[固定合成集](../../backend/src/test/resources/knowledge-retrieval.json)上，向量召回与 RRF 融合使正例 Recall@6 提高 4 个百分点。5 道无答案题全部返回了候选，回答层的拒答表现见[独立验收](runtime-acceptance.md)。

四组均保留词项检索。5 份资料共 30 道题，25 道正例按题取宏平均，其余只统计空检索。

| 组 | 正例 Recall@6 | 正例 MRR@6 | 正例 nDCG@6 | 无答案题空检索 |
| --- | --- | --- | --- | --- |
| baseline | 96% | 0.9333 | 0.9400 | 1/5 |
| vector_only | 100% | 0.9733 | 0.9800 | 0/5 |
| quota_only | 96% | 0.9333 | 0.9400 | 1/5 |
| all_enabled | 100% | 0.9733 | 0.9800 | 0/5 |

两路各取 30 个候选，RRF 的 k 为 60。开启配额时每章首轮最多取 2 块。由于每章只有一个正文片段，切换配额未改变任何一道题的排序。长章节的分散与补齐机制由 `HybridKnowledgeSearchTest` 单独验证。

## 复现与范围

在根目录运行 `node scripts/evaluate-retrieval-ablation.mjs`。需要离线 Maven 依赖和空闲的本机端口 18093。脚本启动本地 BGE，在内存中使用生产排序器。新报告写入 `outputs/evidence/retrieval-ablation-<runId>.json`，保留[历史逐题结果](retrieval-ablation.json)。原回归共 8 项通过。计量范围限于检索排序，不评价数据库、端到端 HTTP 性能或回答生成质量。
