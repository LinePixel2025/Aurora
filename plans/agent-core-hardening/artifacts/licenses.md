# 开源依赖与许可证复核

> 复核日期：2026-12-23。npm 候选以当次 registry 的发布包为准：解包核对 `package.json`、许可证
> 原文、原生文件与静态动态 `require`；设计参考以各上游仓库当前默认分支的 `LICENSE` 为准。
> 结论用于准入判断，不表示本轮已安装依赖。

## 1. 直接依赖候选

| 候选 | 实测版本 | 许可证证据 | 包体与形态 | 结论 |
| --- | --- | --- | --- | --- |
| `@modelcontextprotocol/sdk` | `1.32.3` | 发布包 `package.json` 为 MIT；包内 `LICENSE`：`MIT License / Copyright (c) 2024 Anthropic, PBC` | 709 文件，解包约 4.51 MB；无 `.node/.dll/.so/.dylib/.wasm`，静态扫描无动态 `require`；声明 17 个直接依赖 | **接（主进程适配层，端口注入）**。发布包是 MIT；上游默认分支的 `LICENSE` 已声明由 MIT 向 Apache-2.0 过渡，升级前必须按新锁定版本重审，不能只沿用本条结论。 |
| `js-tiktoken` | `1.0.21` | npm 包 `package.json` 为 MIT；**发布包漏带 LICENSE 文件**；上游 `dqbd/tiktoken` 的 `LICENSE` 为 MIT（`Copyright (c) 2022 OpenAI, Shantanu Jain`） | 32 文件，解包约 22.43 MB（内嵌词表）；无原生文件，无动态 `require`；仅依赖 `base64-js` | **接（主进程端口注入）**。采用时在 NOTICE 中附上游 MIT 原文；不进 `agent-core` 运行时，避免词表体积进入内核 bundle。 |
| `ajv` | `8.20.0` | 发布包 `package.json` 为 MIT；`LICENSE`：`The MIT License (MIT) / Copyright (c) 2015-2021 Evgeny Poberezkin` | 466 文件，解包约 1.03 MB；无原生文件，无动态 `require` | **接（主进程适配层，端口注入）**，供工具入参校验；不把编译缓存或依赖放进 `agent-core`。 |
| `promptfoo` | `0.128.0` | 发布包 `package.json` 为 MIT；`LICENSE` 首行 `Copyright (c) Promptfoo 2025`；上游仓库许可证识别为 MIT | 811 文件，解包约 36.52 MB；73 个直接依赖；仅可能作为 devDependency | **本轮不接**。默认用自建 cassette 回放；若用户另行批准真实模型评测预算，再锁定版本、复核完整传递依赖并登记，绝不进运行时。 |
| `@opentelemetry/api` | `1.10.0` | 发布包 `package.json` 为 Apache-2.0；包内 `LICENSE` 为标准 Apache License 2.0 | 443 文件，解包约 0.62 MB；无原生文件，无动态 `require` | **只借语义，本轮不接运行时包**。T4.1 先写本地 JSONL trace；若后续引入 API，须保留版权与 Apache/NOTICE 合规材料。 |

传递依赖重点：

- `zod` 当前 registry 版本 `4.6.7`，包元数据为 MIT。
- `eventsource` 当前 registry 版本 `5.1.7`，包元数据为 MIT。
- SDK 当前版本还声明 express / hono / jose / cross-spawn 等依赖；真正新增 SDK 时以 lockfile 锁定的完整树逐包生成清单，不能只登记 SDK 两项。未安装前不虚报最终版本。

## 2. 只借设计或明确不接

| 候选 | 上游许可证证据 | 判定 | 理由 |
| --- | --- | --- | --- |
| opencode (`sst/opencode`) | `LICENSE`：MIT，`Copyright (c) 2025 opencode` | **只借设计** | 参考 compaction、工具契约、权限规则；不 vendor 源码。 |
| Codex CLI (`openai/codex`) | `LICENSE`：Apache License 2.0 | **只借设计** | 参考 AGENTS.md / rollout / 压缩思路；核心为 Rust，不直接并入 Electron 内核。 |
| Aider (`Aider-AI/aider`) | `LICENSE.txt`：Apache License 2.0 | **只借设计** | repo map 仍在候选池；未来 tree-sitter 原生部分只能放主进程 / utilityProcess。 |
| Letta (`letta-ai/letta`) | `LICENSE`：Apache License 2.0 | **只借设计** | 记忆分层仍在候选池，本轮不做。 |
| LangGraph (`langchain-ai/langgraph`) | `LICENSE`：MIT，`Copyright (c) 2024 LangChain, Inc.` | **只借设计** | 仅参考 handoff / 图状态语义，不引入框架。 |
| OpenAI Agents SDK (`openai/openai-agents-python`) | `LICENSE`：MIT，`Copyright (c) 2025 OpenAI` | **只借设计** | 仅参考子代理 handoff，不引入 Python 运行时。 |
| Vercel AI SDK (`vercel/ai`) | `LICENSE` 明示 Apache License 2.0（`Copyright 2023 Vercel, Inc.`；GitHub 自动识别为 NOASSERTION，因文件采用短式声明） | **不接** | transport 已承担 abort / 代理 / 降级语义，不整体替换 provider 层。 |
| Claude Code | 闭源，未提供可复用源码许可证 | **不碰源码** | 只可作为外部产品行为观察，不复制或链接其实现。 |
| Windows 沙箱 | 无可复用的仓库级实现与许可证 | **不接现成代码** | OS 级沙箱仍属候选池；未来只能自研或另立专项审计。 |

## 3. 合规与接入门槛

1. 禁止 vendoring：不把第三方源码复制进 `agent-core`。
2. MIT / Apache-2.0 与本项目 MIT 相容；Apache-2.0 依赖需保留许可证，并检查、传递其 `NOTICE`（若有）。
3. 新增任何运行时或开发依赖前，按 lockfile 的最终版本补全直接依赖与传递依赖清单，再更新
   `THIRD_PARTY_NOTICES.md`。
4. `agent-core` 默认仍保持运行时零第三方依赖；本审计不改变端口注入优先的架构决策。
