# 阶段 6 · 收尾、文档定稿与发布准备

> 依赖：阶段 0–5 全部完成。
> 本阶段**不做新功能**：只做文档定稿、全量验收、以及（仅当用户决定发布时）发布准备。

## T6.1 文档定稿（docs-first 的收口）

**目标**：让 `docs/` 重新成为单一事实来源——本轮改掉的「已知限制 / 已知边界」必须从文档里消失，新增能力必须有归属章节。

**逐项清单**

| 文档 | 需要更新 |
| --- | --- |
| `docs/06-agent-core.md` | §4（上下文预算 / 轮内压缩 / 摘要落盘）、§5（循环：finishReason、溢出恢复、重试口径）、§5.4（工具面裁剪 + 跨来源总闸，改写「已知边界」）、§7（MCP：SDK 替换、协议能力、敏感度与并发）、§10（安全：工具结果结构隔离、默认档风险）、§16.2（用量口径）、§19（子代理上下文继承 / MCP 只读 / 结构化回传） |
| `docs/02-architecture.md` | 进程 / 模块边界（若做了 T5.4 拆分）、新增端口与注入点、IPC 契约变化 |
| `docs/08-settings-onboarding.md` | §1 Schema v52 字段与默认值、迁移说明、设置页文案（≤45 / ≤40 汉字口径） |
| `docs/07-ui-spec.md` | 仅当 UI 有变（上下文详解条、子代理页、工具面展示、设置页新字段） |
| `docs/11-privacy.md` | 安全默认值与 trace 落盘位置 / 脱敏口径 |
| `docs/12-aurora-center.md` | 仅当 Center 契约 / 回放形状有变 |
| `docs/04-roadmap.md` | 追加本轮变更记录；把已完成项从「待做」里划掉 |
| `docs/03-tech-stack.md` | 新增依赖 / 决策（ADR）：MCP SDK、tokenizer、ajv、promptfoo / OTel |

**关键口径**

- 删掉被修复的「已知限制」条目（例如 MCP 协议代差、无跨来源总闸、摘要不落盘），**不要**让文档继续描述旧行为。
- 文档里不写「本次改了 xxx」这类过程描述，只写现状与口径（SSOT 语义）。
- 界面文案口径：区组说明 ≤45 汉字、字段 hint ≤40 汉字，各一句；不写 `docs/xx §n` 引用；
  改文案后同步核对断言了原文串的探针场景（如 `chat-composer-slash`）。

**验收**：`pnpm format:check` 绿；抽查每处改动与代码一致（尤其默认值与迁移条数）；`pnpm verify` 绿。

## T6.2 全量验收（发布档）

**必跑（按 AGENTS.md「发布」档位）**

1. `pnpm build:packages` → `pnpm typecheck` → `pnpm test`（全量单测）→ `pnpm lint` → `pnpm format:check` → `pnpm build`
2. `pnpm verify`（配置层：版本与迁移条数）+ `pnpm verify:plugin <目录|zip>`（若动了插件契约）
3. **全量冒烟**：`$env:AURORA_SMOKE='1'; pnpm dev`，记 `SUMMARY n/n passed`
4. **全量截图**（三轮覆盖 143 checks，每轮独立目录）：
   - `AURORA_CAPTURE_WINDOWS='edge-bar,chat,settings,automation,widget,plugin-config,banner-card,banner-card-pages,banner-card-progress,banner-glow,banner-glow-progress,computer-use-overlay,computer-use-hud,dialog'`
   - `AURORA_CAPTURE_ONLY='onboarding'`
   - `AURORA_CAPTURE_WINDOWS='memory,awareness-glow'`
5. **Center Web**：`pnpm --filter @aurora/center build && pnpm --filter @aurora/center verify:web`（基线 114/114）
6. 真实模型评测回归（T4.2）与上一轮基线对比，记录差异与结论。

**判定口径**：失败 = `ok === false` **或**（`checked === true` 且 `result == null`）**或** `result.pass === false`；
恒红项 `chat-model-picker` 与已知轮换红项按「先问是不是筛选跑 / 环境抖动」处理，但**必须在 artifacts 里写明**。

**产出**：`artifacts/06-final-verification.md`（每条命令的退出码、条数、红项、与阶段 0 基线的对比）。

## T6.3 发布准备（仅当用户决定发布时）

**硬规则（AGENTS.md）**

1. 相对上一版本 tag 汇总**全部**更新点，写入 `docs/release-notes/vX.Y.Z.md`，并把它作为 **annotated tag 的完整 message**；
   禁止只写 `Aurora vX.Y.Z`（发布脚本会硬检查 `--notes-file` 与上一版本对比）。
2. **tag 只能从 `main` 打**（`scripts/release.mjs` 会拒绝非 `main`，含 detached HEAD）。
3. **发布双投**：GitHub Releases 与 Aurora Center 更新源同时上传，`installer` / `blockmap` / `latest.yml` 三者版本一致；
   只上传 GitHub 不算发布完成。
4. **Aurora Center 自身的更新不适用双投**：不上传 GitHub Releases、不创建 tag；只升 `packages/center/package.json`，
   按 `packages/center/deploy/README.md` §0 重新打包换装。
5. 动 `scripts/release*.mjs` / `electron-builder.yml` / `.github/workflows/**` / `docs/09` 属发布流程高风险类 → risk 分支 + 自审 PR。

**版本号口径**：桌面版本号看各 `package.json`（根 `README.md` 的版本与状态可能滞后）；Center 版本线独立，不必与客户端相同。

**验收**：发布脚本自检通过（notes 文件、上一 tag 对比、分支检查）；双投三件套版本一致；发布后 `latest.yml` 可被更新源读取。

## 阶段验收汇总

- 文档定稿 diff 完整、SSOT 一致
- 全量验收全绿（已知恒红 / 轮换红已记录）
- `artifacts/06-final-verification.md` + （若发布）`docs/release-notes/vX.Y.Z.md`
