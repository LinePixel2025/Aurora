# Third-Party Notices

> 本文件记录 Aurora 采用或明确计划采用并可能随产品分发的第三方组件。
> 仅作设计参考、不会随产品分发的项目由 `plans/agent-core-hardening/artifacts/licenses.md` 审计。
> 当前没有因为本计划新增依赖；下表是准入登记骨架。

| 组件 | 锁定版本 | 许可证 | 用途 | 是否进入运行时 / 分发形态 | 状态 |
| --- | --- | --- | --- | --- | --- |
| `@modelcontextprotocol/sdk` | 待 T2.1 锁定 | MIT（发布包 1.32.3 已复核；上游正在迁移许可证） | MCP 协议客户端适配 | 预计主进程 external，不进 workspace 内核 bundle | 已准入，待引入时补传递依赖与许可证原文 |
| `js-tiktoken` | 待 T2.3 锁定 | MIT（上游仓库；npm 1.0.21 漏带 LICENSE 文件） | 本地 token 估算端口 | 预计主进程侧，按需加载，不进 `agent-core` bundle | 已准入，待引入时附 MIT 原文 |
| `ajv` | 待 T2.4 锁定 | MIT | 工具入参 JSON Schema 校验端口 | 预计主进程侧，不进 `agent-core` bundle | 已准入，待引入时补登记 |

## 使用约束

- 上表版本在当前阶段尚未写入 lockfile；真正引入时必须替换为精确版本，并按完整依赖树复核。
- 每个随产品分发的 MIT 组件保留版权与许可声明；Apache-2.0 组件同时保留许可证并传递 `NOTICE`（若有）。
- `promptfoo`、`@opentelemetry/api` 与只借设计的上游项目当前不随 Aurora 分发，不列入运行时清单。
