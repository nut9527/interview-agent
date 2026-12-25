# 投递前候选文件与敏感信息核查

2026-12-25 在提交 `2750a6a` 的工作区核查。初始候选含 2,100 个文件，共 57,295,835 字节。126 个已追踪文件有改动，另有 1,041 个未追踪文件，包括业务源码、测试和数据库迁移。仅复制该提交会漏掉这些内容。收尾后的范围和校验方法见[第五阶段报告](README.md)与[当时的文件清单](payload.tsv)。

## 检查结论

对 2,092 个文本文件做了静态扫描。鉴权头、密钥格式、联系信息和本机路径的命中主要来自测试、示例与参考语料，未发现明确的生产凭据泄露。8 张 PNG 未发现文本或 EXIF 元数据，其中 2 张产品截图另做了目视检查。未检查 Git 历史、真实数据库或外部服务，也没有联网验证密钥。

## 交付边界

- [候选导出脚本](../../../scripts/release-candidate.mjs)按白名单收集文件。个人资料、真实环境配置、凭据、依赖缓存、运行目录和构建产物均不应进入交付包。
- Git 的本地排除规则不会随克隆传递。还需逐个核对 Docker 构建上下文。Compose 运行时另行挂载 `date/`，隔离复测时使用空目录。
- 下列命令列出当前工作区和候选范围。历史清单不能证明当前文件内容相同。

```powershell
git --no-optional-locks -c core.excludesFile=.gitignore status --porcelain -uall
git --no-optional-locks -c core.excludesFile=.gitignore ls-files --cached --ignored --exclude-standard
git --no-optional-locks -c core.excludesFile=.gitignore check-ignore -v -- 1/ date/ .env .runtime/ outputs/
node scripts/release-candidate.mjs list
```
