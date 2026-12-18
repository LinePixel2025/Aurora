# 阶段 2：适配层设计与文档先行

**目的**：把「后端可插拔」这件事定成设计（接口、选择方式、错误码映射、浮层与授权边界、打包影响），并**先改文档**，再动实现。

**时间盒**：2 天。

**前置**：阶段 1 报告结论为 Go 或「部分可行（限定场景）」；若为 No-Go，本阶段改为「把结论写进 docs 并结案」。

## 提示词（可直接作为任务书）

```text
你在执行 Aurora「Computer Use 驱动替换评估」的阶段 2：适配层设计与文档先行。计划总览在 plans/README.md，先读；阶段 1 报告在 plans/artifacts/01-spike-report.md，必须先读。

【目标】
产出「Computer Use 后端可插拔」的定稿设计与文档改动，**本阶段不改实现代码**（只允许改 docs/** 与 plans/**）。

【设计要点（必须逐条给出结论，不确定就写「待阶段 3 验证」）】
1. 后端接口：新增 main/computer-use/backend.ts，定义 ComputerUseBackend（能力面与现有 ComputerUseInputHost 对齐：键鼠、窗口、UIA、截图、启动应用、宿主健康与失败关闭）。port.ts 只依赖该接口，不再直接 import input-host。
2. 两个实现：PowerShellBackend（现有 input-host.ts + win-host-script.ts，零行为变化）与 CuaBackend（新增）。
3. 后端选择方式：
   - 默认必须是 powershell（零回归、零新增依赖风险）。
   - 若要新增设置项（例如 computerUse.backend），必须走配置迁移链：packages/shared/src/config/schema.ts + migrations.ts + CONFIG_VERSION + 1 + docs/08 §1 + pnpm verify；这属于高风险改动，需先与用户确认分支策略（见 `plans/00-baseline-and-git.md` 第 1 节），并在设计里写清默认值与回滚。
   - 若不加设置项，给出替代方案（例如环境变量 / 启动参数 / 仅开发期开关）并说明为何不污染用户配置。
4. 坐标与错误码映射：
   - 模型可见协议不变：坐标以最近截图图片像素为准；保留 E_CU_NO_VIEW / E_CU_VIEW_STALE / E_CU_TARGET_MOVED。
   - Cua 的拒绝 / 不支持场景 → 映射为可读错误 + 明确下一步（重新截图 / 回退前台 / 换手段），禁止静默失败或静默点错位置。
   - 给出映射表草案（Cua 错误 → Aurora 错误码 → 给模型的话）。
5. 授权与安全边界（不可外移）：
   - Aurora 的 service.start() / ensureCallAllowed / policy.ts 仍是唯一授权与策略来源，调用 driver 之前必须先过。
   - Cua 侧不启用其授权 UI；说明是否需要 DriverAuthorizationHost，若需要则由 Aurora 实现并只做「已由 Aurora 授权」的透传。
   - 受保护目标、allowedApps / deniedApps、仅 .exe / .com 启动、命中测试、前台校验、截图后移动检测，全部保持在 Aurora 侧。
6. 浮层：继续使用 Aurora 自研每屏透明窗（虚拟光标 + 流光带 + 状态胶囊）；显式关闭 Cua overlay；确认关闭后无残留窗口。
7. 失败关闭与降级：Cua 宿主崩溃 / 超时 / 握手失败 → 拒绝所有 pending、停止会话（与 input-host 同口径）；是否自动回落 PowerShell 后端要给出结论与触发条件（建议：会话级停止 + 明确提示，不静默切换）。
8. 进程形态：优先子进程 stdio（cua-driver mcp / CLI）以规避 Electron 主进程 CJS + ESM + native 加载与 asar 问题；给出 ./embedded 方案的评估与不采用的理由（若采用则写明加载与解包方式）。
9. 打包与发布影响：electron-builder.yml 的 asarUnpack / extraResources 改动草案、安装包增量、签名与杀软影响、更新通道影响；改发布流程属高风险改动，必须在 risk 分支上并记录。
10. 单测与验收计划：backend 抽象的 fake 后端单测；现有 coordinates / policy / service / foreground / launch / run-profile 单测保持绿；冒烟 3.9 是否新增后端断言（注意 smoke-llm.ts 的计数寻址：新增会发对话请求的后台链路必须带专属标记并排除在 chatRequests 与定型快照之外）。

【文档改动（本阶段就要落地）】
- docs/06-agent-core.md §28：新增「驱动后端可插拔」小节，写清默认后端、可选后端、错误码映射、授权与浮层边界、降级路径。
- docs/02-architecture.md：若引入子进程 / 原生模块，更新进程与模块说明。
- docs/08-settings-onboarding.md §1：仅当新增配置字段时更新（同时更新迁移链说明）。
- docs/09-packaging-release.md：仅当改打包配置时更新（asarUnpack / extraResources / 体积 / 签名）。
- 界面文案口径：区组说明 ≤45 汉字、字段 hint ≤40 汉字，各只写一句；不写 docs/xx §n 引用。

【产出物】
- plans/artifacts/02-design.md：定稿设计（上述 10 点逐条结论 + 接口草案 + 错误码映射表 + 迁移影响清单 + 打包改动草案 + 单测/验收计划）。
- docs/** 的对应改动（已按文档先行落地）。
- plans/README.md 进度日志追加。

【验收】
- 设计里没有「把授权 / 策略 / 浮层交给 Cua」的方案。
- 默认后端仍是 PowerShell，且不新增用户可见配置（除非明确走迁移链并写清回滚）。
- 每个「需要阶段 3 验证」的开放问题都列成了可执行的验证项。
- 文档改动通过 pnpm --config.verify-deps-before-run=false format:check。

【失败与回滚】
- 设计无法在不外移权限的前提下成立 → 结论写「No-Go」，把原因写进 docs 与 plans/README.md，结案。
- 文档改动可整体 git checkout 撤销（仅限本阶段改的 docs 文件）。
