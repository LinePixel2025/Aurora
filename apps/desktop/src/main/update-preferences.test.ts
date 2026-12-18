import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  UPDATE_PREFERENCES_FILE,
  UpdatePreferencesStore,
  parseUpdatePreferences,
  updatePreferencesPath,
} from './update-preferences.js'

const dirs: string[] = []

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aurora-update-prefs-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('更新偏好存储', () => {
  it('缺失或坏值默认开启；只接受布尔 autoCheck', () => {
    expect(parseUpdatePreferences(undefined)).toEqual({ autoCheck: true })
    expect(parseUpdatePreferences({ autoCheck: false })).toEqual({ autoCheck: false })
    expect(parseUpdatePreferences({ autoCheck: 'no' })).toEqual({ autoCheck: true })
  })

  it('缺失文件默认开启，写入后重新加载保持用户选择', async () => {
    const dir = await makeDir()
    const first = new UpdatePreferencesStore({ userData: dir })
    expect(await first.load()).toEqual({ autoCheck: true })
    expect(await first.setAutoCheck(false)).toEqual({ autoCheck: false })

    const raw = JSON.parse(await readFile(updatePreferencesPath(dir), 'utf8')) as {
      autoCheck: boolean
    }
    expect(raw).toEqual({ autoCheck: false })

    const second = new UpdatePreferencesStore({ userData: dir })
    expect(await second.load()).toEqual({ autoCheck: false })
    expect(await second.setAutoCheck(false)).toEqual({ autoCheck: false })
  })

  it('写盘失败时抛错且内存保持旧值', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, UPDATE_PREFERENCES_FILE), '{bad json', 'utf8')
    const store = new UpdatePreferencesStore({ userData: dir })
    expect(await store.load()).toEqual({ autoCheck: true })
    // 用目录占位制造写盘失败（rename 目标为目录）
    await rm(updatePreferencesPath(dir), { recursive: true, force: true })
    const { mkdir } = await import('node:fs/promises')
    await mkdir(updatePreferencesPath(dir), { recursive: true })
    await expect(store.setAutoCheck(false)).rejects.toBeDefined()
    expect(await store.snapshot()).toEqual({ autoCheck: true })
  })
})
