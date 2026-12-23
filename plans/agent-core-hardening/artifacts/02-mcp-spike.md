# T2.1a · MCP SDK 接入落点 spike

日期：2026-12-23
结论：**SDK 客户端整体放在桌面主进程适配层；内核保留 `McpClientHub` 与自研客户端作为降级路径。**

## 判定依据

1. **`agent-core` 保持运行时零第三方依赖**：`@modelcontextprotocol/sdk@1.32.3`
   连同 zod / eventsource 等依赖只写进 `apps/desktop`，不进入 workspace 内核包；
   内核只新增 `McpClientLike` 端口与工厂注入点。
2. **保留既有测试资产**：`mcp/client.test.ts`、`frames.test.ts`、`jsonrpc.test.ts`、
   `transports.test.ts` 继续覆盖自研降级实现；SDK 路径在主进程增加独立适配测试，
   不需要重写 hub 的配额、重连、降级、懒连接与注销恢复测试。
3. **取消 / 超时语义可对齐**：SDK `Client.request` / `callTool` 接受 `RequestOptions.timeout`
   与 `AbortSignal`；适配层由工具 `ctx.signal` 生成独立取消信号，并映射
   `McpError` 超时 / 关闭 / 协议错误。请求级超时仍由 hub 默认 30s 控制，主动取消与
   `close()` 不触发重连。

## 接口落点

- 主进程 `mcp-sdk-client.ts` 封装 `Client`、`StdioClientTransport`、
  `StreamableHTTPClientTransport`，实现内核端口：
  `connect / refreshTools / listTools / callTool / listResources / listPrompts / close`。
- `tools/list_changed` 通过 SDK `listChanged.tools.onChanged` 回调刷新缓存，再通知
  hub 重新 `rebalanceTools()`；协议版本 / serverInfo 由 SDK 握手结果提供。
- HTTP 系统代理继续通过 `resolveFetch()` 取得当前 `netFetch`，作为 SDK transport 的
  `fetch` 注入；自定义 headers 与 stdio env 仍在主进程解密后传入，绝不落日志。
- 自研内核 `McpClient` 仍实现同一端口形状；hub 的 `createClient` 未注入时使用它，
  主进程用常量开关决定是否注入 SDK 实现，便于异常时整体切回。

## 验证计划

- 用真实 stdio + 本地 HTTP 假服务器覆盖 initialize、tools/list、tools/call、
  list_changed、`$ref` schema、图片与 structuredContent。
- 验证 `AbortSignal` 能取消在途调用，且关闭 / 取消不触发 hub 的意外断开重连。
- 全量 MCP 单测与冒烟 MCP 段必须保持绿；OAuth 不进入本轮。
