import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BrowserWindow } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { createNoopLogger } from '@aurora/shared'
import { TerminalService } from '../terminal-service.js'
export function manualProbe(directory: string) {
  const owner = new BrowserWindow({ show: false })
  const terminal = new TerminalService({
    logger: createNoopLogger(),
    rootOf: () => directory,
    shellOf: () => 'cmd',
  })
  const marker = randomUUID()
  const { terminalId } = terminal.create(owner.webContents.id, 'fixture-manual')
  terminal.input(terminalId, 'set AURORA_LAB_ID=' + marker + '\r')
  let seq = 0
  return {
    async read() {
      const file = 'heartbeat-' + ++seq + '.txt'
      terminal.input(terminalId, 'echo %AURORA_LAB_ID% >' + file + '\r')
      for (let n = 0; n < 100; n++) {
        const data = await readFile(join(directory, file), 'utf8').catch(() => '')
        if (data.trim() === marker) return createHash('sha256').update(data).digest('hex')
        await sleep(50)
      }
      throw Error('Manual terminal unresponsive')
    },
    close() {
      terminal.dispose()
      owner.destroy()
    },
  }
}
