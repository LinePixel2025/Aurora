import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { LanTransfer } from './lan-transfer.js'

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
}> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aurora-lan-test-'))
  dirs.push(dir)
  let enabled = true
  const events: string[] = []
  const service = new LanTransfer({
    enabled: () => enabled,
    maxBytes: () => 100,
    targetDir: dir,
    received: () => {},
    progress: {
      start: (name, size) => {
        events.push(`start:${name}:${size}`)
        return 'progress'
      },
      update: (_id, { receivedBytes, totalBytes }) => {
        events.push(`update:${receivedBytes}/${totalBytes}`)
      },
      finish: (id, { ok }) => {
        events.push(`finish:${id}:${ok}`)
      },
    },
  })
  services.push(service)
  return {
    service,
    dir,
    events,
    disable: () => {
      enabled = false
    },
  }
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
    expect(events.at(-1)).toBe('finish:progress:true')

    const incomplete = await prepare(service)
    const failed = await fetch(incomplete, {
      method: 'POST',
      headers: { Origin: origin },
      body: 'hi',
    })
    expect(failed.status).toBe(500)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events.at(-1)).toBe('finish:progress:false')
  })
})
