# 阶段 5 · 安全与存储实施记录

> 状态：已完成。先落设计，再按 T5.1 → T5.3 → T5.2 → T5.4 推进；每一项在验收通过后提交。

## 0. 开工检查

- 基线提交：`132f17d`（阶段 4 记录）。
- 保留用户现有未提交内容：`AGENTS.md` 修改与 `plans/` 旧计划删除，不暂存、不还原。
- JSONL 设计已先定稿：`05-jsonl-design.md`。
- 默认权限档维持 `auto`；本阶段只做文档、界面风险说明和数据边界加固。

## 1. T5.1 安全边界加固

- 提交：`563704d feat(agent-core): 隔离工具结果并登记完全权限风险`。
- 默认档保持 `auto`，不改配置 / 迁移；`docs/06 §11.2` 与 `docs/11 §6` 登记
  「完全权限 + 无 OS 沙箱 + 数据边界不是提示注入免疫」。
- 设置页系统区文案改为「只读禁用写入；确认档按项目边界询问；完全权限不弹卡，也不是沙箱。」；
  hint 明确完全权限可直接操作本机。定向实拍见 5.B。
- 模型侧工具结果统一经 `wrapToolResult()` 包装为
  `<aurora_tool_result name="…" trust="untrusted">`；正文做 XML 实体转义，工具输出不能伪造结束标签。
  持久化和界面仍保留原文。
- T2.5 截断先在原文上执行再包装；T1.2 旧轮裁剪只替换标签内数据并重新闭合；
  新轮消息直接带完整包裹，历史重放不会重复包装。
- 测试：`toolResultIsolation.test.ts` 2 条 + `contextBudget.test.ts` 5 条 +
  `agentLoop.test.ts` 76 条通过。

## 2. T5.3 图片缓存 LRU

- 提交：`ce6d20d fix(agent-core): 为图片缓存增加双上限 LRU`。
- `ImageLruCache` 双上限：64 条 / 32 MiB；命中移尾，写入按最旧优先淘汰。
- `primeImageCache()` 给当前请求单独保留一份已解析内容，所以缓存淘汰不会让本轮缺图；
  单图超过总上限时不入 LRU，但本轮仍可使用。
- `resolveImages` 仍未命中时返回缺省、不发送图片并 warn；`visionEnabled === false`
  在查缓存之前直接返回空，关闭视觉不会因命中缓存绕过护栏。
- 测试：`imageCache.test.ts` 3 条、`agentHost.test.ts` 86 条通过。

## 3. T5.2 完整 JSONL

- 提交：风险分支 `risk/session-jsonl` 上 `57c8b27`，squash 到 `main` 为
  `7b98b2e feat(agent-core): 会话存储改为追加式 JSONL`；自审后已删除短命分支与工作树。
- `SESSION_FILE_VERSION` 7 → 8。每会话 `<id>.jsonl`：唯一 `header`、逐条 `message`、
  最新 `meta/asks/toolUpdates` 快照、审计 `compact`。工具卡原地更新写覆盖表，下一次 compaction
  合并回消息；外部 `StoredMessage[]`、`rendererHistory`、Center 回放协议不变。
- `append()` 在入口按会话排队并只追加日志；写前存在性检查完成后才拍同步快照，避免检查期间
  到达的 append / meta 被旧快照覆盖。写失败恢复待写消息、meta 或 compact 标记；`flush()` 重试。
- 读取去掉末尾半行 / 非法行并 warn，同 id 重试行取最后一份；头缺失或版本不符才备份重建。
- 首次访问 v7 旧文件：生成 v8 → 回读比较 messages / meta / asks → 旧 `.json` **原位保留**；
  回退 v7 可直接读取旧文件。迁移失败不删任一侧，下次访问重试。
- 8 MiB 或 `max(4000, maxMessages × 2)` 行触发原子 compaction；`clear` 与触顶截断立即紧凑写。
- `maxMessages` 仍默认 2000；触顶写 `meta.historyLimit`（上限、累计移出数、首末时间）、记 warn，
  桌面会话行显示「仅近期」并带具体数量说明；Center 保持原协议。
- 新增测试：单行追加不整文件写、工具覆盖表往返、半行容忍、原子 compaction、v7 迁移与原文件保留、
  环形上限告知、并发 append 顺序与 meta 即时可读。`store.test.ts` 87 条全绿。
- 相关内核聚合：34 个测试文件、715/715 条通过（session / host / tools / loop）。

## 4. T5.4 内核拆分

四步均为行为不变的搬迁，逐提交编译并跑相关测试：

| 提交 | 搬迁内容 | 模块边界 |
| --- | --- | --- |
| `1629259` | 图片路径收集、加载与本轮快照准备 | `host/imageInputs.ts`，宿主只保留编排 |
| `3dc50d4` | 工具并发资格、批次规划、下一步提示 | `loop/toolBatchPlan.ts`，原导出由 `agentLoop` 转出 |
| `44c4087` | JSONL 编解码、半行容忍、工具覆盖表归化 | `session/jsonl.ts`，`SessionStore` 保留缓存 / 队列 / 索引 |
| `77200fa` | 子代理证据、步骤维护、限长报告、对话投影 | `tools/taskEvidence.ts`，原常量由 `task` 转出 |

`packages/agent-core/src/index.ts` 未改；`buildNextHints` / `planParallelGroups` /
`MAX_TRANSCRIPT_MESSAGES` 仍在原入口导出。最后一步的产物在 `task.ts` 中只核对了旧导出，
未改运行语义。

## 5. 阶段验收

### A. 自动检查

- `pnpm vitest run packages/agent-core/src/session packages/agent-core/src/host packages/agent-core/src/tools packages/agent-core/src/loop`
  → **34 文件 / 715 条通过**。
- `pnpm build:packages` → shared / agent-core / modes / center 全部成功。
- `pnpm typecheck` → 5 个工作区全绿。
- 全量真实 Electron 冒烟（含 JSONL 写入 / 重启、子代理、权限、图片开 / 关、工具面）→
  **SUMMARY 317/317 passed**；T5.4 最后一块完成后复跑仍 317/317。
- `pnpm --filter @aurora/center verify:web` → **116 个场景，失败 0**（当前基线条目已是 116）。

### B. 定向截图

实拍输出 `D:\Temp\aurora-capture-stage5-1798043596128\`：

- `settings-advanced.png`：系统页安全区文案完整，权限仍为默认「完全权限」，区组说明未溢出。
- `settings-sessions-list.png`：会话管理水合正常，定向探针 pass。
- `chat-session-groups.png`：三区列表、历史、工具卡与上下文正常显示。
- `report.json` 中 `settings-sessions-list` pass；筛选运行只剩该单场景时，`chat-session-groups`
  的工厂计数探针按计划已知会报 `pass:false`（截图已经写出且人工核对正常），不是页面回归。

### C. JSONL 改造前后性能

环境：Windows，Node v24.15.0，同一机器，预构建的 `agent-core/dist/session/store.js`；
各跑 3 轮取中位数。大会话为 301 条消息（每条正文 2048 字节），每追加一条执行一次
`flush()`，统计到调用方持久化返回；写放大包含摘要索引文件。

| 指标 | v7 整份 JSON | v8 JSONL | 变化 |
| --- | ---: | ---: | ---: |
| 300 次后续 append + flush 中位数 | 1413.00 ms | 841.47 ms | **-40.5%** |
| 同一段写入总字节中位数 | 101,096,202 B | 718,065 B | **-99.29%** |
| 最终会话文件 | 660,125 B | 656,323 B | -0.58% |
| 1000 会话列表（命中磁盘索引） | 64.12 ms | 70.00 ms | +9.2%，毫秒级波动 |
| 1000 会话列表（删索引后全量重建） | 425.99 ms | 439.36 ms | +3.1%，无实质回退 |

结论：主要收益在增量写入——不必在每次持久化时重序列化和重写整份历史，写放大从约 96.4 MiB
降到 0.68 MiB；最终文件体积基本持平，1000 会话的索引列表与冷重建处于同一量级。

## 6. 提交顺序与工作树

实现提交（均在 `main`）：

`563704d` → `ce6d20d` → `7b98b2e` → `1629259` → `3dc50d4` → `44c4087` → `77200fa`

用户原有 `AGENTS.md` 修改与旧 `plans/*.md` 删除始终未暂存、未还原。阶段记录位于本计划目录，
未混入实现提交。下一阶段是收尾与发布准备（T6），本阶段不开始。
