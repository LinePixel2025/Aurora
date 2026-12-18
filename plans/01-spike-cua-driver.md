# 阶段 1：Cua Driver 独立验证（Spike）

**目的**：在**不改仓库任何代码**的前提下，用最小成本拿到 Cua Driver 在本机的真实能力数据，判断阶段 2/3 是否值得做。

**时间盒**：1–2 天。超期按现有证据出 Go / No-Go 建议。

**前置**

- ✅ 阶段 0 已完成：**工作位置 = 本目录 `D:\AICOP\Projects\Aurora`**；基线见 `plans/artifacts/00-baseline.md`（typecheck / test / format / build / 冒烟 251-251 全绿）。
- ⚠️ 本目录有 14 个他人未提交改动（见 `plans/00-baseline-and-git.md` 第 1 节）：**禁止** stash / checkout / switch / reset / clean；改任何文件前先 `git status --porcelain <路径>`。
- ⬜ **需用户答复**：是否允许在本机系统级安装 Cua Driver（`irm https://cua.ai/driver/install.ps1 | iex`）。未获批准时只走 npm 包只读探测路径。
- 命令口径：pnpm 一律加 `--config.verify-deps-before-run=false`；本阶段不改仓库代码，产出物只写 `plans/artifacts/`。

## 提示词（可直接作为任务书）

```text
你在执行 Aurora「Computer Use 驱动替换评估」的阶段 1：Cua Driver 独立验证（Spike）。计划总览在 plans/README.md，先读；阶段 0 基线在 plans/artifacts/00-baseline.md，也要读。

【工作位置】
- 仓库目录：D:\AICOP\Projects\Aurora（本目录）。它当前在分支 risk/release-tag-order，有 14 个**他人**未提交改动（docs/09-packaging-release.md、packages/center/deploy/docker-compose.yml、packages/center/package.json、plugin-dev-kit/** 8 个、scripts/release.mjs）。
  **本阶段不改仓库任何文件**；禁止 git stash / checkout / switch / reset / clean；不要提交、不要推送。
- Spike 临时目录：%TEMP%\aurora-cu-spike（不要放在仓库里）。
- 产出物：plans/artifacts/01-spike-report.md（本目录）。

【目标】
用实测数据回答一个问题：Cua Driver 能否在 Windows 上作为 Aurora Computer Use 的**底层动作执行引擎**，并且在「后台操作不抢焦点 / 不移动真实指针」这一点上明显优于现有 PowerShell 宿主？不要写任何产品代码，不要改 Aurora 仓库。

【硬约束】
- 不修改 Aurora 仓库任何文件（只允许在 plans/artifacts/ 写报告）。
- 不引入 cua-perception 扩展（AGPL-3.0 的 OmniParser）；不引入 Cua Spaces / 云沙箱 / CUA-S1 / Lume。
- 不操作受保护目标：Aurora 自身、终端、任务管理器、UAC、锁屏。
- 不要在用户正在使用的机器上乱点：优先选专用测试机，或明确告知用户将操作哪些应用，并在开始前取得同意。
- 安装系统级软件 / 执行远程安装脚本（irm ... | iex）**必须先向用户确认**；未确认时只用 npm 包在临时目录做探测。
- 凭据不落文件、不落日志；所有记录脱敏。
- 本机安全策略会拦递归复制到工作区外与 Remove-Item 等删除命令，**不要绕过**，改用正规安装命令或请用户执行。

【环境准备】
- 路径 A（优先，零系统安装）：npm init -y && npm i @trycua/cua-driver@0.76.2（锁定版本），写独立 Node 脚本走 ./embedded 的 EmbeddedCuaDriverHost / CuaDriver.create() 做探测。
- 路径 B（需用户批准）：irm https://cua.ai/driver/install.ps1 | iex 安装独立 driver，再用 cua-driver mcp（stdio）或 cua-driver call（CLI）驱动。
- 两条路径都记录：包体积、win32-x64-msvc 原生二进制大小、是否需要管理员 / UIAccess、是否需要额外系统权限、Windows Defender 扫描该目录的结果。

【测试矩阵（每格记录成功 / 失败 / 拒绝 + 错误码原文）】
应用（至少各一）：
  1) Win32 原生（记事本）
  2) WPF 或 WinUI 3 应用
  3) Electron 应用（不要用 Aurora 自身；用 VS Code 等）
  4) Chromium / Edge 浏览器页面
动作：
  a) 后台点击（按钮 / 菜单 / 输入框）
  b) 后台文本输入（含中文与 Unicode、组合键如 Ctrl+A / Ctrl+V）
  c) 后台拖拽、滚轮
  d) 窗口枚举 / 激活 / 定位
  e) 控件树查询（UIA）与按控件操作（invoke / set value / expand / select）
  f) 截图（整屏 / 单窗口）与返回的图像尺寸、缩放信息
观测（每个动作都要记）：
  - 真实鼠标指针位置是否变化（GetCursorPos 或人工观察）
  - 前台窗口是否变化（GetForegroundWindow）
  - 目标窗口是否真的收到事件（应用自身状态是否改变）
  - 动作耗时（记录 p50 / p95，至少 20 次样本）

【对照实验】
用 Aurora 现有的 PowerShell 宿主（apps/desktop/src/main/computer-use/win-host-script.ts 生成的 win-host.ps1）在同一批应用、同一批动作上跑一遍，记录同样的指标，作为基线对照。注意现有实现的已知特性：点击前先滑虚拟光标、到位后瞬移真实指针再 SendInput，因此它**必然**移动真实指针并需要前台。

【重点验证的边界】
- 后台投递在 Chromium / Electron 上的拒绝场景（官方文档称部分后台手势未验证）。
- 高完整性（以管理员运行）目标窗口的行为。
- 多显示器 + 高 DPI 缩放下的坐标正确性（截图像素 vs 物理像素）。
- 宿主崩溃 / 超时时的行为：是否拒绝 pending、是否可重启、是否泄漏进程。
- Cua 自带 overlay / 语义光标能否完全关闭（关闭后是否还有残留窗口或绘制）。
- 权限模式（standard / bounded / unrestricted）实际差异；DriverAuthorizationHost 是否必须提供。

【产出物】
plans/artifacts/01-spike-report.md，必须包含：
  1) 结论与 Go / No-Go 建议（一句话 + 三条理由）
  2) 环境与版本（npm 包版本、二进制 hash / 大小、系统版本、是否管理员）
  3) 测试矩阵结果表（应用 × 动作 × 成功/拒绝/错误码 × 是否移动真实指针 × 是否抢焦点 × 耗时）
  4) 与现有 PowerShell 宿主的对照表
  5) 边界与拒绝场景清单（可直接映射到 Aurora 错误码的候选）
  6) 打包与分发影响（体积、asarUnpack 可行性、签名、杀软、是否需要额外权限）
  7) 未验证项与原因（不要把「没测」写成「不支持」）
  8) 原始日志路径（临时目录内，可不提交进仓库）
同时把关键结论回写 plans/README.md 第 8 节进度日志。

【验收】
- 报告里的每个「支持 / 不支持」结论都有实测记录或官方文档出处，二者不混淆。
- 明确回答：后台操作是否真的不动真实指针、不抢前台焦点（在哪些应用上成立）。
- 明确回答：引入它对安装包体积、签名、杀软、权限的影响量级。

【失败与回滚】
- 安装或探测失败：记录错误原文与已排除的原因，停下汇报，不要反复重装或改系统设置。
- 若用户不允许系统级安装：只做路径 A 的只读探测（截图 / 窗口枚举 / 控件树），并在报告里写明「动作类未验证」。
- Spike 产生的临时文件与进程：结束时清理（结束你启动的 driver 进程、删除临时目录），不要在用户机器上留后台进程。
```

## 产出物

- `plans/artifacts/01-spike-report.md`
- `plans/README.md` 进度日志追加

## 回滚

- Spike 不改仓库，无需代码回滚；只需结束残留进程并删除 `%TEMP%\aurora-cu-spike`。
