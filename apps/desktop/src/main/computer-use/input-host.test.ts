import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createNoopLogger } from '@aurora/shared'
import { ComputerUseInputHost } from './input-host.js'
import { windowsComputerUseHostScript } from './win-host-script.js'

it('marks the complete input host as UTF-8 for Windows PowerShell 5.1 without starting it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aurora-encoding-'))
  try {
    const host = new ComputerUseInputHost({
      dir,
      logger: createNoopLogger(),
      supported: true,
      spawnImpl() {
        throw Error('probe before spawn')
      },
    })
    await expect(host.ensureReady()).rejects.toThrow('probe before spawn')
    const data = await readFile(join(dir, 'win-host.ps1'))
    expect(data.subarray(0, 3).toString('hex')).toBe('efbbbf')
    expect(data.subarray(3).toString('utf8')).toBe(windowsComputerUseHostScript())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
