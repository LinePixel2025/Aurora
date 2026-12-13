import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { LanTransfer } from './lan-transfer.js'
import { TransferActivityRegistry } from './transfer-activity.js'

const services: LanTransfer[] = []
const dirs: string[] = []
const origin = 'https://center.example'

afterEach(async () => {
  for (const service of services.splice(0)) service.close()
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

async function setup(): Promise<{
  service: LanTransfer
  dir: string
  disable(): void
  events: string[]
  activity: TransferActivityRegistry
}> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aurora-lan-test-'))
  dirs.push(dir)
  let enabled = true
  const events: string[] = []
  const activity = new TransferActivityRegistry()
  const service = new LanTransfer({
    enabled: () => enabled,
    maxBytes: () => 100,
    targetDir: dir,
    received: () => {},
    activity,
    progress: {
      start: (name, size) => {
        events.push(`start:${name}:${size}`)
        return 'progress'
      },
      update: (_id, { receivedBytes, totalBytes }) => {
        events.push(`update:${receivedBytes}/${totalBytes}`)
      },
      finish: (id, { ok, cancelled }) => {
        events.push(`finish:${id}:${ok}:${cancelled === true}`)
      },
    },
  })
  services.push(service)
  return {
    service,
    dir,
    events,
    activity,
    disable: () => {
      enabled = false
    },
  }
}

/** 等到某个条件成立（取消是异步收尾，断言要等它落定）。 */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待条件超时')
}

async function prepare(service: LanTransfer, size = 5): Promise<string> {
  const offer = await service.prepare({ name: '报告.txt', size, origin })
  // Inspect the ephemeral listener to exercise HTTP even on hosts without a private NIC.
  const server = (service as unknown as { server: Server }).server
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${address.port}/receive?token=${offer.token}`
}

describe('LAN file transfer', () => {
  it('probes, authorizes CORS and saves once without overwriting existing files', async () => {
    const { service, dir } = await setup()
    await fs.writeFile(join(dir, '报告.txt'), 'original')
    const url = await prepare(service)
    expect((await fetch(url, { headers: { Origin: origin } })).status).toBe(200)
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: origin } })
    expect(preflight.headers.get('access-control-allow-private-network')).toBe('true')
    const response = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin },
      body: 'hello',
    })
    expect(response.status).toBe(200)
    const result = (await response.json()) as { path: string }
    expect(await fs.readFile(result.path, 'utf8')).toBe('hello')
    expect(await fs.readFile(join(dir, '报告.txt'), 'utf8')).toBe('original')
    expect((await fetch(url, { headers: { Origin: origin } })).status).toBe(403)
  })

  it('rejects wrong origins, disabled receivers, oversized offers and unsafe names', async () => {
    const { service, disable } = await setup()
    const url = await prepare(service)
    expect((await fetch(url, { headers: { Origin: 'https://evil.example' } })).status).toBe(403)
    await expect(service.prepare({ name: '../bad', size: 1, origin })).rejects.toThrow()
    await expect(service.prepare({ name: 'CON.txt', size: 1, origin })).rejects.toThrow()
    await expect(service.prepare({ name: 'big', size: 101, origin })).rejects.toThrow()
    disable()
    expect((await fetch(url, { headers: { Origin: origin } })).status).toBe(403)
  })

  it('cleans partial uploads and revokes outstanding tickets', async () => {
    const { service, dir } = await setup()
    const url = await prepare(service)
    const response = await fetch(url, { method: 'POST', headers: { Origin: origin }, body: 'hi' })
    expect(response.status).toBe(500)
    expect(await fs.readdir(dir)).toEqual([])
    const pending = await prepare(service)
    service.close()
    await expect(fetch(pending)).rejects.toThrow()
  })

  it('handles simultaneous same-name deliveries with unique final paths', async () => {
    const { service, dir } = await setup()
    const urls = await Promise.all([prepare(service), prepare(service)])
    const responses = await Promise.all(
      urls.map((url) =>
        fetch(url, {
          method: 'POST',
          headers: { Origin: origin },
          body: 'hello',
        }),
      ),
    )
    expect(responses.every((response) => response.status === 200)).toBe(true)
    expect((await fs.readdir(dir)).filter((name) => name.endsWith('.txt'))).toHaveLength(2)
  })

  it('cancels an in-flight transfer: aborts the socket, drops the temp file and revokes the ticket', async () => {
    const { service, dir, events, activity } = await setup()
    const offer = await service.prepare({ name: '大文件.bin', size: 64, origin })
    const server = (service as unknown as { server: Server }).server
    const address = server.address() as AddressInfo
    const url = `http://127.0.0.1:${address.port}/receive?token=${offer.token}`

    // 慢速上传体：让传输停在途中，等我们叫停它
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-1'))
        await new Promise((resolve) => setTimeout(resolve, 400))
        controller.enqueue(new TextEncoder().encode('chunk-2'))
        await new Promise((resolve) => setTimeout(resolve, 2000))
        controller.close()
      },
    })
    const pending = fetch(url, {
      method: 'POST',
      headers: { Origin: origin },
      body,
      duplex: 'half',
    }).catch(() => undefined)

    // 传输登记上来了才能取消
    await waitFor(() => activity.list().length === 1)
    const id = activity.list()[0]!.id
    expect(activity.cancel(id)).toBe(true)

    await pending
    // 终态是「已取消」，不是「失败」
    await waitFor(() => events.some((event) => event.startsWith('finish:')))
    expect(events.at(-1)).toBe('finish:progress:false:true')
    expect(activity.list()[0]).toMatchObject({ state: 'cancelled' })

    // 半截临时文件已清理
    await waitFor(async () => (await fs.readdir(dir)).length === 0)
    expect(await fs.readdir(dir)).toEqual([])

    // 票据作废：同一个 token 不能再写一次
    expect((await fetch(url, { headers: { Origin: origin } })).status).toBe(403)
  })

  it('reports progress and finishes the card on both success and failure', async () => {
    const { service, events } = await setup()
    const url = await prepare(service)
    const response = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin },
      body: 'hello',
    })
    expect(response.status).toBe(200)
    expect(events[0]).toBe('start:报告.txt:5')
    expect(events).toContain('update:5/5')
    // 回执先于服务端 finally 到达客户端：等收尾事件落账再断言
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events.at(-1)).toBe('finish:progress:true:false')

    const incomplete = await prepare(service)
    const failed = await fetch(incomplete, {
      method: 'POST',
      headers: { Origin: origin },
      body: 'hi',
    })
    expect(failed.status).toBe(500)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events.at(-1)).toBe('finish:progress:false:false')
  })
})
