# 阶段 0：基线与 Git 约定（✅ 已完成 2026-12-15，工作位置：本目录）

**目的**：确定工作位置与 git 约定，跑出可对照的基线，确保后续任何失败都能归因到本议题的改动。

**实际结果**：见 `plans/artifacts/00-baseline.md`。工作位置 = 本目录 `D:\AICOP\Projects\Aurora`；
基线 typecheck ✅ / test ✅ 248 文件 3541 用例 / format:check ✅ / build ✅ / 冒烟 `SUMMARY 251/251 passed`（含 5 条 Computer Use 断言）。
**未改任何实现代码；本目录 14 个他人未提交改动未被触碰；未提交、未建分支。**

**续作时只需**：确认基线仍绿（需要时按下面命令复跑）、遵守第 1 节的 git 约定；**不要重复创建工作树 / 分支**。

## 1. 本目录 Git 约定（必须遵守）

- 当前分支 `risk/release-tag-order`，HEAD `a6bf3bf`，有 **14 个他人未提交改动**：
  `docs/09-packaging-release.md`、`packages/center/deploy/docker-compose.yml`、`packages/center/package.json`、`plugin-dev-kit/**`（8 个）、`scripts/release.mjs`；另有 `plans/` 未跟踪。
- **禁止**：`git stash` / `git checkout` / `git switch` / `git reset` / `git clean` / `git restore`（会动到他人改动）。
- **提交**：只 `git add <自己改的文件>`；绝不用 `git add -A` / `git add .` / `git commit -a`。
- **改前检查**：`git status --porcelain <路径>` 确认目标文件未被他人改动；**`docs/09-packaging-release.md` 已被他人修改**，阶段 2/3 若要改它必须先与用户协调。
- 是否新建分支 / 提交 / 推送：**由用户决定**；不动 `main`；不打 tag；不发布。
- 早期隔离工作树 `D:\AICOP\Projects\Aurora-cu` + 分支 `risk/computer-use-cua-driver` 已建但**不再使用**；去留由用户决定，不要自行删除（本目录也无法 checkout 被它占用的分支）。

## 2. 复跑 / 补跑命令（本目录）

```powershell
Set-Location D:\AICOP\Projects\Aurora
pnpm --config.verify-deps-before-run=false typecheck
pnpm --config.verify-deps-before-run=false test
pnpm --config.verify-deps-before-run=false format:check
pnpm --config.verify-deps-before-run=false build

# 冒烟（不要用 pnpm dev：前置 fetch-officecli 在本机会网络超时）
$env:AURORA_SMOKE='1'; $env:AURORA_SMOKE_ONLY='3.9'
pnpm --config.verify-deps-before-run=false --filter @aurora/desktop exec electron-vite dev --watch
# 结束后看 %TEMP%\aurora-smoke-logs 里的 AURORA_SMOKE_RESULT / SUMMARY

# 截图（可选；每轮必须写独立目录）
$env:AURORA_CAPTURE="$env:TEMP\aurora-capture-baseline"
$env:AURORA_CAPTURE_WINDOWS='edge-bar,chat,settings,computer-use-overlay,computer-use-hud'
pnpm --config.verify-deps-before-run=false --filter @aurora/desktop exec electron-vite dev --watch

# 需要重装 Electron 运行时时（先设镜像，否则 install.js 会挂死）
$env:npm_config_electron_mirror='https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
node apps/desktop/node_modules/electron/install.js
```

## 3. 实际执行记录（2026-12-15）

1. 只读核查：分支 `risk/release-tag-order`、HEAD `a6bf3bfa06261434a865755ed94d515486910dc7`、14 个未提交改动。
2. 本目录基线：`typecheck` ✅、`test` ✅（248 / 3541）、`format:check` ✅、`build` ✅。
3. 本目录冒烟：`AURORA_SMOKE=1` + `AURORA_SMOKE_ONLY='3.9'`（用 `--filter @aurora/desktop exec electron-vite dev --watch` 绕过 `pnpm dev`）→ **`SUMMARY 251/251 passed`**，含 5 条 Computer Use 断言，日志确认 `Computer Use 宿主就绪 {"powershell":"7.6.11","uia":true}`。
4. 截图基线：**未跑**（可选）。
5. 早期隔离方案（留档）：建工作树 `Aurora-cu` + 分支 `risk/computer-use-cua-driver`；该工作树 `pnpm install` ✅、Electron 44.11.3 ✅（需镜像 env）、`build:packages` / `typecheck` / `format:check` / `build` ✅、`test` 247 通过 / 1 跳过（缺 OfficeCLI 资源）、冒烟 `251/251`。**后按用户要求改为本目录开工，该工作树不再使用。**

## 4. 回滚

- 本阶段未改实现代码，无需代码回滚。
- 若用户要求放弃本议题：删除未跟踪的 `plans/` 即可；隔离工作树与分支的去留由用户决定（`git worktree remove D:\AICOP\Projects\Aurora-cu --force` + `git branch -D risk/computer-use-cua-driver`）。
