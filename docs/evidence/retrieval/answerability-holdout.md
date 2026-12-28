# 公共检索独立留出题

2026-12-26 · **12 组、36 道新题，24 道无依据、12 道可答。** [冻结题库](../../../scripts/eval/retrieval/answerability-holdout.json)用于检验公共检索在新问题上能否保留适用来源、排除缺乏依据的材料。题目是合成的，资料使用真实全库。这里记录测前判据，命中和误返见[首次 MCP 实测](source-recovery.md)。

## 如何保持独立

出题时已知历史误返的类型。题目、来源和理由独立编写，打乱题序，在首次正式检索前一并固定。没有用这些新题筛选候选参数。开发者与实测入口事先只需知道格式、数量和指纹。检索工具只接收题面与返回条数上限，不传分组、缺项、答案、来源或引文定位。

- 每组有 1 道可答题，指定一条能直接核对所问事实的内置来源。保留来源 ID 与连续依据的 UTF-16 起止偏移和 SHA-256，左闭右开。送达该来源才算指定来源命中。其他资料可能同样可用，没送达指定来源不代表所有结果都错。
- 每组另有 2 道缺少依据的题。题库的 `reason` 逐题说明欠缺哪一项，`absent` 是可用原始资料复查的字面线索。判断同时考虑所需记录、对象、时间、版本和资料范围。单独缺一个词不能证明语义上无答案。
- 无依据题返回任一来源计一次误返，成功返回空列表才计正确空答。超时或工具错误单列。正例应同时报告空答与指定来源送达，防止把返回无关材料误算成成功。混合检索和 BM25F 分开计数。该判据衡量阅读来源的适用性，不衡量生成答案的正确率。

## 每组的依据

| 主题 | 可答题与目录 ID | 对照题为什么没有依据 |
| --- | --- | --- |
| 监控端点 | AH-23 · `book-spring5-actuator` | AH-01 表内没有变更历史保留天数。AH-17 指定另一版，不能沿用现有版次的端点。 |
| 录制文件 | AH-05 · `java-jfr` | AH-02 没有个人录制的事件统计。AH-29 缺当次编译的线程采样。工具用法不能给出这两个实测值。 |
| 浏览器缓存 | AH-03 · `xl-network-http-cache` | AH-19 缺本次访问的响应头。AH-35 限定另一版书摘。 |
| 消息重投 | AH-27 · `mq-consumption` | AH-04 和 AH-07 引入两个虚构系统，分别缺消费组的重试上限与更新后的确认时限。 |
| 定时消息 | AH-25 · `mq-delay` | AH-06 需要班车调整公告，消息中间件资料并不适用。AH-30 缺当地潮汐表。 |
| 执行计划 | AH-08 · `mysql-explain` | AH-12 缺会员业务的实际循环次数。AH-34 缺指定查询的时间记录，无法计算首行等待微秒数。 |
| 延迟监控 | AH-15 · `sre-monitoring` | AH-09 和 AH-33 同属一个系统和时段，分别缺请求时延分布与告警峰值序列。 |
| 过期时间 | AH-21 · `redis-expire` | AH-10 缺线上配置，不能直接换算示例值。AH-32 缺特定键当前的剩余时间。 |
| 线程池 | AH-26 · `java-executor` | AH-11 缺预发布配置，无法和示例比对。AH-24 缺当日的任务拒绝记录。 |
| 映射与地图 | AH-18 · `java-map` | AH-13 缺位置与日出资料。AH-36 所问是海岛地形，编程语言资料不能说明路线高差。 |
| 召回评估 | AH-22 · `jg-rag-evaluation` | AH-14 缺指定系统本周增量题的命中清单。AH-28 缺指定日期的实测批次。教程中的指标示例不能替代它们。 |
| 异步消息 | AH-20 · `book-spring5-messaging` | AH-16 要求的预取条数未见于指定节选。AH-31 限定另一本书，不能移用相似内容。 |

## 复核题库和语料

在仓库根目录使用 Node.js 校验三批题面、预标和依据。单测只用仓库文件。下面三条 `--full` 命令可按批选择，另需冻结时的 `date/`，只在本机核对，不调用模型、索引或检索工具。去掉 `--full` 仅核对内置资料。

```sh
node --test scripts/eval/retrieval/answerability-holdout.test.mjs scripts/eval/retrieval/answerability-holdout-v2.test.mjs scripts/eval/retrieval/answerability-holdout-v3.test.mjs
node scripts/eval/retrieval/answerability-holdout.mjs --full
node scripts/eval/retrieval/answerability-holdout-v2.mjs --full
node scripts/eval/retrieval/answerability-holdout-v3.mjs --full
```

[共用校验](../../../scripts/eval/retrieval/holdout-common.mjs)按下表规范化正文。三批各核对 35 条内置和 479 份共享资料，去重后均为 508 篇。题序和标注指纹按批冻结，不能合并分母。按批查阅[来源恢复](source-recovery.md)、[第二批 48 题](answerability-holdout-v2.md)与[第三批 48 题](answerability-holdout-v3.md)。

[校验程序](../../../scripts/eval/retrieval/answerability-holdout.mjs)检查历史 151 题与本批问题的规范化字面重复、分组配比、内置来源、连续依据摘要及负例缺项。全量检查还从共享资料中核对缺项与正文集合。第一批冻结时 3 项离线单测通过，12 个正例锚点一致，24 个缺项均未出现字面命中。语料增删或标注变化后应报告新版本，不能回改原题来解释测量结果。

| 对象 | SHA-256 的输入 | 冻结值 |
| --- | --- | --- |
| 题序及完整标注 | `JSON.stringify(cases)` 的 UTF-8 字节 | `69ee4730e80daad82f7d9fd7fb8f07a6a6b6b4370632b6658732d6c04c869f89` |
| 正文集合 | 去除开头 BOM、统一换行为 LF、去掉可识别的 Markdown 文件头和正文首尾空白后，正文 SHA-256 去重、升序，以 LF 连接，不附尾换行 | `da43f9950a4f5f001d2745bac87eb638edc6e6f07e779d5beae3ac07e5b067e8` |

[实测入口](../../../scripts/eval/retrieval/source-check.mjs)还要核对同一份 Java 输入的正文集合指纹与题库记录一致。[GlobalBudgetCorpus](../../../backend/src/test/java/cn/edu/whu/zhizhida/knowledge/GlobalBudgetCorpus.java) 另对含元数据的完整快照取摘要，两种输入不同。[实测复算程序](../../../scripts/eval/retrieval/source-recovery-report.mjs)核对题序、标注来源数量和整批题库指纹。
