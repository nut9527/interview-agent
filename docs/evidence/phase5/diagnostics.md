# 第五阶段 · 本地 BGE 检索复测

2026-12-25 在隔离副本上使用 512 维本地 BGE 和内存索引，复测两组检索实验。此次未测生成质量、数据库或线上延迟。

## 合成资料消融

在[固定题集](../../../backend/src/test/resources/knowledge-retrieval.json)上，8 项测试通过。25 道正例的词项与混合 Recall@6 分别为 96% 和 100%，与[历史消融](../retrieval-ablation.md)一致。5 道无答案题分别有 1 道和 0 道返回空列表。17 个证据块每节至多一个，未触发章节配额。

四组实验均只有 `P03` 的来源顺序改变。目标 `cache:热点保护` 在词项组从第 3 位降至第 4 位，在混合组从第 1 位降至第 2 位。混合 MRR@6 从 0.9733 降至 0.9533。两组 nDCG@6 分别为 0.9372 和 0.9652。

## 真实资料候选诊断

25 份资料、91 道题的两种检索范围与[原候选诊断](../retrieval-candidate-diagnostics.md)逐题一致。混合加配额的引文召回率在指定资料和全库分别为 90.00% 和 85.63%。该对照使用同一版分块器，与[分块版本对照](../chunking-comparison.md)分开统计。

Windows 首次运行因类路径过长触发 `spawn ENAMETOOLONG`。脚本改用 JDK 参数文件后，Java 11 项、语料检查 7 项通过。两轮诊断只统计一次。

## 复核

使用离线 Maven 缓存和空闲的 18093 端口，在独立副本顺序执行下列命令。两条命令均按运行编号在 `outputs/evidence/` 生成新报告。

```powershell
node scripts/evaluate-retrieval-ablation.mjs
node scripts/evaluate-reference-retrieval.mjs --diagnostics
```

本次诊断与历史报告的 `diagnostics` 对象经 Python `json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)` 编码为 UTF-8 后，SHA-256 均为 `40202cba9b584b15925db5d15be95af1a4d2fe9861e2c63e4dd0ca6e5a950b46`。
