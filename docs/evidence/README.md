# 验证与回归数据

[评测数据归档与离线复算](归档说明.md) · [基线清单](archive-index.json)

新测量默认留在本机 `outputs/evidence/`。本目录收录经复核的基线与说明，压缩基线由脚本直接读取。

本目录保存面试回放、工具调用、检索和任务执行的验证记录。先按问题选择实验，再核对输入、版本和分母。下列各组专项使用不同的配置和测试集，不能合并成一个成功率。[发布登记](../../contracts/release-v1.0.json)单独记录完整候选的验收状态。

## 业务、模型、检索与运行验证

| 入口 | 实测范围 | 读数时注意 |
| --- | --- | --- |
| [第五阶段工程收尾](phase5/README.md) | 干净源码构建、迁移、浏览器、RocketMQ、Redis 和本地检索，附候选清单及失败记录 | 未使用付费模型。格式检查、功能回归与发布验收分别记录。 |
| [浏览器业务闭环](phase1-browser.md) | 五套场景覆盖岗位与简历版本、中断恢复、复盘与训练、资料生命周期、账号和工具隔离 | 使用 Mock 模型、数据库派发，验证页面行为与持久化结果。 |
| [A1 整场与回答恢复](a1-rehearsal.md) | 标准与分进程 Compose 各 3 组，六轮面试接三轮复练。另测跨标签恢复、合成资料混合检索和 Worker 接管 | Mock、RocketMQ、双 Redis。进程故障使用独立合成上游，未测真实模型完成率。 |
| [岗位首问与换题复练](p1-learning.md) | 岗位版本与原答可核对，选题和观察可跨页。九组合成换题的分类均正确，引文等全部条件通过 6/9 → 9/9 | 两批共 18 次 DeepSeek 复核，5,705 Token。同题对照，未测用户学习效果。 |
| [公共检索与 MCP 回退](p1-search.md) | 慢向量组工具超时 8/8 → 0/8，恢复组 8/8 回到混合检索 | 真实客户端、MCP 和 HTTP，向量接口注入固定候选与延迟。 |
| [分进程等待与场均用量](p1-runtime.md) | 单、双 Worker 各测并发 1、4、8、12，50 个合成开场各提交一次。另按完成场次复算历史 Token | 合成上游，时间分段有重叠。历史成本单列，不计入本次真实调用。 |
| [复核顺序与并发](p2-schedule.md) | 48 次真实复核共 28,404 Token。双路交错组比连续组少 297 个未命中输入。单路两组命中总量相同 | 固定来源前置布局，四组用不同合成主张。[历史重复请求](p2-history.md)另算。线上配置未变。 |
| [独立换题演练](live-practice.md) | 六组从岗位到复练，五组保存换题首答，一组按设计中止。另有窄屏、键盘和错误恢复 | 浏览器使用 Mock 与合成题答，未测真人学习效果。 |
| [全库并发与等锁](live-search.md) | 508 篇、12,139 块。288 次正式请求，限时后锁等待段末残留降至 0。另追踪 151 题的正确来源 | 旧版基线使用相同参数的专用连接。当时 11 道无答案题均有误返。 |
| [来源筛选与无答案](source-check.md) | 相同的 151 题，混合检索实收 119 → 144 个正确来源，词项检索 120 → 144。两路无答案误返均从 11 降到 0 | 按原句核对时混合路径新增 74 条、失去 7 条。使用本地真实索引与生产工厂，未调用对话模型。 |
| [来源恢复与独立题](source-recovery.md) | 混合检索实收 144 → 156 个标注来源，完整引文 90 → 110 条，恢复此前失去的 7 条。[独立新题](answerability-holdout.md)中，正例均收到指定来源，混合检索误返 18/24 → 15/24，纯词项 18/24 → 14/24 | 151 道调试题与 36 道新题分开。误返按缺乏依据却返回资料计，未测生成答案。 |
| [补查正文与第二批新题](source-support.md) | 混合检索完整引文从 110 增至 126 条，保留所有旧命中。第一批开发题误返 15/24 → 0/24。[第二批 48 题](answerability-holdout-v2.md)正例仍为 16/16 送达，误返 24/32 → 20/32 | 补查不计入初排召回。两批合成题难度不同，结论按同题新旧版比较。 |
| [现场记录与摘要篇幅](source-precision.md) | 第二批误返 20/32 → 0/32。混合检索引文 126 → 133，摘要总长减少 8.9%。[第三批 48 题](answerability-holdout-v3.md)误返 16/32 → 10/32，正例来源 14/16 → 13/16 | 前两批已用于开发。第三批仍有 3 道误拒，其中 1 道新增。长度按 UTF-16 码元计。 |
| [错例与换题复核](paired-results.md) | V2 和 V3 对照 18/24 → 22/24。补测三条原错例与四条检查通过。换题另测关联性 | [预算和样本](paired-protocol.md)单列。含开发补测共 62 次 DeepSeek 调用，41,803 Token。默认策略未变。 |
| [动态追问与评价](phase2/README.md) | DeepSeek Flash 对五组题、每组六种回答进行三版对照。最终版首答后提交 29/30，综合通过 19/30 | 已提交问句、需主动取证的 10 题和多轮尝试分别计分。使用程序校验和 AI 评审，无人工评分。 |
| [主张绑定与独立复核](claim-study/README.md) | 27 个情境、162 条主张。留出三分类正确 107/114 → 109/114，支持类误报 6/38 → 0/38 | 逐字交接与语义判断分开测。证据不足误判为矛盾从 1/38 增至 5/38。 |
| [取证、追问与考点切换](behavior-study/README.md) | 每版 120 条配对首答，留出综合通过 46/60 → 53/60，六轮完成 13/20 → 14/20 | 两版重新采样。20 条各测三遍，三遍都通过从 15 条降到 12 条。附盲评、人工抽检和两项用量汇总。 |
| [DeepSeek 面试缓存 P0](cache-study/README.md) | 正式面试 1,594 次请求，输入命中率 70.17% → 73.60%，完整场第六轮 42.82% → 60.88% | 每完成一场摊销的未命中输入减少 9.68%，六轮完成 12/20 → 11/20，回归首答综合通过 50/60 → 48/60。保留原版默认。 |
| [缓存优化后的三项质量修复](cache-recovery/README.md) | 恢复原版取证，最终生成保留排序和本轮控制。HYBRID 取回 31/36、缺动作 0 次、连续未知切换 20/20 | 分阶段版后测，共用本轮默认对照。命中率 69.98% → 74.94%，六轮完成 16/20 → 15/20。新题与正式组分开。 |
| [面试质量 P0 与独立测试](quality-study/README.md) | 同批 HYBRID → QUALITY，错答综合通过 12/20 → 17/20，六轮完成 15/20 → 18/20，三次都通过 14/20 → 16/20 | 命中率 75.07% → 72.76%，含中断的每完成一场未命中输入下降 10.37%。独立集应查取回 11/18 → 9/18，保持 LEGACY 默认。 |
| [跨分支引用与 FINAL 小预算对照](scope-study/README.md) | 180 条离线核验，真实模型完成 5 对，QUALITY → SCOPED 应查取回 1/3 → 3/3，程序通过 3/5 → 5/5 | 首次 FINAL 输入少 5.97%，未命中多 8.54%。共 40 次真实调用，第六对触发预算停发。SCOPED_PREFIX 只做离线验证。 |
| [跨业务分支与 FINAL 离线回归](offline-study/README.md) | 找回 50/64 条，错段拦截 56/120 → 106/120。新题首次误选 1/16，修订后同题 0/16 | 0 次模型调用。相对 SCOPED_PREFIX，六场景首次消息合计少 0.90% 字节，修复少 1.58%。没有测真实命中或费用。 |
| [业务别名与 FINAL 长历史去重](history-study/README.md) | 找回 9/14 条，错段拦截 106/120 → 115/120。最终留出集选对 10/12 持平，无预标误选 2/12 → 0/12 | 0 次模型调用。相对 CONTEXTUAL，两组六轮首次消息少 1.65% 字节，第 2–6 轮扣除前缀后少 3.71%。未测真实命中与成本。 |
| [固定预算检索与回答](phase3/README.md) | 508 篇资料、140 道有答案检索题。另选 24 道正例与 11 道资料不足题，在三档预算下共执行 420 次生成 | 分别看引文召回、答案与引用同时通过、正确拒答和耗时。重排仅用于离线实验。 |
| [故障恢复与压测](phase4/README.md) | 数据库锁竞争、消息重投、跨 API 重复提交、强制中断 Worker、SSE 续读及[公共检索故障](phase4/search.md) | Mock 用于发布批次对照，合成 HTTP 上游用于 Worker 数量对照。实际 BGE 检索单独测量，未重测付费生成模型吞吐。 |

已有归档可在项目根目录直接复核。以下命令读取项目内的样本，不启动 Docker，也不调用远程模型。

```sh
node --test scripts/phase2-evidence.test.mjs scripts/phase3-evidence.test.mjs scripts/phase4-report.test.mjs scripts/phase4-search.test.mjs
node --test scripts/claim-study.test.mjs scripts/behavior-evidence.test.mjs
node --test scripts/p2-history.test.mjs scripts/p2-schedule.test.mjs
node --test scripts/paired-review.test.mjs scripts/live-practice-cases.test.mjs scripts/live-search-report.test.mjs
node --test scripts/source-check-report.test.mjs
node scripts/source-check-report.mjs
node --test scripts/answerability-holdout.test.mjs scripts/source-recovery-report.test.mjs
node scripts/source-recovery-report.mjs
node --test scripts/answerability-holdout-v2.test.mjs scripts/source-support-report.test.mjs
node scripts/source-support-report.mjs
node --test scripts/answerability-holdout-v3.test.mjs scripts/source-precision-report.test.mjs
node scripts/source-precision-report.mjs
node scripts/behavior-ledger.mjs --check
node scripts/behavior-report.mjs --check
node scripts/cache-stats.mjs --check
node scripts/cache-quality.mjs --check
node scripts/cache-stats.mjs --check --recovery
node scripts/cache-quality.mjs --check --recovery
node scripts/cache-quality.mjs --check --hybrid
node scripts/cache-stats.mjs --check --quality
node scripts/quality-ledger.mjs --check
node scripts/quality-trace.mjs --check
node scripts/quality-report.mjs --check
node scripts/scope-report.mjs --check
node scripts/offline-study.mjs --archive
node scripts/history-study.mjs --archive
node --test scripts/history-guard.test.mjs scripts/history-study.test.mjs
node --test scripts/offline-branch-guard.test.mjs scripts/offline-study.test.mjs
node --test scripts/scope-budget.test.mjs scripts/scope-evidence.test.mjs scripts/scope-fresh.test.mjs
node --test scripts/quality-cache.test.mjs scripts/quality-holdout.test.mjs scripts/quality-report.test.mjs scripts/quality-evidence.test.mjs
node --test scripts/cache-stats.test.mjs scripts/cache-evidence.test.mjs scripts/behavior-judge.test.mjs
node scripts/phase4-report.mjs
```

浏览器和中间件实测的环境要求、重新采样与真实模型调用入口见[开发与验证](../开发与验证.md)。下方按具体问题列出专项对照和历史记录。

## 按问题查找证据

| 要验证的行为 | 先读哪份记录 | 如何判断 |
| --- | --- | --- |
| 预算不足时引文丢在哪里 | [候选排名](phase3/ranking.json) · [拼装窗口](phase3/windows.json) · [回答与判定](phase3/answers.json) | 分开核对未进入候选、整块缺失和块内截断。找到原文后还要判断回答与引用是否一致。 |
| 命令重放会重复扣额吗 | [双 API 并发](phase4/duplicates.jsonl) · [故障任务](phase4/faults.jsonl) | Redis 统计入口尝试，MySQL 记录业务额度。按任务核对日额度、会话和提交事件。 |
| 模型根据回答改变下一步 | [同题改变回答](material-agent/deep-dive.md) · [自主检索](tool-choice/active/README.md) · [规则适用范围](tool-choice/scoped/README.md) | 比对新回答、模型发起的调用、工具回执和最终问句。已有资料足够时允许零调用，预取不计为模型主动调用。 |
| 证据约束与复核 | [证据编号和主张绑定](material-agent/evidence-claims.md) · [独立复核](evidence-review/README.md) | 逐字定位、允许使用某条主张、语义上支持结论分别核对。提交后的复核保留原评价。 |
| 追问策略是否值得采用 | [评测方法与分母](agent-quality.md) · [第六批配对对照](project-followup-v6/README.md) | 对照分类、动作、实际提交、问句双评和总用量。每批只和本批对照组比较。 |
| 后半场输入从哪里变化，证据和修复是否保留 | [出站诊断与配对验收](p0-prefix/README.md) · [小额协议](p0-prefix/protocol.md) · [A 补跑](p0-prefix/recovery.md) · [B 补跑](p0-prefix/no-hint-recovery.md) | 12 场离线回放，第 4–6 轮 FINAL_PREFIX 相对 LEGACY 的 FINAL 非公共后缀减少 56.63%，ROUND_PREFIX 相对 FINAL_PREFIX 的 ACTION 非公共后缀减少 60.91%。后者未实测。A 一对完整六轮的后半场命中率为 47.82% 和 62.14%，两场均未通过整场忠实。B 完成 1/2 对，正例只有提示版问到漏写。36 次请求含 2 笔未知，反例最终生成在发送前被限额拦截。 |
| 缩短两阶段输入后，修复是否仍能复用前缀 | [整场试验](p0-prefix/README.md#session) · [独立协议](p0-prefix/session.md) | 单场首次版本用 32,801 Token，完成 4/6 轮。前四轮命中 46.65%，低于历史 FINAL_PREFIX 的 63.58%。修复版仅经离线验证，保留默认布局。 |
| 修复版是否提高整场命中率并降低每完成场消耗 | [第一阶段同题实测](p0-prefix/README.md#pair-retry) | 基线两次分别提交 2 轮和 5 轮，共 19 笔、82,119 Token。重开触及单场 13 笔上限，未启动修复版，尚无完整场次可供比较。 |
| 首轮两次修复与后半场取证增长如何处理 | [第三版离线对照](p0-prefix/README.md#session-v3) | 原校验器复现两类拒绝。12 场同轨迹回放中，第三版相对第二版的整场非公共后缀减少 10.83%，总字节减少 1.66%。真实修复率与命中率待测。 |
| 整场反馈和总结能否追溯到回答，模型是否主动查历史 | [12 个新情境与自主检索](p0-fidelity/README.md) · [盲评协议](p0-fidelity/protocol.md) | A 失实总结 6/12 → 1/12，整场忠实 3/12 → 4/12。B 主实验正例均未查明细，追加回归取齐 3/4。已见题与独立验收分开，默认关闭。 |
| 事实追问能否贯穿六轮，历史如何减少复问 | [六轮验收和记忆复测](p0-multi/README.md) · [定向回归](p0-multi/regression.md) | A 首答严格命中 1/6 → 5/6，六轮完成 6/6 → 4/6。B 新题有效 6/6 → 4/6。补丁只重测已知问题，原分母保留，默认关闭。 |
| 两项 P0 优化复测 | [独立新题与原题回归](p0-retest/README.md) · [逐句盲评](p0-retest/reviews.json) | 新题两版均开启功能。事实追问严格命中 6/12 → 11/12，整组全中 0/3 → 2/3。记忆有效追问 3/4 → 3/4，原题回归有退步。 |
| 事实规划和跨场记忆改变了什么 | [真实首答与记忆对照](p0-live/README.md) · [评审规则](p0-live/protocol.md) | 36 条首答包含 3 条未提交。分开看候选生成、两侧召回、最终问句盲评和实际用量。两项仍默认关闭。 |
| 技术资料能否找到完整引文 | [分块对照](chunking-comparison.md) · [候选排名](retrieval-candidate-diagnostics.md) | 同步核对资料范围、标注粒度、候选排名和前六块，单列资料不足的题。 |
| Worker 中断或消息重投 | [接管前后快照](phase4/split.jsonl) · [数据库专项](phase4/recovery.json) · [RocketMQ 故障记录](phase4/faults.json) | 对照任务 ID、执行代次、检查点、未知调用和最终提交次数。页面进度续读与后台任务恢复是两个独立过程。 |

## 面试 Agent 的决策与回放

| 要核对的问题 | 如何查看 | 已有结果 |
| --- | --- | --- |
| 证据判断正确后，下一问能否追到关键事实？ | [第六批 4 组三类回答、混淆矩阵与双评](project-followup-v6/README.md) | 计入未提交后，原版和实验版三类判对 10/12 和 9/12，全流程通过 10/12 和 5/12。实验版默认关闭。 |
| 追问能否判定业务要求，哪些问题在取证时就偏离了目标？ | [第五批 8 道深挖题、六项盲评和矛盾复盘](project-followup-v5/README.md) | 改前、固定检索和新版分别通过 5/8、0/8、4/8。新版 4 条边界追问全部通过，4 条矛盾澄清均未通过。 |
| 限定一个观察对象后，追问是否更准确，是否提前给出答案？ | [第四批 8 道深挖题、问句和五项盲评](project-followup-v4/README.md) | 改前、固定检索和新版分别通过 3/8、0/8、5/8。新版提交的 7 条都只问一件事，仍有 1 条把结果写进了前提。 |
| 候选人已验证基本实现，还能追问哪些风险？ | [第三批 8 道深挖题和配对复盘](project-followup-v3/README.md) | 改前和新版综合都通过 3/8，共同提交的 5 题中各自命中 4 题。新版仍有 4 题把多个判断放在一句话里。 |
| 交接决定条件后，能否减少连问？ | [第二批 8 道新题、问句原文和 AI 盲评](project-followup-v2/README.md) | 同批改前、固定检索和新版综合通过 0/8、0/8、6/8。新版 7 条已提交问句均只核实一个事实，另 1 题未提交。 |
| 简历项目里发现技术矛盾后，下一问能否只核实一个事实？ | [第一批 8 道新题、双路线对照和 AI 盲评](project-followup/README.md) | 旧版、固定检索和新版分别综合通过 0/8、0/8 和 3/8。两版 Agent 都识别了 4 道矛盾，实际各问中 3 道。 |
| 同一道题换一种回答，实际提交的下一问是什么？ | 登录页「同题分支回放」，选择 DeepSeek 归档，逐轮查看回答、引文和校验结果。[回放用法](../使用指南.md#同题分支回放) | 页面同时提供真实模型归档、Mock 归档和编写示例。观看已有归档无需调用模型。 |
| 两份交接笔记的 ACK 顺序不一致，会怎样影响追问？ | [资料分析开发集](material-agent/README.md) · [订单 A 的两轮配对](material-agent/order-two-round.md#订单-a-同批两轮配对) | 订单 A 的开关两组收到相同补答。关闭组继续问并发写入，开启组核实 ACK 失败后如何验证订单只更新一次。 |
| 候选人已经交代 ACK 时机，哪些表述能让 Agent 继续追问重投？ | [订单追问目标开发集](material-agent/order-follow-up-goals.md#最终版本的真实验收) | 最终批次分析开组首轮命中 4/6、第二轮 3/4，同批两轮有效配对 0/4。未达开发门槛，保留验证集尚未执行。 |
| 一条评价的推断有多少原文支持？ | [独立证据复核实验](evidence-review/README.md) | 在 5 个场景家族的 10 条合成验证主张上，检出 6/6 条问题主张，三分类正确 9/10。独立人工评分为 0/18。运行时可选的抽查发生在作答提交后。 |

这些专项使用不同输入和成功条件。一般追问质量的三路线对照已有 6/90 条输出、0 条人工评分，发布登记仍为 `CANDIDATE_NOT_ACCEPTED`。[三路线追问评测](agent-quality.md) · [发布登记](../../contracts/release-v1.0.json)

## 检索与协议回放

[公共 RAG 与 MCP 联调](public-rag-mcp.md)记录 31 条来源迁移、混合检索、个人资料隔离、导入验证和题库故障降级。日常扩充请用[本地全局目录](../本地全局资料库.md)，更新随版本分发的种子资料见[内置资料导入](../公共资料导入.md)。

[508 篇全库基线](global-token-budget.md)固定 1,000、2,000 和 4,000 Token 预算，在同一批 140 道题上对比两种分块和 BM25F、BGE、RRF。后续[窗口与回答实验](phase3/README.md)沿用这些排名。下方 25 份资料的早期实验使用更小的候选范围，不能直接比较百分比。

[固定 Token 预算对照](rag-token-budget.md)在 1,000、2,000 和 4,000 Token 下分别比较新旧分块的 BM25F、BGE 向量和混合检索。固定取 6 块时，新版混合检索平均消耗的正文 Token 是旧版的 3.38 倍。限制在 1,000 Token 内，旧版与新版的混合引文召回率分别为 85.63% 和 80.63%。[逐题数据](rag-token-budget.json)

[分块对照](chunking-comparison.md)使用 25 份资料和 91 道题，其中 80 道有答案题用于统计引文 Recall@6，11 道资料不足题单列。固定混合检索配置时，选定资料内的引文 Recall@6 由 80.63% 升至 90.00%。全库词项与混合的引文 Recall@6 分别由 78.13%、75.63% 升至 89.38%、85.63%。 在新分块的选定资料范围，单用词项检索为 90.63%。这组对照支持分块调整带来的变化，不能把增量归给向量融合。

[性能复测](performance-retest.md)记录历史缓存实验和当时 25 份资料的三轮检索。508 篇资料上的分档并发、向量库拒绝连接与恢复结果见[全库 HTTP 压测](phase4/search.md)。

[检索诊断](retrieval-candidate-diagnostics.md)在选定范围和全库分别发现 10、14 道题的标注引文进入 RRF 前 30，却未进最终 6 块。

[重排实验](reranker-experiment.md)保留旧语料的整集重排指标，并记录当前语料 182 组排名核对与单题真实重排。

面试回放测试读取已录制的模型请求、应答和运行结果，校验原始文件的 SHA-256 后复现历史输出、修正失败和原文引用检查；历史裸输出不会重新进入生产 Worker。[回放用例](../../backend/src/test/java/cn/edu/whu/zhizhida/interview/CloseoutRecordedProtocolTest.java) · [录制文件与校验值](../../backend/src/test/java/cn/edu/whu/zhizhida/interview/CloseoutRecordedFixtures.java)

## 运行专项结果

历史 v5 模型专项完成单轮生命周期及最终引用复核。对应验收记录还包括前端与 MCP 容器检查 11 项、面试相关回归测试 276 项、四个镜像构建及真实 BGE 推理与 pgvector 查询。[Agent 与中间件运行验收](runtime-acceptance.md)

RAG 回答层的 5 个无答案样本正确拒答，误拒修正后的 2 个定向案例通过。该结果与下述检索排序实验分别统计。v5 单轮验收覆盖一个合成案例，包含一次输出修复及独立 Agent 语义复核。

## 发布状态与验收边界

当前发布登记为 **`CANDIDATE_NOT_ACCEPTED`**，源码尚未最终冻结。仓库提供可展示的候选版本；已有记录不能支持“完整 AI 质量验收通过”或“生产成熟”的结论。以下状态来自已保存证据，不代表在当前代码上重新执行了所有历史实验。

| 范围 | 当前证据 | 能证明的内容与限制 |
| --- | --- | --- |
| 单元测试、契约、Mock 全栈及浏览器检查 | [Verify 工作流](../../.github/workflows/verify.yml) 与对应运行报告 | 验证业务、持久化和交互行为；Mock 或录制回放不能衡量真实模型的语义质量。工作流定义本身不是执行通过记录 |
| 真实模型工具与引文专项 | [引文修复记录](langchain4j-worker-citation-fix.json)为 `PASSED`，覆盖 1 个隐藏初始摘录的场景 | 证明该次服务端检索与引文映射成功；不代表模型能自主选择正确工具，也不代表所有样本通过 |
| 模型主动取证 | [支付手册开发实验](tool-choice/active/README.md)与[规则适用范围复测](tool-choice/scoped/README.md)记录原生工具调用、执行回执、逐字引文及已提交追问 | 显式查证题追问使用了新增原文，跨境退款复测排除了无关规则。不能由此推断普遍收益 |
| 同题盲评 | [两份 AI 盲评](agent-pairs-v6/README.md#追加的两份-ai-盲评)分别覆盖 17 张匿名题卡，7 对有可比结果 | 仅反映调整前的合成验证集，未计入真人评分 |
| 真实模型失败记录 | [收尾台账](closeout-model-budget.jsonl)为 `FAIL`；[预载材料](langchain4j-worker-baseline.json)、[模型自行选工具](langchain4j-worker-model-choice.json)、[检索后引文](langchain4j-worker-retrieval.json)对照未通过 | 属于对应候选与实验条件的结果；与 v5 单轮专项分别保留，不能合并为同一候选的成功率 |
| 完整发布验收 | [登记](../../contracts/release-v1.0.json)包含 12 个样本及独立的 6+3 连续流程，候选与流程输入尚未冻结，后续执行器工作仍未完成 | 尚无完整最终候选的结果和逐项人工检查，不能宣布发布通过 |
| 策略泛化与留出集 | [策略台账](kernel-model-budget.json)为开发分区实验，`heldoutExecuted=false` | 不提供留出集表现或泛化效果结论；[内核质量标准](../../contracts/agent-release-criteria.v1.json)要求的最终评测是另外的验收范围 |
| 知识检索 | 下述 25 条正例与 5 条无答案合成题的检索对照 | 只衡量特定数据与环境的召回和排序；混合检索无答案空检索为 `0/5`，不能据此宣称拒答可靠或答案正确 |

**只读状态检查。** 在项目根目录执行：

```sh
node scripts/release-status.mjs check
node --test scripts/release-status.test.mjs
```

检查器核对冻结登记与历史预算台账哈希链，输出历史批次、专项结果及尚未完成的登记工作。`check` 返回 0 只表示状态清单检查通过，输出仍为 `releaseAccepted: false`；它不重新评判模型答案，也不认证所有专项文件的内容。`node scripts/release-status.mjs require-accepted` 是拒绝把当前候选当作已验收版本的门禁，当前应返回非零退出码。检查器只支持现有候选登记；未来发布状态变化时，必须同时补齐验收证据及验证实现，不能只更改状态字符串。

**完成真实 AI 发布验收的条件。** 按登记顺序完成以下工作，并保留历史记录：

1. 补齐登记中的执行器工作：6+3 HTTP 流程和输入冻结、完整 12 样本（含派生样本）接入、后续批次证据与检查入口。冻结最终源码清单、模型可用性、提示词及配置指纹；不同候选的结果分别标识。
2. 在已明确的模型调用授权和预算范围内，核对供应商可用模型与有效价格；保留逐次请求、响应、用量及未知用量预占。默认 CI 和 Mock 浏览器测试不调用真实模型，也不提供此项授权。
3. 在同一最终候选上完成登记的批次、12/12 样本，以及独立的 6 轮面试接 3 轮复练。失败、取消、超时和未运行项全部列入结果；工具回执、来源版本、引文范围、会话关联和重试行为均可定位。
4. 按[逐项检查协议](../../scripts/closeout-review.mjs)与[检查表模板](../../scripts/fixtures/review-template.json)记录引用支持、追问相关性、重复提问、无依据纠错和复练衔接。模板本身不是完成记录；检查须注明人员、方法、时间和证据位置，没有独立评审时标为开发者人工检查。当前单轮检查器不能代替 6+3 流程验收。
5. 解决阻断问题，重跑受影响样本并完成登记要求的最终回归；核对完整证据、预算和检查表后再形成新的发布决定。若要宣称内核泛化质量，还须另外满足内核质量标准中的数据规模、留出集、人工评审和不确定性报告要求。

## 数据索引

| 数据 | 用途 |
| --- | --- |
| [Agent 与中间件运行验收](runtime-acceptance.md) | v5 真实 Worker、引用复核、RAG 回答、消息故障与容器构建的结果和复跑入口 |
| [缓存证据复核](cache-benchmark.md)与[审计结果](cache-benchmark-audit.json) | 从历史原始样本重算缓存统计，说明命中率、正文回源与 DB 查询的区别。本次 RocketMQ 批次对照与暂停领取后的恢复数据见[派发复测](performance-retest.md#rocketmq-面试任务派发) |
| [向量与章节配额消融](retrieval-ablation.md)与[逐题结果](retrieval-ablation.json) | 词项基线上的四组独立开关对照；本次固定集的配额增量为 0，不能将混合检索整体收益归因于配额 |
| [Agent 质量评测准备](agent-quality.md)与[覆盖汇总](agent-quality-smoke/summary.json) | 冻结 30 个非保留家族，提供人工盲评入口；目前仅有 6/90 条路线输出、0 条人工评分，不能宣称质量提升 |
| `closeout-1-*.plan.json`、`closeout-1-*.wire.jsonl` | 该批次的执行计划，以及逐次录制的模型请求与应答 |
| `closeout-1-*.jsonl`（运行报告）、`*.jsonl.audit.json` | 各场景的任务状态、工具回执，以及模型调用次数核对结果 |
| [closeout-model-budget.jsonl](closeout-model-budget.jsonl) | 预算和批次验收台账。批次 `closeout-1` 的两个场景均执行完成；`redis-order` 的工具回执检查失败，批次结果为 `FAIL` |
| [策略对照台账](kernel-model-budget.json) 与 `kernel-real-*.jsonl` | 策略 B0、S1、S3 在开发分区样本上的运行结果、调用用量和预算预占；模型调用前失败的批次记入台账。执行范围为开发分区，留出分区状态为未执行 |
| `agent-evaluation-*.jsonl` | 对比固定流程和工具调用流程 |
| [pgvector-acceptance.json](pgvector-acceptance.json) | 使用真实 pgvector 和模拟嵌入服务，验证索引持久化、版本隔离与删除 |
| [中文检索对照基线](knowledge-retrieval-bge.json) | 正文嵌入策略的检索基线，用于与标题加正文嵌入策略对照；包含逐题结果、无答案题空检索率及查询耗时 |
| [BGE 检索评测](knowledge-retrieval-bge-current.json) | 标题加正文嵌入策略，使用本地 BGE 和内存向量存储。评测集含 25 条正例与 5 条无答案合成题，指标见下表 |
| [本地混合 RAG 运行记录](hybrid-live.json) | 对应版本中 P01 词项检索返回 0 条，混合检索返回 4 条并命中写后读原文。当前个人检索在启用向量后遇到向量服务故障会报错，公共检索的 BM25F 回退另见[故障对照](phase4/search.md)。 |
| [供应商连接诊断](provider-business-diagnostic.json) | 模型列表查询与 TLS 连接诊断，推理调用次数为 0；模型可用性按报告中的配置和返回列表核对 |

## 知识检索指标

下表使用[历史合成集](knowledge-retrieval-bge-current.json)，以文档和章节为标注单位，取 25 道正例的宏平均，另算 5 道无答案题的空检索率。运行环境为本地 BGE 模型与内存向量存储。这里的 25 指题数，与[分块对照](chunking-comparison.md)的 25 份资料、80 道正例分开统计。

| 指标 | 词项检索 | 混合检索 |
| --- | --- | --- |
| Recall@6 | 0.960 | 1.000 |
| MRR@6 | 0.933 | 0.973 |
| nDCG@6 | 0.940 | 0.980 |
| 无答案题空检索率 | 1/5 | 0/5 |

回答层负责判断候选片段是否足以支持结论，并校验引用的文档版本和原文位置。检索评测与答案正确性、引用支持率分别验收，标注规则见[发布质量标准](../../contracts/agent-release-criteria.v1.json)。

## Worker 工具调用对照

工具调用对照使用 `deepseek-flash` 和合成面试材料。每份摘要的 `runs[].report` 指向运行明细，同名 `.audit.json` 记录持久化台账中的调用次数。

| 对照条件 | 结果 |
| --- | --- |
| [预载材料基线](langchain4j-worker-baseline.json) | 两个场景均完成。`adequate-owner` 使用预载材料直接回答，通过验收；`redis-order` 的必需工具回执检查失败，批次结果为 `FAILED` |
| [隐藏 Redis 初始摘录，由模型选择工具](langchain4j-worker-model-choice.json) | 模型完成回答，缺少必需的检索回执，验收失败 |
| [隐藏摘录，服务端先检索](langchain4j-worker-retrieval.json) | Worker 取回相关片段。提交的引文编号未通过来源校验，任务失败 |
| [服务端检索与引文目录映射](langchain4j-worker-citation-fix.json) | Worker 检索一次，模型调用一次。提交的一条知识引文与文档版本和原文偏移匹配，验收通过 |

四组对照共执行五个场景实例，合计六次推理、6,059 个输出 token，包含失败尝试。通过项覆盖隐藏初始摘录时的服务端检索与引文映射；预载材料场景的工具回执检查状态见基线报告。

完整发布验收按[发布登记](../../contracts/release-v1.0.json)执行，覆盖 12 个登记样本及连续面试、复练场景。登记状态为 `CANDIDATE_NOT_ACCEPTED`，上述专项记录用于核对各检查项的实际结果。

## 界面示例

[复盘推荐](interview-learning-desktop.png) · [个人训练计划](interview-plan-mobile.png)
