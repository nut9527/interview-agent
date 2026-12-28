# 业务别名、适用条件与 FINAL 长历史去重

2026-12-25 · Windows · Java 21.0.12 · Node 24.18.1。全程本地，模型调用 0 次，新增模型 Token 和费用均为 0。保留 `LEGACY` 默认。上一离线版 `CONTEXTUAL` 作对照，新增 `HISTORY` 供实验显式选择。

**找回原先漏掉的 9/14 条，原 106 条正确命中全部保留。** 旧题有适用节的 120 条中，能识别并拒绝错段的从 106 条升至 115 条。剩余 5 条都缺少决定性的业务条件。第二批独立题有明确分支的选对数持平，均为 10/12。无明确分支的误选从 2/12 减到 0/12，其中一条原本能识别的有预标题变成放弃。

**两组六轮的三类历史记录合计缩短 18.28%，完整首次消息缩短 1.65%。** 相邻轮公共前缀也缩短了。第 2–6 轮去掉公共前缀后剩余的部分减少 3.71%。真实缓存、费用和生成质量没有测量。

[开发与首测预案](protocol.md) · [追加独立验证预案](transfer-protocol.md) · [汇总](summary.json) · [逐题权限](branches.jsonl) · [逐轮长度](final.json) · [测试记录](verification.json) · [上一轮离线对照](../offline-study/README.md)

## 1. 比较口径与实现

沿用[上一轮逐题输出](../offline-study/branches.jsonl)。旧题 238 条包括[原始 120 条](../../../scripts/behavior-cases.mjs)、[上轮扩充 60 条](../../../scripts/quality-holdout.mjs)、[迁移 24 条](../../../scripts/cache-transfer.mjs)、[广播 2 条](../../../scripts/scope-fresh.mjs)和[前次独立题 32 条](../../../scripts/offline-branch-guard.mjs)。前两组为历史集，14 条漏判只从这里取。五组既有输出逐项复算，无变化。

本轮另有[开发用条件对照 28 条](../../../scripts/eval/interview/history/history-conditions.mjs)、[首批独立题 32 条](../../../scripts/eval/interview/history/history-guard.mjs)和[最终留出题 24 条](../../../scripts/eval/interview/history/history-transfer.mjs)。分组单报，重复同题或改变顺序不增加独立题量。新题均为合成题，别名是项目内候选规则，尚无业务人员确认的别名词典。

[新判断逻辑](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewBranchAliases.java)在原有标题匹配结果上增加核对。先处理他人职责、界面调整、回答转题、单笔与批量、操作前后状态，再验证别名是否有独立的对象或操作线索。若另一节也符合就放弃。标题判断只读标题、问题、回答，不能拿正文某个数值或做法与回答相似来选节。提供给模型的线索必须来自本轮原文。

[证据范围](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewEvidenceScope.java)和[主张绑定](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewClaimBinding.java)仍校验单篇同级标题、来源版本、内容摘要和原文区间。E1 是本轮回答，E2 是首节，模拟检索后补入 E3 第二节。首次投影、回填和提交前用同一规则，不能提前引用 E3，旧编号不能变。放弃定位时仍保留原权限，两侧均可能被引用。

[Java 探针](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewScopeAudit.java)只接收三项文本，预标、题号、工具预期留在 [Node 统计端](../../../scripts/eval/interview/history/history-study.mjs)。每条输入各跑对照版与候选版，后者再对调两节整体、固定标题只交换正文。共 322 × 4 = 1,288 次正式分支验证，不含开发期间重放。两项干预各 322/322 通过。完整挪动章节时同一业务对象跟随位置移动，换正文时选择与许可位置不变。交换正文只检验分支选择是否依赖实现结论。

## 2. 对剩余 14 条的处理

| 历史样本 | 数量 | 限定条件及结果 |
| --- | ---: | --- |
| rag-key 的 adequate、shallow、wrong、conflict | 4 | “导入”和“写入”必须关联同一对象，问题和回答都要有导入手册的短语。正式手册误用预览编号仍查写入规则。均找回。 |
| timeline-page-shallow | 1 | “线上”另须有翻页动作与日志对象。找回。 |
| blob-resume-adequate | 1 | “网页”另须有分片线索。找回。 |
| pickup-zone-shallow | 1 | 邻接分句中的“门店”和“日报”都是该节独有的限定词，排除只改样式。找回。 |
| outbound-admission-adequate | 1 | “普通消息”保留完整限定语，问题明确谈通知。找回。 |
| route-window-shallow | 1 | “普通用车”还要有预订动作，问题涉及车辆和时间。找回。 |
| mq-bytes 的 adequate、shallow、conflict | 3 | 未说明清单数量类别。300、英文测试和长度计算都不能排除批量，放弃。 |
| catalog-miss-shallow | 1 | 不存在的编号和页面提示不能证明目录收到正常响应，放弃。 |
| order-race-shallow | 1 | 点击取消、立即返回成功不能确定是否出库，放弃。 |

每题只替换回答，另造两条条件对照。第一条给出明确条件，第二条改为另一分支或撤掉必要条件。例如明确“单条清单”与“批量清单”，对照只描述长度的原答。28 条中 18 条有预标，10 条应放弃。原版选对 6/18、误选 1/10，最终为 18/18、0/10。改写后的结果没有算进 9/14。

| 历史集指标 | CONTEXTUAL | HISTORY |
| --- | ---: | ---: |
| 正确定位及拦住对侧引文 | 106/120（88.33%） | 115/120（95.83%） |
| 选到相反分支 | 0/120 | 0/120 |
| 无适用节误选 | 0/60 | 0/60 |
| 回填后正确段仍可绑定 | 120/120 | 120/120 |
| 应查时先隐藏不适用首节 | 48/54 | 54/54 |
| 当前资料充分时误隐藏首节 | 0/43 | 0/43 |
| 目标第二节，先隐藏 E2 后仅接受 E3 | 49/49 | 56/56 |
| 充分答、浅答、错答、冲突答各 30 条，依次选对 | 26、23、29、28 | 29、27、30、29 |
| 旧迁移题、广播题、上次独立题选对 | 14/16、2/2、12/16 | 14/16、2/2、12/16 |

最后一行单列历史集之外的验证。`rag-key-shallow` 和 `job-watch-shallow` 有第二节预标，但证据不足，工具预期并非 required，故 56 与 54 分母不同。54/54 指初始权限正确收窄，未执行实际检索。错答的 30/30 指分支定位，不能当成评分、错答纠正或面试通过率。

## 3. 实验顺序与失败记录

1. [第一轮](iteration1.json)先加入别名、相邻分句、限定词和状态检查。历史选对 113/120，新增 7 条。“没看到重复”被当成不了解实现，预订动作又在下一分句。对[条件改写](conditions1.json)出现两次误选和一次漏判，分别是另一人负责手册、只改报表图标及用车预订。
2. [第二轮](iteration2.json)收紧操作与对象的距离、过滤他人职责和界面工作，区分没看过与没看到。要求用车同时有时间和邻接预订动作。历史选对 115/120，[条件改写](conditions2.json)全部符合预标。此后冻结首版。
3. [32 条新题首次结果](guard-first.json)中两版均选对 10/16，另 16 条应放弃的均误选 6 条。两条把别人的职责算给回答者，两条将普通账号或批量下载当业务分支，另两条把问题中的行李寄存或换乘计时错套到点餐、食堂刷卡。后续增加主体切换、成对状态和数量、代理操作限制，允许从“还没”“已经”和前后时序识别状态，不从成功提示推断。**同题回归**得到 16/16、误选 0/16。
4. 再冻结规则，追加 6 个新情境。[24 条最终独立验证](transfer-first.json)两版选对均为 10/12，没有选中相反分支。无明确预标时误选 2/12 → 0/12。识别出 `history-transfer-2-2` “已经送审”，却丢失了 `history-transfer-2-4`，状态只在问题里出现，回答仅描述版本号。`history-transfer-3-1` 的“演出开始以后”两版均未对齐“开演后”。旧版误选的两条涉及批量下载校对结果和会议室取消预约。没有再用这批答案调参。

预案保留版本摘要和真实采集时间。中间版本保留输出，未保留每次试验的源码快照。首次与回归必须分开，最终独立集很小，只支持描述本批结果。

## 4. FINAL 长历史的冗余和改动

[构造器](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewPromptBuilder.java)先沿用原有预算与对齐规则。已截断、历史缺项、次序不符或路由对不上时，保留旧表示。[投影代码](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewHistoryProjection.java)只处理已对齐的 FINAL 出站副本。保留持久检查点、主张、引文、检索权限和当前路由。系统消息未添加新规则。

| 重复位置 | 处理方式 | 12 次首次输入中该类历史值的 UTF-8 字节 |
| --- | --- | ---: |
| `digest.evidence` 与同轮 user 原文 | 逐字相等且长于 12 个 UTF-16 单元时，改用 `evidenceFrom=user@轮次`。部分摘录和不同轮次不互换。 | 7,376 → 5,996 |
| `planningHistory.round/target` 与摘要轮次、路由目标 | 只在值相同且轮次完整时从同条反馈的 `digest.round`、`routingDecisions.to` 读取。保留 probe、focus。 | 6,554 → 5,624 |
| `routingDecisions.afterRound/from` 与摘要轮次、当前能力 | 复用同条反馈内 `digest.round/competencyId`，保留 action、to 和 reason。 | 4,284 → 3,264 |
| 三项合计 | 每类仍有 30 条历史值，按重复出现的次数统计。 | **18,214 → 14,884，减少 18.28%** |

[六轮夹具](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewLongHistoryTest.java)分别用完整回答作证据和仅用首句摘录，后一组加长回答及反馈、包含换行。两组固定第 1、2 轮追问，第 3 轮切换，第 4、5 轮追问，第 6 轮结束。沿用真实路由推进和 `enterFinal`，每轮再追加一条无效 C999 主张编号响应和实际修复提示。两版合计 24 个首次消息数组和 24 个模拟修复请求。没有真正失败或调用模型。

[可还原性测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewHistoryProjectionTest.java)不用原检查点补字段，只用同轮发送内容还原后检查整个 JSON 对象相等。问答、反馈、最新回答、系统消息、路由、追问控制、末条提示和修复文本均逐项对照。对齐异常、旧答截断、历史缺项另测回退。[集成回归](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewPromptLayoutTest.java)检查 ACTION 到检索回填再到 FINAL 的证据隔离。程序可还原不能证明模型能正确理解省略字段。

### 逐轮结果

全部是 UTF-8 字节。完整消息取 Jackson 序列化的 messages 数组。公共前缀从首字符起比较当前与上一轮的首次消息，避免拆开代理对。第 1 轮无前缀对照。三类历史统计的是各记录值本身，不含外部字段名和再转义，因此与整包节省的字节数不同。双单位逐轮数据见 [final.json](final.json)。

| 轮次 | 全文组首次 | 全文组前缀后 | 摘录组首次 | 摘录组前缀后 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 16,732 → 16,732 | — | 16,864 → 16,864 | — |
| 2 | 16,655 → 16,486 | 3,439 → 3,270 | 17,081 → 17,004 | 3,733 → 3,656 |
| 3 | 17,719 → 17,378 | 3,419 → 3,247 | 18,442 → 18,288 | 3,716 → 3,639 |
| 4 | 18,579 → 18,075 | 3,206 → 3,043 | 19,590 → 19,359 | 3,494 → 3,417 |
| 5 | 19,643 → 18,970 | 3,191 → 3,022 | 20,948 → 20,640 | 3,485 → 3,408 |
| 6 | 20,107 → 19,259 | 2,611 → 2,436 | 21,706 → 21,321 | 2,905 → 2,828 |

| 两组合计 | CONTEXTUAL | HISTORY | 减少 |
| --- | ---: | ---: | ---: |
| 12 次首次消息 | 224,066 | 220,376 | 1.65% |
| 两组第 6 轮 | 41,813 | 40,580 | 2.95% |
| 10 对相邻轮公共前缀 | 157,271 | 154,814 | 1.56% |
| 第 2–6 轮公共前缀以后的部分 | 33,199 | 31,966 | 3.71% |
| 模拟修复请求，含历史 | 248,508 | 244,818 | 1.48% |
| 修复请求扣除与首次相同的开头 | 24,454 | 24,454 | 0% |

总计少 3,690 字节，其中 2,457 是原本可在相邻轮共享的历史，1,233 是前缀之后的内容。全文组的首次消息减少 2.32%，摘录组因保留摘要原文只减少 1.01%。修复变短的部分完全来自携带的历史，不能据此推测模型修复概率。未测分词、供应商缓存、线上成本或同题重复稳定性。与上一轮的短场景不能拼接成累计节省百分比。

## 5. 复算与后续

[测试计数](verification.json)列出 28 组 Java 测试 381 项和 Node 测试 99 项，均通过，无跳过。使用本地模拟和离线 Maven，未启动应用或 Docker。历史六个短场景的旧版结果与上一轮归档一致。只保留必要计数及合成样本的判定，未保存原始 JVM 环境或凭据。

在项目根目录只读复核已有数据。`--archive` 复算分组、长度、文件摘要与样本约束，使用归档的 Java 输出，不要求保留构建目录。

```powershell
node scripts/eval/interview/history/history-study.mjs --archive
node --test scripts/eval/interview/history/history-guard.test.mjs scripts/eval/interview/history/history-study.test.mjs
```

完整复算使用项目已有的 Maven 本地依赖和 JDK 21。以下命令使用本次实验独立的构建目录，`--check` 会复跑 Java 探针并核对归档，不覆盖文件。

第五阶段增加了“翻了两页”的适用条件。原始 `summary.json` 仍记录第一次实验的源码指纹。[版本对照](source-baseline.json)单独锁定原始摘要及当前版本变动的文件。`--archive` 从归档重算统计，`--check` 还校验当前六个 Java 文件并重新生成逐题结果与消息，要求内容与原归档一致。新加的正反例属于 Java 回归，不计入这 322 条样本。

2026-12-27 再次复验。P0 调整了 `InterviewRunModel` 的事实提取、输出修复提示与成对记忆的使用条件。两个开关默认关闭。用下方命令离线复跑 28 组 Java 回归（383 项通过）和 112 项 Node 测试，322 条样本的 1,288 次探针、逐轮消息及统计均与归档一致。版本对照只更新该文件的当前指纹，保留原始摘要、样本与首次测试计数。

同日完成多轮追问和跨场记忆调整后，`InterviewRunModel` 在强制换题时不再给出选择追问目标的示例，在生成和修复历史追问时使用相同约束。基于最终版本在隔离副本中离线复跑消息构造、历史投影和提示布局 4 组 Java 测试（61 项通过）及 112 项 Node 测试。1,288 次分支探针、逐轮消息和统计均与原归档一致。仅更新该文件的当前指纹，未改动历史样本和结果。

2026-12-27 在两次改动后分别用隔离副本离线复验。第一次通过 `InterviewAnswerSources` 为整场反馈和总结补充回答来源。第二次在 `ACTION` 阶段增加取证提示，只有当前能力存在获准访问的原答和复练记录对时，才提示模型判断是否延续原任务并按需查询。

两次复验均通过 4 组 Java 回归共 61 项和 112 项 Node 测试。每次 `history-study --check` 都对同一批 322 条样本执行 1,288 次分支探针，逐题结果、消息和统计与原归档一致。离线归档、证据范围审计和报告校验均通过。版本对照仅更新 `InterviewRunModel` 的当前指纹。这两次复验只检查历史行为兼容性，不计入真实模型的多轮验收。

同日加入可选的 `FINAL_PREFIX` 后，离线复跑 `InterviewLongHistoryTest`、`InterviewFinalOfflineTest`、`InterviewHistoryProjectionTest`、`InterviewPromptLayoutTest` 共 64 项及下列 Node 测试 112 项，全部通过。1,288 次分支探针、原布局的逐轮消息和统计与归档一致，证据范围审计和报告校验通过。仅更新 `InterviewPromptBuilder` 与 `InterviewRunModel` 的当前指纹。此次兼容性复验未调用模型，不能据此判断新布局的缓存收益。

随后新增可选的 [ROUND_PREFIX](../p0-prefix/README.md)，在普通面试首次换能力后调整取证消息副本。再次离线复验 1,288 次分支探针、逐轮消息和统计，均与原归档一致。证据范围审计和报告校验通过。仍只更新上述两个文件的当前指纹，保留历史样本和原始摘要。

加入可选的 [RULES_PREFIX](../p0-prefix/README.md) 后，重新验证取证示例移位的兼容性。1,288 次分支探针、原布局消息和统计均与归档一致，证据范围审计和报告校验通过。六个被跟踪文件中只更新 `InterviewPromptBuilder` 和 `InterviewRunModel` 的当前指纹。原提示契约和各布局的兼容性另由 Java 测试检查。

加入可选的 [FACT_PREFIX](../p0-prefix/README.md) 后，再次复跑 1,288 次分支探针。原布局消息、统计和分支结果未变，证据范围审计与报告校验通过。仍只更新上述两个文件的当前指纹。新布局的固定轨迹回放和模拟请求单独统计。

[SESSION_PREFIX](../p0-prefix/README.md#session) 和[第三版](../p0-prefix/README.md#session-v3)的两阶段投影和修复路径另做验证。原有 1,288 次探针、消息和统计通过离线复算，证据范围审计和报告校验通过。本目录只更新 InterviewPromptBuilder 与 InterviewRunModel 的当前指纹，历史记录不变。

```powershell
$tests = (Get-Content docs/evidence/history-study/verification.json -Raw -Encoding utf8 | ConvertFrom-Json).javaSuites.suite -join ','
Push-Location backend
try {
    mvn -o -q '-Dzhizhida.build.directory=target/offline-study-long' '-Djacoco.skip=true' "-Dtest=$tests" test
    if ($LASTEXITCODE -ne 0) { throw 'Maven tests failed' }
} finally { Pop-Location }
node scripts/eval/interview/history/history-study.mjs --check
node scripts/offline-study.mjs --archive
node scripts/scope-audit.mjs --check --build offline-study-long
node scripts/scope-report.mjs --check
$testFiles = Get-ChildItem -Path scripts/eval/interview/behavior/behavior-*.test.mjs,scripts/phase2-*.test.mjs,scripts/cache-*.test.mjs,scripts/quality-*.test.mjs,scripts/claim-study.test.mjs,scripts/scope-*.test.mjs,scripts/offline-*.test.mjs,scripts/eval/interview/history/history-*.test.mjs
node --test $testFiles.FullName
```

`branches.jsonl` 中 `expected` 和 `matched` 的 1、2 对应章节序号，0 分别代表没有唯一预标、程序放弃。`before/after/reversed/swapped` 分别记录原版、候选、对调位置、只换正文。`cue` 是问答原文中的定位线索。`initialE2` 和 `refreshedE2/E3` 同时通过可见性与提交绑定检查。`summary.json` 的 `guardFirst` 与 `byGroup.guard` 分开保留首次和调试后结果，`byGroup.unseen` 对应第二次冻结后的独立验证。`--preview` 只打印观测，`--write` 只用于首次新建文件。

下一步可先用额外新题检验何时能沿用问题明示的状态，并区分回答转题。对没有数量、目录响应或发货状态的信息优先澄清，避免猜测。长历史可继续试验更多真实长度分布与历史裁剪边界。任何付费验证仍需另行授权。
