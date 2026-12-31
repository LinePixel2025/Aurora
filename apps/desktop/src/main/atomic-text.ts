import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const pending = new Map<string, Promise<void>>()

export async function writeTextAtomic(
  file: string,
  payload: string,
  createParent = false,
): Promise<void> {
  const prior = pending.get(file)
  const current = (async () => {
    await prior?.catch(() => undefined)
    if (createParent) await mkdir(dirname(file), { recursive: true })
    await replaceText(file, payload)
  })()
  pending.set(file, current)
  try {
    await current
  } finally {
    if (pending.get(file) === current) pending.delete(file)
  }
}

async function replaceText(file: string, payload: string) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temp, payload, { encoding: 'utf8', flag: 'wx' })
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(temp, file)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY'))
          throw error
        await delay(20 * 2 ** attempt)
      }
    }
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}
