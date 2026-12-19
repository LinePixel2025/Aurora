/**
 * @aurora/shared/browser —— 渲染层专用入口。
 *
 * 为什么需要它：`@aurora/shared` 主入口包含 `SettingsStore` / `ports`（依赖 `node:fs`、
 * `node:path`），而 Electron 渲染进程是浏览器环境。渲染层只需要**类型**与**纯常量**
 * （Schema、默认值、窗口状态机），因此单独提供一个只含纯代码的入口。
 *
 * 约定：本文件及其依赖链**不得**出现任何 Node 内置模块导入。
 */

// 纯 Schema 与类型（zod 可在浏览器运行）
export * from './config/schema.js'
export * from './config/defaults.js'
// 三档权限的纯判定（docs/06 §11.2）：主进程与渲染层必须看到同一个"生效档位"
export * from './config/permission.js'

// 纯状态机与工具
export * from './mode/windowState.js'
export * from './utils/object.js'
export * from './utils/format.js'
// 流光提醒的内容切分 / 分页时长（docs/07 §2.2.3）：主进程与渲染层共用同一份公式
export * from './utils/banner-content.js'

// Agent 输出的 Markdown 渲染（纯浏览器、零 Node 依赖；样式文件 md.css 由
// build 脚本拷进 dist，两端经 `@aurora/shared/browser/markdown/md.css` 引入）
export * from './browser/markdown/index.js'
export * from './browser/markdown/codeBlock.js'
export * from './utils/result.js'
export * from './utils/logger.js'

// ── 两端共用的渲染层资产（2026-10-02 起单源：桌面与 Center Web 同一份实现）──
// 设计令牌 / 暗浅主题 / keyframes / 过渡预设 / 原子类在 `@aurora/shared/browser/theme.css`
// （CSS 不是 JS 模块，由 build 脚本拷进 dist，两端各自 import 该路径）；
// 视觉资产改这里就必须同时核对两端截图（与改 md.css 同一条规矩）。
export * from './browser/icons.js'
export * from './browser/pluginPanelIcons.js'
export * from './browser/toolIcons.js'
export * from './browser/toolLabels.js'
// 吸底状态机（core 纯逻辑 + Vue 薄壳）与实测高度折叠动画钩子：
// core 的语义（意图只由真实输入发起、250ms 窗口按之后读数重判）两端必须逐字一致。
export * from './browser/composables/stickToBottomCore.js'
export * from './browser/composables/useStickToBottom.js'
export * from './browser/composables/useCollapseTransition.js'
// 输入卡浮层的横向定位（2026-10-18）：贴住触发按钮，两端同一份实现。
export * from './browser/composables/useComposerFlyoutLeft.js'
// 流式增量的按帧合并缓冲（2026-10-02 迁入）：桌面端 `useChat` 与网页端 `state/events` 共用一份
// —— 四条语义（同 key 合并 / 一帧一次 apply / 顺序保持 / flush 立即）两端必须逐字一致。
export * from './browser/composables/deltaBuffer.js'
// 请求级工作分组（桌面与 Center 共用同一份边界语义）。
export * from './browser/agentTurns.js'
// TTS 朗读：文本清洗 / 分块（docs/06 §13.4）与分块管线（§13.8）——
// 桌面 useTts 与 Center Web 朗读共用同一份，纯逻辑、零 Node / DOM 依赖。
export * from './tts-text.js'
export * from './browser/ttsPipeline.js'
// 输入卡浮层的横向定位（2026-10-18）：桌面与 Center Web 共用同一份夹取算法。
export * from './browser/composerFlyout.js'

// IPC 契约（仅类型）
export * from './ipc/channels.js'
export * from './ipc/types.js'

// 模式契约（仅类型）
export * from './mode/types.js'
export * from './agent/types.js'

// 插件契约（纯函数 + 类型）：渲染层要用清单类型、面板 schema 校验与主题令牌白名单。
// 注意 `plugin/manifest.ts` 依赖 zod，但 zod 本身可在浏览器运行（与本文件已转出的
// `config/schema.ts` 同一前提）；整个依赖链不得出现 Node 内置模块。
export * from './plugin/ids.js'
export * from './plugin/permissions.js'
export * from './plugin/protocol.js'
export * from './plugin/ui.js'
export * from './plugin/themes.js'
export * from './plugin/icons.js'
export * from './plugin/manifest.js'

// Center 协议（CENTER_SESSION_PREFIX 等常量；该文件只有类型与字面量常量，无 Node 依赖）
export * from './center/protocol.js'
export * from './center/url.js'
