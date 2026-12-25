# 项目深挖能否跟着回答改变

2026-12-14 · 合成开发集 · DeepSeek Flash · Codex 逐题自评，未做独立盲评

**追问能随 ACK 顺序变化，但也会重复已答内容。** 先提交再 ACK 时，原答和同义改写都引出了重投防重问题。改成先 ACK 再提交后，模型转而询问崩溃后如何补回漏单。库存题里，系统已保存区分缺货和版本冲突的引文，下一问仍重复核实这一点。

[冻结输入和可接受目标](deep-dive-v1.json) · [评测入口](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/MaterialAgentEvaluationIT.java)

## 固定首问的九组对照

每批测试消息确认、缓存和库存三个主题，每题设置原答、同义改写和关键事实变化三个独立会话。固定首问和项目简介，只观察前两次作答。未挂载双资料疑点，首答提交后即提供预登记补答，即使追问偏离目标也继续。

默认六轮覆盖五项能力，最多追问一次。开启 `INTERVIEW_PROJECT_DEEP_DIVE_ENABLED=true` 后，新建的 v6 六轮项目深挖教学面试保留前三项能力，最多追问三次。第一批只改轮次，第二批还修改了提示，并允许模型引用本轮原话复核先前目标。服务端核对轮号、引文和路由。

[规划与预算](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/domain/InterviewAgentPolicy.java) · [目标和校验](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/InterviewProjectGoals.java) · [争议、纠正与回放测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewProjectGoalsTest.java)

| 固定首问组 | 计划 / 尝试 / 提交 | 首答提交 | 补答提交 | 无需修正即提交 | 追问 / 换能力 | 请求 / 已报告 token | 耗时 P50 / P95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 仅改轮次 | 18 / 15 / 11 | 6/9 | 5/6 | 6 | 11 / 0 | 41 / 138,626 | 4.45 / 7.70 秒 |
| 增加提示和跨轮复核 | 18 / 18 / 17 | 9/9 | 8/9 | 13 | 14 / 3 | 41 / 152,738 | 3.55 / 7.41 秒 |

分母为该阶段实际尝试数。两批分别有 4 和 1 次尝试失败，另有 3 和 0 次未运行。耗时取所有尝试轮次的最近秩分位数，包含修正和失败。首答共同提交 6 对，补答共同提交 4 对。两批沿用同一输入，但实际追问有差异，不能把两轮当作完全相同的对话。

按已提交的下一问核对，第一批首答后明确询问预定故障处置的有 0/6，第二批为 9/9。首答后的追问早于跨轮复核，无法把差异归因于记忆。第二批八个提交的补答中，七个转向验证或缩小未决范围，一个同时包含新问题和重复问题。模型另记七个 `CLARIFIED`、一个 `OPEN`。

| 主题 | 观察到的变化与局限 |
| --- | --- |
| 消息确认 | 改为先确认时，补答给出事件表和定时核对后，模型继续追问如何验证漏单确实补回。 |
| 缓存 | 先删缓存再提交的分支补充延迟 500 毫秒再删，模型追问更晚的旧价回填如何处理。 |
| 库存 | 原答组复问冲突与缺货的区别，还问重试计数位置。行锁分支两次 FINAL 均缺路由字段，补答未提交。 |

两批未出现真实争议后改口的案例。补答含有提示，且提示与跨轮记录同时变化。重复使用同一开发集，没有独立评分，不能推断线上质量。

## 自然开场和复练单独核对

[专项训练](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/DeepDiveNaturalStart.java)使用[相同资料](cases.json)分别生成开场，两个首答都澄清了 ACK 时机。第一批补答后继续追问并发判重，第二批 ACTION 连续重复维度，未提交下一问。专项训练沿用单能力计划，须与项目深挖分开判断。

[复练回归](../../../backend/src/test/java/cn/edu/whu/zhizhida/learning/PracticeMemoryRunsIT.java)验证了历史观察纠正后旧引用会失效。[六轮集成测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewProjectDeepDiveIT.java)和[路由测试](../../../backend/src/test/java/cn/edu/whu/zhizhida/interview/InterviewAdaptiveRoutingTest.java)覆盖模拟模型的三次追问、提前换能力、结束和回放。

## 成本与复算

包含资料分析、自然开场、作答和修正，第一批 50 次请求、173,550 token，第二批 48 次、173,441 token。共 98 次、346,991 token，未知用量 0。每批上限 64 次，关闭思考，使用 A1 和 `evidence-claims-v2`。

有本地批次记录时，可用 `node scripts/summarize-deep-dive.mjs outputs/material-agent/<批次>` 核对提交、版本、引文和用量。离线测试可直接运行 `node --test scripts/summarize-deep-dive.test.mjs`。

按[实验说明](README.md#实验如何运行)准备隔离环境。以下前两条使用真实模型，会产生费用。第一条仅调整轮次，第二条带跨轮复核。第三条使用模拟模型。

```powershell
node --use-system-ca scripts/evaluate-material-agent.mjs --deep-dive --routing-only --max-requests 64 --record-candidates
node --use-system-ca scripts/evaluate-material-agent.mjs --deep-dive --max-requests 64 --record-candidates
node scripts/evaluate-material-agent.mjs --deep-dive --mock
```
