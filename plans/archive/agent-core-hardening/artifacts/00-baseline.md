# 阶段 0 基线记录

> 实测日期：2026-12-23（本机时间，UTC+8）。本记录只冻结改造前现场，不修已知历史红项。

## 1. 工作树与运行环境

- 工作目录：`D:\AICOP\Projects\Aurora`
- 分支：`main`，相对 `origin/main` ahead 2
- HEAD：`d1fcfdb feat(center): 对话界面支持项目工作区、浏览客户端文件夹与新建项目（Center 0.9.8）`
- 近五条提交：
  - `d1fcfdb` feat(center): 对话界面支持项目工作区、浏览客户端文件夹与新建项目（Center 0.9.8）
  - `60a03a0` perf: 回收隐藏窗口、轻量游戏探针、缩减提示条首屏依赖并持久化会话摘要索引
  - `45e9737` feat(v0.9.8): 桌面小组件接入液态玻璃壁纸折射 (#33)
  - `7ee6576` feat(v0.9.7): 增强液态玻璃折射与交互高光并默认关闭 (#32)
  - `75f202c` fix(center): 限制发布内存占用并统一流式上传流程（Center 0.9.7） (#31)
- 开工前已有改动：`AGENTS.md` 被修改；`plans/00-baseline-and-git.md` 至
  `plans/05-optimization.md`、`plans/README.md` 被删除；`plans/archive/agent-core-hardening/` 未跟踪。
  本轮未暂存、恢复、覆盖或清理这些改动。
- 运行时：Windows / PowerShell，Node `v24.15.0`，pnpm `11.15.1`。

## 2. 依赖与构建

| 命令 | 退出码 | 耗时 | 结果 |
| --- | ---: | ---: | --- |
| `pnpm build:packages`（首次） | 1 | 1.2s | 未进入构建：pnpm 依赖校验发现 `node_modules` 与安装状态不一致，无 TTY 时拒绝自动重整 |
| `pnpm install --frozen-lockfile` | 0 | 1.1s | lockfile 未变，输出 `Already up to date` |
| `pnpm build:packages`（重跑） | 0 | 28.9s | shared / modes / agent-core / center 全部构建成功 |
| `pnpm typecheck` | 0 | 13.2s | 5 个 workspace 工程全部通过 |
| `pnpm test`（首次） | 1 | 35.2s | 262/263 文件通过；1 个 tinypool worker 意外退出，属运行器级错误，已执行的 3691 条断言全过 |
| `pnpm test`（重跑） | 0 | 32.2s | 263/263 文件、3694/3694 用例通过 |
| `pnpm build` | 0 | 59.3s | packages、center Web、desktop main/preload/renderer 全部成功 |

说明：首次单测的 worker 退出未复现，第二次同命令全绿；后续若再次出现，应把该错误当成
运行器稳定性问题继续定位，不能仅凭断言行全绿忽略退出码。

## 3. Electron 全量冒烟

命令：

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$env:AURORA_SMOKE = '1'
pnpm dev
```

- 退出码：0
- 耗时：46.7s
- 结果：`AURORA_SMOKE_RESULT: SUMMARY 317/317 passed`
- 与历史文档差异：AGENTS.md 记录的历史实测为 312 / 313 条；本工作树当前为 317 条，
  以当轮 `SUMMARY` 为准。

## 4. 窗口截图三轮

三轮均清除 `ELECTRON_RUN_AS_NODE`，分别写入独立目录。失败按以下并集判定：
`ok === false`、`checked === true && result == null`、`result.pass === false`。

| 轮次 | 筛选 | 退出码 | checks | 失败 | 耗时 |
| --- | --- | ---: | ---: | ---: | ---: |
| 主轮 | 任务书列出的 14 类窗口 | 0 | 144 | 0 | 233.6s |
| onboarding | `onboarding` | 0 | 6 | 0 | 10.6s |
| memory / awareness | `memory,awareness-glow` | 0 | 3 | 0 | 12.9s |
| 合计 | 三轮独立目录 | 0 | **153** | **0** | — |

与历史文档差异：旧文档记录的全量口径为 143 条；当前工作树三轮实测共 153 条。已知恒红的
`chat-model-picker` 在本轮主轮也未出现为红项，不据此修改探针。

## 5. Center Web

命令：

```powershell
pnpm --filter @aurora/center verify:web
```

- 退出码：0
- 耗时：58.0s
- 结果：116 个场景、0 失败
- 与历史文档差异：旧文档记录 114/114；当前为 116 个场景全部通过。

## 6. 冻结口径

后续阶段至少与以下基线对照：

- 全仓单测：263 文件 / 3694 用例。
- 全量冒烟：317/317。
- 窗口截图：三轮 153 checks、0 红项。
- Center Web：116 场景、0 失败。

失败复现时的处理顺序：先确认是否为筛选跑、环境抖动或基线问题；若是本轮引入，修复后再进入下一阶段。
