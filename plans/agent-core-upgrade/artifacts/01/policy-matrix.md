# T01.4 来源与权限矩阵

阶段 01 的策略收紧口径。测试见 [upgrade-policy-matrix.test.ts](../../../../apps/desktop/src/main/tools/upgrade-policy-matrix.test.ts)（16 项）与 [executionPolicy.test.ts](../../../../packages/agent-core/src/tools/executionPolicy.test.ts)（10 项）。与阶段 00 冻结基线矩阵不同：本表断言的是收紧后的拒绝路径，不再要求旧版放行。

## 三档 × 五来源

入口：L = 本地聊天，C = Center，A = 自动化，F = 文件自感知，S = 具名子代理。每格由 `commandPolicy`（纯判定）+ 主进程 `registerComputerTools` 的执行包装 + `createCommandPolicyRuntime` 共同验证。

| 来源 | readonly | confirm | auto |
| --- | --- | --- | --- |
| L chat | 不注册；直接调用拒绝 | 注册；确认后允许，拒绝 0 次启动 | 注册；机器放行允许，拒绝 0 次启动 |
| C center | 不注册；直接调用拒绝 | 注册；确认后允许，拒绝 0 次启动 | 注册；机器放行允许，拒绝 0 次启动 |
| A automation | 不注册；直接调用拒绝 | 注册；确认后允许，拒绝 0 次启动 | 注册；机器放行允许，拒绝 0 次启动 |
| F file-awareness | 不注册；直接调用拒绝 | 不注册；直接调用按来源拒绝 | 不注册；直接调用按来源拒绝 |
| S subagent | 不注册；直接调用拒绝 | 注册；父会话确认后允许，拒绝 0 次启动 | 注册；父会话机器放行允许，拒绝 0 次启动 |

所有格均核对：注册可见性、直接调用结果、执行计数（拒绝路径 0，允许路径 1）与原因码稳定性。F 的来源不在允许集合内，即使父表误注册也会被 `origin-denied` 拒绝。

## 失败原因码

`disabled`、`readonly`、`revoked`、`session-required`、`origin-denied`、`policy-changed`、`endpoint-unavailable`、`handle-invalid`、`project-required`、`isolation-unavailable`、`confirmation-required`；注册阶段另返回 `confirm`（非只读档允许提供入口）。

## 受限任务反例

`AURORA_RESTRICTED_EXECUTION=1` 只用于测试装配，不进配置 Schema。开启后：

- `run_command` 不注册（`registerComputerTools` 的注册判定与执行判定同源）；
- 请求级 `runProfileFor` 只保留只读白名单 `read_file` / `list_dir` / `grep` / `glob` / `view_image` / `todo_read` / `use_skill` / `ask_user`；
- `agentLoop` 的执行级 `toolGuard` 在确认前拒绝白名单外工具，`task` 子代理继承同一守卫；
- 未隔离的插件、MCP、Office、子代理入口不获得命令能力；未知外部工具默认拒绝。

关闭开关只恢复原工具面，不改变未决操作或暂停项状态，也不自动回落主机执行。生产默认关闭受限开关，默认 `agent.permissionMode` 保持 `auto`，本轮未新增配置字段、未推进 `CONFIG_VERSION`。

## 复核

```powershell
pnpm build:packages
pnpm vitest run packages/agent-core/src/tools/executionPolicy.test.ts apps/desktop/src/main/tools/upgrade-policy-matrix.test.ts apps/desktop/src/main/tools/command-execution-policy.test.ts
```

2026-12-27 实测：16 + 10 + 3 项通过；相关 16 文件 666 项通过（含真实命令运行器 26 项）。
