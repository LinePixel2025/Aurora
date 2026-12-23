/**
 * 测试用假 MCP 服务器：同时支持旧版 Content-Length 与官方 SDK 的 JSONL stdio。
 *
 * 环境变量：
 * - `MCP_FAKE_TOOLS`：可选工具名列表（JSON），默认 `["echo"]`
 * - `MCP_FAKE_INIT_FAIL=1`：`initialize` 返回 JSON-RPC 错误
 * - `MCP_FAKE_GARBAGE=1`：启动时向 stdout 打印非协议垃圾
 * - `MCP_FAKE_RICH=1`：返回 $ref / $defs / 注解 / 图片 / structuredContent，并声明 listChanged
 * - `MCP_FAKE_DYNAMIC=1`：调用 `mutate` 后新增 `echo2` 并发送 tools/list_changed
 */
const rich = process.env.MCP_FAKE_RICH === '1'
const dynamic = process.env.MCP_FAKE_DYNAMIC === '1'
const tools = JSON.parse(process.env.MCP_FAKE_TOOLS ?? (rich ? '["echo","write"]' : '["echo"]'))
let buffer = ''
let framing = 'frame'

if (process.env.MCP_FAKE_GARBAGE === '1') {
  process.stdout.write('this is not protocol data\n')
}

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  consume()
})

function consume() {
  for (;;) {
    if (buffer.startsWith('Content-Length:') || buffer.startsWith('content-length:')) {
      framing = 'frame'
      const boundary = buffer.indexOf('\r\n\r\n')
      if (boundary < 0) return
      const header = buffer.slice(0, boundary)
      const match = /content-length:\s*(\d+)/i.exec(header)
      if (!match) {
        buffer = buffer.slice(boundary + 4)
        continue
      }
      const length = Number(match[1])
      const start = boundary + 4
      if (Buffer.byteLength(buffer.slice(start), 'utf8') < length) return
      const bodyBytes = Buffer.from(buffer.slice(start), 'utf8')
      const body = bodyBytes.subarray(0, length).toString('utf8')
      buffer = bodyBytes.subarray(length).toString('utf8')
      safeHandle(body)
      continue
    }
    const newline = buffer.indexOf('\n')
    if (newline < 0) return
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line === '') continue
    const parsed = safeParse(line)
    if (parsed === undefined) continue
    framing = 'jsonl'
    handle(parsed)
  }
}

function safeParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function safeHandle(text) {
  const parsed = safeParse(text)
  if (parsed !== undefined) handle(parsed)
}

function send(payload) {
  const json = JSON.stringify(payload)
  if (framing === 'jsonl') {
    process.stdout.write(json + '\n')
    return
  }
  process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`)
}

function richSchema(_name) {
  if (!rich) {
    return {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: [],
    }
  }
  return {
    type: 'object',
    $defs: { textValue: { type: 'string', minLength: 1 } },
    properties: { text: { $ref: '#/$defs/textValue' } },
    required: [],
    anyOf: [{ properties: { text: { type: 'string' } } }, { properties: {} }],
  }
}

function handle(message) {
  if (message.method === 'notifications/initialized') return
  if (message.method === 'initialize') {
    if (process.env.MCP_FAKE_INIT_FAIL === '1') {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: '初始化被拒绝' } })
      return
    }
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
        serverInfo: { name: 'fake-mcp', version: '1.0.0' },
        capabilities: { tools: rich || dynamic ? { listChanged: true } : {} },
      },
    })
    return
  }
  if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        tools: tools.map((name) => ({
          name,
          description: `假工具 ${name}`,
          inputSchema: richSchema(name),
          ...(rich
            ? {
                annotations: {
                  readOnlyHint: name === 'echo',
                  destructiveHint: name !== 'echo',
                },
              }
            : {}),
        })),
      },
    })
    return
  }
  if (message.method === 'resources/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { resources: [{ uri: 'file:///demo.txt', name: 'demo', mimeType: 'text/plain' }] },
    })
    return
  }
  if (message.method === 'prompts/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { prompts: [{ name: 'demo', description: 'demo prompt' }] },
    })
    return
  }
  if (message.method === 'tools/call') {
    const name = message.params?.name
    const text = message.params?.arguments?.text ?? ''
    if (name === 'slow') {
      const delay = Number(process.env.MCP_FAKE_SLOW_MS ?? '1000')
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: 'slow-done' }] },
        })
      }, delay)
      return
    }
    if (name === 'mutate' && dynamic) {
      if (!tools.includes('echo2')) tools.push('echo2')
      send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    }
    if (name === 'boom') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { isError: true, content: [{ type: 'text', text: '工具内部失败' }] },
      })
      return
    }
    if (name === 'explode') {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: '服务端炸了' } })
      return
    }
    const content = [
      { type: 'text', text: `fake:${name}:${text}` },
      ...(rich
        ? [
            {
              type: 'image',
              data: Buffer.from('fake-png').toString('base64'),
              mimeType: 'image/png',
            },
          ]
        : [{ type: 'image', data: Buffer.from('xxx').toString('base64'), mimeType: 'image/png' }]),
    ]
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        content,
        ...(rich ? { structuredContent: { echoed: text } } : {}),
      },
    })
    if (process.env.MCP_FAKE_EXIT_AFTER_CALL === '1' && name === 'echo') {
      setTimeout(() => process.exit(0), 20)
    }
    return
  }
  if (message.id !== undefined) {
    send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `未知方法 ${message.method}` },
    })
  }
}
