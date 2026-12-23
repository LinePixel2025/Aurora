/**
 * MCP 客户端（docs/06 §7）：把一次 MCP 连接封装成"工具清单 + 工具调用"。
 *
 * v1 协议子集：`initialize` → `notifications/initialized` → `tools/list` → `tools/call`。
 * `tools/list` 跟随 `nextCursor` 自动翻页（上限见 `MCP_TOOLS_LIST_MAX_PAGES`）。
 * 失败一律以 `McpError` 抛出，由 `McpClientHub` 降级为状态灯 + 日志。
 */
import type { LlmToolParameterSchema } from '../llm/types.js'
import type { ToolImage, ToolResult } from '../tools/registry.js'
import { createNoopLogger, type Logger } from '@aurora/shared'
import { McpError, toMcpError } from './errors.js'
import { JsonRpcClient, type JsonRpcNotification, type McpTransport } from './jsonrpc.js'

/** 本实现声明的协议版本；实际以服务端回显为准（docs/06 §7） */
export const MCP_PROTOCOL_VERSION = '2024-11-05'

export const MCP_CLIENT_INFO = { name: 'aurora', version: '0.3.0' } as const

/** tools/list 分页防护上限（docs/06 §7）：超出即停止翻页并记 warn，防止恶意 / 异常服务端拖垮建连 */
export const MCP_TOOLS_LIST_MAX_PAGES = 20

export interface McpToolInfo {
  name: string
  description: string
  parameters: LlmToolParameterSchema
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

export interface McpImageInput {
  dataBase64: string
  mimeType: string
  name?: string
}

export type McpPersistImage = (image: McpImageInput) => Promise<ToolImage>

export interface McpCallOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * hub 依赖的最小 MCP 客户端端口（docs/06 §7）。
 * 内核自研客户端与主进程官方 SDK 适配器都实现它，hub 不感知协议库。
 */
export interface McpClientLike {
  readonly server: string
  readonly isConnected: boolean
  readonly toolCount: number
  readonly info: { name: string; version: string } | undefined
  readonly negotiatedProtocolVersion?: string
  connect(): Promise<void>
  refreshTools(): Promise<McpToolInfo[]>
  listTools(): McpToolInfo[]
  callTool(name: string, args: unknown, options?: McpCallOptions): Promise<ToolResult>
  listResources?(): Promise<unknown[]>
  listPrompts?(): Promise<unknown[]>
  close(): Promise<void>
}

export interface McpClientOptions {
  /** 服务器名（用于工具命名 `mcp.<server>.<tool>`） */
  server: string
  transport: McpTransport
  timeoutMs?: number
  /** 日志（分页防护等告警）；缺省为空实现 */
  logger?: Logger
  onNotification?(notification: JsonRpcNotification): void
  persistImage?: McpPersistImage
}

interface RawTool {
  name?: unknown
  description?: unknown
  inputSchema?: unknown
  annotations?: unknown
}

export class McpClient {
  readonly server: string
  private readonly rpc: JsonRpcClient
  private readonly logger: Logger
  private readonly persistImage: McpPersistImage | undefined
  private tools: McpToolInfo[] = []
  private serverInfo: { name: string; version: string } | undefined
  private protocolVersion = MCP_PROTOCOL_VERSION
  private connected = false
  private closing = false

  constructor(options: McpClientOptions) {
    this.server = options.server
    this.logger = options.logger ?? createNoopLogger()
    this.persistImage = options.persistImage
    this.rpc = new JsonRpcClient({
      transport: options.transport,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.onNotification === undefined ? {} : { onNotification: options.onNotification }),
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

  /** 建立连接并拉取工具清单。重复调用是幂等的。 */
  async connect(): Promise<void> {
    if (this.connected) return

    const result = (await this.rpc.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { ...MCP_CLIENT_INFO },
    })) as {
      protocolVersion?: unknown
      serverInfo?: { name?: unknown; version?: unknown }
    }

    if (typeof result?.protocolVersion === 'string' && result.protocolVersion !== '') {
      this.protocolVersion = result.protocolVersion
    }
    const name = result?.serverInfo?.name
    const version = result?.serverInfo?.version
    if (typeof name === 'string') {
      this.serverInfo = { name, version: typeof version === 'string' ? version : '' }
    }

    this.rpc.notify('notifications/initialized')
    this.connected = true
    await this.refreshTools()
  }

  /**
   * 重新拉取工具清单（也用于 `notifications/tools/list_changed`）。
   * 跟随响应的 `nextCursor` 自动翻页并合并各页工具（docs/06 §7），
   * 防护上限 `MCP_TOOLS_LIST_MAX_PAGES` 页——超出即停止并记 warn，不静默丢工具也不无限请求。
   */
  async refreshTools(): Promise<McpToolInfo[]> {
    const raw: RawTool[] = []
    let cursor: string | undefined
    let pages = 0
    for (;;) {
      const result = (await this.rpc.request(
        'tools/list',
        cursor === undefined ? {} : { cursor },
      )) as { tools?: unknown; nextCursor?: unknown }
      if (Array.isArray(result?.tools)) raw.push(...(result.tools as RawTool[]))
      pages += 1
      const next = result?.nextCursor
      cursor = typeof next === 'string' && next !== '' ? next : undefined
      if (cursor === undefined) break
      if (pages >= MCP_TOOLS_LIST_MAX_PAGES) {
        // cursor 非凭据，但同样只落形状不落值
        this.logger.warn('MCP tools/list 分页超过上限，已停止翻页', {
          server: this.server,
          pages,
          nextCursorLength: cursor.length,
        })
        break
      }
    }
    this.tools = raw
      .filter((tool): tool is RawTool & { name: string } => typeof tool.name === 'string')
      .map((tool) => ({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: normalizeSchema(tool.inputSchema),
        ...(normalizeAnnotations(tool.annotations) === undefined
          ? {}
          : { annotations: normalizeAnnotations(tool.annotations) }),
      }))
    return this.tools
  }

  listTools(): McpToolInfo[] {
    return [...this.tools]
  }

  async listResources(): Promise<unknown[]> {
    const result = (await this.rpc.request('resources/list', {})) as { resources?: unknown }
    return Array.isArray(result?.resources) ? result.resources : []
  }

  async listPrompts(): Promise<unknown[]> {
    const result = (await this.rpc.request('prompts/list', {})) as { prompts?: unknown }
    return Array.isArray(result?.prompts) ? result.prompts : []
  }

  handleNotification(notification: JsonRpcNotification): void {
    this.rpc.handleNotification(notification)
  }

  /** 调用一个工具；结果按 MCP `content` 数组拼接为文本。 */
  async callTool(name: string, args: unknown, options: McpCallOptions = {}): Promise<ToolResult> {
    if (options.signal?.aborted === true) {
      throw new McpError('E_CLOSED', 'MCP 调用已取消')
    }
    try {
      const result = (await this.rpc.request(
        'tools/call',
        { name, arguments: args ?? {} },
        options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
      )) as { content?: unknown; structuredContent?: unknown; isError?: unknown }

      const parsed = await parseMcpToolContent(result?.content, this.persistImage)
      const structured =
        result?.structuredContent === undefined
          ? ''
          : `【structuredContent】\n${safeStringify(result.structuredContent)}`
      const text = [parsed.text, structured].filter((part) => part !== '').join('\n\n')
      const isError = result?.isError === true
      return {
        content: text === '' ? (isError ? '（工具返回空错误）' : '（工具无输出）') : text,
        ...(isError ? { isError: true } : {}),
        ...(isError || parsed.images.length === 0 ? {} : { images: parsed.images }),
        summary: truncate(text === '' ? `${name} 无输出` : text, 200),
      }
    } catch (error) {
      const mcpError = toMcpError(error, 'E_PROTOCOL')
      throw mcpError
    }
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.connected = false
    await this.rpc.close()
  }
}

/** SDK / MCP `tools/list` 的注解只保留内核消费的布尔字段。 */
export function normalizeAnnotations(raw: unknown): McpToolInfo['annotations'] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const source = raw as Record<string, unknown>
  const out: NonNullable<McpToolInfo['annotations']> = {}
  for (const key of [
    'readOnlyHint',
    'destructiveHint',
    'idempotentHint',
    'openWorldHint',
  ] as const) {
    if (typeof source[key] === 'boolean') out[key] = source[key]
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** MCP `inputSchema` → `LlmToolParameterSchema`（非对象 schema 一律降级为无参数） */
export function normalizeSchema(raw: unknown): LlmToolParameterSchema {
  if (typeof raw !== 'object' || raw === null) return { type: 'object', properties: {} }
  const schema = raw as Record<string, unknown>
  const hasCombinator =
    schema['$ref'] !== undefined || schema['anyOf'] !== undefined || schema['oneOf'] !== undefined
  if (schema['type'] !== 'object' && !hasCombinator) return { type: 'object', properties: {} }
  const properties = schema['properties']
  const required = schema['required']
  const out: Record<string, unknown> = { ...schema, type: 'object' }
  out['properties'] =
    typeof properties === 'object' && properties !== null && !Array.isArray(properties)
      ? properties
      : {}
  if (Array.isArray(required)) {
    out['required'] = required.filter((item): item is string => typeof item === 'string')
  } else {
    delete out['required']
  }
  if (
    typeof schema['additionalProperties'] !== 'boolean' &&
    (typeof schema['additionalProperties'] !== 'object' || schema['additionalProperties'] === null)
  ) {
    delete out['additionalProperties']
  }
  return out as LlmToolParameterSchema
}

/** MCP content 数组 → 纯文本（不支持的块类型标注为占位符，不静默丢弃） */
export function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const item = block as Record<string, unknown>
    if (item['type'] === 'text' && typeof item['text'] === 'string') {
      parts.push(item['text'])
      continue
    }
    if (typeof item['type'] === 'string') {
      parts.push(`[${item['type']} 内容]`)
    }
  }
  return parts.join('\n').trim()
}

export async function parseMcpToolContent(
  content: unknown,
  persistImage?: McpPersistImage,
): Promise<{ text: string; images: ToolImage[] }> {
  if (typeof content === 'string') return { text: content, images: [] }
  if (!Array.isArray(content)) return { text: '', images: [] }
  const parts: string[] = []
  const images: ToolImage[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const item = block as Record<string, unknown>
    if (item['type'] === 'text' && typeof item['text'] === 'string') {
      parts.push(item['text'])
      continue
    }
    if (
      item['type'] === 'image' &&
      typeof item['data'] === 'string' &&
      typeof item['mimeType'] === 'string'
    ) {
      if (persistImage !== undefined) {
        try {
          images.push(
            await persistImage({
              dataBase64: item['data'],
              mimeType: item['mimeType'],
              ...(typeof item['name'] === 'string' ? { name: item['name'] } : {}),
            }),
          )
          parts.push('[image 内容已附]')
          continue
        } catch {
          // 落盘失败仍保留占位，不把整个工具调用打挂。
        }
      }
      parts.push('[image 内容]')
      continue
    }
    if (item['type'] === 'resource' && typeof item['resource'] === 'object' && item['resource']) {
      const resource = item['resource'] as Record<string, unknown>
      if (typeof resource['text'] === 'string') parts.push(resource['text'])
      else if (typeof resource['blob'] === 'string') {
        parts.push(`[resource ${String(resource['mimeType'] ?? 'unknown')} 内容]`)
      }
      continue
    }
    if (typeof item['type'] === 'string') parts.push(`[${item['type']} 内容]`)
  }
  return { text: parts.join('\n').trim(), images }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function truncate(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= max ? compact : `${compact.slice(0, max)}…`
}

export { McpError }
