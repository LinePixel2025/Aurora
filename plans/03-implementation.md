# 阶段 3：实现 Cua 后端（保留 PowerShell 默认与降级）

**目的**：在**本目录**（`D:\AICOP\Projects\Aurora`；分支与提交约定见 `plans/00-baseline-and-git.md` 第 1 节）抽出后端接口并实现 Cua 后端，**不改变默认行为**（默认仍走 PowerShell）。

**时间盒**：3–5 天。

**前置**：阶段 2 设计定稿且文档已改；阶段 1 报告支持继续。

## 提示词（可直接作为任务书）

```text
你在执行 Aurora「Computer Use 驱动替换评估」的阶段 3：实现 Cua 后端。计划总览在 plans/README.md，先读；阶段 2 设计在 plans/artifacts/02-design.md，必须先读并严格照做。

【目标】
让 Computer Use 的底层动作执行引擎可插拔：新增 Cua 后端作为可选实现，默认行为与现在完全一致（PowerShell 宿主），Aurora 的工具契约、门控、策略、浮层、坐标协议一律不变。

【硬约束】
- 遵守 AGENTS.md：agent-core / modes 不得依赖 Electron / DOM；preload 自包含；主进程内联工作区包；渲染层只允许类型导入；重任务走子进程；日志走 @aurora/shared 的 Logger 且脱敏；不要 console.log 当正式日志。
- 不改 8 个工具名 / 参数 / next 契约；不改模型可见坐标协议与 E_CU_* 错误码语义。
- 授权与策略不外移：policy.ts / service.ts / ensureCallAllowed 必须先于调用 driver 执行；不启用 Cua 授权 UI；不依赖 Cua 策略文件作为唯一防线。
- 禁用 Cua overlay 与 cua-perception（AGPL）。
- 不操作受保护目标；不在用户机器上留后台进程；失败必须失败关闭（拒绝 pending + 停止会话），不静默重试、不静默切换后端。
- 提交：Conventional Commits + 中文描述；**只 `git add` 自己改的文件**（绝不 `git add -A` / `commit -a`）；本目录有他人未提交改动，禁止 stash / checkout / switch / reset / clean；**是否提交、是否新建分支由用户决定；不 push、不打 tag、不发布**。
- 依赖版本锁定（@trycua/cua-driver 精确版本），并在 package.json / lockfile 中记录。

【实施顺序（每步完成即跑验收，再进下一步）】
第 1 步：纯重构，抽出后端接口
  - 新增 main/computer-use/backend.ts，定义 ComputerUseBackend。
  - 让 port.ts 通过接口调用；PowerShellBackend 包装现有 input-host.ts，行为零变化。
  - 验收：pnpm typecheck；pnpm vitest run apps/desktop/src/main/computer-use packages/agent-core/src/tools/computer-use.test.ts；定向冒烟 AURORA_SMOKE_ONLY='3.9'。
  - 提交：refactor(computer-use): 抽出驱动后端接口，行为不变

第 2 步：实现 Cua 后端（默认不启用）
  - 新增 main/computer-use/cua-backend.ts：按设计选择子进程 stdio（cua-driver mcp / CLI）或 ./embedded；实现与 PowerShellBackend 相同的能力面。
  - 坐标：把 Aurora 的 ScreenView（最近截图图片像素 ↔ 物理像素）映射到 driver 坐标；没有截图 / 显示器几何变化 / 目标窗口移动时必须拒绝（保持 E_CU_NO_VIEW / E_CU_VIEW_STALE / E_CU_TARGET_MOVED）。
  - 错误码映射按设计表实现；拒绝场景给模型可读的下一步。
  - 失败关闭：宿主崩溃 / 超时 / 握手失败 → 拒绝 pending、通知装配层停止会话；不自动静默切换后端。
  - 验收：新增 backend 单测（fake 后端）+ 现有单测全绿 + typecheck。
  - 提交：feat(computer-use): 新增 Cua 驱动后端（默认不启用）

第 3 步：装配与开关
  - 在主进程装配处按设计选择后端（默认 powershell）；日志记录所选后端与版本。
  - 若涉及配置字段：走迁移链 + CONFIG_VERSION + 1 + docs/08 §1 + pnpm verify（需先 pnpm build）。
  - 验收：typecheck；相关单测；定向冒烟 3.9（若新增后台对话链路，注意 smoke-llm.ts 计数寻址规则）。
  - 提交：feat(computer-use): 按配置选择驱动后端

第 4 步：打包配置（仅当设计要求）
  - electron-builder.yml：asarUnpack / extraResources 改动；记录体积增量与签名影响。
  - 验收：pnpm build 成功；（可选）electron-builder --dir 验证原生二进制可加载。
  - 提交：chore(packaging): 适配 Cua 驱动原生二进制解包

【每步都要跑】
- pnpm --config.verify-deps-before-run=false typecheck
- pnpm --config.verify-deps-before-run=false vitest run <相关文件或目录>
- 涉及主进程 / IPC / 内核 / 跨窗口联动时：定向冒烟（AURORA_SMOKE_ONLY='3.9'）；命中全量触发面时跑全量冒烟
- 改 .vue 或视觉资产时：定向截图（且两端都要截）
- 改完跑 pnpm --config.verify-deps-before-run=false format:check；必要时 prettier --write 后重跑构建

【产出物】
- 本目录的若干提交（仅含自己改的文件；是否提交 / 推送由用户决定，默认不推送）。
- plans/artifacts/03-implementation-notes.md：每步实际改动文件清单、偏离设计之处及原因、已知限制、待阶段 4 验证项。
- plans/README.md 进度日志追加。

【验收】
- 默认配置下行为与阶段 0 基线一致（冒烟 3.9 与 CU 截图场景不回归）。
- Cua 后端可被显式启用并完成设计要求的能力面；拒绝 / 崩溃路径按设计失败关闭。
- 没有把授权、策略、浮层交给 Cua；没有引入 AGPL 组件。
- 所有提交信息符合规范，未 push。

【失败与回滚】
- 第 1 步（纯重构）若无法做到行为零变化：立刻停止并回滚该步提交，报告原因。
- 后续步骤失败：git revert 对应提交（不要 reset --hard 影响他人提交）；分支整体放弃时按阶段 0 的回滚方式处理。
- 若发现设计不可行（例如 native 加载 / asar / 权限无法解决）：停止实现，把结论写进 plans/artifacts/03-implementation-notes.md 与 plans/README.md，转阶段 4 做 No-Go 决策。
