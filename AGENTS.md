# AGENTS.md

面向在本仓库工作的 ZCode / 编码代理。**先读 [docs/README.md](docs/README.md) 了解设计（它是 SSOT）**。
本文件只放**每次动手都要遵守的硬规则**。

## 项目是什么

**Aurora** —— 把 Windows 接入 AI 生态的**系统级 Agent 工具**：常驻托盘，以「右侧提示条」提供无感 AI 服务。Electron + Vue 3 + TypeScript，pnpm workspace monorepo，所有文档与注释以中文为主。

## 目录与职责

```
apps/desktop/
  src/main/          Electron 主进程：托盘、窗口管理、配置、文件监听、分类管线、
                     系统感知、主动引导、Agent 装配、IPC 注册
  src/preload/       沙箱化 contextBridge 白名单（自包含，见下）
  src/renderer/      四个窗口入口：edge-bar / chat /
                     settings / onboarding + shared/ 共享组件
                     （chat 即主界面，1280×800 常驻三栏，左栏固定项切换快速会话。
                     提示条面板不承载对话输入，窗口保持 focusable: false。
                     主界面与设置有 Windows 式「最小化 / 关闭」caption 按钮，关闭 = 隐藏）
packages/shared/     配置 Schema、SettingsStore、IPC 契约、模式/窗口类型
  src/main/automation/ 自动化引擎：调度（trigger 评估）、操作组件执行、定义与历史存储、
                     内置自动化（课前提醒 / 课前打开科目文件夹，docs/13）
packages/agent-core/ Agent 内核：LLM / 会话 / 工具循环 / Skill / MCP / Prompt 组装
packages/modes/      IMode 框架、ClassRoom 完整实现、Work 初步实装（BetaV2）
                     packages/modes/src/capabilities.ts：模式能力矩阵（docs/05 §6）
packages/center/     Aurora Center 服务器 + `aurora-center` CLI + Web UI（docs/12），
                     纯 Node 可跨端；构建 = tsc + vite（web/ → dist-web/）
skills/              内置 SKILL.md（file-classify / system-status / timetable）
scripts/             图标生成、验收、发布脚本
docs/                项目文档（SSOT，01–11 分册）
```

版本号以各 `package.json` 为准，**根 `README.md` 的版本与状态可能滞后**，当前进度看 `docs/README.md` 与 `docs/04-roadmap.md`。
当前桌面发布 **v0.9.6**，Aurora Center 独立包版本为 **0.9.4**。

## 常用命令

```bash
pnpm install          # 首次会下载 Electron 运行时（约 100MB）
pnpm dev              # Electron 开发（主进程 / preload / 渲染层 HMR）
pnpm build            # 三个包 + Electron 产物（apps/desktop/out）
pnpm typecheck        # 全仓 tsc / vue-tsc
pnpm test             # vitest 全量单测
pnpm lint             # ESLint        pnpm format  # Prettier
pnpm verify           # 真实磁盘配置层验收（需先 pnpm build）
pnpm verify:plugin <目录|zip>   # 插件包独立校验（共用 shared 清单 schema；需先 build:packages）
pnpm package          # 构建 + electron-builder NSIS 安装包
# Aurora Center 服务器（docs/12）：开发态直接 node 跑
# node packages/center/bin/aurora-center.js start --port 8787 --data <目录>
# （数据目录默认 ~/.aurora-center；CLI 子命令 init/users/token/status/update）
```

- **跑单个 / 单包测试**：`pnpm vitest run <文件路径>`（如 `pnpm vitest run packages/agent-core/src/session/store.test.ts`；
  按目录过滤就写目录，如 `pnpm vitest run packages/agent-core/src`）。
  ⚠️ **别用 `pnpm --filter @aurora/<pkg> test`**：根 `vitest.config.ts` 的 `include` 是**根相对**路径，
  在包目录下执行会一个用例都匹配不到，直接以 `No test files found` 退出码 1 失败。
- **端到端自测（真实 Electron + IPC，离线可跑）**：`$env:AURORA_SMOKE='1'; pnpm dev`，
  结束后看 `%TEMP%\aurora-smoke-logs` 里的 `AURORA_SMOKE_RESULT`（调试渲染层加 `AURORA_DEVTOOLS=1`）。
  **全量约 40 秒、312 条断言应当全绿（2026-11-22 实测 `SUMMARY 312/312 passed`；
  v0.8.3 发布轮同一工作树实测 **313/313** —— 条目数随本机配置 / 示例插件浮动，以当轮
  `SUMMARY` 为准；v45 计划模式 +11；
  2026-11-18 实测 297/297；2026-11-07 实测 283/283；v34 删掉「预算触顶落 paused」断言后由 204 → 203，此后多子代理 +3、内置浏览器 +8、
  v36 插件系统 +24、小组件与推送 +4、v37 小组件层级 / 材质 +4、插件配置窗口 +1、
  流光提醒 +4、默认提醒方式 +5、提醒细节 +6、插件用量统计 +1、小组件不可激活 / 固定 +3、
  v39 Computer Use +5、v40 智慧提醒 §2.5 +6、v41 轮终改动汇总 / 任务完成提醒 +2、
  统一缩放 +3、v42 自定义提示音 §2.4.1 +4、v43 TTS +7、v44 智慧提醒延迟投递 +2、
  v0.7.2 Win10 材质降级 +2、v46 具名子代理 +2、v0.8.1 Aurora 起草子代理 +2 条断言
  （合计 **312**，提交轮全量实测确认）；
  示例插件缺席等环境差异会少 3 条，以当轮 SUMMARY 为准）**——
  **先把基线修绿再动被测代码**。
  聚焦用 `$env:AURORA_SMOKE_ONLY='2.3'`；跨进程续跑用 `AURORA_SMOKE_PHASE='resume'` + `AURORA_SMOKE_WORKSPACE=<同一目录>`。
  **冒烟按改动范围裁量（2026-12-06 起，取代「说提交就全量」）**：默认只跑定向
  （`AURORA_SMOKE_ONLY=<相关段>`）；只有命中「全量冒烟触发面」才跑全量：
  ① 主进程启动 / IPC 装配：`main/index.ts`、`main/ipc.ts`、`main/window-manager.ts`、`main/smoke.ts`；
  ② preload 与 IPC 契约：`preload/**`、`shared/src/ipc/**`；
  ③ Agent 内核：`agent-core/src/{agentHost,loop,session,tools}/**`、`main/tools/**`；
  ④ 跨窗口联动：提醒 / Computer Use / 计划模式 / 插件宿主 / 自动化引擎；
  ⑤ 冒烟夹具：`smoke.ts`、`smoke-llm.ts`。
  其余改动按下方「验收档位」降档；**发布（打 tag / 打包）仍必须全量**。
  迭代期只跑相关单测子集与定向截图，不要每轮任务收尾都全量。
- **Center 网页端验收（视觉 + 行为）**：`pnpm --filter @aurora/center build && pnpm --filter @aurora/center verify:web`
  —— 真实服务器子进程（临时数据目录）+ 协议忠实的桩客户端 + 系统 Edge，逐场景截图 / 读 DOM 并写 `report.json`
  （口径同 `capture.ts`：任一条 `ok: false` → 退出码 2），当前基线 **114/114**
  （58 个场景定义：56 个 × 暗/浅两档 + `theme-dark` / `theme-light` 各一条）。
  整轮开跑前会用假上游 + 临时 `AURORA_CENTER_SECRET` 灌 20 条真实用量明细当夹具（见 docs/12 §10）。
  开关：`AURORA_CWEB_ONLY`（子串过滤 / 特殊值 `failed`）、`AURORA_CWEB_THEME=dark|light`、
  `AURORA_CWEB_VIEWPORT=mobile`、`AURORA_CWEB_OUT`、`AURORA_CWEB_KEEP=1`（保留子服务器与数据目录排障）、
  `AURORA_CWEB_BROWSER`（找不到浏览器时明确 SKIP、退出码 0）。
  **改网页端 UI 别每次全量跑**：`pnpm --filter @aurora/center dev:web`（`/api` 与它的 WS 一起代理到本地 Center，
  `AURORA_CENTER_URL` 改目标）秒级迭代；生产托管方式不变（服务器吐 `dist-web`）。
- **窗口截图核对（前端视觉验收）**：`$env:AURORA_CAPTURE="$env:TEMP\aurora-capture"; pnpm dev`
  —— 四个窗口、提示条两态、设置页各页、主界面三栏与各条 DOM 探针场景截成一批 PNG 并写 `report.json`
  （有 FAIL 时退出码 2）。只截部分窗口 `$env:AURORA_CAPTURE_WINDOWS='edge-bar,chat'`；
  再细一级 `$env:AURORA_CAPTURE_ONLY='<PNG 名子串>'`（逗号分隔，特殊值 `failed` = 只重跑上次没过的）。
  **张数与构成以 `report.json` 为准；「截了没有」只看日志 count 与报告，退出码 0 不等于截到了**；
  ⚠️ 筛选跑会产生假 FAIL（看到 FAIL 先问"是不是筛选跑的"，再用全量确认）。userData 自动隔离。规则见 docs/07 §5.3。
  当前基线（2026-11-08 实测；2026-10-25 提醒页新增 `settings-notifications-schedule` 场景；
  v39 Computer Use 新增浮层 / 顶部状态胶囊 / 设置页 / `/computer` 斜杠入口 4 个场景；
  v40 智慧提醒新增 `settings-notifications-smart` 1 个场景；
  v41 新增 `chat-changed-files`（轮终改动卡片）与 `settings-notifications-task`（任务完成提醒）2 个场景；
  多会话并行新增 `chat-parallel-sessions`（后台状态点 / 头部汇总药丸）1 个场景；
  2026-11-12 文件面板重做新增 `chat-file-office`（Office 正文 / 搜索排序 / 信息卡 + 自动系统打开）
  与 `chat-file-layout`（版式页图 + 翻页，无 OfficeCLI / Edge 时**显式跳过**）2 个场景；
  2026-11-14 统一缩放新增 `settings-zoom` / `settings-zoom-reset` 2 个场景；
  v0.8.3 添加弹窗新增 `settings-llm-add`（AI 模型添加 + 取消）与 `settings-mcp-add`
  （MCP 添加 + 取消）2 个场景；
  2026-12 流光进度卡重做新增 `banner-glow-progress`（光带层进度语义）1 个场景）：
  **全量 143 条 checks**（2026-12-12 实测：单轮 134 + onboarding 6 + memory/awareness-glow 3；
  改动前同名单实测 133，即旧文档的 132 / 141 当时已少 1 条）——
  本机全量单轮 **134 条**（含 `dialog`；2026-11 新增 Agent 五页、计划模式 3 个场景、
  子代理页面 / 查看器 2 个场景、v0.8.1 子代理创建弹窗 1 个场景、v0.8.3 添加弹窗 2 个场景）
  + onboarding 6 + memory/awareness-glow 3。
  四窗 107 含 v36 插件场景 `chat-plugin-panel` /
  `chat-plugin-page` / `settings-plugins-installed` / `settings-plugins-detail`（设置列表 + 配置入口）/
  `settings-plugins-marketplace`、设置页 `settings-plugins`、v37 新增的 `settings-llm-default`
  （AI 模型页默认模型下拉）与 `plugin-config`（独立插件配置窗口）。
  桌面 widget 窗口不在 `WindowName` 里，走 `captureWindows` 的 `widgetWindow` 现取。
  唯一恒红项是范围外的 `chat-model-picker.png`；
  **2026-10-18 补充**：本机全量单轮会在 `onboarding-done` 卡住（onboarding 窗口被完成流程隐藏后
  `capturePage()` 不返回；与 `CHAT_COLLAPSE_CHECK` 注释同款 Windows 坑）。验收改用三轮覆盖全量 143 条：
  `AURORA_CAPTURE_WINDOWS='edge-bar,chat,settings,automation,widget,plugin-config,banner-card,banner-card-pages,banner-card-progress,banner-glow,banner-glow-progress,computer-use-overlay,computer-use-hud,dialog'`
  （134 checks，仅
  `chat-model-picker` 红；**两个 Computer Use 内部窗口必须显式列进 `AURORA_CAPTURE_WINDOWS`** ——
  按 `target.name` 精确过滤，漏了它们只会得到 111 条，看起来「少了两张」）
  （若只验轻声建议右上角激光极光浮层：`AURORA_CAPTURE_WINDOWS='quiet-hint'` 2 checks 全绿，`prepare` 走 `QuietHintSession.show()`）
  + `AURORA_CAPTURE_ONLY='onboarding'`（6 checks 全绿）+ `AURORA_CAPTURE_WINDOWS='memory,awareness-glow'`
  （3 checks 全绿）；这是 capture 环境问题，不是子代理改动的回归。
  **2026-11-10 新增插件临时对话框**：`plugin-dialog`（声明式，真实键入 + 确定）与
  `plugin-dialog-page`（自定义 HTML / CSS，页面内提交）2 个场景，`target.name` 都是 `dialog`；
  定向验收用 `AURORA_CAPTURE_WINDOWS=dialog AURORA_CAPTURE_ONLY=plugin-dialog`（2 条全绿）。
  它们**不在**上面默认名单里，当前全量单轮已把 `dialog` 加进该列表（合计 134 条）。
  **2026-12-12 实测备注**：三轮全部跑过（134 + 6 + 3）；`banner-*` 五个场景全绿。
  除恒红的 `chat-model-picker` 外，另见过 `chat-preview-tool` / `settings-llm-models`
  **轮换着红**（同名单连跑两轮各红一个、且与 banner 无关），按「先问是不是筛选跑 / 环境抖动」
  处理，别当回归。
  失败判定 = `ok === false` **或**（`checked === true` 且 `result == null`）**或** `result.pass === false`
  （只按 `pass === false` 会把纯截图场景误判成失败）。`AURORA_CAPTURE_ONLY` 是**子串**匹配
  （`'chat.png'` 连带命中 `theme-chat.png`），且**每轮必须写独立目录**（同目录会覆盖上一轮 `report.json`）。
  **验收档位（2026-12-06 起按改动范围裁量）**：

  | 改动范围 | 提交前必跑 |
  | --- | --- |
  | 文档 / 注释 / 文案 | `pnpm format:check`；改 UI 文案再加定向截图 |
  | 单包纯逻辑（agent-core / shared / modes / center/src） | `pnpm vitest run <相关文件>` + `pnpm typecheck` |
  | 渲染层 UI / 样式 / `shared/src/browser/**` | `pnpm typecheck` + 定向截图（单源视觉资产两端都截） |
  | 主进程 / preload / IPC / 内核 / 跨窗口联动 | 定向冒烟 + 相关单测 + `pnpm typecheck` |
  | 命中「全量冒烟触发面」 | **全量冒烟** + 相关单测 |
  | 发布（tag / 打包） | 全量单测 + 全量冒烟 + 全量截图，不降级 |

  迭代期只跑定向（`AURORA_CAPTURE_ONLY` / 相关窗口 + 相关 vitest + 必要 typecheck，7–15s/轮）；
  **全量 capture（3–5 分钟）只用于发布或排查筛选跑无法定位的问题**，不当日常探针。
  提交前按上表验收，绿了再提交推送；红了先修。
- **CI 按需触发，不跟随 push / PR**（`.github/workflows/ci.yml`，Windows）：顺序
  `format:check → lint → typecheck → test → build`。日常验证靠本地
  `pnpm typecheck && pnpm test && pnpm build`（与 CI 同一套检查、全量约 30 秒）；
  需要干净环境时手动发起（Actions → Run workflow，或 `gh workflow run ci.yml`；
  高风险改动的短命分支用 `gh workflow run ci.yml --ref risk/<主题>`）。策略原因见 docs/09 §2。
  **唯一自动运行的只有** `codeql.yml`（每周一次 CodeQL 扫描），不跟随 push / PR、也不阻塞提交；
  Dependabot 与依赖自动更新已于 2026-11 移除。

## 架构硬约束（改错会直接构建失败或线上炸）

1. **`agent-core` 与 `modes` 不得依赖 Electron / DOM**——保持纯 Node，可独立单测，也为将来换壳层留后路。
2. **preload 必须自包含**：它跑在 `sandbox: true` 的渲染进程里，无 Node 能力、无法解析 pnpm 工作区包，只能 `require('electron')` + 字面量通道表。改 IPC 契约时**同时**改 `packages/shared/src/ipc/channels.ts` 与 `apps/desktop/src/preload/channels.ts`（两者有编译期双向断言，漏改 `pnpm typecheck` 会报错）。
3. **主进程必须内联工作区包**：`@aurora/*` 是纯 ESM，主进程产物是 CJS，`require()` ESM 会抛 `ERR_REQUIRE_ESM`。因此 `electron.vite.config.ts` 把它们排除在 `externalizeDepsPlugin` 之外——不要「顺手」加回去。
4. **渲染层只允许类型导入**：从 `@aurora/shared` 取**纯常量 / 运行时值**必须走 `@aurora/shared/browser` 子路径，否则会把 `node:fs` 拉进浏览器 bundle 导致构建失败；`packages/shared/src/browser.ts` 的依赖链禁止出现任何 Node 内置模块。
   **渲染器与视觉资产是桌面 + Center Web 的单源**（Markdown 渲染器、`theme.css` 令牌、图标清单、吸底状态机都在
   `packages/shared/src/browser/`，依赖也只声明在 `packages/shared`）：**改这些 = 同时改两端界面**，改完两端截图都要跑；
   齿轮图标在 shared 里叫 **`SettingsGear`**（lucide 的 `Settings` 与配置类型同名）。
5. **重任务走子进程**：文档内容提取等 CPU/IO 重活由 `utilityProcess.fork` 启动 `extract-worker`（`electron.vite.config.ts` 的第二个 main 入口），不阻塞主进程事件循环。
6. **IPC 命名**：通道用 `namespace:action`（如 `chat:send`、`mcp:status`）；事件推送 `on/off` 成对暴露；大 payload（文件全文）只在主进程 / worker 内流转，不进渲染进程。

## 编码与安全约定

- TypeScript strict，开启 `verbatimModuleSyntax`、`noUncheckedIndexedAccess`、`noImplicitOverride`。ESLint 强制 `consistent-type-imports`（用 `import type` / 内联 `type`），未用变量需 `_` 前缀。
- Prettier：**无分号**、单引号、`printWidth: 100`、尾逗号 all、LF（见 `.prettierrc.json` / `.editorconfig`）。
- **日志**：业务包只依赖 `@aurora/shared` 的 `Logger` 接口；落盘实现在 `apps/desktop/src/main/logger.ts`（`userData/logs/`，按天轮转保留 7 天），所有输出统一脱敏。不要 `console.log` 当正式日志。
- **凭据绝不落明文**：API Key / MCP env 经 Electron `safeStorage` 加密写入 `%APPDATA%/Aurora/config.json`；`settings:get` 与 `settings:changed` 两条通道都只回传 `apiKeySet` / `envSet` 标记。日志与「导出脱敏配置」中凭据一律 `***`。
- **Markdown 渲染安全基线**：输出必须先转义再套白名单标记（渲染器 `html:false`），
  **绝不允许裸 `v-html` 模型原文**；链接 scheme 走 markdown-it `validateLink`（`javascript:` 拒绝）；
  外链一律 `target=_blank` + `rel="noopener noreferrer nofollow"`；图片降级为链接（生产 CSP `img-src 'self' data:` 会拦远程图）。
- **文件 / 命令安全**：MCP 服务器以用户显式配置的 argv 数组启动、**绝不经过 shell**；Skill 的 `scripts/` 永不自动执行；敏感工具用 `sensitivity: 'confirm'` 标记，需确认后才执行（确认链路抛错按拒绝处理）。
- **配置改动**（当前 `CONFIG_VERSION = 52`）：Schema 在 `packages/shared/src/config/schema.ts`，改字段必须走版本迁移链（`migrations.ts`）并同步更新 `docs/08 §1`；`pnpm verify` 会断言 `version === CONFIG_VERSION` 与 `v0 → 当前版本` 的迁移条数，版本推进后必须复跑。
- **界面文案口径**（用户连续两轮点名「冗杂」）：区组说明段 **≤45 汉字**、字段 hint **≤40 汉字**，各只写 1 句；
  **不写 `docs/xx §n` 这类文档引用**；删的是冗余，**边界 / 后果 / 修复路径必须保留**；
  改文案后要同步核对断言了原文串的探针场景（`chat-composer-slash` 等）。
- **提交信息**用 Conventional Commits、描述用中文（`feat(v0.5.0): ...` / `fix: ...` / `docs: ...`）。
- **发布 tag（仅约束桌面安装包）**：每次打包安装包前必须相对上一版本 tag 汇总全部更新点，写入
  `docs/release-notes/vX.Y.Z.md`，并把它作为 annotated tag 的完整 message；禁止只写
  `Aurora vX.Y.Z`。（发布脚本会硬检查 `--notes-file` 与上一版本对比）
  **Aurora Center 自身的更新不创建 tag。**
- **发布双投（仅约束桌面安装包）**：每次上传桌面安装包时必须同时上传 GitHub Releases 与 Aurora Center
  更新源，三者 `installer / blockmap / latest.yml` 版本一致；只上传 GitHub 不算发布完成。
  **Aurora Center 自身的更新不适用双投：不上传 GitHub Releases、不创建 tag。**
- **Center 版本线独立**：Aurora Center 更新只升 `packages/center/package.json`
  （**不必与客户端版本号相同**，不动 root / apps/desktop），按
  `packages/center/deploy/README.md` §0 重新打包换装；不走 `scripts/release.mjs`。

## 分支与合并（高风险改动）

默认仍在 `main` 主干开发；只有四类改动先开短命分支 `risk/<主题>` 并走自审 PR：
**配置 Schema 迁移**（`CONFIG_VERSION` / `config/schema.ts` / `migrations.ts`）、
**IPC 契约**（`shared/src/ipc/channels.ts` 或 `preload/channels.ts`）、
**两端共享渲染资产**（`packages/shared/src/browser/**`）、
**发布流程**（`scripts/release*.mjs` / `electron-builder.yml` / `.github/workflows/**` / `docs/09`）。

- 合并一律 **squash**（保持 `main` 线性、发布说明不含合并提交），合并后删分支；不建 develop / release 长期分支。
- **发布 tag 只能从 `main` 打**：`release.mjs` 会拒绝非 `main` 分支（含 detached HEAD）。
- 自审清单在 `.github/PULL_REQUEST_TEMPLATE.md`；PR **不是强制门禁**，检查靠本地命令，
  需要云端干净环境时 `gh workflow run ci.yml --ref <分支>`。
- 开分支前确认没有其它会话 / 子代理在同一工作树写文件；并行开发用 `git worktree`，不要直接切分支。

## 文档先行（Docs-first）

`docs/` 是**单一事实来源**：改配置 Schema、IPC 契约、窗口交互前**先改文档再改代码**。按主题查阅：

- 配置 / 引导 / 凭据 → `docs/08-settings-onboarding.md`
- Agent 内核（LLM / 会话 / 循环 / Skill / MCP / 感知 / 主动引导）→ `docs/06-agent-core.md`
- 模式系统与文件分类管线 → `docs/05-mode-system.md`
- 窗口体系与 UI 规格 → `docs/07-ui-spec.md`
- 进程 / 模块 / IPC 约定 → `docs/02-architecture.md`
- 打包发布与自动更新拓扑 → `docs/09-packaging-release.md`

## 改代码前必看的硬规则与接线点（每条一行）

- **出网**一律走 `main/net.ts` 的 `netFetch`（否则 `advanced.proxy` 对该调用无效）；内核只接受注入，不 import electron。
- **跨 IPC 不传 Vue `reactive` / Proxy**：渲染层往主进程送对象前统一 `deepClone()`（`@aurora/shared/browser`）。
- **写前快照顺序不能换**：`resolveWithin` → `capture`（存**原内容**）→ 写盘；主写失败不回滚快照。
- **三处 `ensureLoaded`（会话 / 待办 / job）必须用 in-flight promise**；job 落盘前必须先 `ensureLoaded`。
- **续跑（`appendUserMessage = false`）前必须重读会话重算 `history` / `systemPrompt`**：该标志的语义前提是"提问已在 history 里"，不重算模型就会重复已执行的写 / 命令（v34 已删「自动续轮」与 attempt 循环，这条不变，回归护栏在 `agentHost.test.ts`）。
- **上限类配置以 getter 注入内核**（`agent.loop.*` 等），写成构造时常量就是"改设置要重启"的死字段。
- **`edit_file` 的「改前必须先读」守卫不许挪进 `sync()`**（会话级单例，建在 `registerComputerTools` 闭包里）。
- **新增密文路径要同步 5 处**：`SettingsStore` 的 `canonicalSecretPath` / `readSecretField` / `writeSecretField` / `toPersisted` + 主进程 `redactSettings`；派生字段名另补 `SENSITIVE_KEY_PATTERN`。
- **新增安全敏感设置分组必须显式进 `SETTINGS_READONLY_PREFIXES`**（覆盖表**不是**白名单）；`set_setting` 判定顺序 = 覆盖表放行 → 黑名单拒绝 → Schema 叶子默认可写。
- **项目根边界分两层**（弹卡用字符串判定；能不能碰由 realpath 前缀校验），`workspaceDir` **不是**安全边界；解析只走 `main/tools/session-project.ts` 的**会话级唯一口径**，别在执行链上再写一套。
- **样式**：给子组件写样式要么独占类名要么 `:deep()`，别指望 scoped 隔掉同名类；`.clamp-2` 不挂 `<td>`（挂内层元素）。
- **`.vue` 模板不写多语句内联处理器**；`prettier --write` 之后**必须重跑一次构建**再进截图。
- **原生 Acrylic 必须按 Win11 22H2（build 22621）构建号门控**：主进程判据唯一在
  `main/glass-support.ts`，preload 有一份自包含镜像（沙箱不能 import 工作区包，改动两处同步）。
  Electron 在 Win10 上 `setBackgroundMaterial` **静默 no-op、不抛错**，别把 try/catch 当降级判据；
  Win10 必须走不透明底色 + `data-glass="off"`（`app.nativeGlassSupported` 驱动）。
- **改了 `packages/shared/src/**` 或 `packages/agent-core/src/**`**：先 build 该包再跑下游 typecheck；进端到端（dev / smoke / capture）前也要 build（它消费的是 `dist`）。
  **全新克隆（没有 `dist/`）要先 `pnpm build:packages`**：工作区包经 `main` / `types` 指向 `dist`，否则
  `pnpm typecheck` / `pnpm test` 报 `TS2307: Cannot find module '@aurora/shared'`。CI 已内置这一步（2026-11-14 实测）。
- **`task` 子代理并行**：`task` 声明 `parallel`，同轮多个 `task` 走 `SUBAGENT_MAX_PARALLEL = 3` / 会话的内核限流，写入类子代理**整段串行**（同会话写锁）。别只改 `parallel` 不加锁：会交错读改写同一文件、并让渲染层单槽位确认卡互相覆盖。上限是内核常量（与 512 同属防失控），不要加配置项。
- **`permission: 'write'` 只是请求**：实际授予看子表里是否真的进了 `write_file` / `edit_file`；快照 `permission` 与 UI 徽章必须按实际结果落（只读档父表根本没有写工具，不许显示「可读写」）。`subagentToolNames` 是内核预留钩子，**生产装配当前未注入**，别把它当已生效的额外闸门。
- **子代理定义只在 `agent.subagents`（v46，06 §19.6）**：整组在 `SETTINGS_READONLY_PREFIXES`（AI 不得自建子代理 / 放宽档位 / 换模型）。`task.agent` 只认**启用项**（id 或名称），未知 id 一律 `isError` 不静默回落；工具描述的名册在**每次 `syncToolRegistries()`** 时按配置重建，别写成构造时常量。模型优先级固定为 **子代理配置 > 会话覆盖 > 全局**，不可用时回落并由 `task` 把"已回退"写进结果与快照。三档 access（`read`/`write`/`execute`）里**可变更环境的（write + execute）共用同一把写锁整段串行**；`run_command` 只走 `SUBAGENT_EXECUTE_TOOLS` 固定白名单，MCP / `task` / `ask_user` / `submit_plan` 任何档位都拿不到。
- **改 `packages/shared/src/browser/**`（渲染器 / 令牌 / 图标）= 同时改桌面与 Center Web**：两端截图都要跑。
- **CSP**：`main/index.ts` 的两条都要有 `media-src 'self' blob:`；`onHeadersReceived` 的注入**只作用自家窗口的页面**（按 `webContentsId` 判定）。
- **探针字符串**（`apps/desktop/src/main/capture.ts`）不写反引号（注释用「」），能不用带反斜杠的正则就别用；**判据只写一份**、**量矩形不量存在**。
- **测试**：冒烟基线不绿先修基线；口径变了必须同改夹具（否则以"恒红"持续收税）；全量 capture（3–5 分钟）不是排查探针。
- **桩 LLM 的默认对话分流是计数寻址**（`smoke-llm.ts`：第 1 次对话请求发 `use_skill`）：主进程新增任何会发对话请求的后台链路（如 v40 汇总器），提示词必须带专属标记 + 桩里加分流并像标题分流一样**排除在 `chatRequests` / 定型快照之外**——否则顶掉冒烟对话链路的第一次请求，use_skill 五条断言齐红（2026-11-07 实测）。
- **跑 Electron 前先清 `ELECTRON_RUN_AS_NODE`**；无 TTY 时用 `pnpm --config.verify-deps-before-run=false exec …` 绕过（别写进 `package.json`）。
- **内置浏览器工具组**受 `agent.browser.enabled` 门控、**不受** `agent.tools.enabled`；`maxSessions` / `idleMinutes` 必须用 getter 现读，写成构造常量就是"改设置要重启"的死字段。
- **webview guest 必须由渲染层上报 `webContentsId`**，主进程校验 `hostWebContents` 归属（chat 窗口）后才接管；不要按 URL / 标题猜 guest。
- **Computer Use（v39，06 §28）三层门控缺一不可**：注册（Windows + `computerUse.enabled` + 模型 vision + 非只读档，共 8 个工具）、请求级（`computerUseRunProfile`：未授权只留 `computer_start`、已授权留 6 动作 + `computer_stop`、非视觉 / 自动化 / 自感知 / 子代理会话整组摘掉）、执行级（`service.start()` 重查资格、端口每次 `ensureCallAllowed`）。`computerUse` 整组在 `SETTINGS_READONLY_PREFIXES`：**Agent 能进入用户已开启的模式，但不得自行开启 / 放宽总开关、限额与应用名单**；授权只在内存、按会话、同时一个。用户入口是输入框 `/computer` 斜杠命令（可带任务），Agent 入口是 `computer_start`；输入框工具行不得再加「操作电脑」开关。
- **Computer Use 授权 ≠ 开始操作**：`service.start()` 只建立授权，**不得**建浮层 / 播光标动画；第一次工具调用（截图 / 读窗口 / 动作）才经 `ensureOperating()` 显示浮层。`overlay.applyConfig()` 会直接显示窗口，只允许在已进入操作态时调用。
- **Computer Use 结束即回前台**：`service.stop(reason)` → `onStopped(sessionId, reason)` → `bringToFront('chat')`（显示 + 最小化恢复 + 焦点）并 `chat:remoteActivate` 切回该会话。判据唯一一份在 `main/computer-use/foreground.ts`：`agent` / `user` / `idle` / `budget` / `error` 抢焦点；`settings` / `permission` / `model` / `system` / `quit` 不抢（用户正在设置页 / 桌面不可见 / 正在退出）。
- **Computer Use 输入宿主是常驻 PowerShell（NDJSON）**：懒启动一次、串行队列、失败关闭；脚本写 `<userData>/computer-use/win-host.ps1` 用 `-File` 启动（**不要** `-EncodedCommand`，超 32K 命令行上限）；用户文字 / 按键只走 JSON 参数，不拼进脚本；启动时设 per-monitor DPI awareness。
- **Computer Use 坐标以最近截图图片像素为准**：`physical = origin + image / scale`；没有截图 / 显示器变化要拒绝并让模型重新截图；点击前 `WindowFromPoint` 命中测试、移动后 `GetCursorPos` 回执、`SendInput` 返回 0 必须报错，绝不静默在错误位置点击。
- **虚拟光标是 Agent 自己的光标**（2026-10-31）：位置只由 `service.moveCursor()`（显示器内 DIP，60fps 插值）驱动，**不得轮询真实指针**——用户晃鼠标时光环停在原地；只在进入操作态时用真实指针播一次种子。**先移动再点击**：点击 / 滚轮先**只滑虚拟光标**（这段滑行里系统指针原地不动，别把用户的鼠标拽着走），到位停 60ms 后指针才瞬移到落点并立刻 `SendInput`（Windows 只能在指针处点击，这一下瞬移省不掉）；拖拽时虚拟光标跟到终点；涟漪按显示器内 DIP，不是图片像素。别改回「指针跟着一起滑」或「原地瞬移 + 30fps 跟随」。
- **Computer Use 受保护目标不可配置**（Aurora 自身 / 终端 / 任务管理器 / UAC / 锁屏）；`allowedApps` 为空 = 除保护目标与 deny 外允许，deny 优先；`launch` 只接受 `.exe` / `.com`。
- **Computer Use 浮层**：每显示器一扇透明窗（虚拟光标 + **顶部光谱流光带**，与「流光提醒」同款，v39.2 收到 48px）+ **顶部状态胶囊**（窗口 520×88、贴在显示器顶边 6px、卡片按内容自适应（宽 ≤520、高 36–54）），必须 `focusable:false`、鼠标穿透、`showInactive()`；**禁止 `setContentProtection`**（RustDesk / 远程桌面 / 屏幕共享会完全看不到）。进入操作模式后**持续在场、每个动作实时更新**，不要为截图隐藏（模型截图会带上浮层，这是「一直在场」的取舍；截图结果里已说明胶囊 / 光环是 Aurora 自己的浮层）。用户手动移动鼠标 / 键盘**不得**自动暂停或停止；停止入口 = 状态条 / 托盘 / 快捷键 / 配置变化 / 锁屏 / 退出 / Agent 调 `computer_stop`。胶囊只有两行：当前步骤（带步数、连续同动作 `×N`）+ 可选的「下一步」计划，**不列历史步骤**；**不显示运行时长 / 坐标 / 矩形 / 尺寸 / 输入文字**。每一步带语义图标（图标只在 `packages/shared/src/browser/icons.ts` 登记），状态条按 `lastActionKind` 显示图标。
- **Plan Mode（v45，06 §29）**：状态在会话 `meta.plan`（零迁移），**不是 `IMode`**、不进 `MODE_IDS` / `config.json`；
  请求级只读靠 `planModeRunProfile` 的 `allowedTools` 白名单（**不含 `task`**、`run_command`、写盘 / 设置 / Computer Use），
  未进入时只 `hiddenTools: ['submit_plan']`。`submit_plan` 必须**先写 `<userData>/plans/` 的 md + index、再写 meta**
  （文件写失败不更新 meta）；批准必须**先退出计划模式、再 `agent.send`**（否则执行轮自己也被只读限制），
  send 失败回滚为待批准；进入 / 退出 / 批准在会话运行中一律 `E_BUSY`。
  计划面板是**多计划 chips + 单阅读区**：一个计划时不渲染选择条，正文是唯一纵向滚动区；
  **不要恢复垂直列表 / 第二份预览头**（旧版在窄栏下会半行裁切并重复标题）。
- **`agent.browser` 整组在 `SETTINGS_READONLY_PREFIXES`**，AI 不得改；关闭能力（或切只读档）时必须结束全部 Agent 浏览器会话，别留下 Agent 徽章。
- **插件贡献必须写在 `manifest.json`**（工具 / Skill / 命令 / 自动化 / 面板 / 主题 / 配置），
  运行期不得动态注册；工具最终名必须 `plugin.<id>.<name>`（≤ 64），默认 `confirm`，
  只有用户「信任此插件」后清单里的 `safe` 才生效；只读档只注册 `readonly:true` 的插件工具。
- **插件新增宿主 API / 权限要同步整组接线**：`shared/src/plugin/permissions.ts` 与
  `protocol.ts`、`main/plugin-host.ts` + `main/plugins/manager.ts`、`plugin-dev-kit/tools/check-plugin.mjs`
  （它自带权限表、不依赖工作区）以及三份 `types/aurora-plugin.d.ts` 副本。
  `ctx.usage` 只回本机计数（Token / 缓存命中 / 生图 / 语音），不回溯历史、不落内容。
- **`plugins` 设置组 AI 只读**：留在 `SETTINGS_READONLY_PREFIXES`，**不要**加进
  `tools/settings-port.ts` 的 `TOP_LEVEL_GROUPS`；插件配置不支持密文字段。
- **插件页面只能走 `aurora-plugin://` + `src/preload/plugin-page.ts`**：协议处理器必须
  逐 session 注册（插件用独立非持久 partition `plugin-<id>`，默认 session 的 `protocol.handle`
  不覆盖它）；`will-attach-webview` 只拦截该协议并强制 sandbox / contextIsolation /
  `nodeIntegration:false`，拒绝调用方自带 preload / partition；页面不得暴露 `window.aurora`。
- **桌面小组件窗口只在 `main/plugins/widgets.ts` 创建**（唯一 import electron 的 widget 模块）：
  无边框 / 透明 / 不占任务栏，**默认置顶**；清单可声明 `windowLevel`（floating / normal / desktop）
  与兼容字段 `windowMaterial`（none / acrylic，宿主忽略；卡片统一不透明，不启用原生材质 / CSS 毛玻璃 / 玻璃令牌）；`desktop` 只是
  Win32 owner 亲和 + 最小化恢复守护（不是壁纸层嵌入，失败回落 normal）；位置、尺寸、显隐、可选
  `windowLevelOverride` 与固定状态 `locked` 写 `<userData>/plugin-widget-layout.json`，**不进 settings、不升
  `CONFIG_VERSION`**；桌面窗口总数上限 8（防失控常量）。
- **桌面小组件窗口必须 `focusable: false`**：点击 / 拖动不抢前台（当前应用焦点不变），
  代价是卡内文本输入拿不到键盘焦点——别为了输入能力把窗口改回可激活。
  标题栏「固定」= `setMovable(false)` + `setResizable(false)`（实测单靠 CSS 拖拽区挡不住系统移动），
  状态写布局 `locked`，**默认未固定**；改这里时同步 `smoke` 的 `focusable` / `resizable` 断言。
- **插件临时对话框只在 `main/plugins/dialogs.ts` 创建**：与小组件相反，必须 `focusable: true`
  （唯一目的就是让用户键入文字）；确定 / 取消 / × / Esc / 10 分钟超时 / 插件退出都**销毁**窗口，
  不写几何、不常驻；每插件同时 1 扇、全部插件 ≤ 4 扇；清单 `schema` 与 `entry` 二选一
  （声明式宿主画「取消 / 确定」，页面型走 `aurora-plugin://` 沙箱并由页面自己提交）。
  `ctx.ui.openDialog` 只在窗口结算后返回 `{ submitted, values, data? }`，别把它改成常驻窗或
  复用小组件的 `focusable:false`。
- **提示条小组件只接受声明式 schema**：`slot = "edge-bar"` 清单层就拒绝 `entry` / `defaultSize`
  与 `windowLevel` / `windowMaterial` 的非默认值；不要为了它改提示条窗口的 shape / 尺寸逻辑，也不要嵌 webview。
- **插件推送（`ui.panelEvent`）必须在主进程校验**：panelId / widgetId 二选一、目标在本插件清单、
  面板目标要 `ui.panels`、小组件目标要 `ui.widgets`、payload ≤ 64 KB、每插件每秒 ≤ 20 条（超出丢弃记 warn）；
  路由只投给发起插件自己的面板 / 小组件（桌面窗口走 `plugins:widgetEvent`，右栏面板走 `plugins:panelEvent`）。
- **插件侧栏面板上 Center 只认设备属主**（docs/12 §6.5）：`plugin.panelData` / `plugin.subscribe` /
  `plugin.event` 都要求 `ownerUserId === 会话用户`，**管理员不跨用户**（插件内容是个人数据）；
  **widgets（桌面 / 提示条）永不上 Center**，只镜像 `contributes.panels`。不新增清单字段 / 权限，
  不升 `CONFIG_VERSION`，总闸复用 `center.allowRemoteSession`。`plugin.panelData` 的客户端链路必须
  走 `main/plugins/panel-data.ts` 的 `readPluginPanelData()`（与桌面 `plugins:panelData` 同一条），
  别在 connector 里另写一套。
- **页面型插件的 `/p/` 路由必须排在 SPA 静态托管之前**：否则 index.html 吃掉资源；资源只能从
  **已发布到本 Center 的市场 zip** 读（`plugins.readAsset`，路径防穿越 + MIME 白名单、无 svg），
  HTML 必须注入 postMessage 桥并用**显式 Host** 的 CSP（sandbox iframe 是 opaque origin，
  `'self'` 不可靠）；iframe 固定 `sandbox="allow-scripts"`，不放 `allow-same-origin` / `allow-popups`。
  中继的调用 / 事件 / 订阅都有大小、速率、数量上限，日志只记 `pluginId / panelId / method`，不记 payload。
- **页面型小组件的 guest 归属带 `widgetId`**：`plugins:pageRpc` 必须同时校验 guest 登记的小组件 id，
  且目标确实是该插件的页面型 widget；不要只按 pluginId 放行。
- **插件事件自动化有防自激守卫**：同一 `(pluginId, event)` 在自动化执行期间的重入会被忽略；
  不要移除 `AutomationEngine.pluginEventsInFlight`（否则动作里再 emit 会无限递归）。
- **插件进程不是 OS 沙箱**：文档 / 安装弹窗必须如实写「安装即信任」；不要宣称隔离。
- **流光提醒是两扇内部窗口**（`banner-glow` 整屏穿透 + `banner-card` 可点）：都由
  `WindowManager.showBanner()` 建/显，不在 `WINDOW_NAMES`、不写几何持久化；**窗口矩形必须等于卡片 + 12px
  外边距**（透明 ≠ 穿透，多出来的区域就是死区）；三个来源（`notify_banner` / `ctx.banner` / `ask_user`）
  只能走 `BannerService.show()`，别在别处再写一套排队 / 去重；卡片类名与关键帧用 `banner-*`，
  不要复用 `awareness-glow` 的名字（截图探针按 `animationName` 断言，会互相误命中）。
  **两扇窗吃同一份载荷**：`kind: 'progress'` 时卡片层渲染进度条、光带层按进度点亮
  （`GlowBand` 的 `mode` / `progress` 由 `App.vue` 透传，裁切与前沿光斑共用同一个 CSS 变量）。
- **插件持续进度卡走既有 `notifications` 权限**：`ctx.progress.start/update/finish` 的 id 由宿主按
  插件命名空间校验，进度卡不参与普通提醒停留时长 / 分页；插件停用或进程退出必须自动收尾。
- **Center 文件传输账本只存元数据**：`<userData>/center-file-transfers.json` 落方向、通道、文件名、
  大小、完成时间、fileId 与本地路径，不保存正文、不进配置 Schema；页面打开动作只传记录 id，
  由主进程重新解析路径，别把任意路径打开能力暴露给渲染层。
- `agent-core` / `modes` 仍不得 import electron；插件相关的 Electron 代码只在
  `apps/desktop/src/main` 与 `main/plugins/`。

## 尚未生效 / 已知限制（别误当成 bug）

速查：

- `Alt+Space` 注册失败是**预期路径**（Windows 系统占用），`hotkey.ts` 会回传原因，**不要"修"成静默成功**。
- 提示条可穿透性（`setIgnoreMouseEvents`）未接入；`general.language` 是死字段（Schema 保留仅为兼容旧配置）。
- **service-dock（v4）/ mini-chat（v6）已移除**；「关闭」= 隐藏窗口（流式回复不中止），别按旧窗口心智模型理解。
- 未配置 STT provider 时麦克风按钮**根本不渲染**（不是 disabled）；TTS「朗读」同款口径。
- **门控口径两组相反**：扩展工具八件套（`web_fetch` / `notify_user` / `notify_banner` / `clipboard_*` / `generate_image` / `show_preview` / `show_image`）**不受** `agent.tools.enabled`；
  电脑操控工具（含 `edit_file` / Office / `grep` / `glob`）**受**总开关与子开关门控；`todo_*` / `task` 不受门控。
- **Agent 内置浏览器不接管 `target="_blank"` 弹窗**：页面自己开的窗口仍按普通用户标签打开，Agent 不操作它；需要继续就对该 URL 重新 `browser_open`。
- 办公文件（docx / xlsx / pptx）已有 `office_read/help/create/edit/render/pdf/raw_edit` 专用工具：
  走 utilityProcess 中固定版 OfficeCLI；普通编辑禁止 raw/COM，默认另存、显式覆盖才写回并先做二进制快照。
- Markdown 渲染 P3（目录 / 折叠 / 脚注 / 引用 chip）**未落地，且实施副本已删除**（2026-11-07 用户决定清掉
  原 `stash@{0}`、不并 main）：要做得从零重做，别再找 stash。
