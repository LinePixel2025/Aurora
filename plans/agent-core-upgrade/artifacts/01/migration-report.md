# T01.5 迁移与只读验证

工作树 `risk/smart-awareness-briefcase`，2026-12-27。本轮**未新增配置字段、未推进 `CONFIG_VERSION`**（仍为 55），未修改默认 `agent.permissionMode: 'auto'` 与 `advanced.confirmSensitiveTools: false`。

## 迁移链核对

- 现有 `v12 → v13` 对已存在的 `agent` 补 `permissionMode: 'confirm'`，不覆盖显式值；`v1 → v2` 对已有 `advanced` 补 `confirmSensitiveTools: true`（与 `confirm` 档镜像）。
- 新装默认（`createDefaultSettings`）仍为 `auto` + `confirmSensitiveTools: false`；旧配置缺字段走迁移安全默认 `confirm` + `true`。
- 用户显式三档（`readonly` / `confirm` / `auto`）原样保留，二次加载稳定；非法值被 Schema / 字段级回退拦截。

## 实测

命令：`pnpm vitest run packages/shared/src/config/migrations.test.ts apps/desktop/src/main/tools/settings-port.test.ts`

结果：**147 + 16 = 163 项通过**，0 跳过。

覆盖：

- v0 空配置走完 55 条迁移，缺 `permissionMode` 补 `confirm`、缺 `confirmSensitiveTools` 补 `true`，重复迁移幂等；
- v54 当前旧版显式三档保留，不被默认值覆盖；
- 缺 `permissionMode` 字段按默认值补齐；显式非法值被 Schema 拒绝；
- 二次加载同一迁移结果稳定；
- `set_setting` 对 `agent.permissionMode`、`agent.tools.terminal.allowPatterns`、`advanced.confirmSensitiveTools` 全部只读，无法放宽；
- `pnpm verify` 实测 **26/26 通过**，`config.version = 55`，`v0 → 当前版本` 迁移条数 55/55，导出脱敏通过。

## 限制

- 未改默认值，因此没有“新默认差异首次显示”的迁移条目；若后续把默认改为 `confirm`，需新增 `v55 → v56` 迁移并单独评审。
- 设置页只补充了安全区说明文案，未新增配置项。
