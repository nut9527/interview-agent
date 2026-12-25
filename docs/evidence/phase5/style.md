# 第五阶段 · 格式门禁复核

2026-12-25 以 `2750a6aefe15` 为基线，模拟将工作区修改和新增源码一起提交。两项格式检查均未通过。本轮没有批量改写源码。

| 最终检查 | 通过 | 未通过 |
| --- | ---: | ---: |
| Spotless 2.46.1，Java | 47 | 122 |
| Prettier 3.9.4，前端 | 8 | 12 |

最初检查的 159 个 Java 文件中，65 个已追踪文件和 57 个新增文件未通过。追加的 10 个测试文件均通过。前端有 9 个已追踪文件和 3 个新增文件未通过，新增文件是 `BranchReplay.tsx`、`ShadowReviews.tsx`、`linkedReference.ts`。

将 CRLF 统一为 LF 后仍存在格式差异。`git diff --check HEAD` 当时通过，只覆盖空白问题。生成的 [openapi.ts](../../../frontend/src/types/generated/openapi.ts) 由[契约脚本](../../../scripts/api-contract.mjs)校验，手写的 [api.d.ts](../../../frontend/src/types/api.d.ts) 仍参加格式检查。

按 [CI 的基线选择规则](../../../.github/workflows/verify.yml)复核，在本地另计尚未追踪的源码。Java 配置见 [POM](../../../backend/pom.xml)，前端配置见 [Prettier](../../../frontend/.prettierrc.json) 和[忽略规则](../../../frontend/.prettierignore)。
