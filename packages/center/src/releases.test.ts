import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CENTER_RELEASE_NOTES_MAX } from '@aurora/shared'
import { ReleaseStore } from './releases.js'

const dirs: string[] = []

async function makeStore() {
  const dir = await mkdtemp(join(tmpdir(), 'aurora-center-release-'))
  dirs.push(dir)
  const store = new ReleaseStore({ dataDir: dir })
  await store.init()
  return store
}

async function stageRelease(store: ReleaseStore, version: string, tag = version): Promise<void> {
  const installer = Buffer.from(`fake-installer-${tag}`)
  const blockmap = Buffer.from(`fake-blockmap-${tag}`)
  const sha512 = createHash('sha512').update(installer).digest('base64')
  const manifest = [
    `version: ${version}`,
    'files:',
    `  - url: Aurora-Setup-${version}.exe`,
    `    sha512: ${sha512}`,
    `    size: ${installer.byteLength}`,
    '',
  ].join('\n')
  await store.stage(`Aurora-Setup-${version}.exe`, installer)
  await store.stage(`Aurora-Setup-${version}.exe.blockmap`, blockmap)
  await store.stage('latest.yml', Buffer.from(manifest))
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Center Release 存储', () => {
  it('校验 latest.yml 与安装包并原子切换 latest', async () => {
    const store = await makeStore()
    const installer = Buffer.from('fake-installer')
    const blockmap = Buffer.from('fake-blockmap')
    const sha512 = createHash('sha512').update(installer).digest('base64')
    const manifest = [
      'version: 1.2.3',
      'files:',
      '  - url: Aurora-Setup-1.2.3.exe',
      `    sha512: ${sha512}`,
      `    size: ${installer.byteLength}`,
      '',
    ].join('\n')
    await store.stage('Aurora-Setup-1.2.3.exe', installer)
    await store.stage('Aurora-Setup-1.2.3.exe.blockmap', blockmap)
    await store.stage('latest.yml', Buffer.from(manifest))
    const current = await store.publish()
    expect(current.version).toBe('1.2.3')
    expect(store.assetPath('Aurora-Setup-1.2.3.exe')).toBeDefined()
    expect(store.current()?.files).toHaveLength(3)
  })

  it('sha512 不匹配时拒绝发布；路径穿越资产不可读', async () => {
    const store = await makeStore()
    const installer = Buffer.from('fake')
    await store.stage('Aurora-Setup-1.2.3.exe', installer)
    await store.stage('Aurora-Setup-1.2.3.exe.blockmap', Buffer.from('x'))
    await store.stage(
      'latest.yml',
      Buffer.from(
        'version: 1.2.3\nfiles:\n  - url: Aurora-Setup-1.2.3.exe\n    sha512: bad\n    size: 4\n',
      ),
    )
    await expect(store.publish()).rejects.toThrow(/sha512/)
    expect(store.assetPath('../latest.yml')).toBeUndefined()
  })

  it('更新说明归一化、超限拒绝，并随当前记录保留', async () => {
    const store = await makeStore()
    await stageRelease(store, '1.2.3')
    const current = await store.publish({ releaseNotes: '  ## 更新\r\n- 第一项  ' })
    expect(current.releaseNotes).toBe('## 更新\n- 第一项')
    expect(store.current()?.releaseNotes).toBe('## 更新\n- 第一项')

    await stageRelease(store, '1.2.3', 'reupload')
    const preserved = await store.publish()
    expect(preserved.releaseNotes).toBe('## 更新\n- 第一项')

    await stageRelease(store, '1.2.3', 'reupload-2')
    const cleared = await store.publish({ releaseNotes: '   ' })
    expect(cleared.releaseNotes).toBeUndefined()

    await stageRelease(store, '1.2.3')
    await store.publish({ releaseNotes: '同版本说明' })
    await stageRelease(store, '1.2.4')
    const next = await store.publish()
    expect(next.version).toBe('1.2.4')
    expect(next.releaseNotes).toBeUndefined()

    await stageRelease(store, '1.2.5')
    await expect(
      store.publish({ releaseNotes: 'a'.repeat(CENTER_RELEASE_NOTES_MAX + 1) }),
    ).rejects.toThrow(/上限/)
    expect(store.current()?.version).toBe('1.2.4')
  }, 20_000)
})
