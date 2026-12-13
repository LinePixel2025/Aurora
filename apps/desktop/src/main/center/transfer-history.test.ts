import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createNoopLogger } from '@aurora/shared'
import { CenterFileTransferStore } from './transfer-history.js'

const roots: string[] = []

async function tempFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'aurora-transfer-history-'))
  roots.push(root)
  return join(root, 'center-file-transfers.json')
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('CenterFileTransferStore', () => {
  it('持久化上传 / 接收记录并按完成时间倒序返回', async () => {
    const file = await tempFile()
    let time = Date.parse('2026-12-12T08:00:00.000Z')
    const changed: string[] = []
    const store = new CenterFileTransferStore({
      file,
      logger: createNoopLogger(),
      writeDebounceMs: 0,
      now: () => new Date((time += 1_000)),
      onChanged: (record) => changed.push(record.name),
    })

    await store.append({
      direction: 'upload',
      transport: 'relay',
      name: '课程表.xlsx',
      size: 2048,
      fileId: 'f-upload',
      path: 'D:\\资料\\课程表.xlsx',
      note: '发给 Center',
    })
    await store.append({
      direction: 'download',
      transport: 'lan',
      name: '作业.pdf',
      size: 4096,
      path: 'C:\\Users\\Aurora\\Downloads\\作业.pdf',
    })
    await store.flush()

    const listed = await store.list()
    expect(listed.map((item) => item.name)).toEqual(['作业.pdf', '课程表.xlsx'])
    expect(listed[1]).toMatchObject({
      direction: 'upload',
      transport: 'relay',
      fileId: 'f-upload',
      note: '发给 Center',
    })
    expect(changed).toEqual(['课程表.xlsx', '作业.pdf'])

    const reloaded = new CenterFileTransferStore({
      file,
      logger: createNoopLogger(),
      writeDebounceMs: 0,
    })
    expect(await reloaded.list()).toHaveLength(2)
  })

  it('clear() 清空账本并立即落盘；重复调用幂等', async () => {
    const file = await tempFile()
    let cleared = 0
    const store = new CenterFileTransferStore({
      file,
      logger: createNoopLogger(),
      writeDebounceMs: 0,
      onCleared: () => {
        cleared += 1
      },
    })
    await store.append({
      direction: 'upload',
      transport: 'relay',
      name: '课程表.xlsx',
      size: 2048,
    })
    await store.append({
      direction: 'download',
      transport: 'lan',
      name: '作业.pdf',
      size: 4096,
    })

    expect(await store.clear()).toBe(2)
    expect(await store.list()).toEqual([])
    expect(cleared).toBe(1)

    // 已落盘：重新打开是空账本
    const reloaded = new CenterFileTransferStore({
      file,
      logger: createNoopLogger(),
      writeDebounceMs: 0,
    })
    expect(await reloaded.list()).toEqual([])

    // 重复调用幂等：第二次清 0 条，也不再重复通知
    expect(await store.clear()).toBe(0)
    expect(cleared).toBe(1)
  })

  it('损坏文件备份后重建空账本，不让启动失败', async () => {
    const file = await tempFile()
    await writeFile(file, '{not-json', 'utf8')
    const store = new CenterFileTransferStore({
      file,
      logger: createNoopLogger(),
      writeDebounceMs: 0,
    })

    expect(await store.list()).toEqual([])
    const names = await readdir(dirname(file))
    expect(names.some((name) => name.startsWith('center-file-transfers.json.corrupt-'))).toBe(true)
  })

  it('按 id 读取单条记录', async () => {
    const file = await tempFile()
    const store = new CenterFileTransferStore({
      file,
      logger: createNoopLogger(),
      writeDebounceMs: 0,
    })
    const record = await store.append({
      direction: 'download',
      transport: 'relay',
      name: '报告.docx',
      size: 10,
      fileId: 'f-download',
    })

    expect(await store.find(record.id)).toMatchObject({
      id: record.id,
      fileId: 'f-download',
    })
    expect(await store.find('missing')).toBeUndefined()
  })
})
