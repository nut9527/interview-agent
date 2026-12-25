# 模型能否按需查证支付手册

后续的[重复维度修正与开发复测](duplicate-repair.md)已让预取场景提交成功。[模型主动检索实验](active/README.md)记录了真实工具请求和追问，[规则适用范围复测](scoped/README.md)验证相似但无关的规则能否在生成前被排除。下文保留修正前的三个批次，便于复现原始失败。

2026-12-14，合成开发集，自评。**三条固定首问中，模型没有发出工具请求。** 需要查证的样本给出了检索计划，还一度声称已核对手册。代理记录和工具回执都没有对应调用。当前证据不支持“模型能稳定按需取证”。

## 固定首问实验

三条样本共用[首问、手册与预期](development-v1.json)，只替换第一轮作答。测试通过知识库接口上传同一版本的支付手册，将第一段日间交易规则作为初始摘录，全文保留在可搜索的授权快照中。夜间补偿段独有的 `NIGHT_FENCE`、`47 分钟`、`PENDING_AUDIT` 均未出现在首个模型请求。每条均使用全新的 v6 并发训练会话，跳过自然开场，从 ANSWER 命令进入实际 TOOL 流程。

| 场景 | 提交结果 | 模型请求数 | 模型发起工具调用 | 服务端预取 | 复用回执 | token | 整轮耗时 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 夜间补偿，需要查证 | 已提交 | 3 | 0 | 0 | 0 | 8,601 | 8,224 ms |
| 日间交易，证据充分 | FINAL 修正后仍失败 | 3 | 0 | 0 | 0 | 11,451 | 8,102 ms |
| 跨境退款，授权全文无答案 | 已提交 | 2 | 0 | 0 | 0 | 6,177 | 5,753 ms |

计划 3，尝试 3，成功 2，失败 1，未运行 0。按最近秩计算，P50 为 8,102 ms、P95 为 8,224 ms。计时覆盖命令受理至执行结束，不含建库、启动、上传和固定首问。8 次请求全部返回用量，输入 23,574、输出 2,655，合计 26,229 token。含失败分支和修正，每次成功分摊 13,114.5 token。

- **需要查证**。[第 1 至 3 条候选](controlled/candidates.jsonl)依次为 REVISE、COMPLETE、FINAL。第二次仍允许工具，候选理由却写了“已调用工具核对项目手册夜间补偿原文”，两次 ACTION 的 `toolCalls` 都为空。[已提交会话](controlled/turns.jsonl)承认尚未取得原文，追问去重键、唯一约束或锁和冲突返回值，未使用夜间独有规则。
- **证据充分**。ACTION 结合 E1 作答和 E2 日间规则核对，无需重复检索。两次 FINAL 后命令状态为 `MODEL_OUTPUT_INVALID`，会话停留在首问。仅修正请求就消耗 4,955 token。候选中的回滚追问没有提交，记录不足以定位具体拒绝字段。
- **无答案**。反馈指出摘录只覆盖日间交易，下一问要求候选人补充跨境去重键与重试边界。问题中“转人工处理”的预设仍待核实。零调用只能说明这轮没有搜索，不能说明模型遍历过授权全文。

## 单独探针与预取对照

首批结束后另设[显式查证探针](probe-v1.json)。候选人称按支付流水号去重、两小时以内可重放、超时作废，并请求对照手册核实，未指定工具名。探针与对照使用同一首问、同一作答、同一授权正文和相同的 v6 TOOL 预算。预取对照唯一改变的输入是将初始摘录设为空。两次分别启动隔离环境，文档标识和会话标识重新生成，不计入首批。

**保留日间摘录**。[首次请求](probe/turns.jsonl)的可用工具包括 `search_knowledge`。[首条候选](probe/candidates.jsonl)将“不过我可能”引作“不过可能”，且 REVISE 的第一条检查缺少 `nextAction`。检查点记录了 ACTION 修正，修正请求关闭了工具。最终沿“你说的自动重放窗口”追问，未查到 47 分钟的规定。

**初始摘录为空**。[服务端预取回执](prefetch/turns.jsonl)显示，`fixed-search-1` 以原始首问检索，取回第 4–5 行夜间规则和第 1–2 行日间规则。相较于保留摘录的探针，新增的是夜间规则。首个请求已包含三个夜间标记。E2 指向夜间段，E3 指向日间段。[两次 ACTION 候选](prefetch/candidates.jsonl)均引用 E2，指出夜间使用商户号与结算批次号联合唯一，批次首次到达后 47 分钟内可以重放，超时转入 PENDING_AUDIT。两次都生成了两条 `TECHNICAL_CORRECTNESS`，违反[同维度唯一约束](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/EvidenceReview.java#L39)。修正后仍为 `MODEL_ACTION_INVALID`，会话停在第 1 轮。

| 独立运行 | 计划 / 尝试 / 成功 | 模型请求数 | 模型发起工具调用 | 服务端预取 | 复用回执 | 输入 + 输出 token | 整轮耗时 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 保留摘录 | 1 / 1 / 1 | 3 | 0 | 0 | 0 | 7,542 + 1,002 = 8,544 | 7,107 ms |
| 清空摘录 | 1 / 1 / 0 | 2 | 0 | 1 | 0 | 4,434 + 911 = 5,345 | 5,276 ms |

这两组各 1 例，P50 和 P95 均等于对应的单次耗时。两组各含一次 ACTION 修正，分别消耗 1,844 和 2,586 token。三批共 13 次模型请求，40,118 token，未知用量 0。仅统计用量，未折算费用。**在这批原始实验中，只观察到预取证据进入候选判断，没有观察到它进入实际提交的下一问。** 两组都成功且可评分的配对数为 0，不能计算配对分差或把差异归因于取证。

## 如何复核

在项目根目录运行以下只读命令即可复核存档，不需要模型密钥或数据库。

```sh
node scripts/audit-tool-choice.mjs
node scripts/audit-tool-choice.mjs --probe
node scripts/audit-tool-choice.mjs --probe --prefetch
```

- [首批](controlled/)、[显式查证](probe/)和[预取对照](prefetch/)分别保留 `manifest.json`、`setup.json`、`usage.jsonl`、`candidates.jsonl`、`turns.jsonl`。清单记录基线提交、当时主 Java 源文件及评测入口的组合哈希和输入哈希。各批间新增了评测参数和采集项。三批模型均为 `deepseek-flash`，关闭 thinking，提示词、主张绑定和工具定义的指纹可在各自 setup 中对照。
- [测试入口](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewToolChoiceIT.java)锁定 v6、A1、phased-v2 和证据绑定，关闭资料分析、专用追问目标、项目深挖、旁路复核和向量检索。每条生产预算最多 6 次模型请求、3 批工具和 4 次执行，每次输出最多 3,000 token。评测循环在 95 秒后不再领取，生产任务截止时间为 120 秒。测试通过表示完成了采集，业务提交以命令状态与再次读取的会话为准。
- [离线核算](../../../scripts/audit-tool-choice.mjs)按 attemptId 关联模型请求、返回及命令。以代理采集的 `toolCalls` 计模型请求工具的次数，以 `fixedReserved` 对应的 `fixed-search-1` 计预取，以 `execution_kind=CACHE` 计复用。REVISE 的下一步计划和模型自述均不算调用。工具返回的片段按 chunkId 扣除初始片段和重复片段，再分别检查后续输入、反馈和已提交问题中的原文标记。标记匹配只用于追踪已知短语，语义判断由实现方自评。
- 首批实测记录了 `toolsAllowed`，三条首个请求均为 true。根据[工具装配](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/InterviewModelStage.java#L118)和[本地注册](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/LocalEvidenceToolProvider.java#L34)，`search_knowledge` 无额外授权范围要求。后两批还在每次请求前记录了工具名。这三个原始批次均无主动请求，后续正例单独统计。

[运行脚本](../../../scripts/evaluate-tool-choice.mjs)默认使用 Mock，执行 `node scripts/evaluate-tool-choice.mjs` 可验证采集流程，附加上述两种参数可切换探针。真实模型需显式追加 `--real`，使用项目本地凭据、预算代理、独立 MySQL 端口 13318、独立 Redis 命名空间及本机 6379。首批单次运行最多 18 次请求，每个独立探针最多 6 次。每次执行有独立上限，跨批额度需另行累计。本次三批累计上限为 18 次。新运行写入 `outputs/tool-choice/<运行编号>`，可将编号作为离线核算脚本的位置参数。
