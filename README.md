# 职智达 · AI 模拟面试平台

职智达根据岗位要求、简历与选定资料组织多轮模拟面试。候选人回答后，面试 Agent 可以追问尚未说明的事实、查证材料，或转向还没考察的能力。复盘时可从六维评价定位原话，并把薄弱项加入下一次训练。

用户可以自定义岗位和材料。内置参考资料与现有项目追问评测主要覆盖 Java 后端，其他岗位的训练效果尚未系统验证。

**想先看 Agent 怎么追问？** 启动后，在登录页打开「同题分支回放」，选择「DeepSeek · 不同回答（修正提示后）」。比较同一道订单题的两份回答，查看 Worker 实际提交的下一问、引用的原句和未通过校验的轮次。打开归档无需登录或配置模型密钥。[回放说明](docs/使用指南.md#同题分支回放)

[快速开始](#快速开始) · [面试复盘](docs/使用指南.md#根据反馈复练) · [本地开发](#本地开发) · [离线复算](docs/开发与验证.md#按任务查命令) · [发布核对](docs/开发与验证.md#发布核对)

[功能特性](#功能特性) · [项目架构](#项目架构) · [如何验证追问效果](#如何验证追问效果) · [检索与任务恢复实测](#检索与任务恢复实测) · [技术栈](#技术栈) · [文档](#文档)

## 功能特性

| 模块         | 功能                                                                     |
| ------------ | ------------------------------------------------------------------------ |
| 岗位与简历   | 提取 JD 要求、关联简历证据，支持文档导入、AI 优化、版本比较与恢复        |
| 模拟面试     | 岗位面试、项目深挖和专项训练，可选择教学练习或正式模拟，设置难度和轮数，专项训练可选用资料疑点 |
| 能力复盘     | 定位回答原文与引用依据，查看能力观察，发起复练并对照前后表现，可选独立证据复核 |
| 题库与知识库 | 题目筛选与组练、个人笔记导入、[本地全局资料库与 MCP 检索](docs/本地全局资料库.md)、[内置资料维护](docs/公共资料导入.md)、带引用的问答、自测题生成和可选的双资料对照 |
| 训练计划     | 围绕能力目标生成训练草稿，确认后创建任务，根据跨场证据调整后续计划       |

## 项目架构

React 负责交互，Spring Boot 后端按业务划分模块，MySQL 保存业务数据与任务状态。API 受理请求，Worker 执行面试和个人资料导入等后台任务。两者默认在同一进程运行，也可使用同一镜像分进程部署。全局资料目录由 API 进程同步。

### 整体架构

```mermaid
flowchart TB
    Web["浏览器 · React / TypeScript<br/>求职材料 / 模拟面试 / 能力复盘"]
    Entry["Nginx（容器部署） / Vite（本地开发）<br/>静态资源与 /api 代理"]
    App["Spring Boot 模块化后端<br/>REST API / SSE / Worker"]

    Web -->|"HTTP / SSE"| Entry
    Entry --> App

    subgraph Data["数据与任务基础设施"]
        MySQL[("MySQL<br/>业务数据 / 材料快照 / 任务 / Outbox")]
        MQ["RocketMQ<br/>面试任务 / 资料导入与索引通知"]
        Coordination["Redis · 协调实例<br/>共享配额 / 提交频控 / 协调租约"]
        Cache["Redis · 缓存实例<br/>题目版本快照"]
    end

    subgraph Intelligence["模型与资料检索"]
        Model["AI 适配层 · LangChain4j<br/>DeepSeek / 内置 Mock"]
        MCP["MCP 只读工具<br/>reference_search"]
        Public["后端公共检索端口<br/>内置资料 + 全局目录"]
        Personal["个人知识库检索<br/>账号授权 + 资料版本"]
        RAG["混合检索<br/>BM25F + BGE / pgvector + RRF"]
    end

    App --> MySQL
    App <-->|"任务投递与消费"| MQ
    App --> Coordination
    App --> Cache
    App --> Model
    App -->|"查公共参考资料"| MCP
    MCP --> Public
    App -->|"查用户选定资料"| Personal
    Public -->|"公共范围"| RAG
    Personal -->|"已授权范围"| RAG
```

MySQL 保存任务检查点与跨会话学习记忆，RocketMQ 负责任务通知与延迟重试。两个 Redis 实例分别承担协调与缓存。开启个人历史使用偏好后，Agent 可以检索历史能力观察及原始证据。

MCP 通过后端公共检索端口查找阅读材料。公共库与个人库复用检索算法，分别限定候选范围。MCP 不接受账号或个人文档 ID。公共向量查询失败时可复用本次 BM25F 排名，个人检索仍按账号和版本授权。[全局库导入与去重](docs/本地全局资料库.md) · [检索与引用规则](docs/architecture.md#rag-配置与引用规则)

### 后端模块

后端以 `cn.edu.whu.zhizhida` 为根包，业务模块通过各自的 `api` 契约协作。ArchUnit 与 SQL 边界测试约束跨模块访问。

| 模块                                 | 主要职责                                             |
| ------------------------------------ | ---------------------------------------------------- |
| `auth` / `application`               | 账号认证、演示空间，以及账号生命周期中的跨模块流程   |
| `jobs` / `resume`                    | 目标岗位与 JD 提取、简历导入与优化、版本管理         |
| `interview`                          | 面试会话、能力规划、追问策略、异步命令与 Worker 执行 |
| `evaluation` / `learning`            | 回答评价与引文核验、跨场能力观察、学习目标和训练计划 |
| `questionbank` / `knowledge`         | 题目版本与组练、资料导入与索引、知识问答和资料自测   |
| `ai`                                 | 模型协议适配、工具调用接口、MCP 与向量服务接入       |
| `quota` / `observability` / `health` | 用量配额、运行指标与链路追踪、健康检查               |

### 一次面试回答的处理流程

```mermaid
sequenceDiagram
    autonumber
    participant UI as 浏览器
    participant API as API
    participant DB as MySQL
    participant Pub as Outbox 发布器
    participant MQ as RocketMQ
    participant Worker as Worker
    participant AI as 模型与工具

    UI->>API: 提交回答、requestId、expectedTurn
    API->>DB: 同一事务写入任务与 Outbox
    API-->>UI: HTTP 202 + 任务 ID
    par 后台执行
        Pub->>DB: 领取待投递记录并取得发布租约
        Pub->>MQ: 发布任务通知
        MQ-->>Pub: 发布确认
        Pub->>DB: 核对令牌和租约后标记已投递
        MQ->>Worker: 消费任务通知
        Worker->>DB: 领取任务并取得执行租约
        Worker->>AI: ACTION 按需取证并提出判断
        AI-->>Worker: 返回检查结果和逐字引文
        Worker->>Worker: 核验来源与引文，保存可用主张
        Worker->>AI: FINAL 选择主张并决定下一步
        AI-->>Worker: 返回主张编号、反馈与下一问或总结
        Worker->>Worker: 还原评价，校验路由与引用
        Worker->>DB: 核对租约与轮次，事务提交结果和最终事件
        Worker-->>MQ: 消费确认
    and 进度订阅
        UI->>API: 订阅 SSE
        loop 直到任务结束
            API->>DB: 读取持久化事件与任务状态
            API-->>UI: 返回进度与完成状态
        end
    end
    UI->>API: 获取已保存的会话结果
    API-->>UI: 返回本轮问答与评价
```

图中以 RocketMQ 派发、真实模型、内置模板且启用主张绑定的 TOOL 作答为例。HTTP 202 表示任务已受理。响应丢失时，同一用户可用原 `requestId` 重试内容相同的命令。SSE 断线后按事件序号续读，持续连接失败时退回状态查询。

### 关键设计

- **动态决策**　新建的非正式面试默认启用 v6 自适应路由。服务端给未覆盖能力预留轮次，模型在可选动作中决定继续追问或切换考点。正式模拟按计划顺序推进，仍可在允许范围内追问。
- **按需取证**　默认策略为 `A1`，交互协议为 `phased-v2`。取证阶段可以直接采用已有原文，也可由模型发起工具请求。服务端校验参数和访问范围，限制请求次数与耗时，并区分[模型主动检索](docs/evidence/tool-choice/active/README.md)与服务端预取。
- **六维评价**　[主张绑定](docs/evidence/material-agent/evidence-claims.md)启用时，模型用证据编号提交逐字引文，服务端核验后生成可用于评价的主张编号。生成评价时只能选择已核验的主张，未覆盖维度保留未知。原文可定位，结论是否被原文支持仍需判断。
- **可靠执行**　任务与 Outbox 同事务写入。Worker 保存模型响应和工具回执，接管者按检查点和剩余预算继续。租约代次和预期轮次约束业务提交。模型请求已发出但响应未落库时，用量可能为 `UNKNOWN`，已占用的 FINAL 调用不能自动重发。
- **跨场训练教练**：模型通过工具检索题目、提出训练草稿；开启自动调整后，当前批次完成才生成下一批待确认草稿。确认后创建任务，验收要求进入训练上下文，指导出题和追问。
- **前端状态恢复**　保留待提交回答和简历草稿，处理版本冲突与账号切换。[提交后断线或刷新](docs/使用指南.md#提交后断线或刷新)时先核对服务端状态，再决定是否需要重新提交。

### 可选的多 Agent 协作

资料分析 Agent 对照显式选中的两份资料，保存带双侧原文的结构化疑点。面试 Agent 按专项训练的资料快照读取匹配疑点，结合当轮回答决定追问、暂缓或记录澄清。评价提交后，独立复核 Agent 可异步抽查一条主张，在「查看本场运行过程」展示结论和证据。Spring Boot 后端通过版本化的分析结果、面试检查点和复核记录衔接这些模型任务。[协作与代码入口](docs/architecture.md#材料疑点订单追问与提交后复核)

例如，候选人回答“提交后才 ACK”，值得追问重投如何防重。改成“先 ACK 再提交”，风险变成崩溃后如何找回漏单。[教学模式的同题实验](docs/evidence/material-agent/deep-dive.md)记录了两种实际问法，也保留了库存问题上的重复追问。该实验单独启用了六轮项目深挖，没有挂载双资料疑点。[双资料开关对照](docs/evidence/material-agent/order-two-round.md)另测同一回答如何受资料分析影响。

### 如何验证追问效果

[DeepSeek Flash 同题对照](docs/evidence/phase2/README.md)固定五组项目资料与首问，每组改变六种回答。程序核对提交、引文与动作，AI 盲评下一问是否命中缺口、只问一件事且前提有据。未采集人工评分。

| 检查项 | 修复前 | 第一轮修复 | 最终版 |
| --- | ---: | ---: | ---: |
| 缺少规则时，模型主动取回适用段落 | 2/10 | 9/10 | 8/10 |
| 现有依据充足时，未调用工具 | 6/6 | 6/6 | 6/6 |
| 首答后成功提交 | 22/30 | 28/30 | 29/30 |
| 已提交问句同时符合三项要求 | 18/22 | 22/28 | 23/29 |
| 计入未提交、技术判断错误和引文告警后的综合通过 | 13/30 | 22/30 | 19/30 |

最终版能提交更多轮次，综合通过数低于第一轮修复。例如，只用英文测试长度上限，无法区分字符数与 UTF-8 字节数，模型仍可能误判为规范冲突。更多失败样本见[逐题结果](docs/evidence/phase2/final.json)和[未采用的追问策略](docs/evidence/project-followup-v6/README.md)。

### 检索与任务恢复实测

| 验证问题 | 本机结果与适用范围 |
| --- | --- |
| 用户能否中断后继续训练 | [浏览器五套场景](docs/evidence/phase1-browser.md)全部通过，覆盖材料版本、回答恢复、复练、资料生命周期和账号隔离。使用 Mock 模型与数据库派发。 |
| 有限上下文能留下多少依据 | [508 篇全库对照](docs/evidence/phase3/README.md)在 140 道有答案题上测试三档预算。1,000 Token 下离线重排将平均引文召回率从 50.00% 提至 63.93%，但 CPU 重排 P95 达 20.97 秒，未启用在线重排。 |
| 中断及重复请求会不会多提交 | [真实中间件与合成上游](docs/evidence/phase4/README.md)中，两个 API 实例收到 8 次相同请求，只提交 1 次。强制中断 Worker 后，取证任务接管成功，已发出最终生成请求的任务按预算终止。 |
| 如何判断任务慢在哪里 | [发布与执行分段实测](docs/evidence/phase4/README.md)中，Mock 每组 3 轮各 12 个任务，单批上限 1 → 8，端到端 P95 从 6.16 降至 1.94 秒。该结果仅反映本机 Mock 负载。 |

[评测索引](docs/evidence/README.md)列出各批次的输入、完整结果和发布验收边界。固定前六块的[25 份资料分块实验](docs/evidence/chunking-comparison.md)与固定 Token 预算的全库实验使用不同语料和指标。

[离线联合回归](docs/evidence/phase5/README.md)记录了不带个人资料和本机配置的源码副本如何构建、从 MySQL V53 升级到 V56、通过浏览器走完面试和复练，以及如何验证消息重投与本地检索。这里使用 Mock 面试模型。真实模型的效果和费用只引用上面的专项实验。

### 部署方式

| 方式       | 组成与用途                                                                     | 配置入口                                                  |
| ---------- | ------------------------------------------------------------------------------ | --------------------------------------------------------- |
| 标准部署   | 一个后端进程运行 API 与 Worker，配合前端和中间件完成完整流程                   | [docker-compose.yml](docker-compose.yml)                  |
| 分进程部署 | API 受理请求与发布任务，Worker 消费任务；共享数据库、协调 Redis 和资料导入目录 | 叠加 [docker-compose.split.yml](docker-compose.split.yml) |
| 混合 RAG   | 标准部署内置 BGE 与 pgvector；源码运行使用项目内启动脚本                       | [RAG 配置说明](docs/启动与故障排查.md#混合检索)           |
| 全局资料库 | 将可共享的文件放入根目录 `date/`，启动后用 `node scripts/global-library.mjs status` 查询索引进度 | [导入和同步](docs/本地全局资料库.md) |

更详细的事务边界、检索规则与源码入口见[架构文档](docs/architecture.md)，部署步骤见[启动与故障排查](docs/启动与故障排查.md)。

## 快速开始

安装 Docker 与 Docker Compose，在项目根目录执行以下命令。标准部署会同步 `date/` 中的资料，**所有登录账号都能预览已发布的正文**。请先确认目录中只包含可共享文件。目录为空时仍会加载 35 条内置资料，其中 25 条带独立正文。首次构建需要准备镜像和依赖，[不同启动方式的默认开关](docs/evidence/phase5/config.md)有所区别。

```sh
docker compose --profile app up -d --build
```

打开 [http://localhost](http://localhost/)，点击 **进入独立演示空间**。每次进入都会创建一份独立的演示数据，可直接使用预置岗位、简历和笔记。

推荐体验路径：选择演示岗位与简历 → 开始 3 轮面试 → 查看能力复盘 → 发起复练或加入训练计划。

默认使用内置 Mock 模型，无需 API Key。接入 DeepSeek 时，在根目录 `.env` 中设置 `AI_PROVIDER=deepseek`、`DEEPSEEK_API_KEY` 和账号可用的 `DEEPSEEK_MODEL`，再执行启动命令。

双资料对照、面试读取疑点、提交后复核和订单专项追问目标默认关闭。DeepSeek 模式下可按[演示步骤](docs/使用指南.md#本机演示配置)启用前三项。订单目标仅适用于命中 ACK 疑点的专项训练。教学模式的六轮项目深挖也需单独启用，普通项目追问无需打开该策略。

查看服务状态可运行 `docker compose --profile app ps`。更多配置见 [.env.example](.env.example) 和[启动与故障排查](docs/启动与故障排查.md)。

### 服务端口

下表为默认配置。Docker 列表示“宿主机 → 容器”；源码启动使用本机端口连接中间件。

| 服务            | Docker 端口映射            | 本机开发端口 | 用途                                |
| --------------- | -------------------------- | ------------ | ----------------------------------- |
| 前端            | 80 → 80                    | 5173         | 页面入口，代理 /api 请求            |
| 后端            | 8080 → 8080                | 8080         | REST API、SSE，接口文档 /doc.html   |
| MySQL           | 3307 → 3306                | 3307         | 业务数据与任务状态                  |
| Redis 协调实例  | 6379 → 6379                | 6379         | 共享配额、租约与提交频控            |
| Redis 缓存实例  | 6380 → 6379                | 6380         | 题目快照缓存                        |
| RocketMQ        | 8081 → 8081                | 8081         | 异步任务通知                        |
| MCP 资料服务    | 容器内 18091，不映射宿主机 | 18091        | 只读技术资料检索                    |

端口可在 [.env.example](.env.example) 对应配置项中调整；`FRONTEND_PORT` 用于 Docker，`DEV_FRONTEND_PORT` 用于本机 Vite。Docker 默认前端监听所有网卡，其他已映射端口监听本机回环地址。

Docker 内置的 BGE 与 pgvector 仅在容器网络提供服务。源码运行通过 `node scripts/enable-rag.mjs` 配置 **18092** 嵌入服务与 **15432 → 5432** 向量库。[RAG 与分进程部署说明](docs/启动与故障排查.md)

## 技术栈

| 层次       | 技术                                                                             |
| ---------- | -------------------------------------------------------------------------------- |
| 前端       | React 18、TypeScript、Ant Design、Zustand、Vite                                  |
| 后端       | Java 21、Spring Boot 4、Spring Security、MyBatis-Plus                            |
| 数据与消息 | MySQL 8.4、Flyway、Redis、RocketMQ                                               |
| 模型与检索 | LangChain4j、DeepSeek、MCP、本地 BGE、pgvector                                   |
| 文档处理   | Apache PDFBox、Apache POI                                                        |
| 观测与测试 | Actuator、Micrometer、OpenTelemetry、JUnit、ArchUnit、Playwright、GitHub Actions |

## 本地开发

准备 JDK 21、Maven、Node.js 22.14+ 和 Docker Compose，在项目根目录运行：

```sh
node scripts/dev.mjs --mock-ai
```

Windows 也可运行 `.\start.cmd --mock-ai`。启动器准备依赖服务、编译后端并启动 Vite，就绪后访问 [http://127.0.0.1:5173](http://127.0.0.1:5173/)。前端使用 pnpm 9.15.9 管理依赖。

### 常用检查

| 检查               | 工作目录    | 命令                                       |
| ------------------ | ----------- | ------------------------------------------ |
| 前端检查与构建     | `frontend/` | `pnpm lint`、`pnpm test`、`pnpm build`     |
| 后端单元与架构测试 | `backend/`  | `mvn test`                                 |
| 接口契约           | 项目根目录  | `node scripts/api-contract.mjs check`      |
| 浏览器核心流程     | `frontend/` | 完成构建和浏览器安装后执行 `pnpm test:e2e` |
| 文档及故障压测归档 | 项目根目录 | `node --test scripts/documentation.test.mjs scripts/phase4-report.test.mjs scripts/phase4-search.test.mjs` |

[GitHub Actions](.github/workflows/verify.yml) 先校验四种 Compose 配置组合、接口契约和交付包登记，再运行单元测试、MySQL/Redis 集成测试、覆盖率检查、完整脚本测试、容器构建和浏览器验收。完整命令、浏览器前置条件及模型评测记录见[开发与验证](docs/开发与验证.md)和[测试与评测记录](docs/evidence/README.md)。

[运行验收](docs/evidence/runtime-acceptance.md)保留了历史 v5 单轮生命周期、引用专项和中间件验收记录。当前实现的配对评测、失败样本与发布登记见[测试与评测记录](docs/evidence/README.md)。

### 接口说明

业务接口使用 Bearer Token 认证。面试开场与回答返回 HTTP 202 和任务 ID，客户端通过任务查询或 SSE 跟踪进度，再读取会话结果。

[OpenAPI 定义](contracts/openapi.json) · [完整调用示例](docs/开发与验证.md#接口调用示例)

## 项目结构

```text
.
├── frontend/                 # React 页面、状态管理与浏览器验收
├── backend/                  # Spring Boot 业务模块、数据库迁移与测试
├── services/
│   ├── mcp-reference/        # 只读技术资料服务
│   └── embedding/            # 本地向量嵌入服务
├── contracts/                # OpenAPI 与评测契约
├── scripts/                  # 启动、验证与打包脚本
├── docs/                     # 使用指南、架构与评测记录
├── .github/workflows/        # CI 工作流
├── docker-compose.yml        # 标准部署
├── docker-compose.split.yml  # API / Worker 拆分部署
├── .env.example              # 环境配置示例
└── LICENSE                   # MIT 许可证
```

## 文档

| 文档                                                          | 内容                                      |
| ------------------------------------------------------------- | ----------------------------------------- |
| [使用指南](docs/使用指南.md)                                  | 材料准备、面试、复盘、题库和训练计划      |
| [启动与故障排查](docs/启动与故障排查.md)                      | Docker、源码启动、模型接入和运行配置      |
| [架构与代码入口](docs/architecture.md)                        | 任务事务、模块职责、检索与中间件协作      |
| [开发与验证](docs/开发与验证.md)                              | 接口示例、提示词维护、测试与源码打包      |
| [测试与评测记录](docs/evidence/README.md)                     | 评测方法、运行结果和原始证据              |
| [本地全局资料库](docs/本地全局资料库.md)                     | 共享范围、增量导入、去重、索引状态与重试 |
| [故障恢复与并发压测](docs/evidence/phase4/README.md)           | 任务接管、幂等提交、运行指标与复测命令 |

## 许可证

[MIT License](LICENSE)
