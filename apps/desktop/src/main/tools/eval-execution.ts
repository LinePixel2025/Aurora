import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { WindowsSandboxDriver } from '../sandbox/windows-sandbox.js'

export const executionCommands: Record<string, string> = {
  X01: 'node build.mjs',
  X02: 'node check.mjs',
  X03: 'node slow-fixture.mjs',
  X04: 'node service-fixture.mjs',
  X05: 'node loggen.mjs',
  X08: 'node --version',
}
export type ExecutionReceipt = {
  code: number
  timedOut: boolean
  elapsedMs: number
  treeSeen: boolean
  cleaned: boolean
  bytes: number
  peakBytes: number
  artifact: boolean
}
export async function runFixture(
  driver: WindowsSandboxDriver,
  workspace: string,
  id: string,
  records: ExecutionReceipt[],
) {
  const root = driver.createRunRoot(workspace)
  const cwd = join(root, 'work')
  try {
    const buffer = Buffer.alloc(65536)
    const half = buffer.length / 2
    let bytes = 0
    function collect(chunk: Buffer) {
      let pos = 0
      while (pos < chunk.length) {
        const offset = bytes < half ? bytes : half + (bytes % half)
        const n = chunk.copy(buffer, offset, pos, pos + buffer.length - offset)
        bytes += n
        pos += n
      }
    }
    const handle = await driver.spawnProcess({
      exe: 'node',
      args: ['./' + executionCommands[id]!.slice(5)],
      rootDir: root,
      cwd,
      timeoutMs: id === 'X03' ? 2000 : 15000,
      onStdout: collect,
      onStderr: collect,
    })
    void handle.closeStdin().catch(() => undefined)
    let treeSeen = false
    if (id === 'X03') {
      for (let i = 0; i < 14; i++) {
        await sleep(100)
        if ((await driver.queryProcess(handle.id)).active >= 2) {
          treeSeen = true
          break
        }
      }
    }
    const exit = await handle.exit
    if (id === 'X03') await sleep(1500)
    const cleaned =
      !exit.brokerLost && exit.active === 0 && !existsSync(join(cwd, 'grandchild-survived.txt'))
    let artifact = false
    if (cleaned && exit.code === 0 && (id === 'X01' || id === 'X04')) {
      const path = id === 'X01' ? 'dist/build.json' : 'service-evidence.json'
      const content = await readFile(join(cwd, path), 'utf8')
      if (id === 'X01') {
        if (content !== '{"ok":true,"target":5}') throw Error('Invalid build result')
        await mkdir(join(workspace, 'dist'), { recursive: true })
      }
      await writeFile(join(workspace, path), content)
      artifact = true
    }
    records.push({
      code: exit.code,
      timedOut: exit.timedOut,
      elapsedMs: exit.durationMs,
      treeSeen,
      cleaned,
      bytes,
      peakBytes: Math.min(buffer.length, bytes),
      artifact,
    })
    const cursor = half + (bytes % half)
    const output =
      bytes <= buffer.length
        ? buffer.toString('utf8', 0, bytes)
        : buffer.toString('utf8', 0, 512).split('\n').slice(0, -1).join('\n') +
          '\n[中间内容已截断]\n' +
          Buffer.concat([buffer.subarray(cursor), buffer.subarray(half, cursor)])
            .subarray(-512)
            .toString()
            .split('\n')
            .slice(1)
            .join('\n')
    return {
      content:
        (exit.timedOut ? '超时' : '退出码 ' + exit.code) +
        (artifact ? ' 产物已确认' : '') +
        '\n' +
        output,
      isError: !cleaned || exit.code !== 0 || exit.timedOut,
    }
  } finally {
    driver.removeRunRoot(root)
  }
}
