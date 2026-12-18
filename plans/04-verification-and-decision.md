# 阶段 4：验收、量化对比与决策

**目的**：用统一门槛判定是否把 Cua 后端设为可选 / 默认，并完成文档收尾或回滚。

**前置**：阶段 3 完成，或阶段 3 因故中止（此时按已有证据决策）。

## 提示词（可直接作为任务书）

```text
你在执行 Aurora「Computer Use 驱动替换评估」的阶段 4：验收与决策。计划总览在 plans/README.md，先读；阶段 1 报告、阶段 2 设计、阶段 3 实现说明都在 plans/artifacts/，必须先读。

【目标】
按 plans/README.md 第 6 节的门槛，对「PowerShell 后端 vs Cua 后端」做同机对比，给出 Go / 部分采纳 / No-Go 结论，并完成文档收尾或回滚。

【验收执行（按 AGENTS.md 档位裁量）】
1. 静态检查：pnpm --config.verify-deps-before-run=false typecheck；format:check；相关 vitest（apps/desktop/src/main/computer-use/** 与 packages/agent-core/src/tools/computer-use.test.ts）。
2. 定向冒烟：$env:AURORA_SMOKE='1'; $env:AURORA_SMOKE_ONLY='3.9'; pnpm dev（先清 ELECTRON_RUN_AS_NODE），记录 SUMMARY。
3. 若改动命中「全量冒烟触发面」（主进程启动 / IPC 装配 / preload / Agent 内核 / 跨窗口联动 / 冒烟夹具）：跑全量冒烟，记录 SUMMARY，与阶段 0 基线对比。
4. 定向截图：
   $env:AURORA_CAPTURE="$env:TEMP\aurora-capture-cu"
   $env:AURORA_CAPTURE_WINDOWS='edge-bar,chat,settings,computer-use-overlay,computer-use-hud'
   pnpm dev
   记录 report.json 的 checks 数与失败项；「筛选跑会产生假 FAIL」，失败先判断是否筛选导致，必要时全量确认。两个 Computer Use 内部窗口必须显式列出，漏了只会得到更少的 checks。
5. 量化对比（同机、同应用、同动作样本 ≥ 20 次）：后台成功率、需回退前台比例、单动作 p50 / p95 延迟、宿主崩溃次数、pending 泄漏、安装包增量、是否需要管理员、杀软扫描结果。
6. 稳定性：连续 200 次动作，观察宿主进程、内存、句柄是否异常增长；崩溃必须失败关闭并可恢复。

【决策】
- Go（设为可选后端并写清启用方式；是否设为默认需用户单独确认）。
- 部分采纳（例如只在受支持应用上启用后台投递，其余回退前台）。
- No-Go：保留报告与设计，回滚实现改动。
任一硬指标不达标默认 No-Go。阈值若与 plans/README.md 第 6 节不同，必须写明是谁改的、为什么。

【文档收尾】
- docs/06-agent-core.md §28：按结论更新（后端现状、错误码映射、降级路径）。
- docs/09-packaging-release.md：若改了打包配置，同步体积 / 签名 / 解包说明。
- docs/04-roadmap.md：记录本议题结论与后续动作。
- plans/README.md：第 8 节进度日志、第 9 节未决问题、第 7 节风险登记更新。

【Git 收尾】
- 保持线性历史；分支与提交约定见 `plans/00-baseline-and-git.md` 第 1 节（只 add 自己改的文件）。如需合并到 main，走 squash PR（自审清单见 .github/PULL_REQUEST_TEMPLATE.md），**是否合并由用户决定**。
- 不打 tag、不发布；发布需全量单测 + 全量冒烟 + 全量截图，且发布 tag 只能从 main 打。

【产出物】
- plans/artifacts/04-decision.md：门槛对照表（每项：门槛值 / PowerShell 实测 / Cua 实测 / 判定）、回归结果、结论与理由、后续动作清单、回滚方式。
- plans/README.md 更新。

【验收】
- 每个门槛都有实测数字或明确的「未验证 + 原因」。
- 回归结果与阶段 0 基线可对比，差异有解释。
- 结论与后续动作可直接被下一个 Agent 执行。

【失败与回滚】
- 回归不绿：先判断是否本议题引入；是则回滚相关提交，不是则记录为既有问题。
- 决策为 No-Go：git revert 阶段 3 的提交（或删除分支），删除新增依赖，确认默认后端为 PowerShell 且仓库回到阶段 0 状态。
