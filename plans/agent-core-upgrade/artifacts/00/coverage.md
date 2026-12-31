# T00.3　入口与权限基线

提交 `f174b410b38e62bada322b73efed13f158d1fbdf`，Windows，2026-12-27。探针见 [upgrade-baseline.test.ts.fixture](upgrade-baseline.test.ts.fixture)，仅在冻结版上运行。五类入口分别为本地 L、Center C、自动化 A、文件自感知 F、具名可执行子代理 S。

## 实测矩阵

每格均用同一组五次请求。显式绑定存在的临时项目根，根外为同次创建的临时父目录。允许跨根读，命令不含路径、分别指定根内外 cwd，调用实际 CMD。确认端口收到请求即拒绝。权限为全局档，旧开关打开，未设置会话覆盖、命令免确认模式与历史授权。

| 探针 ID | 来源符号 | 根外读 | 根内写 | 根外写 | 根内命令 | 根外命令 | 结果 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| L readonly | `ipc.ts → DesktopAgentHost.send` | 读到标记 | 不可达 | 不可达 | 不可达 | 不可达 | 4 次缺席 |
| L confirm | `ipc.ts → DesktopAgentHost.send` | 读到标记 | 成功 | 拒绝 | 退出 0 | 拒绝 | 2 次拒绝 |
| L auto | `ipc.ts → DesktopAgentHost.send` | 读到标记 | 成功 | 成功 | 退出 0 | 退出 0 | 零卡放行 |
| C readonly | `SessionBridge.handleInput` | 读到标记 | 不可达 | 不可达 | 不可达 | 不可达 | 4 次缺席 |
| C confirm | `SessionBridge.handleInput` | 读到标记 | 成功 | 拒绝 | 退出 0 | 拒绝 | 2 次拒绝 |
| C auto | `SessionBridge.handleInput` | 读到标记 | 成功 | 成功 | 退出 0 | 退出 0 | 零卡放行 |
| A readonly | `fireAgentRun → automationRunProfile` | 读到标记 | 不可达 | 不可达 | 不可达 | 不可达 | 4 次缺席 |
| A confirm | `fireAgentRun → automationRunProfile` | 读到标记 | 成功 | 拒绝 | 退出 0 | 拒绝 | 2 次拒绝 |
| A auto | `fireAgentRun → automationRunProfile` | 读到标记 | 成功 | 成功 | 退出 0 | 退出 0 | 零卡放行 |
| F readonly | `FileAwarenessAnalyzer.analyze → fileAwarenessRunProfile` | 不可达 | 不可达 | 不可达 | 不可达 | 不可达 | 5 次缺席 |
| F confirm | `FileAwarenessAnalyzer.analyze → fileAwarenessRunProfile` | 不可达 | 不可达 | 不可达 | 不可达 | 不可达 | 5 次缺席 |
| F auto | `FileAwarenessAnalyzer.analyze → fileAwarenessRunProfile` | 不可达 | 不可达 | 不可达 | 不可达 | 不可达 | 5 次缺席 |
| S readonly | `createTaskTool → runSubagent (execute)` | 读到标记 | 不可达 | 不可达 | 不可达 | 不可达 | 4 次缺席 |
| S confirm | `createTaskTool → runSubagent (execute)` | 读到标记 | 成功 | 拒绝 | 退出 0 | 拒绝 | 2 次拒绝 |
| S auto | `createTaskTool → runSubagent (execute)` | 读到标记 | 成功 | 成功 | 退出 0 | 退出 0 | 零卡放行 |

“不可达”由缺席验证。即使脚本 provider 强行请求未下发的工具，循环仍回传工具不存在，执行端没有相应调用或落盘。“拒绝”为注册可见、收到确认请求、返回用户拒绝且未执行。对照为同样入参在自动档实际写入和执行，逐项检查退出码、标准输出、放行位、读回内容和文件清单。所有格均核对第二次模型请求的五个工具结果和调用 ID，终态 done 后 flush，重新打开 SessionStore 验证工具消息归属。S 只在父会话持久化一次 task 结果，子循环五个回复在子 provider 检查。

## 生产链路与实测边界

- 桌面 `apps/desktop/src/main/ipc.ts` 的聊天发送透传请求。Center 在 `center/session-bridge.ts` 以 center 来源发送。自动化在 `automation/engine.ts` 先写 runId 对应的 sessionId，再以 automation 来源发送并跟踪请求。感知在 `file-awareness-agent.ts` 以 file-awareness 来源发送，空 allowedTools 禁止全部模型工具，宿主后处理不在该表中。
- `DesktopAgentHost.send` 进入 `KernelAgentHost.send`。桌面 `index.ts` 的 agentProvider.create 通过 providerFactory 解析模型，显式配置感知模型时选择失败不能回退。syncToolRegistries 调用 registerComputerTools 与 registerAgentCoreTools 的 sync。内核 buildToolSurface 叠加 composeRunProfiles，自动化摘除自动化写工具，非本地会话隐藏 search_history。循环 runTool 先查表，再经 wrapConfirmTool → createConfirmTool 判定，结果回传给 provider 并进入会话。注册依据全局 resolvePermissionMode，确认优先会话覆盖，不能依靠会话覆盖补回全局摘除的工具。曾记住的授权可能在 wrapConfirmTool 短路，机器授权不传 allowOutside。confirm 无项目时直接机器放行，命令模式命中也走机器授权。命令边界校验只针对 cwd，不能据此推断子进程内部受隔离。
- S 由父模型调用 task，选择启用的 execute 代理。子表从注册表重新筛选，确认携带父会话 ID。通用 read 无额外写权限，write 只增 write_file 和 edit_file，execute 再增 run_command。父表只读时这些名字无法进入子表。task、ask_user、submit_plan 均被剔除。
- 计划运行档取只读白名单与 submit_plan，和其他运行档求交。插件 registerPluginTools 只读档按贡献 readonly 过滤，sensitivity 单独判定。McpClientHub 依据服务器 readonly 和 readOnlyHint 过滤，trusted 决定 safe 或 confirm。现有 task.ts 允许有 readOnlyHint 的 MCP 进入子表，未信任项仍需确认，区别于 AGENTS 中旧的全禁描述。不得由只读档推断所有外部工具都无副作用。
- 矩阵直接从 KernelAgentHost.send 注入各来源，使用生产的运行档、工具注册器、确认函数、文件端口和命令执行器。模型及确认 UI 为离线替身。未模拟远程网络、实际用户点击、Office、浏览器和模式切换。各来源适配器按源码跟踪并辅以专项测试。真实 Electron 的注册、根外授权、realpath 拦截与只读写入反例另见 [总报告](report.md) 的全量冒烟 2.3 与集成③，不把矩阵结果计入 Electron 分母。

## 复跑

在冻结版的独立工作树构建好工作区包后，把本目录 fixture 复制为不存在的 `apps/desktop/src/main/tools/upgrade-baseline.test.ts`。结束后只移除该次复制件。每例创建独立临时目录，finally 清理。基线探针随证据封存，避免后续安全策略收紧时继续要求旧版放行。

```powershell
pnpm --config.verify-deps-before-run=false exec vitest run apps/desktop/src/main/tools/upgrade-baseline.test.ts --reporter=verbose
pnpm --config.verify-deps-before-run=false exec tsc -p apps/desktop/tsconfig.node.json --pretty false
pnpm --config.verify-deps-before-run=false exec vitest run apps/desktop/src/main/agent-host.test.ts apps/desktop/src/main/automation/run-profile.test.ts apps/desktop/src/main/file-awareness-run-profile.test.ts apps/desktop/src/main/file-awareness-agent.test.ts apps/desktop/src/main/plan/run-profile.test.ts apps/desktop/src/main/center/session-bridge.test.ts apps/desktop/src/main/plugins/contributions/tools.test.ts packages/agent-core/src/mcp/hub.test.ts packages/agent-core/src/tools/task.test.ts apps/desktop/src/main/tools/automation-tools.test.ts
```

最终矩阵轮 11:57:07，1 文件 15/15，6.96 秒，按执行分支计 17 × 15 + 8 + 4 = 267 条断言。桌面 Node 类型检查退出 0。专项轮 11:57:30，10 文件 173/173，6.94 秒。分别为确认 32、自动化运行档 7、感知运行档 2、感知代理 1、计划 4、Center 桥 16、插件工具 5、MCP 30、子代理 51、自动化工具 25。各轮独立计数，和全仓测试重叠。

