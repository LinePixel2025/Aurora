# Third-Party Notices

> 本文件记录 Aurora 采用或明确计划采用并可能随产品分发的第三方组件。
> 仅作设计参考、不会随产品分发的项目由 `plans/archive/agent-core-hardening/artifacts/licenses.md` 审计。
> 阶段 2 已安装下表三个直接依赖；版本与传递树由 `pnpm-lock.yaml` 锁定。

| 组件 | 锁定版本 | 许可证 | 用途 | 是否进入运行时 / 分发形态 | 状态 |
| --- | --- | --- | --- | --- | --- |
| `@modelcontextprotocol/sdk` | 1.32.3 | MIT；`Copyright (c) 2024 Anthropic, PBC` | MCP 协议客户端适配 | 主进程 external，不进 workspace 内核 bundle | 已接入（T2.1） |
| `js-tiktoken` | 1.0.21 | MIT；`Copyright (c) 2022 OpenAI, Shantanu Jain`（上游 LICENSE；npm 包未附文件） | 本地 token 预算计量端口 | 主进程侧，不进 `agent-core` bundle | 已接入（T2.3） |
| `ajv` | 8.20.0 | MIT；`Copyright (c) 2015-2021 Evgeny Poberezkin` | 工具入参 JSON Schema 校验端口 | 主进程侧，不进 `agent-core` bundle | 已接入（T2.4） |
| `typescript` | 5.9.3 | Apache-2.0，随 npm 包分发 `LICENSE.txt` 与 `ThirdPartyNoticeText.txt` | 项目地图语法树和隔离类型检查 | 独立工作进程和私有工具链 | 已接入（阶段 07） |
| `@vue/compiler-sfc` | 3.5.45 | MIT，随 npm 包分发 `LICENSE` | Vue 单文件组件脚本定位 | 独立工作进程，不进 `agent-core` bundle | 已接入（阶段 07） |
| `ignore` | 7.0.14 | MIT，随 npm 包分发 `LICENSE-MIT` | 项目忽略规则判定 | 独立工作进程，不进 `agent-core` bundle | 已接入（阶段 07） |

## 阶段 2 新增依赖的传递树（按 lockfile）

以下名称与版本由 `pnpm list --prod --depth Infinity` / `pnpm licenses list` 实测；
许可证原文随各自 npm 包分发，MIT / ISC / BSD-2-Clause / BSD-3-Clause 均与本项目 MIT 兼容：

- **MIT**：`@modelcontextprotocol/sdk@1.32.3`、`js-tiktoken@1.0.21`、`ajv@8.20.0`、
  `ajv-formats@3.0.1`、`base64-js@1.5.1`、`content-type@1.0.5`、`cors@2.8.6`、
  `cross-spawn@7.0.6`、`debug@4.4.3`、`eventsource@3.0.7`、`eventsource-parser@3.1.1`、
  `express@5.3.0`、`express-rate-limit@8.7.6`、`fast-deep-equal@3.1.3`、`hono@4.13.28`、
  `@hono/node-server@2.1.13`、`ip-address@10.7.3`、`jose@6.3.1`、`json-schema-traverse@1.0.0`、
  `object-assign@4.1.1`、`path-key@3.1.1`、`pkce-challenge@5.0.2`、`raw-body@3.0.2`、
  `require-from-string@2.0.2`、`shebang-command@2.0.0`、`shebang-regex@3.0.0`、`vary@1.1.2`、
  `which@2.0.2`、`zod@3.25.76`。
- **ISC**：`zod-to-json-schema@3.25.2`、`isexe@2.0.0`。
- **BSD-2-Clause**：`json-schema-typed@8.0.2`。
- **BSD-3-Clause**：`fast-uri@3.1.8`。

SDK 的 express / hono 等依赖还带有其自身的深层传递依赖，完整清单以 `pnpm-lock.yaml`
对应 importer 子树为准；发布打包前继续按锁文件复核，不把仅设计参考项目列入运行时清单。

## 使用约束

- 每个随产品分发的 MIT 组件保留版权与许可声明；Apache-2.0 组件同时保留许可证并传递 `NOTICE`（若有）。
- `promptfoo`、`@opentelemetry/api` 与只借设计的上游项目当前不随 Aurora 分发，不列入运行时清单。
