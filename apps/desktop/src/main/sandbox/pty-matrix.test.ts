import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWindowsSandboxDriver, type WindowsSandboxDriver } from './windows-sandbox.js'
import { writeFileSync } from 'node:fs'
import { probePtySupportMatrix } from './pty-matrix.js'

const drivers: WindowsSandboxDriver[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const d of drivers.splice(0)) await d.dispose()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe.skipIf(process.platform !== 'win32')('T06.5 隔离 PTY 支持矩阵', () => {
  it('实测两种 ConPTY 隔离组合的 PTY 支持矩阵，未通过组合明确拒绝且无宿主回落', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'aurora-pty-matrix-'))
    dirs.push(baseDir)
    const driver = createWindowsSandboxDriver({ baseDir })
    drivers.push(driver)
    const req = createRequire(join(process.cwd(), 'apps', 'desktop', 'package.json'))
    const nodePtyDir = dirname(req.resolve('@lydell/node-pty'))
    const matrix = await probePtySupportMatrix(driver, nodePtyDir)
    if (process.env['AURORA_PTY_MATRIX_OUT']) {
      writeFileSync(
        process.env['AURORA_PTY_MATRIX_OUT'],
        JSON.stringify(matrix, null, 2) + '\n',
        'utf8',
      )
    }
    process.stdout.write(`PTY_MATRIX ${JSON.stringify(matrix)}\n`)
    expect(matrix.entries.length).toBe(2)
    for (const item of matrix.entries) {
      expect(typeof item.supported).toBe('boolean')
      expect(typeof item.detail).toBe('string')
      expect(item.detail.length).toBeGreaterThan(0)
      if (!item.supported) expect(item.rounds).toBeLessThan(2)
    }
    expect(matrix.supported).toBe(matrix.entries.some((e) => e.supported))
  }, 60_000)
})
