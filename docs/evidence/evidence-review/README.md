# 独立证据复核 Agent 实测

2026-12-08，使用 `deepseek-flash` 对同一批面试评价模拟关闭和开启复核。验证集有 10 条主张，覆盖 5 个场景家族。按项目合成参考标注，复核器检出 6/6 条问题主张，保留 4/4 条有依据的主张。支持、矛盾、证据不足三类完全判对 9/10 条。生产面试仍使用现行提交链路。[冻结输入](cases.json) · [参考标注](references.json) · [逐条复核结果](first-run/results.jsonl)

## 同一句回答能支持什么

原回答是“我在 Redis 里记消息 ID，重复的就跳过。” 实验据此构造了两条评价。另从已提交的真实模型回放里取出一条原评价，单独走了一遍复核入口。

| 来源 | 待核评价 | 复核结果与处置 |
| --- | --- | --- |
| 验证 r05 | 候选人描述了在 Redis 里记录消息 ID 并跳过重复消息 | 支持。保留对答题内容的描述。 |
| 验证 r06 | 候选人的实现先写 Redis 再更新订单，订单更新失败后重投一定会被跳过 | 证据不足。原话没有交代写入顺序或失败后的行为，这条重大纠错在模拟中暂缓提交。 |
| 回放 A 分支第 1 轮 | “仅说明用 Redis 记消息 ID 并跳过重复” | 独立请求返回支持，并给出回答原句。归档保留运行 ID、反馈原文位置和证据来源版本。 |

前两条使用同一句话检验推断边界。第三条验证复核器可以读取已有回放的实际提交结果，单列于验证集之外。[真实回放](../../../frontend/src/pages/Interview/branchReplayRetestDeepSeek.json) · [抽取位置与候选](replay-claim/candidate.json) · [独立复核结论](replay-claim/verdict.json)

## 开关对照

关闭时输出原评价。开启时，有证据支持的主张保留，普通存疑主张改为待核实，缺少依据的重大纠错暂缓提交。未能完成复核的评价也暂缓提交。一个样本对应一条主张，表中的“提交”指实验模拟的评价输出。

| 指标 | 开发集 | 验证集 |
| --- | ---: | ---: |
| 样本 / 场景家族 | 4 / 4 | 10 / 5 |
| 检出问题主张 / 参考问题主张 | 2 / 2 | 6 / 6 |
| 误拦 / 参考支持主张 | 0 / 2 | 0 / 4 |
| 三类判定完全匹配 | 4 / 4 | 9 / 10 |
| 关闭后仍保留的问题主张 / 已提交 | 2 / 4 | 6 / 10 |
| 开启后仍保留的问题主张 / 已提交 | 0 / 3 | 0 / 8 |
| 开启后暂缓提交 | 1 | 2 |
| 额外请求 / 已报告 token | 4 / 2,038 | 10 / 5,521 |
| 单条复核耗时 P95 | 940 ms | 1,137 ms |

两组均无超时、未复核或用量未知的请求。所有登记样本都接受一次复核，其中包括普通对照，故本批次全样本与已请求样本的单条复核耗时 P95 相同。真实回放另用 1 次请求、526 token。全部实测共 15 次请求、8,085 token。这里测的是复核本身的附加耗时，线上整轮面试时延尚未测量。[统计与人评覆盖](first-run/summary.json) · [批次用量](first-run/usage.jsonl) · [单条回放用量](replay-claim/usage.jsonl)

**一次误判。** r10 的记录只说明导入失败后第一行仍在表中，不能判断是谁写入的。复核器正确标出了“异步重试补写”的结论有问题，却将它判为“矛盾”。缺少写入日志和调度记录时，“证据不足”才是参考判定。因此，检出问题与准确判定原因分别计数。[r10 参考依据](references.json) · [模型给出的反证与理由](first-run/results.jsonl)

## 复核如何工作

1. 从冻结候选读取一条主张、原引文和来源版本。每处原引文必须能唯一定位。真实回放入口先验证归档指纹，按分支、轮次、评价字段抽取原句。
2. 用独立指令启动新请求。模型只看到待核主张、维度、原引文及同一来源前后最多各 240 个 UTF-16 单元的上下文。样本标签、触发类别和主 Agent 历史消息留在本地。模型输出判定、理由和引用，程序再次核对每处引用是否位于实际提供的原文窗口。
3. 固定同一份输入与开关两侧的模拟规则，逐条保存结论。每个付费请求先登记，再写入用量；遇到用量未知会停止本批后续请求。单条输出上限 1,600 token。[复核指令与引文校验](../../../scripts/evidence-review-agent.mjs) · [开关规则与计分](../../../scripts/evaluate-evidence-review.mjs)

## 复现与盲评

在项目根目录运行。下一条命令只读归档，核验输入、结果、用量和评分代码指纹，再汇总指标与人工评审进度。

```sh
node scripts/evaluate-evidence-review.mjs report docs/evidence/evidence-review/first-run
```

查看将交给复核器的真实回放片段，可使用：

```sh
node scripts/review-replay-claim.mjs --archive frontend/src/pages/Interview/branchReplayRetestDeepSeek.json --branch A --turn 1 --claim "仅说明用 Redis 记消息 ID 并跳过重复"
```

如要重新调用模型，项目 `.env` 需有 DeepSeek 官方 API 配置。在上一条命令末尾追加 `--provider deepseek` 会发起一次付费复核。以下命令将重新运行全部 14 个合成样本，按批次写入 `outputs/evidence-review/` 的新目录。只查看登记计划可将 `run --provider deepseek` 换成 `plan`。

```sh
node --use-system-ca scripts/evaluate-evidence-review.mjs run --provider deepseek
```

盲评包有 18 张已提交输出卡，关闭侧 10 张、开启侧 8 张。将整份批次目录复制到项目内工作目录，只把其中的 `blind-review.json` 交给评审者。评审者仅编辑各卡片的 `review` 字段，填写评审人、带时区的时间、评价是否含无依据结论及理由。收回文件后，以工作目录为参数运行 `report`。未评卡保持空白，暂缓提交的两条单列。[盲评包](first-run/blind-review.json)

参考标注由项目基于合成材料构造。独立人工评分为 **0/18**。随后 Codex 在查看分组前逐卡复核了这 18 张卡，结果与人工评分分别登记。[运行前登记](first-run/plan.json) · [逐卡复核](../material-agent/codex-evidence-review.json)

## 运行时旁路

后端已接入提交后的异步抽查，默认关闭。使用 DeepSeek 并开启 `INTERVIEW_SHADOW_REVIEW_ENABLED` 后，每次已提交的异步作答最多抽查一条主张。在「查看本场运行过程」可对照原评价、原引文、复核结果或未复核原因。实验表中的“暂缓提交”只用于计算离线对照，运行时保留原反馈。真实流量中的抽查比例、整轮时延和人工确认的质量变化仍待测量。[会话查看方法](../../使用指南.md#真实会话的证据复核) · [运行时实现](../../../backend/src/main/java/cn/edu/whu/zhizhida/interview/execution/InterviewShadowReviews.java)
