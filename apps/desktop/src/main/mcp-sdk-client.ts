/**
 * 官方 MCP SDK 客户端适配（docs/06 §7 / T2.1）。
 *
 * 协议、传输、握手与 list_changed 由 SDK 负责；本类只把它收敛成内核
 * `McpClientLike` 端口。依赖与词表留在主进程，agent-core 不引入第三方包。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { LATEST_PROTOCOL_VERSION, type Tool } from '@modelcontextprotocol/sdk/types.js'
import {
  normalizeAnnotations,
  normalizeSchema,
  parseMcpToolContent,
  type McpClientFactoryOptions,
  type McpClientLike,
  type McpPersistImage,
  type McpToolInfo,
} from '@aurora/agent-core'
import { McpError } from '@aurora/agent-core'

/** 常量开关：异常时可改 false，hub 将自动回落到内核自研协议实现。 */
export const MCP_SDK_PROTOCOL_ENABLED = true

const CLIENT_INFO = { name: 'aurora', version: '0.3.0' } as const
const MAX_PAGES = 20

export interface SdkMcpClientOptions extends McpClientFactoryOptions {
  persistImage?: McpPersistImage
}

export class SdkMcpClient implements McpClientLike {
  readonly server: string
  private readonly options: SdkMcpClientOptions
  private readonly client: Client
  private transport: Transport | undefined
  private tools: McpToolInfo[] = []
  private serverInfo: { name: string; version: string } | undefined
  private protocolVersion = LATEST_PROTOCOL_VERSION
  private connected = false
  private closing = false

  constructor(options: SdkMcpClientOptions) {
    this.options = options
    this.server = options.server
    this.client = new Client(CLIENT_INFO, {
      capabilities: {},
      listChanged: {
        tools: {
          autoRefresh: true,
          debounceMs: 100,
          onChanged: (error, tools) => {
            if (error !== null) {
              this.options.logger.warn('MCP 工具清单刷新失败', {
                server: this.server,
                error: error.message,
              })
              return
            }
            if (tools !== null) {
              this.tools = tools.map(toMcpToolInfo)
              this.options.onToolsChanged?.()
            }
          },
        },
      },
    })
  }

  get isConnected(): boolean {
    return this.connected
  }

  get toolCount(): number {
    return this.tools.length
  }

  get info(): { name: string; version: string } | undefined {
    return this.serverInfo
  }

  get negotiatedProtocolVersion(): string {
    return this.protocolVersion
  }

  async connect(): Promise<void> {
    if (this.connected) return
    try {
      const transport = this.createTransport()
      this.transport = transport
      const originalSetVersion = transport.setProtocolVersion?.bind(transport)
      if (transport.setProtocolVersion !== undefined) {
        transport.setProtocolVersion = (version: string) => {
          this.protocolVersion = version
          originalSetVersion?.(version)
        }
      }
      transport.onerror = (error) => {
        this.options.logger.warn('MCP 传输错误', {
          server: this.server,
          error: error.message,
        })
      }
      transport.onclose = () => {
        const wasConnected = this.connected
        this.connected = false
        if (!this.closing && wasConnected) this.options.onExit?.({ code: null, signal: null })
      }
      await this.client.connect(transport, { timeout: this.options.timeoutMs })
      this.connected = true
      const version = this.client.getServerVersion()
      this.serverInfo = {
        name: version?.name ?? '',
        version: version?.version ?? '',
      }
      await this.refreshTools()
    } catch (error) {
      this.connected = false
      await this.transport?.close().catch(() => undefined)
      throw mapSdkError(error, this.server)
    }
  }

  async refreshTools(): Promise<McpToolInfo[]> {
    const raw: Tool[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await this.request(() =>
        this.client.listTools(cursor === undefined ? {} : { cursor }, {
          timeout: this.options.timeoutMs,
        }),
      )
      raw.push(...result.tools)
      cursor = result.nextCursor
      if (cursor === undefined) break
    }
    this.tools = raw.map(toMcpToolInfo)
    return [...this.tools]
  }

  listTools(): McpToolInfo[] {
    return [...this.tools]
  }

  async callTool(
    name: string,
    args: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ReturnType<McpClientLike['callTool']> extends Promise<infer T> ? T : never> {
    try {
      const result = await this.client.callTool(
        { name, arguments: (args ?? {}) as Record<string, unknown> },
        undefined,
        {
          timeout: options.timeoutMs ?? this.options.timeoutMs,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      )
      const parsed = await parseMcpToolContent(result.content, this.options.persistImage)
      const structured =
        result.structuredContent === undefined
          ? ''
          : `【structuredContent】\n${safeStringify(result.structuredContent)}`
      const text = [parsed.text, structured].filter((part) => part !== '').join('\n\n')
      const isError = result.isError === true
      return {
        content: text === '' ? (isError ? '（工具返回空错误）' : '（工具无输出）') : text,
        ...(isError ? { isError: true } : {}),
        ...(isError || parsed.images.length === 0 ? {} : { images: parsed.images }),
        summary: summarize(text === '' ? `${name} 无输出` : text),
      }
    } catch (error) {
      throw mapSdkError(error, this.server, options.signal)
    }
  }

  async listResources(): Promise<unknown[]> {
    const items: unknown[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await this.request(() =>
        this.client.listResources(cursor === undefined ? {} : { cursor }, {
          timeout: this.options.timeoutMs,
        }),
      )
      items.push(...result.resources)
      cursor = result.nextCursor
      if (cursor === undefined) break
    }
    return items
  }

  async listPrompts(): Promise<unknown[]> {
    const items: unknown[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await this.request(() =>
        this.client.listPrompts(cursor === undefined ? {} : { cursor }, {
          timeout: this.options.timeoutMs,
        }),
      )
      items.push(...result.prompts)
      cursor = result.nextCursor
      if (cursor === undefined) break
    }
    return items
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.connected = false
    await this.client.close().catch(() => undefined)
    this.transport = undefined
  }

  private async request<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      throw mapSdkError(error, this.server)
    }
  }

  private createTransport(): Transport {
    const definition = this.options.definition
    if (definition.transport === 'http') {
      if ((definition.url ?? '') === '') {
        throw new McpError('E_PROTOCOL', 'HTTP 传输缺少 url')
      }
      return new StreamableHTTPClientTransport(new URL(definition.url ?? ''), {
        requestInit: { headers: definition.headers ?? {} },
        redirectPolicy: 'follow',
        ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch as never }),
      })
    }
    if ((definition.command ?? '') === '') {
      throw new McpError('E_SPAWN', 'stdio 传输缺少 command')
    }
    const transport = new StdioClientTransport({
      command: definition.command ?? '',
      args: definition.args ?? [],
      // 与旧传输一致：继承当前进程环境，再用用户显式配置覆盖。
      env: { ...stringEnvironment(process.env), ...(definition.env ?? {}) },
      stderr: 'pipe',
    })
    const stderr = transport.stderr
    if (stderr !== null) {
      let buffer = ''
      stderr.on('data', (chunk: Buffer | string) => {
        buffer += chunk.toString()
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (line.trim() !== '') {
            this.options.logger.debug('MCP stderr', {
              server: this.server,
              line: line.slice(0, 500),
            })
          }
        }
      })
    }
    return transport
  }
}

export function createSdkMcpClient(options: SdkMcpClientOptions): McpClientLike {
  return new SdkMcpClient(options)
}

function toMcpToolInfo(tool: Tool): McpToolInfo {
  const annotations = normalizeAnnotations(tool.annotations)
  return {
    name: tool.name,
    description: tool.description ?? '',
    parameters: normalizeSchema(tool.inputSchema),
    ...(annotations === undefined ? {} : { annotations }),
  }
}

function summarize(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= 200 ? compact : `${compact.slice(0, 200)}…`
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function stringEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

function mapSdkError(error: unknown, server: string, signal?: AbortSignal): McpError {
  if (error instanceof McpError) return error
  if (signal?.aborted === true) return new McpError('E_CLOSED', `MCP 调用已取消（${server}）`)
  const record =
    typeof error === 'object' && error !== null
      ? (error as { name?: unknown; code?: unknown; message?: unknown })
      : undefined
  const message =
    typeof record?.message === 'string'
      ? record.message
      : error instanceof Error
        ? error.message
        : String(error)
  const lower = message.toLowerCase()
  if (record?.name === 'AbortError' || lower.includes('timeout') || lower.includes('timed out')) {
    return new McpError('E_TIMEOUT', `MCP 请求超时（${server}）：${message}`)
  }
  if (lower.includes('enoent') || lower.includes('spawn') || lower.includes('failed to start')) {
    return new McpError('E_SPAWN', `MCP 进程启动失败（${server}）：${message}`)
  }
  if (record?.name === 'McpError' || typeof record?.code === 'number') {
    return new McpError('E_REMOTE', `MCP 服务返回错误（${server}）：${message}`)
  }
  if (lower.includes('http') || lower.includes('fetch') || lower.includes('network')) {
    return new McpError('E_HTTP', `MCP 请求失败（${server}）：${message}`)
  }
  return new McpError('E_PROTOCOL', `MCP 协议错误（${server}）：${message}`)
}
