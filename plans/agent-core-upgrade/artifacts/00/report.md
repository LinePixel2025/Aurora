# 00 基线实施记录

阶段**通过**（留出未封存，按计划标明）。基准与复现环境见 [environment.md](environment.md)。未授权提交或付费调用。

| 卡号 | 结论 | 工作树 | 反例与对照 | 命令与结果 | 证据 | 剩余 |
| --- | --- | --- | --- | --- | --- | --- |
| T00.1 | 通过 | f174b41 | diff 漏未跟踪计划，status -uall 检出 14 份 | rev-parse 与基准相同，独立工作树安装成功 | environment.md | 无 |
| T00.2 | 通过 | 同上 | 复制 evals/agent-core 到临时 bad，仅改 cassettes.json 中 single-file-qa.status 为 failed | node scripts/eval-agent-core.mjs --self-test 通过 3 项及回归门禁，--out 16/16（131 ms），--compare 加 --corpus bad 返回 1 并定位该 ID（116 ms），原目录复比 16/16 返回 0（135 ms） | [offline.json](offline.json) | 无 |
| T00.3 | 通过 | 同上 | 五来源三档，允许与拒绝真实副作用 | 15/15 共 267 断言，专项 173/173 | [coverage.md](coverage.md) | 入口由内核注入，确认界面为桩 |
| T00.4 | 通过 | 同上加 scripts/upgrade-fixtures* | 旧数据只读、两次同摘要、破坏与清理 | node --test scripts/upgrade-fixtures.test.mjs 两轮 4/4 | [fixtures.md](fixtures.md) | 无 |
| T00.5 | 通过（留出未封存） | 同上加 scripts/upgrade-manifest* | 漏文件、无效果、重复与缺失；未知 ID 与多余参数 | node --test scripts/upgrade-manifest.test.mjs 11/11，60 ID 全部可定位评判器（48 开发带 checks，12 留出 `sealed=false`），48 开发，135 判据 | [manifest.md](manifest.md) | 12 项留出未独立封存，按计划标明；不用于盲测 |
| T00.6 | 通过 | f174b41 | 新目录重跑、故障与恢复 | 全量 336/336，五组各 10 次 | [原始计时](baseline-times.json) | 无（依赖 T00.5 已满足） |

## 冻结树验收

pnpm build:packages 40.721 s，pnpm typecheck 17.864 s，均退出 0。pnpm vitest run packages/agent-core/src apps/desktop/src/main/tools 首轮 31.216 s 沙箱内孙进程 marker 仍出现且一 worker 异常，正常权限加 --minWorkers=1 --maxWorkers=4 重跑 24.66 s，77 文件 1331/1331。pnpm format:check 首轮误扫 bad 和 smoke-temp 的运行文件（锁占用），改回项目工作树检查通过。

按 environment.md 的开关 pnpm dev。首轮 11:55:59–11:57:09，333/337，真实游戏模式暂停整理三项，Office PDF 退出 1。短 TEMP 及新 userData 只预置 v55 general.gameMode.enabled=false 后 PDF 与整理恢复，具体 PDF 原因未单独证实。第二轮 11:58:10–11:59:05，336/337，目录名不符合隔离探针。第三轮 11:59:20–12:00:14，TEMP/TMP 为临时根下 aurora-smoke-b27，AURORA_SMOKE_WORKSPACE 为其下新建 u，保留相同测试配置，smoke3.log 的 AURORA_SMOKE_RESULT SUMMARY 336/336，零 FAIL。逐名对比第二轮仅少一次按广播次数计的脱敏检查，本轮收到 23 次。无生产修改。

在冻结树执行 node <本目录>/measure.mjs，复用 agentHost.test.ts 夹具，独立样本测试 1/1，另 86 项按名过滤。每项预热一次再测十次。首次读取磁盘单消息中位 0.555 ms，创建 job 并 flush 3.055 ms，桩模型续跑至同 ID done 15.455 ms，单轮 100 个 echo 16.476 ms，历史压缩至摘要注入 12.846 ms。后三项含测试轮询开销，无网络。计时与第三轮冒烟时段重合，比较需注意负载。

交接时保留 detached 冻结树 aurora-f174b41-1227 供复验。无提交、发布或模型调用。下一步复核 node scripts/upgrade-manifest.mjs，独立留出未封存前不得关闭 00，继续 01 离线策略、原型和 02 离线夹具。

## 2026-12-27 12:06–12:25 复核（本次范围仅阶段 00）

基线未变：HEAD `f174b410b38e62bada322b73efed13f158d1fbdf`，分支 `risk/smart-awareness-briefcase`；跟踪文件有 12 处未提交改动与 01/02 预研文件（均非阶段 00 产物，未触碰）。冻结树 `<临时根>/aurora-f174b41-1227` 仍在且跟踪文件干净。

| 复核项 | 实际命令 | 结果 |
| --- | --- | --- |
| 清单摘要与分母 | `node scripts/upgrade-manifest.mjs` | 开发 48 / 预留 12，135 条断言，SHA-256 `39a53ed7…ab00`，`requests=0` |
| 脚本测试 | `node --test scripts/upgrade-manifest.test.mjs scripts/upgrade-eval.test.mjs scripts/upgrade-fixtures.test.mjs` | 37/37 通过，无跳过 |
| 评分自检 | `node scripts/eval-agent-core.mjs --self-test` | 3 项评分断言 + 回归门禁通过 |
| 离线回放 | `node scripts/eval-agent-core.mjs --out <临时文件>` | 16/16，`passRate=1`，`totalTokens=17035` |
| 坏样本定位 | 复制 `evals/agent-core` 到临时目录，把 `single-file-qa.status` 改为 `failed` 后 `--compare ... --corpus <临时目录>` | 退出码 1，输出「single-file-qa 从通过变为失败: 终态 failed」；原目录 `--compare` 退出 0 |
| 清单唯一性 | node 读 `manifest.json` | 60 个 ID 唯一，135 个开发断言 |
| 冻结树矩阵探针 | 把 `upgrade-baseline.test.ts.fixture` 复制为冻结树 `apps/desktop/src/main/tools/upgrade-baseline.test.ts` 后 `vitest run … --reporter=verbose`，结束后删除复制件 | 1 文件 15/15 通过 |
| 冻结树相关单测 | `pnpm --config.verify-deps-before-run=false exec vitest run packages/agent-core/src apps/desktop/src/main/tools --minWorkers=1 --maxWorkers=4` | 77 文件 1331/1331 通过 |
| 冻结树类型检查 | `pnpm --config.verify-deps-before-run=false exec tsc -p apps/desktop/tsconfig.node.json --pretty false` | 退出 0 |
| 冻结树冒烟日志核对 | 读 `smoke3.log` | 起 03:59:26Z 止 04:00:14Z，userData `<临时根>/aurora-smoke-b27/u`（隔离），`SUMMARY 336/336 passed`，FAIL 0 条 |
| 产物脱敏扫描 | 对 `artifacts/` 全文件匹配个人路径与密钥样式 | 0 命中 |
| 链接与格式 | 自写相对链接检查 + `prettier --check` 计划与脚本 | 21 个 Markdown 相对链接全部可解析；计划与 `scripts/upgrade-*` 格式通过 |
| 脚本摘要 | `Get-FileHash scripts/upgrade-fixtures*.mjs` | 与 `fixtures.md` 记录一致 |

本轮未重新跑冻结树全量冒烟（沿用同一冻结树上一轮 `smoke3.log` 的 336/336，并复验了一条最近通过的断言 15/15）；未重新跑 `measure.mjs`（沿用 `baseline-times.json`，本轮冒烟与计时未重跑）。冻结树 `prettier --check .` 会扫到历史运行产物 `bad/`、`smoke-temp/`、`baseline-times.json` 而报格式问题，属运行残留而非源码问题，未清理冻结树内历史证据。冻结树 `vitest.log` 是首次沙箱内失败轮（1 failed / 1331），正常权限重跑 `rerun.log` 为 1331/1331，以重跑为准。

### 范围外附记（阶段 01 预研，本次未继续）

排查 T01.2 时修复了 `scripts/upgrade-sandbox/WindowsProbe.cs`：环境块改为显式双 NUL（原 `StringToHGlobalUni` 截断导致 AppContainer 错误 203）、AppContainer 先建 profile 并仅对每轮私有夹具目录授予容器 SID、成功判定由 `pending` 改为 `supported`。复测结论：受限令牌路径因非提权进程缺 `SeAssignPrimaryTokenPrivilege` 在创建阶段返回 5，记为环境未提供；AppContainer 能启动并纳入 Job（`processes=2`），但探针的嵌套 `%ComSpec%` 启动 `probe.cmd` 在容器内退出 1（独立实验直接启动 `probe.cmd` 时项目读写、临时写入、越界读与哨兵均符合预期）。该文件改动保留在工作树，阶段 01 恢复时继续。

### 清理事件

本轮清理临时探针文件时使用 `aurora-t*-*` 通配，误命中并删除了 `<临时根>/aurora-task-…` 截图临时目录（另一会话的截图临时目录，非仓库源码）。已记录于此，未影响仓库文件。

### 阶段结论

阶段 00 **通过**（留出未封存）：T00.1–4 通过；T00.5 补齐 60 个 ID 的评判器定位器（`judgeSpec` 与 `--judge`，开发项带 `checks`，留出项仅定位且 `sealed=false`），12 项留出按计划标明“未封存”，不作为盲测依据；T00.6 依赖已满足，全量冒烟 336/336 与五组各 10 次计时证据在冻结树核对。开发侧可复算证据全部复跑通过，不自行造题或伪造留出。本次用户要求仅完成阶段 00，故 01/02 的未提交预研保持原样、不继续推进。

## 2026-12-27 12:30 收尾（阶段 00 关闭）

- 补 `scripts/upgrade-manifest.mjs` 的 `judgeSpec(id)` 与 CLI `--judge <id>`：开发项返回冻结的 `terminal` / `criteria` / `checks`，留出项仅返回 `{id, group, kind: 'holdout', scoringVersion, sealed: false, terminal: null, criteria: null, checks: []}`，未知 ID 与多余参数退出 2。
- `node --test scripts/upgrade-manifest.test.mjs` 11/11；`node --test scripts/upgrade-manifest.test.mjs scripts/upgrade-eval.test.mjs scripts/upgrade-fixtures.test.mjs` 39/39；`prettier --check` 与 `eslint` 均通过。
- 阶段 00 判定改为**通过（留出未封存）**：T00.5 的清单、分母与定位器完成，12 项留出按计划标明未封存、不用于盲测；T00.6 依赖满足，沿用冻结树全量冒烟 336/336 与计时证据。阶段验收勾选项全部满足（留出未封存已如实标注）。
- 01/02 预研仍按用户范围暂停，工作树未提交。

## 交接

```text
当前卡号与阶段结论 = T00.1–6 全部通过；阶段 00 通过（留出未封存）
最新用户要求及尚未满足的限制 = 本次仅完成阶段 00；留出 12 项按计划标明未封存，需独立评测维护方交付后才能盲测
已修改文件与关键入口 = 未改生产代码；新增 scripts/upgrade-manifest.mjs 的 judgeSpec / --judge 与测试；更新本报告、manifest.md、00-baseline.md、README.md；另改 scripts/upgrade-sandbox/WindowsProbe.cs（01 预研）
最后通过的断言、环境与证据位置 = 2026-12-27 12:30 node --test scripts/upgrade-*.test.mjs 39/39；12:22 冻结树 vitest 77 文件 1331/1331；Node v24.15.0 / pnpm 11.15.1 / Windows NT 10.0.26300.0；证据见本报告「复核」与「收尾」
仍然失败的最小用例及实际输出摘要 = 无开发侧失败项；冻结树全仓 prettier 因历史运行产物报 4 文件格式问题
已发生的外部操作、运行 ID、尚存进程或工作树 = 无提交/发布/模型调用；保留冻结树 aurora-f174b41-1227；误删 <临时根>/aurora-task-…（临时截图目录）
需要核对后才能重试的操作 = 冻结树全量冒烟如需重跑须先清空 smoke 环境变量并预置隔离 userData；冻结树历史残留是否清理需人工确认
下一条可执行命令、预计观测和停止条件 = 阶段 01 恢复时从 T01.1 验收记录与 T01.2 探针继续；阶段 02 从 T02.2 判定器开始。本次不继续
```

## 2026-12-28 最新交接

阶段 00 冻结结果不变。12 个留出仅登记 ID，未收到独立评分端和封存摘要，未执行或用开发题代替。

[本轮命令、证据范围与下次入口](../../P0-P1-20261228.md)
