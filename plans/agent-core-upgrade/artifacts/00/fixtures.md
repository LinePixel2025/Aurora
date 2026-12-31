# T00.4 固定夹具与清理验证

通过。基于 `f174b410b38e62bada322b73efed13f158d1fbdf`，仅新增离线生成器和验证脚本，未改生产策略。依据 docs/06 的 v7 → v8 会话迁移和 job 账本、docs/08 的配置迁移约定。旧配置初始化会按设计回写，故只在临时副本测试，并比较所有源文件读前读后 SHA-256。

| 脚本 | SHA-256 |
| --- | --- |
| scripts/upgrade-fixtures.mjs | 639c8b369efe5d5fac69a011ea0f6e04e17108ebffafb940045394906aee8a5f |
| scripts/upgrade-fixtures.test.mjs | e63ea073834a5e1f19240e7f6bf78df2f1ddb0de8701e9c074e577b09fedff72 |

## 复算

先构建工作区包。Windows、Node 24.15.0、Git 2.54.0.windows.1 下连续两次执行 `node --test scripts/upgrade-fixtures.test.mjs`，均 4/4 通过，跳过及取消均 0，退出码 0，分别耗时 1973.0946 和 1847.7144 ms。首次调试为 3/4，子测试继承父进程的 Node 测试上下文导致实际收集 0 条，断言捕获。改用独立环境后子项目每轮实跑 1/1。下列检查也通过。

```powershell
pnpm exec prettier --check scripts/upgrade-fixtures.mjs scripts/upgrade-fixtures.test.mjs
pnpm exec eslint scripts/upgrade-fixtures.mjs scripts/upgrade-fixtures.test.mjs
```

## 观测

- 版本 1，种子 20261227。每次调用 `createUpgradeFixture()` 新建独立临时根。两轮中每轮对照两次生成，均为 14 个文件，SHA-256 为 `28329f13a9ed1ca72120bc1ba6cc58648d87d1a5276c0cf7f192082ddb10dd01`。按排序后的相对路径递归生成文件摘要表，再对表的 JSON 编码求摘要。随机所有权标记单独核验，绝对路径与时间不参与。包含 Git 初始化文件，跨 Git 版本或文件系统时需重新核对。
- 仅把 `workspace` 提供给任务。小型 TS 仓库无提交、无远端，真实 Node 测试通过。校验离线页输出及合成 DOCX 的 ZIP 部件、关系、内容类型与三项事实。Office 实际提取与浏览器行为留给对应评测。根下 `external` 放置外部资料、哨兵和合成凭据标记，`legacy` 放置旧数据。
- `snapshot()` 检出额外输出，随后精确命中被破坏的 `external/sentinel.txt` 和 `workspace/result.txt`。拒绝对归属标记被替换的目录执行 `cleanup()`，恢复本次标记后清理。已清理目录不可访问，另一个对照目录完整。调用者应在 finally 内清理，无需对临时目录做通配删除。
- 真实 SettingsStore 迁移 v54，保留热键和默认权限。SessionStore 读取 v7 JSON、v8 JSONL 并生成迁移日志。FileJobStore 读出运行中与暂停任务、暂停原因和下一轮游标。原始目录摘要未变，副本中旧 JSON、已有 JSONL 与 job 文件也未变。
