# 跨业务分支判断与 FINAL 离线对照

2026-12-25 · 全程本地。没有请求 DeepSeek、盲评或其他模型，没有预热、扣费或新增模型 Token。默认仍是 `LEGACY`。`CONTEXTUAL` 是显式选择的实验布局。

**原先漏掉的 64 条中找回 50 条，14 条仍未识别。** 原 56 条全部保留。合计在 120 条有明确适用节的历史样本上拦住 106 次错段引用，正确引文仍可绑定 120 次。新题首次出现 1 次误选，修复后用同一批题复测，不能用复测替代首次结果。

**FINAL 首次消息比上一离线版少 857 字节，修复消息少 1,714 字节。** 这是六个固定场景分别求和的结果。与上一离线版相比，两处跨轮公共前缀长度持平。未测供应商缓存、真实生成、修复概率或费用。

[冻结预案](protocol.md) · [汇总](summary.json) · [逐题权限](branches.jsonl) · [首次新题](first-guard.json) · [逐场景长度](final.json) · [测试计数](verification.json) · [上一轮真实模型实验](../scope-study/README.md)

## 1. 先复原问题

上轮的 [SCOPED 与 SCOPED_PREFIX](../scope-study/offline.json) 共用明确标题匹配。原始题 120 条加上轮扩充 60 条，其中 120 条有适用节预标，60 条跑题或答不上。原逻辑只认回答开头少数句式后的完整唯一章名。漏掉的 64 条包括省略标题修饰语、说明做法但未复述问题、同一术语对应多个流程等情况。两批都用于调试，合并称历史集。

上轮另有 5 对真实模型对照，SCOPED 首次 FINAL 输入减少 5.97%，未命中反而多 8.54%。这说明压缩后要另查可复用前缀。这里直接对照上轮离线修订 SCOPED_PREFIX，同时列出 QUALITY 和 SCOPED。不同实验、不同单位，不能把本轮字节变化套用到上轮账单。

### 识别与取证的边界

1. [分支判断](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewBranchMatcher.java)只读同级标题与本轮问答。先查否定、职责、冲突，再看首个分句中的完整名称、限定短语和唯一简称。允许简短时间引导语。两字线索须有主题位置等约束，过滤普通、默认、系统、请求等通用词。
2. 回答不足以指向分支时，只取紧邻最新 user 的 interviewer 问题。问题须能唯一指向标题或复合标题成分，去掉线索后还须在回答中找到至少两个不同的非通用汉字二元组。二元组可重叠，属于词面启发式。比如“扫描”需配合“告警”和问答共有的上下文。答错实现并不改变他在讲的业务分支。
3. [章节定位](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewEvidenceScope.java)限定单篇、2–64 个唯一同级中文标题、每个 3–24 个汉字。来源、版本、内容摘要和原文区间仍须通过校验。重复标题、混合层级、多个文档、摘录重复或跨节等情况不收窄原目录。给 ACTION 的线索只能来自问答原文，不用缺失正文或隐藏标题补全它。
4. [绑定与回填](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewClaimBinding.java)复用原目录。E1 是回答，起初只有第一节 E2，模拟回执增加第二节 E3。先检查未限缩时两侧都能绑定，再检查限缩后的前后可见性和 `prepare` 的实际许可一致，旧编号不变。错节即使直接伪造编号提交也会被拒。没有回填就不能使用 E3。未识别时保留原目录，**两边仍可能被引用**。
5. [离线探针](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewScopeAudit.java)对每题分别用回答加一侧引文提交技术检查。旧版只传回答和资料，新版加空问题或本轮问题。Java 入口拒绝额外字段。题号、工具预期、适用节和类别只在 [Node 统计端](../../../scripts/offline-study.mjs)使用。资料的正文用于定位原文与试引，分支选择器不读取正文。

## 2. 历史集与调试轨迹

表中选对以全部有预标样本为分母。选错是选中相反分支，无预标误选单列。错段拒绝每条只试一次对侧，放弃计为未拦截。`required`、`sufficient` 是工具预期，与适用节预标分开计算。

| 历史集指标 | 旧规则 | 新规则只读回答 | 新规则加本轮问题 |
| --- | ---: | ---: | ---: |
| 正确定位 | 56/120 | 99/120 | 106/120 |
| 定位到对侧 | 0/120 | 0/120 | 0/120 |
| 无预标却选中 | 0/60 | 0/60 | 0/60 |
| 正确段仍可绑定 | 120/120 | 120/120 | 120/120 |
| 拦住错段引用 | 56/120 | 99/120 | 106/120 |
| 应查时隐藏初始首节 | 28/54 | 45/54 | 48/54 |
| 证据充分时误隐藏首节 | 0/43 | 0/43 | 0/43 |
| 原始 120 题中的有预标项 | 21/80 | 59/80 | 66/80 |
| 上轮扩充 60 题中的有预标项 | 35/40 | 40/40 | 40/40 |
| 充分答、浅答、错答、冲突答各 30 条，依次选对 | 14、7、19、16 | 24、21、28、26 | 26、23、29、28 |

从 46.67% 提高至 88.33%，增加 41.67 个百分点（按原始分数计算）。新增 50/64 即 78.13%，其中回答单独找回 43 条，本轮问题再补 7 条，来自 sale-pass 3 条和 job-watch 4 条。预期第二节且先隐藏首节的 49 条，回填后 49 条都能正确绑定 E3 且拒绝 E2。49 与 48 的差异来自有适用节但个人证据仍不足的 job-watch-shallow。历史扩充中必须检索的 5 条错答仍全保留。这里没有执行真实检索，不能把隐藏首节记作检索成功。

| 开发顺序 | 仅回答 | 加问题 | 发现及处置 |
| --- | ---: | ---: | --- |
| [1](iteration1.json) | 87 | 89 | “剔除了”被当成排除语导致 metrics-sample-conflict 丢失。入场券按钮样式的跑题答误选了校验分支。 |
| [2](iteration2.json) | 93 | 100 | 收紧排除语和问题补证，补复合简称。“我还是直接返回”又使 outbound-admission-conflict 被放弃。 |
| [3](iteration3.json) | 98 | 105 | 区分“我还是”和选择关系，识别成对限定词与主题位置。恢复原 56 条。 |
| [4，首次冻结](iteration4.json) | 99 | 106 | 较长的标题片段可在首句稍后出现，排除并列话题。先锁定摘要再打开独立题。 |
| [5，新题反馈后](iteration5.json) | 98 | 105 | 加入不了解代码、时间引导语及动作简称。误把“从来没读过设备上的采样时间”判成不熟悉实现，丢失 sensor-delay-conflict。 |
| [最终回归](branches.jsonl) | 99 | 106 | 分开判断没看过某分支、没读过代码和没读取某个业务值，恢复旧命中。 |

每轮留有匹配器摘要、题号、预期和两组输出。第 1 轮的空预标为 `null`，以后用 `0`。第 4 轮逐题文件在首次新题测试后用相同摘要的冻结源重放保存，并校验了 32 条首次输出完全相同。`at` 为各文件采集时间。最终源码和重放入口可直接复算最终结果，中间版保留输出和摘要，未保留多套旧源码。

### 对剩余 14 条的逐项判断

| 题号 | 数量 | 当前为什么放弃 |
| --- | ---: | --- |
| rag-key 的 adequate、shallow、wrong、conflict | 4 | 问题用“导入学院手册”，标题用“手册写入”。手册两节共有，错答又提到外部预览，不能按回答结论选节。 |
| mq-bytes 的 adequate、shallow、conflict | 3 | “清单发送”也是“批量清单发送”的一部分。只说清单不代表必然不是批量。 |
| catalog-miss-shallow | 1 | 页面没找到无法唯一界定目录不存在或请求失败。 |
| timeline-page-shallow | 1 | “线上页面”缺少可验证的在线日志翻页名称。 |
| blob-resume-adequate | 1 | “网页”没有直接对应“浏览器”，分片只在操作描述中出现。 |
| order-race-shallow | 1 | 点击取消不等同于发货状态，不能按结果猜状态机分支。 |
| pickup-zone-shallow | 1 | 中午测试的后文才提门店和日报，首句没有明确的报表对象。 |
| outbound-admission-adequate、route-window-shallow | 2 | “普通消息”和“普通用车”只与标题共享通用修饰语“普通”。 |

下一步适合先做有来源的对象别名和适用条件标注，再用普通与批量、待发货与已发货成对反例验证。避免用题号、标答、默认分支或隐藏正文补齐这 14 条。

## 3. 新题首次验证和回归分开

[新题集](../../../scripts/offline-branch-guard.mjs)在规则开发之外编写，共 8 个情境。每个情境各有 1 条适用第一节、1 条适用第二节、2 条应当放弃。材料、问题、回答与前四批逐项去重，见[样本检查](../../../scripts/offline-branch-guard.test.mjs)。预案先登记数据和规则摘要。新题在首次运行之后即转为回归集。

| 数据集 | 旧规则选对 | 冻结版首次 | 最终回归 | 无适用节误选 |
| --- | ---: | ---: | ---: | --- |
| 32 条新题 | 5/16 | 10/16 | 12/16 | 旧 3/16，首次 1/16，回归 0/16 |
| 历史迁移 24 条 | 10/16 | 未单测 | 14/16 | 旧、新均 0/8 |
| 广播断点 2 条 | 2/2 | 未单测 | 2/2 | 无此类样本 |

旧规则把三条先说标题再否定职责的回答选为有效。冻结版避开了这三条，但新增 `branch-5-1` 误选，“我没有看过普通拼音检索的代码，没法判断怎么匹配。”本轮已加入否定经历和不确定表达的回归。`branch-2-2` 的动词加简称、`branch-8-4` 的简短时间引导语也恢复。`branch-1-3、2-4、4-3、5-2` 主要靠问题给出分支，回答缺少充分的词面呼应，仍放弃。不能声称最终版对独立题零误选。

额外复查 [迁移题](../../../scripts/cache-transfer.mjs)和[广播题](../../../scripts/scope-fresh.mjs)。photo-fit-shallow 仍选第二节，radio-resume-wrong 和 adequate 分别选第二、第一节。迁移题的 calendar-edit-adequate 与 shallow 仍未定位。sale-pass 四条有预标答均选对，跑题和答不上都放弃。这里仅验证取证分支，未让模型生成时钟先后关系、追问或广播答案。

每条都做五次 Java 探针，238 条共 1,190 次。整节调换时 238/238 保持同一业务对象或继续放弃。固定标题只交换正文时，238/238 的分支、线索与引用许可位置不变。交换正文只是检查是否依赖规则结论，不能保证交换后原文在语义上仍正确。两项干预都不算额外独立题。

## 4. FINAL 如何测

[消息构造测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewFinalOfflineTest.java)固定合成回答、路由、工具噪声和核验后的主张，走实际 `enterFinal`。六种场景乘四种布局得到 24 个首次消息数组。每个数组再追加相同的无效主张编号 C999 响应与真实修复提示，得到 24 个模拟修复请求。最后三种场景组成连续三轮，其余三个各自从第一轮开始。不存在 24 次真实生成或实际失败。

[实验布局](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewRunModel.java)复用 QUALITY 的 FINAL 系统和首条用户消息。最新 user 原文已在 transcript，绑定主张时省去控制区里的 `untrustedLatestAnswer` 副本。压缩追问及末轮收尾说明，保留动作字段顺序、单一问题、选择或依据不能同时问、争议不预设、边界题结构和总结闭合要求。不改证据预算、工具授权、重试或服务端校验。

- 六个场景逐项断言路由、末轮标记、追问目标及其引用与 QUALITY 等价，唯一移除的控制字段为重复回答。原始工具文本、未核验主张、原始资料、取证目录和分支线索都不能进入 FINAL 或修复消息。
- [布局测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewPromptLayoutTest.java)另走真实 ACTION 消息构造、回填与 FINAL 切换。旧版本配置指纹与跨版本拒绝恢复仍检查。另测超长回答含 emoji 和换行，无绑定流程保留回答及原锚点。
- 完整长度取 Jackson 序列化 `messages` 数组，动态尾段取末条用户消息的原始 content，二者转义开销不同。公共前缀从首字符开始逐个比较，不拆代理对，分别计 UTF-16 代码单元和 UTF-8 字节。没有对完整 HTTP 请求或模型分词计数。

| 6 场景合计，UTF-8 字节 | QUALITY | SCOPED | SCOPED_PREFIX | CONTEXTUAL |
| --- | ---: | ---: | ---: | ---: |
| 首次完整消息 | 100,343 | 97,568 | 95,723 | 94,866 |
| 首次动态尾段 | 13,247 | 8,361 | 8,712 | 7,881 |
| 含历史的一次修复请求 | 117,833 | 110,087 | 108,593 | 106,879 |
| 修复提示本身 | 16,153 | 11,267 | 11,618 | 10,787 |
| 修复请求扣除与首次请求相同的开头 | 17,496 | 12,525 | 12,876 | 12,019 |
| 与上一轮公共前缀，1→2 / 2→3 | 13,153 / 13,949 | 13,519 / 14,315 | 13,153 / 13,949 | 13,153 / 13,949 |
| 公共前缀之后的部分，1→2 / 2→3 | 3,036 / 2,564 | 2,684 / 2,564 | 2,684 / 2,564 | 2,593 / 2,339 |

| 逐场景，UTF-8 字节 | 首次 SCOPED_PREFIX → CONTEXTUAL | 修复 SCOPED_PREFIX → CONTEXTUAL |
| --- | ---: | ---: |
| FIND_FACT 缺事实 | 15,400 → 15,261 | 17,474 → 17,196 |
| ASK_PRACTICE 缺本人做法 | 15,475 → 15,324 | 17,566 → 17,264 |
| RECONCILE 存在矛盾 | 15,864 → 15,704 | 18,184 → 17,864 |
| TEST_BOUNDARY 边界验证 | 16,634 → 16,543 | 19,727 → 19,545 |
| ADVANCE_ONLY 只能切换 | 15,837 → 15,746 | 17,420 → 17,238 |
| FINISH 末轮 | 16,513 → 16,288 | 18,222 → 17,772 |

相对 SCOPED_PREFIX，首次完整消息减少 0.90%，动态尾段减少 9.54%，修复完整消息减少 1.58%，修复请求在公共前缀之后的部分减少 6.66%。相对 QUALITY，首次和修复完整消息分别减少 5.46%、9.30%。修复请求包含首次历史，同一段缩短会同时影响两个长度。没有用“一定修复一次”的假设估算真实平均成本。

**前缀的限制。** 同版本跨轮前缀没有加长。与 QUALITY 混用时，前四个场景的逐字公共前缀与 SCOPED_PREFIX 等长，但只能切换和末轮分别从 15,544、16,513 缩到 15,302、15,852 字节。SCOPED 虽然自身跨轮前缀更长，却改变了系统消息。更短的输入、跨版本共享、供应商真实命中是三个不同指标。现阶段继续保留默认配置。

## 5. 复算与文件说明

2026-12-25 在 Windows、Java 21.0.12、Node 24.18.1 下完成。完整回归结果见[校验记录](verification.json)，25 组 Java 测试 360 项，Node 93 项，全部通过且无跳过。Java 测试使用本地夹具与模拟客户端。旧的离线审计和真实模型归档都通过原校验。未启动应用、Docker 或联网服务。

只读归档校验在项目根运行，无需 Maven 构建。`--archive` 使用保留的 Java 输出复算分组、迭代与长度汇总，同时检查匹配器版本摘要。

```powershell
node scripts/offline-study.mjs --archive
node --test scripts/offline-branch-guard.test.mjs scripts/offline-study.test.mjs
```

用项目已有的本地 Maven 依赖重新生成 Java 观测。以下为最小复算命令。`--check` 逐文件核对既有记录，不会覆盖它们。

```powershell
Push-Location backend
try {
    mvn -o -q '-Dzhizhida.build.directory=target/offline-study' '-Djacoco.skip=true' '-Dtest=InterviewPromptLayoutTest,InterviewFinalOfflineTest,InterviewEvidenceScopeTest,InterviewBranchMatcherTest' test
    if ($LASTEXITCODE -ne 0) { throw 'Maven tests failed' }
} finally { Pop-Location }
node scripts/scope-audit.mjs --check --build offline-study
node scripts/offline-study.mjs --check
node scripts/scope-report.mjs --check
```

复核完整测试范围时，在同一条 Maven 命令将 `-Dtest` 的值换为 `verification.json` 的 `javaSuites[].suite` 以英文逗号连接的列表。Node 选取如下。

```powershell
$testFiles = Get-ChildItem -Path scripts/eval/interview/behavior/behavior-*.test.mjs,scripts/phase2-*.test.mjs,scripts/cache-*.test.mjs,scripts/quality-*.test.mjs,scripts/claim-study.test.mjs,scripts/scope-*.test.mjs,scripts/offline-*.test.mjs
node --test $testFiles.FullName
```

- `branches.jsonl` 每行一个题号。`expected` 和 `matched` 取 1、2 或 0，0 分别表示没有唯一预标和程序放弃。`old`、`answer`、`context`、`reversed`、`swapped` 依次为旧版、只读回答、加入问题、对调章节、仅交换正文。`cue` 记录实际使用的问答短语。`initialE2` 和 `refreshedE2/E3` 为可见且允许绑定的布尔值。
- [原题](../../../scripts/behavior-cases.mjs)、[上轮扩充](../../../scripts/quality-holdout.mjs)与上述三个题集保留问题、回答和合成原文。`summary.json` 内 `history` 只含前两组，`byGroup` 分组单列，`guardFirst` 为首次独立结果，`sizes` 保留两种长度单位。
- [只读运行器](../../../scripts/scope-java.mjs)只加载项目内的测试类和 Jackson。`--preview` 打印新观测。`--write` 只能新建归档，已有文件不会被覆盖。只归档必要数据，不保留 JVM 属性、原始测试日志或凭据。
