# 架构与代码入口

职智达的后端按业务拆分为 Spring Boot 模块。岗位、简历或选定题目为面试提供上下文。模型负责出题与反馈，服务端决定可读取的材料、允许的动作和何时写入会话。

## 一次回答如何落库

1. 页面向 `POST /api/interviews/sessions/{id}/answer-commands` 提交回答、预期轮次 `expectedTurn` 和 `requestId`。后端受理后返回 HTTP 202 和任务 ID。同一账号用同一个 `requestId` 重试相同的作答命令，会取回原任务。若改了回答或轮次却复用该 ID，后端返回 HTTP 409。
2. 标准部署将任务和待发送的 Outbox 记录一起提交。发布器向 RocketMQ 发送通知，Worker 收到通知后从 MySQL 领取任务并取得执行租约。模型在数据库事务外运行，按需读取岗位或简历片段、回答原文、本场选定的知识资料。工具的返回内容随任务保存。
3. 在默认的真实模型作答流程中，模型用本轮证据编号和连续原文提出判断。服务端核对原文、来源和允许的动作，再让模型从通过校验的主张中选择评价依据。最终输出未通过业务校验时可在任务预算内修正一次，仍不合法则任务失败，不提交候选评价。
4. 提交前再次检查任务归属、租约、轮次和资料使用资格。会话变更、任务终态和最终事件写入同一事务。浏览器通过 SSE 接收进度，重连时用 `afterSeq` 续读已保存的事件。若事件流反复连接失败，页面改为查询任务状态。任务成功后，页面重新读取会话，展示已保存的问答。

前端消费持久事件来更新执行进度和续读游标，正式问题在提交成功后从会话读取。[前端会话控制器](../frontend/src/pages/Interview/sessionController.ts) · [持久事件解析](../frontend/src/pages/Interview/runStream.ts)

面试执行采用异步命令接口：开场使用 `POST /api/interviews/start-commands`，训练任务使用 `POST /api/interviews/training-tasks/{id}/start-commands`。命令受理与模型执行分离，页面通过任务查询和事件订阅跟踪结果；会话查询、历史和删除使用独立接口。

`InterviewRunWorker` 调度上下文、模型、工具和校验四个阶段，分别由 `InterviewContextStage`、`InterviewModelStage`、`InterviewToolStage`、`InterviewValidateStage` 执行。`InterviewRunStore` 对外提供持久化运行接口；`RunAcceptance` 处理受理和幂等，`RunLease` 处理领取、续租与写入资格，`RunCommit` 在同一事务内保存业务结果和终态。`RunRepository` 负责查询及行映射，`RunRetention` 负责保留期清理，`RunTrainingTasks` 负责提交时关联训练任务。学习目标关联通过 `learning.api.GoalSessionLinks` 访问，由 learning 模块实现；关联写入加入已有事务。Java 类型依赖检查和 SQL 模块边界测试共同约束模块访问。

| 要看什么 | 从哪里读起 |
| --- | --- |
| 前后端从哪里启动 | [React 入口](../frontend/src/main.tsx)、[Spring Boot 入口](../backend/src/main/java/cn/edu/whu/zhizhida/ZhizhidaApplication.java) |
| 页面如何发起面试、处理断线 | [面试页面](../frontend/src/pages/Interview)、[API 客户端](../frontend/src/api) |
| 任务如何受理、取消、订阅 | [InterviewRunController](../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewRunController.java) |
| Worker 如何领任务、保存检查点 | [interview/execution](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution) |
| 如何验证回答引文 | [evaluation](../backend/src/main/java/cn/edu/whu/zhizhida/evaluation) |
| 如何把能力目标转为训练任务 | [GoalPlanner](../backend/src/main/java/cn/edu/whu/zhizhida/learning/GoalPlanner.java) 通过工具生成草稿；[LearningGoalService](../backend/src/main/java/cn/edu/whu/zhizhida/learning/LearningGoalService.java) 在用户确认后创建任务 |

### 中断后如何恢复

- **排队与取消**　[RunLease](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunLease.java) 在容量检查后按数据库时间复核排队和总截止时间。默认 10 秒内未首次领取，任务以 `RUN_QUEUE_TIMEOUT` 过期。首次领取后，退避和接管不再计算排队期限，也不延长总期限。取消先于提交生效时，任务转为 `CANCELLED`。两种情况都释放会话占用，轮次不变，同键重放只返回原任务。
- **执行租约**　Worker 每 10 秒续租一次，租期 30 秒。心跳先锁行，再取数据库时间判断租约。接管时递增 `lease_epoch`，从已保存的检查点继续。写入时加锁读取当前状态，成功提交前再次校验代次、租期、总截止时间和取消标记，迟到结果无法推进会话。
- **模型调用**　响应与后继阶段一同保存，接管后可直接处理。接管或终结时，[调用账本](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunAttemptLedger.java) 将仍为 `STARTED` 的尝试记为 `UNKNOWN`，保留预算占用。供应商可能已处理请求。`ACTION` 有剩余预算时可再次调用，`FINAL` 和 `FINAL_REPAIR` 各限一次。若 `FINAL` 已预占但响应未保存，接管后无法再次预占，任务以 `RUN_BUDGET` 失败，不能借用修正名额。[中断与接管实测](evidence/phase4/README.md#同一时刻强制结束测试-worker)

[RunCommit](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunCommit.java) 写完终态事件后按数据库时间取样，事务提交成功后才向 [Micrometer](../backend/src/main/java/cn/edu/whu/zhizhida/observability/BusinessMetrics.java) 按 `status` 记录。`zhizhida.run.duration` 从任务创建算起，不含物理提交和客户端轮询。`zhizhida.run.queue.duration` 截至首次领取，`zhizhida.run.execution.duration` 从首次领取算起，包含退避和接管。未领取的任务计入总耗时和 `zhizhida.run.never.started`，两个分段均不补零。

## 模型输出契约

生产只允许 `TOOL + A1` 和 `phased-v2`。`FIXED/LEGACY` 路由与 `B0` 仅用于 `test/it/agent-evaluation`；`S1/S3` 另需 `agent-evaluation`，实验配置禁止 API/Worker 分角色部署。升级前须结束或取消在途 Run，旧协议检查点不再恢复。

默认执行策略为 `A1`，单次任务上限为 6 次模型请求、4 次工具执行和 120 秒，保留最终生成与一次修正的预算。`phased-v2` 的 `ACTION` 阶段检查主张与证据，可提出一次 `REVISE` 调整取证，`COMPLETE` 后进入禁止工具调用的 `FINAL`。检查及修订历史随检查点保存。最终评价不能把检查中的未知项提升为确定结论，重大纠错须有已检查的资料反证。内置提示词为 `interview-prompts-v6`，字段契约为 `interview-output-v4`。[阶段协议](../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewDecisionContract.java) · [字段契约](../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewOutputContract.java)

### 轮次与动作

新建非 `FORMAL` 会话（含专项训练）默认启用 `interview-agent-v6`。服务端从剩余题位中先为尚未考察的能力各留一题，再决定能否追问。模型在允许的动作中选择追问或切换能力，用 `focus` 记录待核实主张、场景与期望证据。同一追问策略可检查不同主张，相同能力、场景和主张的重复验证被拒绝。正式模拟保留原覆盖流程，已有会话沿用原计划。

以六轮「项目深挖」教学面试为例，默认覆盖五项能力，可用一个题位追问。启用 `INTERVIEW_PROJECT_DEEP_DIVE_ENABLED` 后，新建的六轮项目深挖教学会话保留原计划前三项，最多留三个追问题位。该策略不改变正式模拟、专项训练和其他轮数的计划。满足主张绑定条件时，`ACTION` 可用 `goalReview` 复核一个历史目标。澄清或争议须引用本轮原话，结果追加到当前计划修订，保留此前各轮的判断。[计划与预算](../backend/src/main/java/cn/edu/whu/zhizhida/interview/domain/InterviewAgentPolicy.java) · [目标复核](../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewProjectGoals.java) · [追问样例与反例](evidence/material-agent/deep-dive.md)

服务端从动作及目标能力派生 `questionCompetencyId`，最后一轮固定为 `action=FINISH` 和 `probe=NONE`。只允许继续追问当前能力时，主张绑定流程可以补齐漏填的动作和目标能力。存在多种选择时，仍须由模型明确选路。生成契约只展示当前轮需要的字段，未结束时生成 `nextQuestion`，结束时生成 `finalSummary`。会话和 API 保存完整领域结构。

学习目标另用 `GOAL_PLAN` 工具循环检索已授权题目、提出或修订训练草稿，用户确认后建立任务。任务的验收要求冻结为 `InterviewTraining.objective`，进入训练上下文指导出题与追问。模型请求、用量和工具状态写入学习规划账本，跨次累计预算由目标控制。`autoAdjust` 默认关闭。用户开启后，每场完成更新观察，当前已确认批次练完才生成下一批待确认草稿，证据充分时等待本人确认目标完成。自动规划读取详细历史观察仍需开启学习观察个性化，未开启时只使用任务完成结果。暂停、取消和等待作答均不持续调用模型。计划 `focus` 保存未解决、已解决和冲突主张及观察来源，新证据可更新旧判断。[目标规划](../backend/src/main/java/cn/edu/whu/zhizhida/learning/GoalPlanner.java)

### 从原文到六维评价

`INTERVIEW_RUNS_CLAIM_BINDING_ENABLED` 默认为 `true`。使用内置模板、真实模型和 `TOOL` 路由时，带 Agent 状态的作答启用 `evidence-claims-v2`。开场、Mock、外部模板和固定检索对照不走这套编号协议。[生效条件](../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewRunModel.java) · [主张绑定](../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewClaimBinding.java)

1. **编号。** `E1` 指向本轮回答。授权资料片段和历史回答另行编号，新增检索结果只追加编号。编号只在本轮有效。Worker 接管时从仍有权使用的快照重建目录，逐条核对版本、哈希、锚点和原文区间。
2. **取证。** `ACTION` 通过 `evidenceId` 和 `quote` 引用原文。评价当轮表现必须引用本轮回答，不能挪用历史回答。技术正确性判断还需要独立资料。仅核对到资料规则时可据此追问实际做法。只有通过检查的 `COMPLETE` 结果才能产生 `C1` 等可选主张。
3. **生成。** `FINAL` 在 `result.claimIds` 中选择本轮主张。服务端还原判断和引文，交给六维评价引擎生成 `assessment.detail`。重复或未知编号、另写的评价对象都会被拒绝。未选维度保留未知。[校验与提交](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/InterviewValidateStage.java) · [编号协议对照](evidence/material-agent/evidence-claims.md)

带选定知识资料的专项训练在启用绑定时会重建 `FINAL` 消息。原始工具回执仍保存在检查点，传给最终生成的资料规则来自已核对的 `checkedRules`。当轮允许追问且没有资料疑点或专项目标接管时，服务端可据此区分查明事实、补问做法、澄清冲突和核实边界。进入 `TEST_BOUNDARY` 并选择追问时，模型填写目标、对象、谓语和条件，由服务端校验后拼成问句。问句能否真正用一个事实回答，还需单独评审。[规则适用范围](evidence/tool-choice/scoped/README.md) · [边界问句](../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewBoundaryQuestion.java)

引文必须能在授权来源的固定版本中逐字、唯一定位，回答证据不能省略拼接。服务端继续校验 JSON 完整性、字段关系、引用及资料撤销。引用覆盖结论的语义质量仍需结合原文复核，成功落库本身不代表评价正确。[输出解析](../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewOutputCodec.java) · [评价提示](../backend/src/main/resources/prompts/interview/v1/assessment.txt)

### 材料疑点、订单追问与提交后复核

这是由后端协调的多 Agent 流程。资料分析、作答和证据复核使用各自的提示与输入，由持久化结果交接。双资料对照、面试读取疑点、订单专项追问目标、提交后复核各有配置开关，标准配置默认均为 `false`。资料分析和证据复核运行于 DeepSeek 模式。常规练习沿用上面的取证与路由协议。[开关与分进程部署](启动与故障排查.md#可选部署)

| 执行时机 | 模型负责什么 | 服务端如何使用结果 |
| --- | --- | --- |
| 对照两份资料 | 比较两侧选定片段，给出双侧引文、适用条件和疑点分类 | `POST /api/knowledge/material-analyses` 登记资料对，后台领取任务并校验引文，按文档 ID、版本、正文哈希和模型配置保存结果。结果就绪后，由 `GET /api/knowledge/material-analyses/{id}` 读取。[资料任务](../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/KnowledgeMaterialAnalysis.java) · [资料分析](../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/KnowledgeMaterialAnalysisModel.java) |
| 专项训练的 TOOL 路径提交回答 | 结合本轮原话和取证结果，决定追问、暂缓或记录澄清 | Worker 从本场快照选取一条匹配疑点，冻结到本轮上下文，后续可沿用会话中已记录的疑点。服务端复核资料版本，澄清须引用能在当轮回答唯一定位的原话。[上下文初始化](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/InterviewContextStage.java) · [面试交接](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/MaterialDecisionHandoff.java) |
| 并发专项的订单重复消费题命中 ACK 疑点 | 从回答识别已说明或有争议的事实，并给出对应原话 | 服务端按事实、已问目标和剩余轮次，从六个预设目标中选择合适的下一问。例如已澄清提交后 ACK，再检查重投处理，已说明重投处理时再问验证方法。目标与问句定义在专项策略中。[订单追问策略](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/OrderFollowUpPolicy.java) |
| 已提交的异步作答命中抽查 | 用已授权的主张和引文窗口独立判断支持、矛盾或证据不足 | 提交事务登记待复核记录。后台独立调用模型并校验其引用，保存旁路意见、依据、用量或未复核原因。已提交的面试评价和旁路意见都可在「查看本场运行过程」对照。[旁路复核](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/InterviewShadowReviews.java) · [复核模型](../backend/src/main/java/cn/edu/whu/zhizhida/interview/EvidenceReviewModel.java) |

按问题选验证记录。两份资料能否改变下一问见[订单配对](evidence/material-agent/order-two-round.md#订单-a-同批两轮配对)，预设目标如何命中见[订单专项验收](evidence/material-agent/order-follow-up-goals.md#最终版本的真实验收)。[通用追问对照](evidence/project-followup-v6/README.md)关闭上述扩展，只比较首答后的判断、路线和问句。[提交后复核](evidence/evidence-review/README.md)另按单条评价主张统计。

## 数据与模型

- **材料快照**　开场时固定本场使用的岗位、简历、题目及知识内容。即使之后修改了材料，复盘也能对应到面试当时的原文。删除知识资料会撤销该来源的使用资格。
- **个人资料检索**　资料问答、自测选材和专项训练共用 BM25F 与向量融合检索。在已授权的固定版本内融合两路排名，向量命中核对完整归档，不受 SQL `LIKE` 候选池限制。未限定资料的个人库推荐使用词项，自测支持明确片段选择与无重点全文采样。面试工具按全局排名和正文预算截取片段，再按文档整理引用。在工具调用模式下，若已选资料有正文但都没有初始摘录，Worker 会在模型调用前按本轮问题检索一次，保存回执并计入工具预算。[资料选择](../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/TrainingKnowledgeCatalog.java) · [混合检索](../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/HybridKnowledgeSearch.java)
- **模型适配**　`ai` 模块封装 DeepSeek 请求、工具调用和用量处理。面试、简历优化和知识问答分别定义业务提示词和结构校验。Mock 模式仅在本机演示流程，不代表真实模型的规划与评价效果。
- **LangChain4j 集成**　SDK 负责模型协议接入，应用负责供应商字段适配、原始消息回放、工具约束和 usage 校验。模型调用统一接收完整 JSON 响应；工具执行、记忆和重试由应用运行时统一管理。
- **跨场能力观察**　轮次、能力及维度持久化到 MySQL 的 `learning_observations`，会话 JSON 保存展示和复盘快照。`LEARNING_PRACTICE_TOOLS_ENABLED` 默认开启，用户的历史个性化偏好默认关闭。用户允许后，新命令从近 180 天、同执行模式和兼容评价标准的历史中冻结最多 20 条引用，按能力、维度和场次分配名额。工具读取与提交时重查来源版本；纠正、删除和来源撤销会使相关旧引用失效。历史汇总最多读取最近 1000 条，与练习工具的召回窗口分开。[记忆选择](../backend/src/main/java/cn/edu/whu/zhizhida/learning/LearningPracticeMemory.java) · [召回排序](../backend/src/main/java/cn/edu/whu/zhizhida/learning/PracticeMemoryRecall.java)
- **检索片段如何进入面试评分**　Worker 从本轮已保存的知识检索回执中取出片段，核对所选文档的版本、哈希、片段编号、行范围和完整原文。通过核对的片段可在本轮来源目录的剩余预算内取得引文编号，模型生成和提交校验共用这份目录。被裁剪的片段可供阅读，评分时只接受目录内能逐字定位的引用。

接口路径与字段见 [OpenAPI 定义](../contracts/openapi.json)，表结构见 [Flyway 迁移](../backend/src/main/resources/db/migration)。

TypeScript 契约生成器复用 `ApiResponse<T>` 和统一错误码类型。知识库、题库与岗位的前端类型由生成 Schema 派生，界面层仅补充历史快照的空值、默认值及展示枚举；答题请求直接使用 run Answer 契约，必须包含请求编号和预期轮次。

## 中间件协作

Topic 与消费组由[资源初始化程序](../services/rocketmq/InitResources.java)创建。[运行验收](evidence/runtime-acceptance.md)记录分进程派发与跨版本接管。[恢复与并发实测](evidence/phase4/README.md)覆盖进程中断、消息重投、重复提交和分段耗时。

[Outbox 发布器](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunDispatchPublisher.java)默认每轮最多发 8 条，逐条领取，领取下一条前检查 100 毫秒批次预算。[发布租约](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunDispatchOutbox.java)独立于执行租约。首次执行前领取 `PENDING` 时，租期取 30 秒与剩余等待时间一半的较小值。接管过期的 `SENDING` 时租期恢复为 30 秒，重投沿用原事件编号。

确认和失败退避都先锁行核对发布令牌，再检查有效期。只有 Broker 确认且成功写回才计为 `confirmed`。失租回执计为 `lease_lost` 并停止本批，保留原记录供后续接管。`zhizhida.outbox.publish.duration` 只计单次发送和写回，不含轮询等待。

RocketMQ 负责异步任务通知；两个 Redis 分别承担题目快照缓存，以及提交频控、共享 AI 配额、熔断、SSE 许可和清理租约；MCP 提供只读技术资料检索。标准部署下，在「精选题目」打开「消息重复消费与业务落库」，查看解析、开始练习并提交回答，即可走通这些链路。Mock 模式使用相同的业务接口和中间件，学习记忆的持久数据保存在 MySQL。

| 用户动作 | 处理流程 | 设计说明 |
| --- | --- | --- |
| 查看解析和延伸阅读 | 后端将已发布题目的标题、标签和题干交给 MCP 工具。工具调用独立只读端口上的公共 RAG，返回外部来源或站内预览链接和阅读提示。面试 Agent 也能通过同一工具查资料。 | [全局资料库](本地全局资料库.md)同步内置与本地目录内容，MySQL 保存来源和版本，pgvector 独立表保存异步索引。全局和个人检索共用分块、BM25F 与向量融合代码。个人资料仍按账号和版本校验。资料服务故障时用户仍能读题和查看原解析。 |
| 开始练习、重复练习 | 后端核对发布状态后，按题号和版本从缓存 Redis 读取不可变快照。缓存缺失或失效时从 MySQL 归档取正文。新的开场与作答命令还要经过独立的频控 Redis，Lua 脚本原子检查计数和剩余时间。 | 题库缓存允许淘汰，频控实例使用 `noeviction`，避免缓存压力清掉限流计数。频控故障时新命令返回 503；超限返回 429 和 `Retry-After`。已受理的相同请求可以取回原任务。 |
| 提交回答，等待本轮问题 | 面试消费组同时订阅普通和延迟主题。无可用容量、仍在退避或消费异常需要重试时，先发送两秒后交付的通知，收到回执再 ACK。发送失败则保留原消息等待重投。 | 终态任务不会重启，活跃租约阻止重复领取。数据库扫描回收到期任务，为缺少待发通知的可领取任务补发提醒。资料上传也通过队列处理，原文件保存在共享目录。 |

代码可从[只读资料服务](../services/mcp-reference/server.mjs)、[题目快照缓存](../backend/src/main/java/cn/edu/whu/zhizhida/questionbank/QuestionSnapshotCache.java)、[频控脚本](../backend/src/main/resources/redis/ai-submit.lua)和[面试任务消费者](../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/RunDispatchConsumer.java)查看。要复现缓存回源、跨 API 限流和消息重投，可在具备本地测试镜像、MySQL 工具及 Maven 依赖的机器上执行 `node scripts/verify-middleware-live.mjs --offline`。[业务集成断言](../backend/src/test/java/cn/edu/whu/zhizhida/middleware/MiddlewareApplicationIT.java) · [知识导入重投断言](../backend/src/test/java/cn/edu/whu/zhizhida/knowledge/KnowledgeMqIT.java)

中间件集成测试使用两个独立的 Redis 7.4.2、RocketMQ 5.x 和临时 MySQL，覆盖跨 API 实例的限流窗口、幂等请求重放，以及落库后 ACK 丢失触发的消息重投，核对任务、会话事件和配额记录。MCP 验收通过 Mock 模型的题库 HTTP 链路检查资料检索、鉴权和服务中断行为：资料服务关闭后，延伸阅读返回 503，题目详情返回 200。在 `backend/` 执行 `mvn package -DskipTests`，准备前端依赖和 MySQL 工具后，到项目根目录运行 [`node scripts/verify-mcp-reference-live.mjs`](../scripts/verify-mcp-reference-live.mjs)。

## 验证入口

开发环境、格式检查、构建和接口校验见[开发与验证](开发与验证.md#开发与验证)。中间件、学习记忆和真实模型验收见[运行指南](启动与故障排查.md#验收入口)。

- [OpenApiContractTest](../backend/src/test/java/cn/edu/whu/zhizhida/contract/OpenApiContractTest.java) 对照实际路由与快照。生成的前端类型另由契约脚本检查。
- [LearningMemoryIT](../backend/src/test/java/cn/edu/whu/zhizhida/learning/LearningMemoryIT.java) 和 [PracticeMemoryRunsIT](../backend/src/test/java/cn/edu/whu/zhizhida/learning/PracticeMemoryRunsIT.java) 覆盖跨场召回、撤销和提交时的授权校验。
- [检索回归](evidence/retrieval-ablation.md)按文档与章节计分，同一章节只计一次。无答案题单列空检索率。[回答层验收](../backend/src/test/java/cn/edu/whu/zhizhida/knowledge/KnowledgeAnswerAcceptanceTest.java)按[发布标注口径](../contracts/agent-release-criteria.v1.json)独立检查证据和拒答。

在 `backend/` 运行 `mvn test "-Dtest=KnowledgeHybridRetrievalEvaluationTest"` 可复测词项基线。启动本机 BGE 后，追加 `"-Dknowledge.eval.embeddingModel=bge-small-zh-v1.5-q" "-Dknowledge.eval.embeddingPort=18092" "-Dknowledge.eval.embeddingDimension=512"` 对照混合检索。预热后延迟 `p95Micros` 包括本机嵌入和内存搜索，不含建索引、数据库或生成耗时。

## RAG 配置与引用规则

[分块器](../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/domain/KnowledgeText.java)合并同一标题下的相邻正文、列表和代码，保留原文偏移。[分块对照](evidence/chunking-comparison.md)固定混合检索配置，比较 25 份资料中 80 道有答案题的完整引文覆盖率，每题等权，另列 11 道资料不足题。选定资料内引文 Recall@6 从 80.63% 升至 90.00%。新分块下纯词项检索为 90.63%，这组增量只能归于分块调整。上文 5 份笔记的检索回归则按章节计分。

标准 Docker 默认启用 BGE 512 维嵌入与 pgvector。源码环境由 `enable-rag.mjs` 准备，直接运行后端时 `AGENT_VECTOR_ENABLED` 默认是 `false`。LangChain4j 接入嵌入接口及向量存储。[BM25F 词项评分](../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/domain/KnowledgeText.java#L202)区分标题与正文，RRF 按两路名次融合结果。向量最低分 `AGENT_VECTOR_MIN_SCORE` 默认 0.55。

个人库启用混合检索后，向量调用异常会返回服务不可用。MCP 只查询[公共快照](../backend/src/main/java/cn/edu/whu/zhizhida/knowledge/PublicReferenceSearch.java)，不接收用户或文档范围。公共快照先提供 BM25F，已有向量索引就绪后启用混合检索。向量查询异常时复用本次词项排名的前 30 个片段，按来源聚合后返回至多 3 条结果并标记 `mode=bm25f`，下次请求仍尝试混合检索。若向量库响应过慢，[MCP 的 2.5 秒请求期限](../services/mcp-reference/catalog.mjs)可能先于降级结果到期。

[本地 BGE 服务](../services/embedding/src/main/java/cn/edu/whu/zhizhida/embedding/EmbeddingServer.java)最多同时接纳 4 个嵌入请求，仅模型推理串行执行。读请求和写响应不占用推理许可。名额已满或等待推理许可超过 150 毫秒时返回 HTTP 503。[508 篇资料的并发与故障对照](evidence/phase4/search.md)

嵌入文本为章节标题加换行加正文，词项、向量索引和融合结果统一排除纯标题块；自测显式选中纯标题片段时提示重新选择正文。归档正文、分块 ID 和引用偏移保持稳定；预处理指纹变化时，索引任务生成新代际，待其就绪后替换旧代际。只有标题的文档清理索引并结束任务。单个资料版本的向量索引上限为 4096 个有效片段，业务正文上限为 20000 个片段；超出向量上限的资料需拆分后建立索引。

融合参数可通过 `AGENT_RETRIEVAL_RRF_K`（默认 60，范围 1..1000）、`AGENT_RETRIEVAL_LEXICAL_TOP_N` 和 `AGENT_RETRIEVAL_VECTOR_TOP_N`（默认 30，范围 1..100）设置。`AGENT_RETRIEVAL_MAX_PER_HEADING`（默认 2，范围 1..20）让不同章节先获得名额，再用剩余候选补齐；无标题片段按各自编号分组。检索配置进入工具回执指纹，调整排序不触发重新嵌入。混合评测接受对应的 JVM 参数，例如 `-Dagent.retrieval.rrf-k=60`、`-Dagent.retrieval.vector-top-n=30`，报告保存完整指纹。测试参数通过 JVM 传入，测试进程不读取 `.env`。

回答提示要求结论、证据和适用边界，支持一个结论引用多个片段，并分别说明相互矛盾的资料。追问在承接或指代时补入前文问题，检索依据来自用户问题和已归档资料。检索有候选不等于资料足够：回答器在同一次生成中判断问题所需证据，资料不足时返回 `sufficient=false` 和空 `claims`。可能原因与现场诊断分开；资料未提供的数值、步骤和结果不能补写。服务端校验引用原文与范围，语义支持度通过对照原文复核和「未解决 / 引用不支持 / 漏掉资料」反馈核对。面试正文预算以 UTF-16 单元计量，模型调用预算另行统计 token 用量。
