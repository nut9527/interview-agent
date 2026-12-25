# 正式对照冻结

2026-12-25 北京时间 11:49 第三次开发试跑结束后、正式请求前冻结。遵循[登记](protocol.md)。已做两次开发调整，保留[首两次的结果](development.md)。第三次只跑了[开发六轮](tuned-dialogues-1-10-4/diagnostics.json)，140 次、630,670 Token，完成 7/10。m6 第 1 轮问句不合，m5 第 4 轮 JSON 无效，m1 末轮缺 intent。末轮修复后仍是语法错误的场数从 2 场变为 0 场，但实际到达末轮的场数也从 10 降到 8，总完成数下降。不能据此断言改好了六轮。保留针对末轮失败的改动进入正式对照，不能把前一版的开发配对结果算给第三版。保留 LEGACY 默认。

- 同一 JAR 的 SHA-256 为 `7d6cd87bfe23e2d88b7dc4462dcf43d924dcd2e3804252d7bbb391000eac1df8`。执行入口 `scripts/behavior-run.mjs` 的 SHA-256 为 `6692b410d2eb5d0c15b4bb4ab9884607689f721dfc983789537895d249f415b8`。
- 主张模板 HYBRID 为 `1f02248013dea0355596874398f68ee579fe0bc917a970d33d19077a6b79fa21`，QUALITY 为 `6d3fe64215c05fc42752fe92d25e4a677f0e58a7148b7b8572a85f0edcc9f09c`。其余配置及模板摘要以每批 `config.jsonl` 为准。
- 正式每区各两版按 pairs、repeat、dialogues 顺序运行，最后跑新题 pairs。即便开发正式结果不理想也不调参。各区盲评只看同区匿名卡，可能与后一区面试并行。已验证 Java 22 组 316 项及 Node 75 项，无失败或跳过。
