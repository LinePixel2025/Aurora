import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryLogger } from '@aurora/shared'
import {
  UpdateNoticeStore,
  decideAutoShow,
  parseUpdateNoticeRecord,
  updateNoticePath,
} from './update-notice.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aurora-update-notice-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('parseUpdateNoticeRecord', () => {
  it('容忍坏值：非对象 / 空串 / 非字符串字段一律丢弃', () => {
    expect(parseUpdateNoticeRecord(null)).toEqual({})
    expect(parseUpdateNoticeRecord('x')).toEqual({})
    expect(parseUpdateNoticeRecord({ seenVersion: '', ignoredVersion: 42 })).toEqual({})
    expect(parseUpdateNoticeRecord({ seenVersion: ' 1.2.3 ', extra: true })).toEqual({
      seenVersion: '1.2.3',
    })
  })
})

describe('decideAutoShow', () => {
  const available = { status: 'available' as const, availableVersion: '1.2.3' }

  it('只有 available 且同版本未 seen / ignored 才自动弹', () => {
    expect(decideAutoShow(available, {})).toBe('1.2.3')
    expect(decideAutoShow(available, { seenVersion: '1.2.3' })).toBeUndefined()
    expect(decideAutoShow(available, { ignoredVersion: '1.2.3' })).toBeUndefined()
    expect(decideAutoShow(available, { seenVersion: '1.2.2', ignoredVersion: '1.2.2' })).toBe(
      '1.2.3',
    )
  })

  it('非 available / 无版本号时不弹', () => {
    expect(decideAutoShow({ status: 'downloading', availableVersion: '1.2.3' }, {})).toBeUndefined()
    expect(decideAutoShow({ status: 'available', availableVersion: undefined }, {})).toBeUndefined()
    expect(decideAutoShow({ status: 'available', availableVersion: '  ' }, {})).toBeUndefined()
  })
})

describe('UpdateNoticeStore', () => {
  it('markSeen 落盘且新实例可读回', async () => {
    const dir = await makeTempDir()
    const logger = createMemoryLogger()
    const store = new UpdateNoticeStore({ userData: dir, logger })
    await store.markSeen('1.2.3')
    const raw = JSON.parse(await readFile(updateNoticePath(dir), 'utf8')) as unknown
    expect(raw).toEqual({ seenVersion: '1.2.3' })

    const reopened = new UpdateNoticeStore({ userData: dir })
    expect(await reopened.shouldAutoShow({ status: 'available', availableVersion: '1.2.3' })).toBe(
      undefined,
    )
    expect(await reopened.shouldAutoShow({ status: 'available', availableVersion: '1.2.4' })).toBe(
      '1.2.4',
    )
  })

  it('acknowledge(ignore) 记 ignoredVersion；稍后只记 seenVersion', async () => {
    const dir = await makeTempDir()
    const store = new UpdateNoticeStore({ userData: dir })
    await store.acknowledge('2.0.0', true)
    expect(store.snapshot()).toEqual({ seenVersion: '2.0.0', ignoredVersion: '2.0.0' })

    const other = new UpdateNoticeStore({ userData: dir })
    await other.acknowledge('2.0.1', false)
    expect(other.snapshot()).toEqual({ seenVersion: '2.0.1', ignoredVersion: '2.0.0' })
  })

  it('记录文件损坏时按空记录重建，不抛错', async () => {
    const dir = await makeTempDir()
    await writeFile(updateNoticePath(dir), '{ not json', 'utf8')
    const store = new UpdateNoticeStore({ userData: dir })
    expect(await store.shouldAutoShow({ status: 'available', availableVersion: '3.0.0' })).toBe(
      '3.0.0',
    )
    await store.markSeen('3.0.0')
    const raw = JSON.parse(await readFile(updateNoticePath(dir), 'utf8')) as unknown
    expect(raw).toEqual({ seenVersion: '3.0.0' })
  })

  it('重复 markSeen 不重复写盘（幂等）', async () => {
    const dir = await makeTempDir()
    const store = new UpdateNoticeStore({ userData: dir })
    await store.markSeen('1.0.0')
    const first = await readFile(updateNoticePath(dir), 'utf8')
    await store.markSeen('1.0.0')
    expect(await readFile(updateNoticePath(dir), 'utf8')).toBe(first)
  })
})
