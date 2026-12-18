# 阶段 0 基线记录（2026-12-15 实测，工作位置：本目录）

> 执行者：本次会话。**未改动任何实现代码**；本目录里 14 个他人未提交改动未被触碰。

## 1. 工作位置与 Git 现状

| 项 | 值 |
| --- | --- |
| 工作目录 | `D:\AICOP\Projects\Aurora`（**本目录**，2026-12-15 用户明确要求在此开工） |
| 当前分支 | `risk/release-tag-order` |
| HEAD | `a6bf3bfa06261434a865755ed94d515486910dc7`（`a6bf3bf feat(sessions): 支持左栏与设置中的批量归档和删除`） |
| 未提交改动 | **14 个，属于其他会话/议题，本议题严禁触碰**：`docs/09-packaging-release.md`、`packages/center/deploy/docker-compose.yml`、`packages/center/package.json`、`plugin-dev-kit/**`（8 个）、`scripts/release.mjs`；另有 `plans/` 未跟踪 |
| 已建但不再使用 | 隔离工作树 `D:\AICOP\Projects\Aurora-cu` + 分支 `risk/computer-use-cua-driver`（阶段 0 早期按「隔离」方案建的，现改为本目录开工）。**保留或删除由用户决定，不要自行 `git worktree remove`**；注意该分支被该工作树占用，本目录无法直接 checkout 同名分支 |

### Git 约定（本目录开工必须遵守）

1. 禁止 `git stash` / `git checkout` / `git switch` / `git reset` / `git clean` / `git restore`——这些会动到他人未提交的改动。
2. 提交时**只 `git add` 自己改的文件**；绝不使用 `git add -A`、`git add .`、`git commit -a`。
3. 改任何文件前先 `git status --porcelain <路径>` 确认它没被他人改动；**`docs/09-packaging-release.md` 已被他人修改**，阶段 2/3 若要改它，必须先与用户协调，不要覆盖。
4. 是否新建分支 / 何时提交 / 是否推送，**由用户决定**（本议题默认不提交、不推送）。
5. 不动 `main`；不打 tag；不发布。

## 2. 环境

- Node `v24.15.0`、pnpm `11.15.1`、Windows（PowerShell 7.6）。
- 依赖已装；Electron 运行时 **44.11.3** 在位（`apps/desktop/node_modules/electron/dist/electron.exe` ✅）。
- OfficeCLI 资源在位（`apps/desktop/resources/officecli/officecli.exe` ✅）。
- 三个包 `dist` 与 `apps/desktop/out` 均已构建。

## 3. 静态基线（本目录实测）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型 | `pnpm typecheck` | ✅ 5 个工作区项目全绿 |
| 单测 | `pnpm test` | ✅ 248 文件 / 3541 用例全绿（无跳过） |
| 格式 | `pnpm format:check` | ✅ All matched files use Prettier code style |
| 构建 | `pnpm build` | ✅ `apps/desktop/out/main/index.js` 存在 |

## 4. 端到端基线

**冒烟（已跑）**

- 命令（**不要用 `pnpm dev`**：它前置 `node ../../scripts/fetch-officecli.mjs`，本机网络超时会直接失败）：
  ```powershell
  Set-Location D:\AICOP\Projects\Aurora
  $env:AURORA_SMOKE='1'; $env:AURORA_SMOKE_ONLY='3.9'
  pnpm --config.verify-deps-before-run=false --filter @aurora/desktop exec electron-vite dev --watch
  ```
- 结果：**`SUMMARY 251/251 passed`**，0 失败。
- Computer Use（3.9）5 条断言全绿：
  1. 默认关闭（`enabled:false`、`vision:false`、`overlay.visible:false`）；
  2. 未开启时 `start` 被拒绝；
  3. 可开启且当前模型视觉已打开；
  4. 授权后会话建立、操作前不显示浮层；
  5. 停止后会话与浮层收起。
- 日志里还确认现有宿主可用：`Computer Use 宿主就绪 {"powershell":"7.6.11","uia":true}`。
- ⚠️ `AURORA_SMOKE_ONLY='3.9'` **本轮没有收敛到单节**（实际跑了 251 条）。全量口径按 `AGENTS.md` 约 312 条且随本机配置 / 示例插件浮动，**以当轮 `SUMMARY` 为准**；要单节复跑先确认过滤值写法。

**截图（未跑）**

- 计划里是可选项，本轮未跑；**阶段 3 动浮层前应先补一轮基线**，命令见 `plans/00-baseline-and-git.md`。
- 必记：`computer-use-overlay` 与 `computer-use-hud` 两个内部窗口必须显式写进 `AURORA_CAPTURE_WINDOWS`，漏了只会得到更少 checks；筛选跑会产生假 FAIL。

## 5. 踩坑清单（下一个 Agent 必读）

1. **无 TTY**：直接 `pnpm <script>` 会因依赖状态检查报 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`。
   一律用 `pnpm --config.verify-deps-before-run=false <script>`（**不要**写进 `package.json`）。
2. **`pnpm dev` 不可靠**：前置 `fetch-officecli.mjs` 在本机会网络超时。跑冒烟 / 截图用
   `pnpm --filter @aurora/desktop exec electron-vite dev --watch`。
3. **本机安全策略**：递归复制到工作区外、`Remove-Item`（含 `Remove-Item Env:...`，用于清 `ELECTRON_RUN_AS_NODE`）会被拦。
   **不要绕过**，改用正规命令或请用户执行；`ELECTRON_RUN_AS_NODE` 实测本来就未设置。
4. **Electron 二进制安装**（仅在需要重装时）：直接 `node apps/desktop/node_modules/electron/install.js` 会挂死；
   先设 `npm_config_electron_mirror` / `ELECTRON_MIRROR` 指向 `https://npmmirror.com/mirrors/electron/` 再跑（本机有 151 MB 缓存，秒装）。
5. **plans 位置**：唯一权威副本是本目录 `D:\AICOP\Projects\Aurora\plans`；产出物写 `plans/artifacts/`。
   `Aurora-cu\plans` 是早期隔离方案的副本，已同步但**不再维护**。

## 6. 隔离工作树基线（留档对照，已不再使用）

在 `D:\AICOP\Projects\Aurora-cu`（分支 `risk/computer-use-cua-driver`，同基线 commit）实测：

- `pnpm install --frozen-lockfile` ✅；Electron 44.11.3 ✅；`build:packages` / `typecheck` / `format:check` / `build` ✅。
- `pnpm test`：247 通过 / 1 跳过（3540 / 3541）——跳过的是 `office-worker.integration.test.ts` 的「OfficeCLI 真实闭环」，
  因该工作树缺 `apps/desktop/resources/officecli`（`fetch-officecli.mjs` 网络超时）。**与本议题无关**。
- 冒烟同样 `SUMMARY 251/251 passed`。
- 结论：与本目录基线一致，仅差 OfficeCLI 资源；本目录环境更完整，**以本目录为工作位置**。

## 7. 结论

阶段 0 完成（本目录口径）：静态基线全绿、冒烟 251/251 全绿（含 5 条 Computer Use 断言），**可以进入阶段 1（Spike）**。
前提是用户答复第 9 节未决问题（主要是：是否允许系统级安装 Cua Driver、是否新建分支）。
