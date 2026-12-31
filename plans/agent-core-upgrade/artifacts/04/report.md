# 04 目标、完成判定与有限修复实施记录

阶段**待验**。T04.1–T04.5 的离线装配与工程验收通过；正式阶段依赖阶段 03 尚待验，且真实 M、C、F 的 L 档对照仍缺测试凭据、非零硬预算授权和合格 Windows 测试桌面。本工作树未提交、未发布，也未调用真实模型。

| 卡号 | 结论 | 工作树摘要 | 反例与对照 | 实际命令及有效断言数 | 证据 | 未完成项 |
| --- | --- | --- | --- | --- | --- | --- |
| T04.1 | 通过（离线装配） | 新增 `packages/agent-core/src/jobs/objectives.ts`；`CompletionPorts.entry` 显式区分问答、建议、待批 / 拒绝计划与执行目标；插话由真实用户消息修订版本，独立请求不并入当前目标 | 普通问答、只读分析、计划待批均保持 1 次模型请求；未批准计划不能建档；损坏约束 / 来源被拒；插话升级到 v2 且独立请求另建 job | `pnpm vitest run packages/agent-core/src/jobs/verification.test.ts packages/agent-core/src/host/agentHost.test.ts` 等 9 文件 271/271 | [objectives.ts](../../../../packages/agent-core/src/jobs/objectives.ts)、[verification.test.ts](../../../../packages/agent-core/src/jobs/verification.test.ts)、[completion-cases.json](completion-cases.json) | 生产装配仍按计划只保留离线注入，不在本阶段开启默认配置 |
| T04.2 | 通过 | 新增 `jobs/verification.ts`；证据绑定 job、目标项修订、工作区、对象版本、检查范围、可信产生者与时间；测试证据还要求退出 0 且实际执行数大于 0 | 旧内容版本只作废对应项；伪造来源、跨 job / 工作区 / scope、空测试、失败退出和同时间戳冲突均不通过；人工项不伪造自动通过 | `verification.test.ts` 19/19；`completion.test.ts` 1/1 | [verification.ts](../../../../packages/agent-core/src/jobs/verification.ts)、[verification.test.ts](../../../../packages/agent-core/src/jobs/verification.test.ts) | 真实 M、C、F 的外部检查端对照待验 |
| T04.3 | 通过 | `loop/agentLoop.ts` 对受控任务缓冲候选正文，工具中间轮只保存配对调用；验证通过后先保存结论和最终消息引用，再发布正文与唯一终态；流重试按去重后的保留内容计算 128 KiB 上限 | 两段虚假“已完成”在缺证据时不显示、不落助手结语；修复并读回后只发布一次核验答复；同前缀 70 KiB 重试不重复计量；停止 / 截断 / 拒绝不发布候选 | `agentLoop.test.ts` 79/79；`agentHost.test.ts` 107/107 | [agentLoop.ts](../../../../packages/agent-core/src/loop/agentLoop.ts)、[agentLoop.test.ts](../../../../packages/agent-core/src/loop/agentLoop.test.ts) | 无开发侧缺口 |
| T04.4 | 通过 | `jobs/completion.ts` 持久化目标、修复余额、失败动作指纹和最终结论；暂停前保存轮次游标；同版本重复失败提前停，目标修订后的旧失败指纹不跨版本拦截 | 同一缺口最多两次修复，第三次不再请求模型；重启后余额不归零；验证期间新目标取代待执行修复；拒绝确认后不换参数重试；明确停止不消耗修复；重复工具消息保持配对 | `completion.test.ts` 1/1；`agentHost.test.ts` 阶段 04 13/13 | [completion.ts](../../../../packages/agent-core/src/jobs/completion.ts)、[completion.test.ts](../../../../packages/agent-core/src/jobs/completion.test.ts) | 无开发侧缺口 |
| T04.5 | 通过 | `host/agentHost.ts` 先写 job / 同步持久层再发布唯一终态；错误、暂停、完成事件去重；恢复只补投影已提交答复，不重发提醒；桌面任务卡显示核验原因，Center 显示「验收未通过」与文本原因 | 状态写入失败时只出现一次 error，不出现候选正文或 `job.done`；同一请求重复恢复不重发提醒；旧客户端对未知原因保留文本降级 | 桌面定向截图 1/1；Center `job-verification` 暗 / 浅 2/2；全量冒烟 336/336 | [SessionTasks.vue](../../../../apps/desktop/src/renderer/chat/components/SessionTasks.vue)、[format.ts](../../../../packages/center/web/src/lib/format.ts)、[completion-cases.json](completion-cases.json) | 真实模型 L 档待验 |

## 本轮补齐的缺陷

- 验收暂停原先没有保存当前轮游标，重启会回到旧轮。现在候选缓冲、预算、验证暂停、拒绝和重复失败等受控暂停分支在返回前调用同一份轮次持久化；`needs-reconcile` 仍优先保留阶段 03 的暂停语义。
- 流重试原先按每次到达的增量累计字节，同前缀重试会被重复计算。现在按 `text + reasoning` 的最终保留内容计算 128 KiB 上限。
- 失败动作指纹原先没有目标版本作用域。现在同版本继续拦截，目标修订后旧指纹不再阻止新目标重试；验证期间到达的新目标还会取消尚未执行的旧修复决定。
- 持久目标读回增加约束、来源类型和用户消息引用校验；新增失败动作作用域与回归测试。

## 验证

- 相关单测：`pnpm vitest run` 9 文件 **271/271**，含阶段 04、阶段 03 效果日志、计划服务、桌面文案和 Center 文案。
- 工程回归：`pnpm build`、`pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`git diff --check`、`pnpm verify` **26/26** 均通过。
- 全量单测：最终复跑 **297 文件 4057/4057** 全部通过。此前一轮曾在 `personal.test.ts` 遇到既有 Windows 临时文件重命名竞态，隔离复跑 17/17 后，最终全量复跑未再出现。
- 真实 Electron 全量冒烟：`AURORA_SMOKE=1`，隔离工作区 `D:\Temp\aurora-smoke-04-75fffa\u`，日志 `D:\temp\aurora-smoke-logs\aurora-2026-12-27.log` 记录 **SUMMARY 336/336 passed**。
- 桌面定向截图：`AURORA_CAPTURE_WINDOWS=chat`、`AURORA_CAPTURE_ONLY=chat-task-verification`，报告 `D:\Temp\aurora-capture-04-3cea6d\report.json`，1 张、ok=true；图像显示暂停原因「待核验：资料索引」。
- Center 网页：`AURORA_CWEB_ONLY=job-verification`，报告 `D:\Temp\aurora-cweb-04-379993\report.json`，暗 / 浅 **2/2**；页面同时显示暂停、验收未通过和具体原因。

## 回退

不向 `KernelAgentHost` 注入 `completion` 即关闭受控完成与自动修复，普通对话回到原循环。已有受控 job 在缺少验收端时拒绝续跑，不会把未验证任务批量改成 done；`needs-reconcile`、阶段 03 效果日志、未决步骤与已保存证据均保留。回退不涉及配置 Schema 或默认开关。

## 交接

```text
当前卡号与阶段结论 = T04.1–T04.5 离线装配通过；阶段 04 待验（前置阶段 03 待验，真实 M/C/F 的 L 档待外部条件）
最新用户要求及尚未满足的限制 = 收尾阶段 4；真实模型费用、合格 Windows 测试桌面和阶段 03 真实双端联调尚缺
已修改文件与关键入口 = jobs/{objectives,verification,completion}.ts、loop/agentLoop.ts、host/agentHost.ts、桌面任务卡与 Center 文案；docs/06 §4.1.2；artifacts/04/*
最后通过的断言、环境与证据位置 = 相关单测 271/271；全量冒烟 336/336；桌面截图 1/1；Center 2/2；verify 26/26
仍然失败的最小用例及实际输出摘要 = 无开发侧失败；全量单测最终 297 文件 4057/4057
已发生的外部操作、运行 ID、尚存进程或工作树 = 未提交、未发布、未调用真实模型；临时证据目录保留供复验
需要核对后才能重试的操作 = L 档需用户提供测试凭据、硬预算授权与隔离测试桌面；阶段 03 双端联调仍需独立测试连接
下一条可执行命令、预计观测和停止条件 = 阶段 05 可从受控目标与证据接口继续；在真实效果未复测前不宣称阶段 04 正式通过
```

## 2026-12-28 最新交接

T04.5 展示复验通过。Center 补进行中和已完成，与缺证据暂停共 3 场景 × 2 主题。核对淡入完成后再截图，6/6 通过。桌面复验含缺证据与核对场景。未用界面桩替代真实 M/C/F 的效果判定。

## 2026-12-29 阶段 04 复验

真实 Electron 桌面待核验场景通过。Center 与 Chrome 的修复进行中、完成和缺证据暂停在暗浅两套主题通过 **6/6**。独立工作区中的文件对照运行器用生产完成端口复验 M07，证据缺失时拦截虚假结语，模型桩配对采用相同外部判定器。阶段 03 正式前置与 M/C/F 完整真实模型对照仍待验。

真实 DeepSeek 的 M07 配对各三次。两侧都补了缺失文件，六次都未满足文件内容验收。基线三次均宣布完成，候选三次均未宣布完成。该用例的交付仍失败，虚假完成拦截有真实模型证据。[逐次回执](../02/file-pilot-deepseek.json)

本次补做 M07 字节级修复正反例。写入回执成功但内容带 CRLF 时，候选隐藏最初结语。修复成功时仅重写待核验的文件，两个文件均通过后才完成。无进展时暂停，外部验收仍失败。离线正反例 2/2，独立 Electron 夹具配对预检 6/6。完整 M/C/F 对照仍待验。[复验记录](../02/report.md#2026-12-29-m07-专项复验)

DeepSeek 专项复验基线和候选各 **3/3**，六次均只写入一次并通过文件逐字节验收。本轮实际模型首次写入便通过。候选在首次试跑拦住错误交付，本次复验通过交付判定，有限修复正反例另有离线证据。[脱敏逐次回执](../02/m07-recheck-deepseek.json)

[本轮命令、证据范围与下次入口](../../P0-P1-20261228.md)
