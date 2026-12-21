import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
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

it('限制上传和外部暂存的清单大小', async () => {
  const store = await makeStore()
  const large = Buffer.alloc(1024 * 1024 + 1)
  await expect(store.stage('latest.yml', large)).rejects.toThrow('上限')
  await stageRelease(store, '1.2.3')
  await writeFile(join(dirs[0]!, 'releases', '.staging', 'latest.yml'), large)
  await expect(store.publish()).rejects.toThrow('1 MiB')
  expect(store.current()).toBeUndefined()
})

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

/**
 * 流式暂存（docs/09 §10「大文件上传的传输层约束」）：安装包不再整块读进内存，
 * 半截文件（`.part-*`）不能被 `publish` 看见，超限要在写盘途中截断并清场。
 */
describe('Center Release 存储 · 流式暂存', () => {
  async function makeStreamStore(maxBytes?: number) {
    const dir = await mkdtemp(join(tmpdir(), 'aurora-center-release-stream-'))
    dirs.push(dir)
    const store = new ReleaseStore({
      dataDir: dir,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    })
    await store.init()
    return { store, staging: join(dir, 'releases', '.staging') }
  }

  /** 分片吐出，模拟网络流（而不是一次性给整块 Buffer） */
  function chunked(body: Buffer): Readable {
    return Readable.from([body.subarray(0, 3), body.subarray(3)])
  }

  it('分片流式暂存后照常发布，产物哈希与 size 正确', async () => {
    const { store, staging } = await makeStreamStore()
    const installer = Buffer.from('stream-installer-payload')
    const blockmap = Buffer.from('stream-blockmap-payload')
    const sha512 = createHash('sha512').update(installer).digest('base64')
    const manifest = [
      'version: 2.0.0',
      'files:',
      '  - url: Aurora-Setup-2.0.0.exe',
      `    sha512: ${sha512}`,
      `    size: ${installer.byteLength}`,
      '',
    ].join('\n')

    expect(await store.stageStream('Aurora-Setup-2.0.0.exe', chunked(installer))).toBe(
      installer.byteLength,
    )
    await store.stageStream('Aurora-Setup-2.0.0.exe.blockmap', chunked(blockmap))
    await store.stageStream('latest.yml', chunked(Buffer.from(manifest)))

    const current = await store.publish()
    expect(current.version).toBe('2.0.0')
    const installerInfo = current.files.find((file) => file.kind === 'installer')
    expect(installerInfo?.sha512).toBe(sha512)
    expect(installerInfo?.size).toBe(installer.byteLength)
    // 发布后暂存区清空（含任何残留的临时文件）
    expect(await readdir(staging)).toEqual([])
  })

  it('超限在写盘途中截断，不留半截文件', async () => {
    const { store, staging } = await makeStreamStore(8)
    await expect(
      store.stageStream('latest.yml', Readable.from([Buffer.from('0123456789')])),
    ).rejects.toThrow(/上限/)
    expect(await readdir(staging)).toEqual([])
    expect(store.current()).toBeUndefined()
  })

  it('非法文件名直接拒绝', async () => {
    const { store, staging } = await makeStreamStore()
    await expect(store.stageStream('../evil', Readable.from([Buffer.from('x')]))).rejects.toThrow(
      /不允许/,
    )
    expect(await readdir(staging)).toEqual([])
  })

  it('暂存区里残留的 .part 半截文件不会被 publish 误认', async () => {
    const { store, staging } = await makeStreamStore()
    await stageRelease(store, '1.2.3')
    await writeFile(join(staging, 'Aurora-Setup-1.2.3.exe.part-abcd'), 'partial')
    const current = await store.publish()
    expect(current.version).toBe('1.2.3')
    expect(store.assetPath('Aurora-Setup-1.2.3.exe.part-abcd')).toBeUndefined()
  })
})
