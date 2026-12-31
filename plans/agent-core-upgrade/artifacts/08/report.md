# 阶段 08 可恢复的子任务协作

阶段**待验**。T08.1–T08.5 本地工程验证通过，代码提交 `ac0d8545`。正式验收仍依赖阶段 07 及 A、M 组真实模型对照。

| 卡号 | 结论 | 复现与对照 | 证据 |
| --- | --- | --- | --- |
| T08.1 | 通过（离线） | 暂时移除循环检查时 `a → b → a` 被错误登记，拒绝断言按预期失败。恢复检查后，循环、重复节点、重复依赖、跨父依赖和旧目标版本均被拒绝。并发启动只有一次提交成功。写盘失败后重读仍为原状态。中断、取消和乱序记录均不会解锁后继。父级对匹配报告提供证据后，后继才能就绪。 | `packages/agent-core/src/jobs/childTasks.test.ts` 5/5 |
| T08.1 | 通过（原有调用与快照） | 恢复旧同步子代理快照，报告和工具卡保持可读。普通工具表中，无注解 MCP 不执行，父会话拒绝时未信任只读 MCP 不执行，已信任只读 MCP 正常执行。受限模式继续沿用主进程的工具范围。 | `session/store.test.ts` 87/87，`tools/task.test.ts` 52/52 |
| T08.2 | 通过（离线） | 同一限流器承接原同步 `task` 与待派发节点。等待依赖不占槽，取消后迟到结果被丢弃。变更型节点在锁内写下未知状态后，后续写入保持待运行。 | [调度证据](schedule.json) |
| T08.3 | 通过（离线及桌面） | 派发前绑定当前独立工作区、模型和策略代次，命令只在私有副本执行。Electron 实测回退显示实际模型，已确认命令仍不能越过工作区。首次专项发现确认标记会被转换为越界标记，已在受管队列入口收紧并复验。 | [权限矩阵](access-matrix.md)、专项冒烟 |
| T08.4 | 通过（离线及桌面） | 重启将未终结尝试转为待核对。重复采纳和追加约束有去重。真实 Node 检查失败或工作区内容已变化时，旧报告不解锁依赖。 | `childTaskQueue.test.ts`、专项冒烟 |
| T08.5 | 通过（本地）；真实对照待验 | 桌面子代理页接入新建、状态、等待、停止、追加约束及采纳。右侧查看器保留旧历史并显示当前队列。Center 沿用会话文本摘要。 | 专项 19/19、全量 338/338、历史截图 2/2 |

## 记录与回退

`childTasks.ts` 通过文件系统端口按父会话、父任务保存该目标版本的图和状态事件。依赖和工作区属于节点，尝试 ID 不与同级节点共用。父级采纳只接受匹配的报告与非空证据引用，真正的复验端口在 T08.4 接入。恢复时使用同一状态检查重放记录，无法读取的状态留待人工核对。

同时设置 `AURORA_MANAGED_WORKTREES=1`、`AURORA_CHILD_TASKS=1`，绑定独立工作区并通过 `/worktree check node-test` 或 `/worktree check typecheck` 固定检验后，在「子代理」页创建和运行就绪节点。关闭试用开关后保留现有状态，用户仍可停止，旧同步 `task` 快照继续在原入口查看。删除会话会同时清理队列及状态事件。

## 验证

- `pnpm vitest run packages/agent-core/src/jobs/childTasks.test.ts packages/agent-core/src/jobs/completion.test.ts packages/agent-core/src/tools/task.test.ts packages/agent-core/src/tools/subagent-limiter.test.ts packages/agent-core/src/session/store.test.ts`，151/151。
- `pnpm build:packages`、全仓 `pnpm typecheck`、桌面生产构建、改动文件 ESLint、全仓 Prettier 与 `git diff --check` 通过。
- Windows 11 全量 Electron 冒烟 338/338。构建产物使用仓库内 OfficeCLI，日志位于 `node_modules/.cache/aurora-stage08-smoke-4445c6b596974a41a93446755515c485/stdout.log`。
- 最终工作树相关 Vitest 177/177。桌面专项 19/19、全量 338/338。两张队列截图及日志位于 `node_modules/.cache/aurora-stage08-final-d838e7111e5f45f486380e171e27b645/`。旧子代理页与侧栏的定向截图 2/2，报告位于 `node_modules/.cache/aurora-stage08-legacy-2e4f98c2023e492cb64ab96ead18e1a9/report.json`。

## 交接

```text
当前卡号与阶段结论 = T08.1–T08.5 本地通过；阶段 08 正式对照待验
最新用户要求及尚未满足的限制 = 阶段 08 提交并更新文档，再继续阶段 09，真实对照前置待验
已修改文件与关键入口 = ChildTaskQueue、ChildTaskService、chat:childTasks，代码 ac0d8545
最后通过的断言、环境与证据位置 = 单测 177/177、Electron 专项 19/19、全量 338/338、定向视觉证据 4 张
仍然失败的最小用例及实际输出摘要 = 无现存本地红项；A、M 组真实配对尚未运行
已发生的外部操作、运行 ID、尚存进程或工作树 = 本轮零模型请求，仅本地提交和临时夹具
需要核对后才能重试的操作 = 真实运行需阶段 07 的正式对照和对应范围预算
下一条可执行命令、预计观测和停止条件 = 从 T09.1 的双协议请求验证与 T09.3 的脱敏字段边界开始
```
