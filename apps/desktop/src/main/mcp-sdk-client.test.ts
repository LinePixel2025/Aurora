import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  McpClientHub,
  ToolRegistry,
  type ToolImage,
} from '@aurora/agent-core'
import { createMemoryLogger } from '@aurora/shared'
import { createSdkMcpClient } from './mcp-sdk-client.js'

const FAKE_SERVER = fileURLToPath(
  new URL('../../../../packages/agent-core/src/mcp/testing/fakeMcpServer.mjs', import.meta.url),
)

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('官方 MCP SDK 主进程适配', () => {
  it('stdio 握手、完整 schema、图片、structuredContent、resources / prompts', async () => {
    const persisted: Array<{ dataBase64: string; mimeType: string; name?: string }> = []
    const persistImage = async (input: {
      dataBase64: string
      mimeType: string
      name?: string
    }): Promise<ToolImage> => {
      persisted.push(input)
      return {
        path: 'C:/tmp/fake-mcp-image.png',
        image: {
          mimeType: input.mimeType,
          dataBase64: input.dataBase64,
          ...(input.name === undefined ? {} : { name: input.name }),
        },
      }
    }
    const client = createSdkMcpClient({
      server: 'rich',
      definition: {
        name: 'rich',
        transport: 'stdio',
        enabled: true,
        command: process.execPath,
        args: [FAKE_SERVER],
        env: { MCP_FAKE_RICH: '1' },
      },
      timeoutMs: 5_000,
      logger: createMemoryLogger(),
      persistImage,
    })
    try {
      await client.connect()
      expect(client.info).toEqual({ name: 'fake-mcp', version: '1.0.0' })
      expect(client.negotiatedProtocolVersion).not.toBe('')
      const echo = client.listTools().find((tool) => tool.name === 'echo')
      expect(echo?.annotations?.readOnlyHint).toBe(true)
      expect(echo?.parameters['$defs']).toBeDefined()
      expect(echo?.parameters['anyOf']).toBeDefined()
      expect((echo?.parameters.properties?.['text'] as Record<string, unknown>)['$ref']).toBe(
        '#/$defs/textValue',
      )

      const result = await client.callTool('echo', { text: 'hi' })
      expect(result.content).toContain('fake:echo:hi')
      expect(result.content).toContain('【structuredContent】')
      expect(result.content).toContain('"echoed": "hi"')
      expect(result.images?.[0]?.path).toBe('C:/tmp/fake-mcp-image.png')
      expect(persisted[0]?.mimeType).toBe('image/png')

      expect(await client.listResources?.()).toHaveLength(1)
      expect(await client.listPrompts?.()).toHaveLength(1)
    } finally {
      await client.close()
    }
  })

  it('tools/list_changed 自动刷新并向 hub 回调新工具', async () => {
    let changes = 0
    const client = createSdkMcpClient({
      server: 'dynamic',
      definition: {
        name: 'dynamic',
        transport: 'stdio',
        enabled: true,
        command: process.execPath,
        args: [FAKE_SERVER],
        env: { MCP_FAKE_TOOLS: '["echo","mutate"]', MCP_FAKE_DYNAMIC: '1' },
      },
      timeoutMs: 5_000,
      logger: createMemoryLogger(),
      onToolsChanged: () => {
        changes += 1
      },
    })
    try {
      await client.connect()
      expect(client.listTools().map((tool) => tool.name)).toEqual(['echo', 'mutate'])
      await client.callTool('mutate', {})
      await waitFor(() => client.listTools().some((tool) => tool.name === 'echo2'))
      expect(changes).toBeGreaterThan(0)
    } finally {
      await client.close()
    }
  })

  it('AbortSignal 取消在途调用并映射为 E_CLOSED', async () => {
    const client = createSdkMcpClient({
      server: 'slow',
      definition: {
        name: 'slow',
        transport: 'stdio',
        enabled: true,
        command: process.execPath,
        args: [FAKE_SERVER],
        env: { MCP_FAKE_SLOW_MS: '1000' },
      },
      timeoutMs: 5_000,
      logger: createMemoryLogger(),
    })
    try {
      await client.connect()
      const controller = new AbortController()
      const pending = client.callTool('slow', {}, { signal: controller.signal })
      setTimeout(() => controller.abort(), 20)
      await expect(pending).rejects.toMatchObject({ code: 'E_CLOSED' })
    } finally {
      await client.close()
    }
  })

  it('streamable-http：握手、tools/list 与 tools/call', async () => {
    const seen: string[] = []
    const server = createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(204).end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        if (raw.trim() === '') {
          res.writeHead(202).end()
          return
        }
        const message = JSON.parse(raw) as {
          id?: number
          method: string
          params?: Record<string, unknown>
        }
        seen.push(message.method)
        if (message.id === undefined) {
          res.writeHead(202).end()
          return
        }
        let result: unknown
        if (message.method === 'initialize') {
          result = {
            protocolVersion: message.params?.['protocolVersion'],
            serverInfo: { name: 'http-fake', version: '1.0.0' },
            capabilities: { tools: {} },
          }
        } else if (message.method === 'tools/list') {
          result = {
            tools: [
              {
                name: 'ping',
                description: 'ping',
                inputSchema: {
                  type: 'object',
                  properties: { host: { $ref: '#/$defs/host' } },
                  $defs: { host: { type: 'string' } },
                },
              },
            ],
          }
        } else {
          result = { content: [{ type: 'text', text: 'pong' }] }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const client = createSdkMcpClient({
      server: 'http',
      definition: {
        name: 'http',
        transport: 'http',
        enabled: true,
        url: `http://127.0.0.1:${port}/mcp`,
      },
      timeoutMs: 5_000,
      logger: createMemoryLogger(),
    })
    try {
      await client.connect()
      expect(client.info).toEqual({ name: 'http-fake', version: '1.0.0' })
      expect(client.listTools()[0]?.parameters['$defs']).toBeDefined()
      expect((await client.callTool('ping', {})).content).toBe('pong')
      expect(seen).toContain('initialize')
      expect(seen).toContain('tools/list')
      expect(seen).toContain('tools/call')
    } finally {
      await client.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('SDK 子进程意外退出后由 hub 按既有退避策略自动重连', async () => {
    const tools = new ToolRegistry()
    const logger = createMemoryLogger()
    const hub = new McpClientHub({
      tools,
      logger,
      timeoutMs: 5_000,
      createClient: (options) => createSdkMcpClient(options),
    })
    try {
      await hub.reconfigure(
        [
          {
            name: 'reconnect',
            transport: 'stdio',
            enabled: true,
            command: process.execPath,
            args: [FAKE_SERVER],
            env: { MCP_FAKE_EXIT_AFTER_CALL: '1' },
          },
        ],
        { connect: true },
      )
      const echo = tools.get('mcp.reconnect.echo')
      expect(echo).toBeDefined()
      await echo?.execute({ text: 'bye' }, { sessionId: 's' })
      await waitFor(() => logger.entries.some((line) => line.includes('MCP 自动重连成功')), 3_000)
      expect(hub.statuses()[0]?.state).toBe('ready')
    } finally {
      await hub.close()
    }
  })
})
