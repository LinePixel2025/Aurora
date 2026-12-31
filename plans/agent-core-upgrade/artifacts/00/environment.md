# T00.1 冻结环境

2026-12-27 Windows NT 10.0.26300.0，Node v24.15.0，入口 pnpm 11.25.0，冻结安装日志 pnpm 11.15.1。Electron 44.11.3（复用同版本已安装 dist）。root / desktop 0.9.9，center 0.9.8，shared / agent-core / modes 0.2.0。schema.ts CONFIG_VERSION 55，默认 auto，跨项目读、项目内写。初始三个库及 Center 已有 dist，冻结树从零构建。

git rev-parse HEAD = f174b410b38e62bada322b73efed13f158d1fbdf。原分支 risk/smart-awareness-briefcase。git diff --stat f174b41 HEAD 和跟踪文件改动为空，git status --short -uall 另检出 plans/agent-core-upgrade 下 14 份计划 Markdown，无行为补丁。锁文件 SHA256 A4E0621067BEBC7CEB74AE6E871030F08F380E6272FF318E62821FE4B74E1615。

在仓库根执行 git worktree add --detach "$env:TEMP/aurora-f174b41-1227" f174b41，进入新树 pnpm install --offline --frozen-lockfile。沙箱内首次缺缓存，获准读取已有缓存后成功。Electron 运行时复制到新树 apps/desktop/node_modules/electron/dist，path.txt 指定 electron.exe。测试清空 ELECTRON_RUN_AS_NODE、AURORA_SMOKE_ONLY、AURORA_SMOKE_PHASE、AURORA_SMOKE_WORKSPACE 和 AURORA_CAPTURE，设置 AURORA_SMOKE=1，TEMP/TMP 指向该树新建 smoke-temp。未接入线上模型。保留冻结树供复验，清理前核对 git worktree list、SHA、git status -uall 及临时日志归属，仅移除本轮生成物后用 git worktree remove 移除此 detached 树。
