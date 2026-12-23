import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { browseClientDirectory, mkdirClientDirectory } from './project-commands.js'

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'aurora-cmd-test-'))
  dirs.push(dir)
  return dir
}

describe('Center project.browse / project.mkdir', () => {
  it('browse 只列非隐藏子目录并给出父目录，不返回文件', async () => {
    const root = await makeTempDir()
    await mkdir(path.join(root, 'alpha'))
    await mkdir(path.join(root, 'Beta'))
    await mkdir(path.join(root, '.hidden'))
    await writeFile(path.join(root, 'note.txt'), 'hi', 'utf8')

    const result = await browseClientDirectory(root)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.path).toBe(root)
    expect(result.data.parent).toBeTruthy()
    expect(result.data.entries.map((item) => item.name).sort()).toEqual(['Beta', 'alpha'])
    expect(result.data.entries.every((item) => item.path.startsWith(root))).toBe(true)
  })

  it('browse 拒绝相对路径与不存在的目录', async () => {
    expect(await browseClientDirectory('foo/bar')).toMatchObject({ code: 'E_INVALID_ARGUMENT' })
    const root = await makeTempDir()
    expect(await browseClientDirectory(path.join(root, 'missing'))).toMatchObject({
      code: 'E_NOT_FOUND',
    })
    const file = path.join(root, 'a.txt')
    await writeFile(file, 'x', 'utf8')
    expect(await browseClientDirectory(file)).toMatchObject({ code: 'E_NOT_DIRECTORY' })
  })

  it('mkdir 创建目录；重名文件夹复用不覆盖；非法名称拒绝', async () => {
    const root = await makeTempDir()
    const created = await mkdirClientDirectory(root, 'MyProject')
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.data.path).toBe(path.join(root, 'MyProject'))

    await writeFile(path.join(created.data.path, 'keep.txt'), 'untouched', 'utf8')
    const again = await mkdirClientDirectory(root, 'MyProject')
    expect(again).toMatchObject({ ok: true, data: { path: created.data.path } })

    for (const bad of ['', '  ', '.', '..', 'a/b', 'a\\b', 'a:b', 'x'.repeat(121), 'bad.']) {
      expect(await mkdirClientDirectory(root, bad)).toMatchObject({ code: 'E_INVALID_ARGUMENT' })
    }
    expect(await mkdirClientDirectory(path.join(root, 'nope'), 'child')).toMatchObject({
      code: 'E_NOT_FOUND',
    })
  })
})
