# 检索候选诊断

本轮以 25 份资料的 889 个生产分块建立内存索引，其中 467 块可作为证据。91 道问题中，80 道有标注引文，11 道资料不足。下表统计有引文问题的宏平均，每道题权重相同。[逐题排名、引文与运行参数](reference-retrieval-diagnostics.json)

| 检索范围 | 词项 Top-6 引文召回 | 向量 Top-6 | 融合 Top-6 | 融合加章节配额 Top-6 | 融合 Top-30 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 每题选定的资料 | 90.63% | 76.25% | 90.63% | 90.00% | 99.38% |
| 全部 25 份资料 | 89.38% | 61.25% | 86.88% | 85.63% | 98.75% |

按[分块实验](chunking-comparison.md)的融合参数，选定资料和全库分别有 10、14 道题的标注引文进了前 30，却没进前 6。全库中 JG-46 和 xl-06 各漏掉一条引文。改用两路候选并集后找回了 xl-06 的引文，全库召回升至 99.38%。[候选扩展核对](reference-recall-gaps.json)

## 复跑

在项目根目录生成诊断，将输出路径传给第二条命令或[固定候选池重排实验](reranker-experiment.md)。诊断、候选扩展和重排报告都按运行编号写到 `outputs/evidence/`。省略 `--diagnostics <诊断报告.json>` 时，后两项默认读取仓库中的冻结诊断。

```text
node scripts/evaluate-reference-retrieval.mjs --diagnostics
node scripts/audit-reference-recall-gaps.mjs --diagnostics <诊断报告.json>
```
