# 09 · 打包、发布与自动更新

状态：`已定稿`（v1 基线，P6 落地）；对应 [04-roadmap.md](./04-roadmap.md) 的 P6 与 P7。

## 1. 发布拓扑（单仓库）

| 仓库 | 可见性 | 内容 |
|---|---|---|
| `LinePixel2025/Aurora` | **公开** | 全部源码、文档、CI，以及安装包 / `latest.yml` / `*.blockmap` |

原因：electron-updater 检查更新时需要读取更新清单，**匿名可访问**是最简单、也不需要
在客户端内置任何凭证的方式。仓库开源后，源码与发布产物可以放在同一个仓库：

- 安装包里不需要携带任何 GitHub token（解包也拿不到凭证）；
- 撤销 / 轮换不存在问题（没有长期凭证）；
- 用户下载安装包与查看源码是同一个入口，发布记录与提交历史一一对应。

> 历史：2026-10-25 及以前，安装包放在独立的公开仓库 `LinePixel2025/Aurora-releases`，
> 源码仓库保持私有。2026-10-31 开源后统一迁移到本仓库，旧仓库已删除。
> **v0.5.9 起安装包内的 `app-update.yml` 已指向 `LinePixel2025/Aurora`，GitHub 回退源恢复可用**；
> v0.5.8 安装包内的回退源仍指向已删除的旧仓库——配置了 Aurora Center 的用户不受影响
> （Center 更新源优先），未配置 Center 的 v0.5.8 用户请手动下载 v0.5.9 安装包覆盖安装一次。
> 以上是旧客户端的升级历史；新客户端只走 Aurora Center（包内默认 generic Center 源），不再使用 GitHub 回退。

### 仓库设置基线（对齐大型开源项目）

GitHub 仓库侧按社区档案（community profile）拉齐，均为一次性设置，改动需在 Settings 页面或 `gh repo edit` 完成：

| 项 | 状态 | 说明 |
|---|---|---|
| 社区文件 | 已提供 | `CODE_OF_CONDUCT.md` / `CONTRIBUTING.md` / `SECURITY.md` / `README` / `LICENSE` / `CODEOWNERS` / 三类 Issue 表单 / PR 模板 |
| 私密漏洞报告 | 开启 | Security → Report a vulnerability，见 `SECURITY.md` |
| Dependabot 告警 | 关闭（2026-11 移除） | 已删除 `dependabot.yml` 与全部 `dependabot/*` 分支；不再自动开依赖 PR / 漏洞告警 |
| Code scanning | 开启 | `codeql.yml` 每周扫描，结果进 Security → Code scanning |
| Discussions | 开启 | 用法问答与想法交流，不占用 Issue |
| 合并后删除分支 | 开启 | 与 §2「squash 合并后删分支」一致，不需要手动 `--delete-branch` |
| 分支保护 required checks | **不配置** | 口径见 §2：PR 只承担自审与可回滚，不构成强制门禁 |

## 2. 发布流程

### 本地发布

```powershell
pnpm release              # 构建 + 打包 + 校验产物 + 打 tag（不上传）
pnpm release -- --publish --publish-center --center-url <Center 地址> --center-user admin
                          # GitHub Releases + Center 更新源双投（Center 密码经 AURORA_CENTER_PASSWORD 提供）
pnpm release -- --publish --push   # 顺便把 tag 推到 origin
```

`scripts/release.mjs` 的预检：**必须在 `main` 分支**（非 `main` 直接以退出码 2 拒绝）、工作区必须干净
（否则用 `--force` 显式承担"把未提交改动打进包"的风险）；产物校验通过才会打 tag。

> **发布顺序（v0.9.1 起）**：`--publish` 走「**先推 main 与 annotated tag → 校验远端 tag → 建 Release → 上传产物**」。
> `gh release create <tag>` 在远端 tag 不存在时会**按默认分支 HEAD 自建一个轻量 tag**：远端 main 还没推上去时，
> tag 会落在版本号提升之前的提交上，之后 `git push origin <tag>` 还会被拒（already exists），
> annotated tag 的发布说明跟着丢（v0.9.1 实测踩过，靠 `git push --force origin <tag>` 补救）。
> 脚本因此在建 Release 前校验**远端 tag 存在、是 annotated、且与本地 tag 指向同一个提交**，
> 任一不满足就以退出码 2 拒绝，不会带着错的 tag 去建 Release。

> 默认输出目录被占用（例如 IDE 索引锁住 `win-unpacked/resources/app.asar`）时，可把
> electron-builder 输出改到子目录（`--config.directories.output=release/alt-xxx`），把三个资产
> 复制回 `apps/desktop/release/`，再用 `release.mjs ... --unpacked release/alt-xxx/win-unpacked`
> 让产物校验检查真实的解包目录。

**发布完成条件（硬规则）**：每次上传安装包时，必须把同一版本的 `Aurora-Setup-<版本>.exe`、
`Aurora-Setup-<版本>.exe.blockmap` 与 `latest.yml` 同时发布到 GitHub Releases 和 Aurora Center。
只上传 GitHub、或只更新 Center 网页包但未同步 release 资产，都不算发布完成；Center 上传失败时，
本次发布按失败处理，修复后把三个资产重新上传再宣布完成。

### 分支与合并（高风险改动）

日常仍在 `main` 主干开发（提交粒度与发布口径不变）。只有四类**高风险改动**先开**短命分支 + 自审 PR**：

| 类别 | 判定范围 |
|---|---|
| 配置 Schema 迁移 | 推进 `CONFIG_VERSION`，或改 `packages/shared/src/config/schema.ts` / `migrations.ts` |
| IPC 契约 | 改 `packages/shared/src/ipc/channels.ts` 或 `apps/desktop/src/preload/channels.ts`（改一侧也算） |
| 两端共享渲染资产 | 改 `packages/shared/src/browser/**`（桌面与 Center Web 同源） |
| 发布流程 | 改 `scripts/release*.mjs`、`apps/desktop/electron-builder.yml`、`.github/workflows/**` 或本文发布口径 |

做法（分支存活期以「天」计，合并即删）：

1. 从最新 `main` 开分支 `git switch -c risk/<主题>`。**开分支前确认没有其它会话 / 子代理在同一工作树写文件**；
   并行开发用 `git worktree` 隔离，不要直接切分支。
2. 正常提交（Conventional Commits、一功能一 commit），文档与代码一起进分支。
3. 推送并开 PR：`git push -u origin risk/<主题>`，`gh pr create --base main --fill`。
4. 按 [`.github/PULL_REQUEST_TEMPLATE.md`](../.github/PULL_REQUEST_TEMPLATE.md) 自审：迁移链、通道双向断言、
   两端截图、本地全量检查逐条打勾；需要云端干净环境时 `gh workflow run ci.yml --ref risk/<主题>`。
5. **squash 合并**：`gh pr merge --squash --delete-branch`，保持 `main` 线性、发布说明不含合并提交。

PR 只承担「自审 + 可回滚」，**不是强制门禁**；开源后虽然可以使用 branch protection，
但本项目仍不配置 required checks，发布前以本地全量检查为准。
不建 `develop` / `release` 长期分支，也不为普通改动手动开分支。

### CI（按需触发，不自动跑）

**CI 与 Release 两个 workflow 都只在显式发起时运行**，不跟随 push / PR 自动触发；
CodeQL 另有每周一次的定时扫描（同样不跟随 push / PR）：

| Workflow | 触发 | 用途 |
|---|---|---|
| `ci.yml` | `workflow_dispatch` | 干净环境中跑 `format:check → lint → typecheck → test → build` |
| `release.yml` | `workflow_dispatch` | 云端打包 + GitHub/Center 双投（GitHub 用自带 `GITHUB_TOKEN`，Center 需 `AURORA_CENTER_PASSWORD`，可选 `AURORA_CENTER_URL`） |
| `codeql.yml` | `schedule`（每周一 04:00）+ `workflow_dispatch` | CodeQL 静态分析（JavaScript / TypeScript，默认安全查询），告警进 Code scanning，不阻塞提交 |

手动发起：Actions 页面 → **Run workflow**，或 `gh workflow run ci.yml`。

> 2026-11 起已移除 Dependabot：`dependabot.yml`、仓库侧告警与全部 `dependabot/*` 分支都已删除；
> 依赖升级改为手动。除上表三个 workflow 外没有其它自动任务。

**为什么默认不自动跑**：单人项目；PR 只用于高风险改动自审、不构成强制门禁
（GitHub 的 branch protection 需 Pro），
本地 `pnpm test`（3191 项 / 224 个文件，约 30s）+ `pnpm build`（约 20s）已覆盖同一套检查；
自动跑只会产生与代码无关的红噪音（典型是下方 `minimumReleaseAge` 的安装期拦截），
拖慢开发节奏。**发布前的权威验证走本地 `scripts/release.mjs`。**

> `release.yml` 上传到**本仓库**的 GitHub Releases，使用 workflow 自带的
> `secrets.GITHUB_TOKEN`（`permissions: contents: write`），不再需要额外的 `RELEASE_TOKEN`；
> 未配置 `AURORA_CENTER_PASSWORD` 时 Center 步骤会失败，避免只发 GitHub 的半成品发布。
> 配好 Center 密码后，把 `on:` 恢复为 `push: { tags: ['v*'] }` 即可实现「推 tag 即发布」。
>
> CI 里刻意用 `electron-builder --publish never` + `gh release upload`：前者只负责生成
> 三件产物，后者显式指定目标仓库与 Release 正文，避免 electron-builder 的自动发布
> 使用默认文案。上传 GitHub 后还会调用 `aurora-center releases publish` 同步 Center。

### 最小发布年龄（`minimumReleaseAge`，重要）

pnpm 在 **CI 环境**默认按 24 小时窗口校验 lockfile：刚发布的依赖会被判为违规，
`pnpm install --frozen-lockfile` 直接以 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 失败
（即使代码与 lockfile 都没问题，也要干等满 24 小时才自行恢复）。
本机默认值是 0、CI 默认不是，两者不一致会导致**「本地全绿、CI 全红」**。

本仓库在 `pnpm-workspace.yaml` 显式钉 `minimumReleaseAge: 0`，使 CI 与本地一致。
代价是放弃这层「新包冷却」保护——这是有意识的取舍：单人项目 + 镜像源，
其收益低于发布被卡住的成本。要恢复该保护，把该值改为正数（分钟）即可。

### 内网 / 代理环境注意（重要）

electron-builder 首次打包会下载两样东西：Electron 发行包与打包工具链（NSIS、7zip 等）。
在带 TLS 拦截代理的内网里，Node 默认不信任系统证书存储里的代理根证书，
会直接报 `unable to verify the first certificate` 并**打包失败**。本仓库已经处理：

1. `electron-builder.yml` 里 `electronDist: node_modules/electron/dist`，
   复用 pnpm 装好的 Electron 发行包，不再下载（顺带省 150MB+ 流量）；
2. 工具链下载用 `NODE_OPTIONS=--use-system-ca` 让 Node 读取系统证书
   （`scripts/release.mjs` 已内置；GitHub Actions 上无副作用）；
3. 镜像兜底：`ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL`
   可指向 `<镜像>/electron-builder-binaries/<release-name>`（例如
   `https://registry.npmmirror.com/-/binary/electron-builder-binaries/nsis-3.0.4.1`）。

## 3. 打包配置（`apps/desktop/electron-builder.yml`）

- 目标：Windows x64 + **NSIS**（非 oneClick：用户可选安装目录，便于卸载）；
- 产物名 `Aurora-Setup-<version>.exe`（无空格，便于 CI 与脚本处理）；
- `files` 只收 `out/**`（electron-vite 产物）与 `package.json`；
- `extraResources` 把 `skills/` 放到 `resources/skills`（SKILL.md 包不能进 asar）、把
  `resources/tray.png` 放到 `resources/`（托盘图标按 `process.resourcesPath` 查，
  不显式带上就找不到，托盘会退回内置兜底圆点），并把 `HarmonyOS-Sans-LICENSE.txt`
  放到 `resources/licenses/`；Office 结构化工具使用的固定版 OfficeCLI v1.0.153
  （Windows x64，SHA256 固定）和 Apache-2.0 许可证随包放到 `resources/officecli/`
  与 `resources/licenses/`。字体 TTF 由 shared 构建复制后经 Vite 发射进
  `out/renderer/assets`，随 `out/**/*` 一并进入安装包；
- **Cua Driver 可选后端（v49，docs/06 §28.1）**：`@trycua/cua-driver@0.76.2` 精确版本在
  `apps/desktop` 的 production dependencies；默认 `computerUse.backend='powershell'` 不加载它，
  只有配置为 `cua` 的会话才在主进程动态 `import()`（同进程 `embedded` runtime，无 daemon / 子进程）。
  `asarUnpack` 追加 `node_modules/@trycua/cua-driver/**`、`node_modules/@trycua/cua-driver-win32-x64-msvc/**`
  与 `node_modules/@ubjs/**`：`cua_driver_sdk.dll` / `cua_driver_node_runtime.node` /
  `uniffi-runtime-napi.win32-x64-msvc.node` 需要真实文件路径；V13 打包实测：JS 若留在 asar 内，
  Cua 原生 runtime 按 `import.meta.url` 拼出的仍是 `app.asar\...\cua_driver_sdk.dll`，OS 无法 dlopen
  （os error 126）。因此打包态由 `CuaBackend` 从 `process.resourcesPath/app.asar.unpacked/node_modules/
  @trycua/cua-driver/dist/index.js` 真实路径动态 import（实测 Electron 44.11.3 导入 52–99ms、metadata /
  61 工具 / 会话 / 光标读取通过）；开发态仍走 `import('@trycua/cua-driver')` 普通解析。
  `extraResources` 另带 `resources/licenses/cua-driver-MIT.txt`（MIT 原文）、
  `cua-node-runtime-NOTICE.md`（派生 runtime 的 MPL-2.0 声明，原文不改）与 `ubjs-MPL-2.0.txt`
  （`@ubjs/*` 的 MPL-2.0 原文）到 `resources/licenses/`。用户已确认接受 `@ubjs/*` 与 win32 原生包的
  MPL-2.0 传递依赖；上游源码：<https://github.com/trycua/cua>（`LICENSE.md` 与 release tag 对应源码）、
  <https://github.com/jhugman/uniffi-bindgen-react-native>（`runtimes/napi`）。**不引入** AGPL-3.0 的
  `cua-perception`。解包增量约 30 MiB（安装包压缩增量 / 实测体积见阶段 4 记录）；
  `win.signExecutable: false`、NSIS / `publish` 均不变。
- `signExecutable: false`：**只跳过签名，保留 exe 资源编辑**（图标 / 版本信息照常写入）。
  不要退回 `signAndEditExecutable: false` —— 那会连 exe 图标一起跳掉，产物停在任何
  地方都是 Electron 默认图标。将来接入证书时去掉该字段并设置
  `CSC_LINK` / `CSC_KEY_PASSWORD` 即可，原因见 §4。
- `app-update.yml` 由 electron-builder 自动生成并打进包内，指向 `LinePixel2025/Aurora`。

## 4. 代码签名与 SmartScreen（当前不签名）

未签名安装包功能完全正常，但用户首次运行会看到 Windows SmartScreen
「Windows 已保护你的电脑 / 未知发行者」提示。给用户的说明（同时写入用户文档）：

1. 点击提示里的 **「更多信息」**；
2. 再点 **「仍要运行」**。

安装后应用本身不会再被拦截。要彻底消除提示需要正式代码签名证书（付费），
届时按 §3 的方式启用即可，**不需要改动代码**。

## 5. 自动更新（`update:*`）

### 主进程

- `apps/desktop/src/main/updater.ts` —— `UpdateService` 状态机（纯逻辑、可单测）：
  `disabled → idle → checking → up-to-date | available → downloading → downloaded`，
  以及任意阶段的 `error`（带人话说明，见 `describeUpdateError`）。
- `apps/desktop/src/main/updater-port.ts` —— electron-updater 适配层：
  只有**已打包**应用才可用（`app.isPackaged`），开发态一律 `disabled`（降级为不联网）；
  `autoDownload = false` / `autoInstallOnAppQuit = false`：**由用户决定**何时下载与安装。
  **electron-updater 按需加载**（2026-10-04 性能轮）：静态 require 约 16MB RSS / 190ms，
  未打包的 dev 进程与「还没到 20s 自动检查」的窗口期都不加载它；进度监听先记在适配层，
  等模块真正加载时再挂一条原生监听统一转发。
- 启动后延迟 20s 静默检查一次（失败只记 warn，不打断启动），受「关于 Aurora」页的
  自动更新开关控制（默认开启；关闭只取消待触发的启动检查，手动检查、下载与安装不受影响）。
  设置页与托盘菜单提供手动检查/下载/安装入口。
- **更新说明与弹窗（2026-12）**：发现新版本后以 Aurora Center 当前发布记录
  （`GET <Center>/api/updates/current`）的 `releaseNotes` 为权威说明，版本号与
  electron-updater 得到的可更新版本一致时才采用，`publishedAt` 作为发布时间；元数据接口失败
  不阻塞“发现新版本”，缺失时窗口显示说明缺失并提供前往 Center 的链接。说明归一后写入
  `UpdateState.releaseNotes`，**只随 `update:getState` 返回**，`update:stateChanged`
  广播剥离文本。发现新版本时经内部窗口 `update-notice` 自动弹一次（每版本一次，
  `<userData>/update-notice.json` 记录 seen / ignored，不进配置 Schema），
  托盘「发现新版本：查看更新内容」可重开。关闭 / 稍后 / 忽略经 `update:noticeAck` 回执（07 §2.2.4）。

### 渲染层

设置 → 系统 → **关于 Aurora**：版本信息、更新说明、更新源、状态、进度条、`检查更新` /
`下载更新` / `安装并重启`，以及「自动更新」开关；托盘菜单也有对应更新项（仅在安装版出现）。

### 更新源

客户端更新源**只有 Aurora Center**（默认官方 Center 的 `/center/api/updates`，按
`center.serverUrl` 推导并保留 pathname；不要求登录 Center，也不在失败时回退 GitHub）。
包内 `app-update.yml` 的默认 publish 配置
同为 generic Center 地址；自测可用 `AURORA_UPDATE_FEED` 覆盖为本地 HTTP 服务（仅调试开关，
默认不生效）。`releaseUrl` 由 Center 网页源地址给出，更新弹窗与关于页不再硬编码 GitHub。

## 6. 验证方式

| 命令 | 覆盖内容 | 是否需要网络 |
|---|---|---|
| `pnpm test` | `UpdateService` 状态机 13 项（含错误降级、busy 去重、进度换算）+ 更新说明归一 / 弹窗策略（`update-notice`）单测 | 否 |
| `pnpm verify:release` | 产物验收 15 项：安装包/`latest.yml` 版本一致、**sha512 与 size 与实际文件一致**、blockmap、asar、内置 skills、`app-update.yml` 指向 Aurora Center、无明文密钥 | 否 |
| `pnpm verify:update` | **端到端**：本地起更新源（伪装新版本），启动已打包应用 → 真的报告"发现新版本" | 否（需先打包） |
| `AURORA_SMOKE=1 pnpm dev` | 开发态 `update:getState` 为 `disabled` 且 `check` 安全降级 | 否 |

`pnpm verify:update` 会打印 6 项断言，覆盖"feed 解析 → 版本比较 → 状态事件 → 自动弹窗"全链路，
这是"软件可以正常更新"这一目标的主要证据。

## 7. 首个版本与后续

- 首个可发布版本：**v0.3.0**（P3 完成时的版本）。
- 已安装的旧版本会在下一次自动/手动检查时发现新版本并升级；
  **升级不会丢失配置与会话**（`%APPDATA%/Aurora` 不在安装目录内，
  且卸载时也不删除该目录）。

### Git tag 规范（以后每个版本都适用）

> **适用范围：仅桌面安装包发布。** Aurora Center 自身的更新**不打 tag、不上传 GitHub Releases**，
> 版本线与桌面端独立（只动 `packages/center/package.json`，见 docs/12 §9 与
> `packages/center/deploy/README.md`）。

- 版本 tag 一律使用 **annotated tag**：`git tag -a vX.Y.Z`，不用轻量 tag。
- **每次打包安装包前**，先相对上一版本 tag 汇总差异：

  ```text
  git log --reverse --pretty=format:'%h %s' <上一版本tag>..HEAD
  git diff --stat <上一版本tag>..HEAD
  ```

  差异清单与更新点必须写进 `docs/release-notes/vX.Y.Z.md`，不能只写当前主主题。
- tag message **直接使用同一份 Release Notes 文件**：

  ```text
  git tag -a vX.Y.Z -F docs/release-notes/vX.Y.Z.md --cleanup=verbatim
  ```

  禁止只写 `Aurora vX.Y.Z` 或版本号。
- Release Notes 至少包含：相对上一版本的全部功能更新、修复、性能 / 外观变化、底层依赖变化、
  配置 / 数据迁移、兼容说明、主要验证结果与安装包名。
- `scripts/release.mjs` 已强制要求 `--notes-file`；它会自动识别上一版本 tag、打印提交与 diff，
  并拒绝缺少上一版本对比的 Release Notes。
- commit message 可以简短，但 tag 是发布说明的一部分，不能只写版本号。
- 推送时同时推分支与 tag：`git push origin main && git push origin vX.Y.Z`。

## 8. 已知限制

- 只出 Windows x64；ARM64 / 便携版（portable）后续按需增加。
- 未签名（见 §4）。
- 差量更新依赖 `*.blockmap`（已随产物上传）；如果上传时漏了它，更新仍可完成，
  但会退化为全量下载。
- `latest.yml` 与安装包的 sha512 必须同时更新（`verify:release` 会拦住这类错误）。
- **官方 Aurora Center 更新入口当前为明文 HTTP，安装包未签名**：客户端已独占 Center 更新源，
  sha512 只能防传输损坏，不能防同时替换清单与安装包的中间人。当前按用户确认暂时接受该风险；
  上线前应给 Center 配 HTTPS 入口或增加发布清单签名校验。
- **安装版启动可能弹一次 UAC**（见 §9）：`general.requireAdmin` 为 `true`（出厂默认）
  且当前进程未提权时，应用会用 UAC 以管理员身份重新拉起自己；**开机自启同样会弹一次**
  （没有用计划任务做最高权限自启）。提权被拒**不阻断启动**（以普通权限继续 + 记 warn）。

## 9. 启动提权（`general.requireAdmin`，v0.2.8）

`run_command` 与文件类工具跑在**当前用户权限**下：未提权时写 `C:\Program Files`、
改系统设置、`net session` 这类操作会直接失败，用户看到的是「AI 说做了，其实没做成」。
安装版启动时因此多一步提权（实现 `apps/desktop/src/main/elevation.ts`，
配置字段与只读口径见 docs/08 §1）：

- **时机**：bootstrap 第 2.2 步 —— 配置就绪之后、建窗 / 托盘 / Center 连接**之前**
  （先拿到 `general.requireAdmin` 的真实值，也保证提权重启发生在任何外部连接之前）；
- **探测**：Windows 上先看 `fltmc.exe`（未提权时因访问被拒而失败，退出码 1 = 确定未提权），
  拿不到结论再回落 PowerShell 的 `WindowsPrincipal.IsInRole(Administrator)`；
  **两条都拿不到结论时按「已提权」处理**（能跑优先，探测失败绝不等于启动不了）；
- **重启**：`powershell -Command Start-Process -Verb RunAs` 拉起带 `--aurora-elevated`
  标记的新实例，随后**先 `app.releaseSingleInstanceLock()` 再 `app.quit()`** ——
  先放锁再退，否则子进程会因「已有实例」立刻退出（本进程不放锁 = 提权实例秒退）；
  子进程看到 `--aurora-elevated` 标记就不再尝试提权（反循环的唯一判据）；
- **失败不阻断**：用户拒绝 UAC（powershell 退出码 3）/ 无管理员权限 / 非 Windows 时
  **继续以普通权限启动**并记一条 warn ——「要求管理员」不能变成"配置错了就打不开"；
- **开发态默认不强制**：`pnpm dev` / smoke / capture 的进程常跑在非提权终端里，
  强制提权会让自测每次弹 UAC 甚至卡住；需要验证提权路径时用
  `AURORA_REQUIRE_ADMIN=1` 显式打开（仅该环境变量能打开开发态的提权）；
- **未签名安装包 + UAC 的注意点**：本仓库产物**不签名**（§4），因此提权弹窗里的发行者
  显示为「未知发行者」—— 这与首次运行安装包时的 SmartScreen 提示（§4）是**两件事**：
  UAC 问的是「是否允许本次提权」，SmartScreen 问的是「是否允许运行未签名的安装程序」，
  前者点「是」、后者点「更多信息 → 仍要运行」（用户文档里的说明见 §4）。
- **它不改变权限判定链**：提权只提高"能做什么"，越界要确认 / 项目根边界仍照旧
  （docs/06 §11.2）—— 提权**不是**「不再确认」，别把两者混为一谈。
- **UAC 是「凭据」框时会换账户，已做守卫（v0.2.8 审查修复）**：当前用户**不在管理员组**的
  机器上，UAC 弹的是凭据框；填了管理员账户后子进程以**那个账户**运行，`%APPDATA%` 随之切换 ——
  界面上看起来像"配置 / 会话 / 自动化全丢了"（原数据仍在用户自己的 profile 里）。
  因此提权实例的命令行会带上原用户的配置目录（`--aurora-user-data=<目录>`），
  子进程在**读配置之前**比对：
  - 一致（常规的同账户 UAC，同意框）→ 照常启动；
  - 不一致 → 记 warn、**把原用户配置里的 `general.requireAdmin` 关掉**（自愈，下次启动即正常）、
    弹一条说明后退出 —— 不进入"空配置 + 引导页"的假象。
  同组账户不受影响：这是覆盖面很小的边界情况（企业 / 受管机器），但代价是"用户以为数据丢了"，
  因此按硬错误处理。
- **参数按 Windows 命令行规则加引号**：`Start-Process -ArgumentList` 内部是 `join(' ')`，
  不会替调用方加引号 —— 含空格的参数（开发态 `argv[1]` 是 app 目录、仓库路径可能带空格）
  会被子进程拆成多个参数，Electron 找不到 app 而直接退出。因此传参前先过一遍
  `quoteArgument`（双引号 + 反斜杠按 2n+1 规则转义），再做 PowerShell 单引号字面量转义。
- **配置关闭时不做探测**：`requireAdmin = false` 直接跳过整条流程 —— `probeElevated` 是
  `spawnSync`，在 fltmc 拿不到结论的机器上还要等 PowerShell 起来（实测约 0.5s），
  关掉开关的用户不该白付这段启动延迟。

## 10. Center 自托管更新源（v31）

客户端更新**只走 Aurora Center**，不再回退 GitHub Releases：

- 更新地址由 `center.serverUrl` 推导为 `<Center 公网基址>/api/updates`，必须保留
  `/center` 这类反向代理 pathname（空值/非法时回落
  `CENTER_SERVER_URL`）；不要求登录 Center，`center.enabled` 关闭时也可检查公开更新源；
- Center 不可达、`latest.yml` 缺失或校验失败时如实报错，不尝试 GitHub；
- `AURORA_UPDATE_FEED` 仍是最高优先级，仅用于离线验收。

Center 数据目录新增 `releases/`：

| 文件 | 内容 |
|---|---|
| `releases/index.json` | 当前 latest 版本、文件清单、size、sha512、发布时间与可选 Markdown 更新说明 |
| `releases/files/` | `Aurora-Setup-<version>.exe`、blockmap 与 `latest.yml` |

公开下载路由为 `GET /api/updates/latest.yml`、`GET /api/updates/current` 与
`GET /api/updates/:asset`。`/current` 返回当前 `CenterReleaseInfo`（未发布时为
`{ current: null }`），供官网下载区读取版本与安装包元数据；`latest.yml` 与资产路由支持 HEAD、
Content-Length、Range / 206。`latest.yml` 与 `/current` 不缓存，安装包与 blockmap 可长期缓存。
上传 / 发布只允许管理员网页会话，且必须先把完整文件上传到暂存区，再校验
`latest.yml` 的 version / size / sha512 与 blockmap 后原子切换；校验失败不得替换当前 latest。

发布入口有三条：`scripts/release.mjs --publish-center`、`aurora-center releases publish`
与管理网页。CLI 与发布脚本通过管理员账号登录 Center 后调用上传接口，不新增长期发布密钥；
更新说明随发布记录保存（CLI 支持 `--notes-file`，发布脚本复用 `--notes-file` 正文，
管理网页提供多行输入；同版本重传不带说明字段时保留已有说明，显式空串清空）。
无论使用哪个入口，都必须与同一个版本的 GitHub Release 同步双投；`latest.yml` 的 version、
size 与 sha512 在两端必须一致。Center 发布完成后至少验证
`GET <Center>/api/updates/latest.yml` 返回 200，并确认安装包 Range 请求返回 206。

> 双投的对象是**桌面安装包**这一批产物。Aurora Center 服务器自身（`packages/center`）的升级
> **不适用双投**：不上传 GitHub Releases、不创建 tag、不必与客户端版本号相同 ——
> 只升 `packages/center/package.json` 并按 `packages/center/deploy/README.md` 换装即可
> （docs/12 §9「版本线与桌面端独立」）。

### 大文件上传的传输层约束（v0.9.6 实测，Center 0.9.5 起已修）

Center 0.9.4 及更早：`POST /api/admin/releases/upload` 把**整个请求体读进内存**
（`readRawBody`，上限 2 GB）再写暂存区，`publish` 也会把安装包整块读进来算 sha512。
安装包（≈210 MB）是发布链路里唯一的大请求，也是 Center 侧内存峰值最高的一步
（≈ 进程基线 + 2×包体）。

2026-12-21 v0.9.6 双投实测踩到三件事：

- **默认 `fetch` 会在 300 秒等不到响应头时中断**（undici `headersTimeout`）：
  `release.mjs --publish-center` 上传安装包时抛 `HeadersTimeoutError` 退出，客户端以为失败，
  服务端仍在收 body。
- **上传把服务器拖死**：Center 宿主机只有 1.6 GB 内存（可用约 400 MB），收 220 MB body 时 node 进程
  被 OOM killer 杀掉（`dmesg` 两次 `Out of memory: Killed process … (node)`），随后 443 / 80 / 8787
  只握手不回数据、SSH 握手同样超时，**中止客户端后也不自愈，只能重启服务器**。
- 重启后改用流式 + 取消响应头超时的客户端重传，仍在同一处拖死服务器 —— 卡点在服务端内存，
  不在客户端写法。

**Center 0.9.5 起**：

- 上传改**流式落盘**：`stageStream` 用 `pipeline(请求, 限流计数, createWriteStream)` 先写
  `.part-*` 临时文件，写完再 `rename` 进暂存区；超限在写盘途中截断并清场，
  半截文件不会被 `publish` 看见。
- `publish` 改**流式哈希 + rename**：sha512 / size 走 `createReadStream` → `createHash`，
  产物用 `rename`（同分区 O(1)，跨设备退回 `copyFile`）搬进 `files/<版本>/`，不再整块读进内存。
- CLI 新增 `--staged`：产物已在服务器暂存区时只发一个极小的 `publish` 请求（见下）。

### Center 0.9.7 起的桌面发布流程

1. 先按 packages/center/deploy/README.md §0 升级 Center。确认容器内存上限 256 MiB、
   内存与交换空间合计 384 MiB，检查宿主机 free -m 和 df -h。每次只跑一批发布。
2. 本地 release.mjs 与 Actions 共用构建后的 Center CLI。登录后，CLI 用 GET /api/admin/releases
   确认 streamingUpload 为 true。缺少能力声明时停止，不向未知版本发送安装包。
3. 依次上传 latest.yml、blockmap、安装包。按 64 KiB 分块读取并遵循背压，每个请求核对文件名和
   字节数。连接连续 2 分钟无进展或单文件超过 2 小时则中止，不自动重试。反向代理也须允许大文件，
   OpenResty 可在上传路由设置 proxy_request_buffering off，避免代理先攒完整请求。
4. 全部成功才请求 publish，并校验返回版本。服务端同一时间只处理一个上传或发布请求，
   重叠操作返回 409。该限制不锁定整批文件，禁止交叉发布。latest.yml 上限 1 MiB。
5. 失败后先查 GET /api/updates/current 和容器状态，确认未成功再重传同一批三件套。
   GitHub 已成功时只补 Center，使用下方 CLI 命令，将 --staged 换为 --dir apps/desktop/release。
   两端版本一致才算完成。使用 `--skip-package` 补发 Center 时，脚本仍会重新编译 CLI，避免误用旧上传逻辑。
6. Center 0.9.5 / 0.9.6 未声明能力，或链路不适合 HTTP 上传时，用下方服务器侧暂存。
   更早的服务端发布校验也会整包读入，必须先升级。

服务器侧暂存（v0.9.6 实际采用；Center 容器把宿主机 `./data` 挂成 `/data`）：

```bash
# 本机：把同一次打包的三个产物 scp 到 Center 数据目录的暂存区
scp apps/desktop/release/Aurora-Setup-<版本>.exe \
    apps/desktop/release/Aurora-Setup-<版本>.exe.blockmap \
    apps/desktop/release/latest.yml \
    <ssh 主机>:/opt/aurora-center/data/releases/.staging/
ssh <ssh 主机> 'cd /opt/aurora-center/data/releases/.staging && chown 1000:1000 *'

# 本机：只发一个极小的 publish 请求（CLI 0.9.5+；等价于手写
# POST <Center>/api/admin/releases/publish {"releaseNotes": "<发布说明正文>"}）
aurora-center releases publish --server <Center 地址> --user admin --staged \
  --notes-file docs/release-notes/v<版本>.md
```

`publish` 会读暂存区校验 `latest.yml` 的 version / url / size / sha512 与安装包、blockmap 是否对齐，
校验不过不会替换当前 latest；成功后产物落到 `releases/files/<版本>/`、暂存区被清空。

## 11. 插件入口与依赖（v36）

- `electron.vite.config.ts` 新增两个入口：
  - `out/main/plugin-host.js` —— 插件 `utilityProcess` bootstrap（一个启用插件一个进程）；
  - `out/preload/plugin-page.js` —— 插件沙箱页面专用 preload（只暴露 `window.auroraPlugin`）。
- `out/**` 已覆盖新入口；打包后需确认这两个文件存在（见 §6 验证方式）。
- 桌面端运行时依赖新增 **`fflate`**（读取插件 zip；已在 lockfile 中），`electron-builder` 需随包携带。
- **插件本体不随安装包分发**：插件安装 / 开发目录 / 配置 / 日志都在 `<userData>`，升级客户端不会覆盖用户插件；
  示例插件在仓库 `examples/plugins/`（打包产物里不存在，冒烟 / 截图会按其是否存在决定是否跑插件断言）。
- Center 侧新增 `fflate` 依赖（市场上传校验与 CLI 打包）。
