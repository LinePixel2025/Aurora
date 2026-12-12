import { randomBytes } from 'node:crypto'
import { createWriteStream, promises as fs } from 'node:fs'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'

interface Ticket {
  name: string
  size: number
  origin: string
  expires: number
  busy: boolean
}

export interface LanTransferProgress {
  start(name: string, size: number): string | undefined
  update(
    id: string,
    update: { receivedBytes: number; totalBytes: number; bytesPerSecond: number },
  ): void
  finish(id: string, outcome: { ok: boolean; name: string }): void
}

export interface LanTransferOptions {
  enabled(): boolean
  maxBytes(): number
  targetDir: string
  received(name: string, path: string, size: number): void
  /** 可选：接收进度（宿主据此显示流光进度卡） */
  progress?: LanTransferProgress
}

export class LanTransfer {
  private server: Server | undefined
  private starting: Promise<number> | undefined
  private timer: NodeJS.Timeout | undefined
  private readonly tickets = new Map<string, Ticket>()

  constructor(private readonly options: LanTransferOptions) {}

  async prepare(input: { name: string; size: number; origin: string }): Promise<{
    urls: string[]
    token: string
  }> {
    if (!this.options.enabled()) throw new Error('E_REMOTE_DISABLED')
    const origin = new URL(input.origin)
    if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== input.origin) {
      throw new Error('E_BAD_ORIGIN')
    }
    if (
      !Number.isSafeInteger(input.size) ||
      input.size < 0 ||
      input.size > this.options.maxBytes()
    ) {
      throw new Error('文件超过客户端接收上限')
    }
    const name = input.name
    if (
      !name ||
      name.length > 255 ||
      /[<>:"/\\|?*]/.test(name) ||
      [...name].some((character) => character.charCodeAt(0) < 32) ||
      /[. ]$/.test(name) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ||
      name === '.' ||
      name === '..'
    )
      throw new Error('文件名无效')
    this.prune()
    if (this.tickets.size >= 20) throw new Error('待接收文件过多，请稍后重试')
    const port = await this.listen()
    if (!this.options.enabled() || !this.server) throw new Error('E_REMOTE_DISABLED')
    if (this.tickets.size >= 20) throw new Error('待接收文件过多，请稍后重试')
    const token = randomBytes(32).toString('hex')
    this.tickets.set(token, { ...input, expires: Date.now() + 300_000, busy: false })
    const addresses = Object.values(networkInterfaces()).flatMap((entries) =>
      (entries ?? [])
        .filter(
          (entry) =>
            entry.family === 'IPv4' &&
            !entry.internal &&
            /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address),
        )
        .map((entry) => entry.address),
    )
    return {
      urls: [...new Set(addresses)].map((address) => `http://${address}:${port}/receive`),
      token,
    }
  }

  close(): void {
    this.tickets.clear()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.server?.closeAllConnections()
    this.server?.close()
    this.server = undefined
    this.starting = undefined
  }

  private prune(): void {
    for (const [token, ticket] of this.tickets) {
      if (!ticket.busy && ticket.expires < Date.now()) this.tickets.delete(token)
    }
  }

  private listen(): Promise<number> {
    if (this.starting) return this.starting
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (res.headersSent || res.destroyed) return
        res.writeHead(500)
        res.end(JSON.stringify({ error: '文件接收失败，请重试' }))
      })
    })
    this.server = server
    // 局域网不限大小：接收总时长只留 6 小时兜底（不再是 10 分钟），
    // 令牌本身仍是 5 分钟内有效、只允许一次写入。
    server.requestTimeout = 6 * 60 * 60_000
    this.starting = new Promise((resolve, reject) => {
      server.once('error', (error) => {
        if (this.server === server) this.close()
        reject(error)
      })
      server.listen(0, '0.0.0.0', () => {
        const address = server.address()
        if (address && typeof address !== 'string') resolve(address.port)
        else reject(new Error('E_LISTEN'))
      })
    })
    this.timer = setInterval(() => {
      this.prune()
      if (this.tickets.size === 0) this.close()
    }, 30_000)
    this.timer.unref()
    return this.starting
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const token = url.searchParams.get('token') ?? ''
    const ticket = this.tickets.get(token)
    if (
      url.pathname !== '/receive' ||
      !this.options.enabled() ||
      !ticket ||
      ticket.expires < Date.now() ||
      req.headers.origin !== ticket.origin
    ) {
      res.writeHead(403).end()
      return
    }
    res.setHeader('Access-Control-Allow-Origin', ticket.origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      res.setHeader('Access-Control-Allow-Private-Network', 'true')
      res.writeHead(204).end()
      return
    }
    if (req.method === 'GET') {
      res.end(JSON.stringify({ ready: !ticket.busy }))
      return
    }
    if (req.method !== 'POST' || ticket.busy) {
      res.writeHead(409).end()
      return
    }
    ticket.busy = true
    const maxBytes = Math.min(ticket.size, this.options.maxBytes())
    const temp = join(this.options.targetDir, `.aurora-${randomBytes(16).toString('hex')}.part`)
    let progressId: string | undefined
    try {
      progressId = this.options.progress?.start(ticket.name, ticket.size)
    } catch {
      progressId = undefined
    }
    const startedAt = Date.now()
    const progress = this.options.progress
    let lastReportedAt = 0
    let saved = false
    let size = 0
    try {
      await fs.mkdir(this.options.targetDir, { recursive: true })
      await pipeline(
        req,
        async function* (source) {
          for await (const chunk of source) {
            size += (chunk as Buffer).length
            if (size > maxBytes) throw new Error('E_TOO_LARGE')
            // 分块很密：进度卡按 200ms 节流，失败不影响传输本身
            if (progressId !== undefined && Date.now() - lastReportedAt >= 200) {
              lastReportedAt = Date.now()
              try {
                progress?.update(progressId, {
                  receivedBytes: size,
                  totalBytes: ticket.size,
                  bytesPerSecond: size / Math.max((lastReportedAt - startedAt) / 1000, 0.1),
                })
              } catch {
                // 进度只是锦上添花，绝不打断文件接收
              }
            }
            yield chunk
          }
        },
        createWriteStream(temp, { flags: 'wx' }),
      )
      if (size !== ticket.size) throw new Error('E_INCOMPLETE')
      if (size > this.options.maxBytes()) throw new Error('E_TOO_LARGE')
      if (!this.options.enabled() || !this.tickets.has(token)) throw new Error('E_REMOTE_DISABLED')
      const ext = extname(ticket.name)
      const stem = ticket.name.slice(0, ticket.name.length - ext.length)
      let path = join(this.options.targetDir, ticket.name)
      for (let index = 0; ; index += 1) {
        try {
          await fs.link(temp, path)
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          path = join(this.options.targetDir, `${stem.slice(0, 180)} (${index + 1})${ext}`)
        }
      }
      saved = true
      res.end(JSON.stringify({ path, size }))
      this.options.received(ticket.name, path, size)
    } finally {
      this.tickets.delete(token)
      await fs.rm(temp, { force: true })
      if (progressId !== undefined) {
        try {
          this.options.progress?.finish(progressId, { ok: saved, name: ticket.name })
        } catch {
          // 同上：收尾失败不影响响应
        }
      }
    }
  }
}
