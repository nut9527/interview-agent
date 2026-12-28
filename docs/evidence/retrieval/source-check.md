# 公共检索同题复验 · 从候选到实收

2026-12-26，本地 508 篇资料、12,139 块、同一临时索引。[逐题脱敏记录](../source-check.json) · [复算脚本](../../../scripts/eval/retrieval/source-check-report.mjs) · [前一轮诊断](../live-search.md) · [下一轮 · 恢复来源](source-recovery.md)

**旧版和新版各跑 302 次正式工具请求，均成功。** 新版两条路径各送达 144/156 个正确来源，收齐 128/140 道正例，11 道无答案题均未误返。原来送达的正确来源全部保留，但原来摘要中可逐字找到的引文有部分消失，需要单独核对。

## 两条路径各 151 题

[题库一](../../../backend/src/test/resources/rag-corpus/manifest.json)含 80 道可答题和 11 道无答案题，[题库二](../../../backend/src/test/resources/rag-corpus/global-cases.json)含 60 道本地资料题。按每题的不同文档去重，共 156 个标注来源、175 条引文。全套 4 并发，预热单列。下表为旧版 → 新版。

| 统计 | 混合检索 | 纯 BM25F |
| --- | ---: | ---: |
| 前 30 块正确来源 / 156 | 155 → 155 | 153 → 153 |
| 通过门槛的正确来源 / 156 | 155 → 155 | 153 → 153 |
| 来源排名前三 / 156 | 119 → 144 | 120 → 144 |
| 实际送达 / 156 | 119 → 144 | 120 → 144 |
| 收齐所有来源 / 140 | 105 → 128 | 106 → 128 |
| 双来源收齐 / 16 | 8 → 15 | 6 → 15 |
| 摘要完整原句 / 175 | 23 → 90 | 21 → 91 |
| 无答案题误返 / 11 | 11 → 0 | 11 → 0 |
| MCP 失败 / 151 | 0 → 0 | 0 → 0 |
| 工具 P95（毫秒） | 625.7 → 595.8 | 504 → 236.4 |

- 前 30 块按来源首次出现计。门槛通过数来自后端在同批候选上展开全部来源次序。前三名仍按真实工具协议最多返回 3 个来源。核对标题、URL、顺序及摘要全文后记录实收。收齐指该题所有预标来源均送达。
- [11 道无答案题](../../../backend/src/test/resources/rag-corpus/full-library-answerability.json)均保留[全库可答性复核](../phase3/negatives.json)的原始预标。只要返回任一来源就计一次误返。工具失败不能计作正确空答。这里评价的是公共阅读来源，未测试生成答案的语义正确率。
- 摘要按对应来源中逐字连续包含标注原句计。按题内原标注顺序复核每一条旧版可见的引文。该指标对空格、换行、标点和转述都敏感。题集没有独立的“关键例外”标签，逐条保留检查与双来源收齐指标不能证明已覆盖资料里所有潜在例外。

### 原句从候选到摘要的去向

引文入池要求同一标注文档的某一个候选分块内容完整包含原句，不能拼接相邻分块。第二阶段只计入已送达来源中满足该条件的引文。归档 `quoteStages` 保存两阶段的题号和原引文序号，`visible` 保存最终可逐字核验的序号。

| 路径 | 同文档候选块内 | 所在来源已送达 | 摘要中完整出现 |
| --- | ---: | ---: | ---: |
| 混合 | 149 → 149 | 116 → 138 | 23 → 90 |
| 纯 BM25F | 150 → 150 | 122 → 143 | 21 → 91 |

新版混合的 85 条未完整出现的原句中，26 条没进候选块，11 条所在来源未送达，48 条所在来源送达但摘要未收录完整原句。纯词项的 84 条分别为 25、7、52 条。

## 候选位置和关键来源

题号后 `#n` 在来源统计中按该题去重文档首次标注顺序编号，在引文统计中按原引文顺序编号，从 1 开始。表中“块 / 名次 / 原句”依次表示首次出现块位、过门槛后的来源名次、最终摘要中出现的完整标注原句数。没有进入候选记为“未召回”，有候选但未过门槛记为“过滤”。

| 题号与标注来源 | 检索路径 | 旧版 | 新版 |
| --- | --- | --- | --- |
| JG-20 #1 | 混合 | 未召回 | 未召回 |
| JG-43 #1 | 混合 | 6 / 6 / 0 | 6 / 1 / 0 |
| JG-43 #2 | 混合 | 14 / 11 / 0 | 14 / 2 / 0 |
| BOOK-03 #1 | 混合 | 24 / 17 / 0 | 24 / 3 / 1 |
| BOOK-03 #2 | 混合 | 6 / 9 / 0 | 6 / 2 / 1 |
| BOOK-04（限定书摘，原标应拒答） | 混合 | 返回 3 条 | 返回 0 条 |
| JG-20 #1 | 纯 BM25F | 20 / 2 / 0 | 20 / 1 / 1 |
| JG-43 #1 | 纯 BM25F | 30 / 8 / 0 | 30 / 2 / 0 |
| JG-43 #2 | 纯 BM25F | 15 / 9 / 0 | 15 / 3 / 0 |
| BOOK-03 #1 | 纯 BM25F | 未召回 | 未召回 |
| BOOK-03 #2 | 纯 BM25F | 2 / 6 / 0 | 2 / 1 / 1 |
| BOOK-04（限定书摘，原标应拒答） | 纯 BM25F | 返回 3 条 | 返回 0 条 |

- 两条路径均没有原正确来源掉出前三。混合多送达 25 个，纯词项多 24 个。混合仍有 1 个正确来源未召回，另有 11 个排在第 3 名之后。纯词项分别为 3 个和 9 个。两条路径的正确来源门槛损失均为 0。
- `JG-20` 仍是混合召回缺口，词项路径已把标注原句带到工具。`JG-43` 两个正确来源均已送达，但两条原句在两路前 30 块都不存在。`BOOK-03` 的两个来源及原句在混合路径均已送达，纯词项只有第二个来源入围。
- 混合路径逐字可见的原句新增 74 条，旧有 7 条不再完整出现，分别为 `la-05#1`、`la-05#2`、`la-09#1`、`la-14#1`、`la-17#1`、`la-25#1`、`la-27#2`。纯词项新增 71 条，旧有 `la-09#1` 不再逐字出现。两路都仍送达了这些原句的来源。统计未判定替换后的摘要是否表达相同语义。

## 锁等待与恢复

在同一索引上使用[生产全局向量工厂](../../../backend/src/main/java/cn/edu/whu/zhizhida/ai/KnowledgeVectorConfiguration.java)创建查询连接，实际 JDBC 锁等待上限 500 毫秒。另一个临时库事务对全局向量清单加排他锁。固定 14 道正例和 2 道无答案题，8 并发两波，释放锁后立即同序再测两波。波后查询 `pg_stat_activity` 记录等锁会话数。

| 两波共 16 次 | P95（毫秒） | 词项次数 | MCP 失败 | 波后等锁峰值 | 正确来源 / 16 | 无答案误返 / 2 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 持锁 | 1716.9 → 1808 | 16 → 16 | 0 → 0 | 0 → 0 | 13 → 15 | 2 → 0 |
| 恢复 | 992 → 991.8 | 0 → 0 | 0 → 0 | 0 → 0 | 13 → 15 | 2 → 0 |

两组锁等待各 16 次均回退，释放锁后的 16 次全部恢复混合检索。新版锁等待 P95 增加 91.1 毫秒，单组仅 16 次，P95 即最大值。未单独注入网络断连、长时间计算或驱动读超时。

另有旧、新各 33 次预热，均成功。两版各有两次预热的客户端总耗时超过 2.5 秒，最长分别为 2,864.5 和 3,850.3 毫秒。客户端总耗时含初始化及目录检查，Node 的 2.5 秒限制只覆盖公共检索 HTTP 请求。

## 方法和局限

1. 本机 Docker 内部网络使用 PostgreSQL 17、pgvector 和 512 维 BGE。旧版、候选版使用同一份只读项目资料、同一个索引和 MCP 服务。未调用远程模型。各组 JVM 独立启动，按旧版后新版顺序测试，P95 取最近秩。硬件负载、JIT 和缓存不同，耗时对照不能解释为稳定收益。
2. [候选探针](../../../scripts/SourcePool.java)为每题分别保存真实混合与纯词项的前 30 块，预生成阶段单独给向量 10 秒以取得完整排名。候选与正文只存在本轮临时目录。[验收探针](../../../scripts/SourceCheck.java)用真实 Java MCP 客户端、Node MCP、公共 HTTP、检索和来源筛选，无生成模型。混合路径逐题核对实际排序与冻结候选，纯词项路径未启用向量并独立复算同一排名。正常 1 秒公共等待上限保持不变。
3. 工具耗时从 Java 客户端发起到返回引用文本或报告失败，含目录检查。评分、展开筛选和摘要核验都在计时之外。另以[本机摘要复核](../../../scripts/SourceQuotes.java)从冻结候选和对应源码还原完整引用数组，和 MCP 实收 SHA-256 对照后才记录可见引文序号。
4. 同一批题用于排查和调整，本次属于回归复验。没有独立新题，也没有测试真实用户的表述分布、浏览器展示或模型回答。原始返回只以摘要留档。不同题归档来源序号不能直接互相对应。

归档保留实测时的源码指纹。实测后按 Spotless 要求格式化了 `KnowledgeText.java`，前后分别用 JDK 21 的 `javac -proc:none -g:none` 编译，主类与内部类的字节码 SHA-256 均一致。归档沿用格式化前的源码指纹。对照的基线由 `PublicReferenceSearch.java`、`KnowledgeText.java`、`PublicQueries.java` 与 `PublicRagServer.java` 四个文件确定。

## 复算和重新测量

### 只读复算四轮归档

在项目根目录用 Node.js 22.14+ 选择对应命令。复算读取冻结题集和脱敏记录，无需原始资料、Docker 或模型。最后一列仅供下方重测使用。

| 报告与核对重点 | 离线命令 | 重测选项 |
| --- | --- | --- |
| [同题筛选](#两条路径各-151-题) · 151 题的候选与实收 | `node scripts/eval/retrieval/source-check-report.mjs` | `--source-check` |
| [来源恢复](source-recovery.md) · 第一批 36 题和 175 条引文 | `node scripts/eval/retrieval/source-recovery-report.mjs` | `--source-recovery` |
| [正文补查](source-support.md) · 65 条缺失引文和第二批 48 题 | `node scripts/eval/retrieval/source-support-report.mjs` | `--source-support` |
| [范围与篇幅](source-precision.md) · 49 条缺失引文、126 条旧命中和第三批 48 题 | `node scripts/eval/retrieval/source-precision-report.mjs` | `--source-precision` |

用下列命令一起检查四轮报告。核对题面、预标和语料指纹见[三批留出题](answerability-holdout.md#复核题库和语料)。

```sh
node --test scripts/eval/retrieval/source-check-report.test.mjs scripts/eval/retrieval/source-recovery-report.test.mjs scripts/eval/retrieval/source-support-report.test.mjs scripts/eval/retrieval/source-precision-report.test.mjs
```

### 用原始语料重测

另需原始 `date/`、JDK 21、项目内离线 Maven 依赖和本机镜像 `maven:3.9-eclipse-temurin-21`、`pgvector/pgvector:pg17`、`public.ecr.aws/docker/library/node:22.14.0-alpine`。重建索引会在项目临时目录写入候选正文，不要分享该目录。仅使用本地检索服务，不调用生成模型。

[版本选择](../../../scripts/eval/retrieval/source-check-baseline.mjs)固定前三轮新旧两侧代码。首轮旧侧还需本地 4 个指定 Git 对象，缺失会停止，不会联网获取。最后一轮仅冻结旧侧，新侧编译当前生产代码。

**第一终端**　在根目录运行 `node scripts/evaluate-global-token-budget.mjs --source-check`。重测其他轮时替换为表中对应选项，每次只跑一轮。等到 Ready 后，保持进程运行。

**第二终端**　在根目录执行以下 PowerShell，按提示粘贴本轮 Ready 打印的目录名。脚本依据会话选择报告。首轮按版本分别核对原句。其余三轮先校验旧池，再仅对发生回退的正式混合题串行复跑，另存结果，不替换首测。来源恢复轮复用旧侧引文，不执行 `quotes-before`。

```powershell
& {
    $tag = Read-Host '本轮目录名 source-check-XXXXXX'
    if ($tag -cnotmatch '^source-check-[A-Za-z0-9_-]{6}$') { throw '目录名不匹配' }
    $probe = 'scripts/eval/retrieval/source-check.mjs'
    try {
        node $probe $tag pool
        if ($LASTEXITCODE) { throw '候选采集失败' }
        $session = Get-Content -LiteralPath ".runtime/$tag/session.json" -Raw -Encoding UTF8 | ConvertFrom-Json
        $batch = if ($session.precision) { 'precision' } elseif ($session.support) { 'support' } elseif ($session.recovery) { 'recovery' } else { 'check' }
        $report = "scripts/eval/retrieval/source-$batch-report.mjs"
        if ($batch -eq 'check') {
            $steps = 'before','quotes-before','after','quotes-after'
        } else {
            node $report $tag --check-base
            if ($LASTEXITCODE) { throw '旧池校验失败' }
            $steps = 'before','after','repeat-before','repeat-after'
            if ($batch -ne 'recovery') { $steps += 'quotes-before' }
            $steps += 'quotes-after'
        }
        foreach ($step in $steps) {
            node $probe $tag $step
            if ($LASTEXITCODE) { throw "重测失败 $step" }
        }
        node $report $tag
        if ($LASTEXITCODE) { throw '汇总失败' }
    } finally {
        node $probe $tag close
        if ($LASTEXITCODE) { throw '请在第一终端按 Ctrl-C 回收本轮资源' }
    }
}
```

汇总默认只打印。需要保留脱敏结果时，仅在最后的 `node $report $tag` 后追加 `--archive`，独占新建于 `outputs/evidence/<本轮目录名>/`。若第二终端中断或未能关闭会话，在第一终端按 Ctrl-C。等本轮容器、内网和临时目录回收后再离开。
