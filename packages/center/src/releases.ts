/**
 * Center 自托管客户端更新产物（docs/09 §10）。
 *
 * 上传先进入 staging，只有 latest.yml、安装包与 blockmap 三者齐全且 sha512 / size 对齐时
 * 才原子切换 index。公开路由只读取当前 index 中列出的文件。
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import { basename, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { CENTER_RELEASE_NOTES_MAX } from '@aurora/shared'
import type { CenterReleaseFileInfo, CenterReleaseInfo, Logger } from '@aurora/shared'
import { JsonStore } from './store.js'

export interface ReleasePublishOptions {
  /**
   * Markdown 更新说明。字段缺省时：同版本重传保留已有说明，新版本不继承旧说明；
   * 显式空串表示清空；超过上限或非字符串拒绝发布。
   */
  releaseNotes?: string
}

interface ReleaseIndex {
  version: 1
  current?: CenterReleaseInfo
}

export interface ReleaseStoreOptions {
  dataDir: string
  logger?: Logger
  maxBytes?: number
}

export const MAX_MANIFEST_BYTES = 1024 * 1024
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024

export class ReleaseStore {
  private readonly root: string
  private readonly filesRoot: string
  private readonly stagingRoot: string
  private readonly indexStore: JsonStore<ReleaseIndex>
  private readonly maxBytes: number
  private index: ReleaseIndex = { version: 1 }

  constructor(options: ReleaseStoreOptions) {
    this.root = join(options.dataDir, 'releases')
    this.filesRoot = join(this.root, 'files')
    this.stagingRoot = join(this.root, '.staging')
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.indexStore = new JsonStore<ReleaseIndex>(
      join(this.root, 'index.json'),
      () => ({ version: 1 }),
      options.logger,
    )
  }

  async init(): Promise<void> {
    await fs.mkdir(this.filesRoot, { recursive: true })
    await fs.mkdir(this.stagingRoot, { recursive: true })
    this.index = await this.indexStore.load()
  }

  current(): CenterReleaseInfo | undefined {
    return this.index.current === undefined ? undefined : structuredClone(this.index.current)
  }

  /**
   * 暂存一个发布文件（**流式写盘**，不把整份 body 读进内存）。
   *
   * 安装包是发布链路里唯一的大请求（数百 MB）：整块读进内存会在小内存宿主机上把
   * Center 顶到 OOM（docs/09 §10「大文件上传的传输层约束」）。这里先写临时文件、
   * 写完再 `rename` 进暂存区，半截文件（`.part-*`）不会被 `publish` 看见。
   * 上限在流式写入时兜底，不信任 `Content-Length`。返回实际写入字节数。
   */
  async stageStream(name: string, content: Readable): Promise<number> {
    if (!isAllowedReleaseFile(name)) throw new Error('不允许的发布文件名')
    await fs.mkdir(this.stagingRoot, { recursive: true })
    const target = join(this.stagingRoot, name)
    const temp = `${target}.part-${randomBytes(4).toString('hex')}`
    let size = 0
    const limiter = new ByteLimit(
      name === 'latest.yml' ? Math.min(this.maxBytes, MAX_MANIFEST_BYTES) : this.maxBytes,
      (count) => {
        size = count
      },
    )
    try {
      await pipeline(content, limiter, createWriteStream(temp))
      await fs.rename(temp, target)
      return size
    } catch (error) {
      await fs.rm(temp, { force: true })
      throw error
    }
  }

  /** 暂存一个已经在内存里的小文件（与 `stageStream` 同一条路径，只是来源是 Buffer）。 */
  async stage(name: string, body: Buffer): Promise<void> {
    await this.stageStream(name, Readable.from([body]))
  }

  async publish(options: ReleasePublishOptions = {}): Promise<CenterReleaseInfo> {
    const names = await fs.readdir(this.stagingRoot).catch(() => [])
    const manifestName = names.find((name) => name === 'latest.yml')
    const installerName = names.find((name) => /^Aurora-Setup-\d+\.\d+\.\d+\.exe$/.test(name))
    const blockmapName = names.find((name) =>
      /^Aurora-Setup-\d+\.\d+\.\d+\.exe\.blockmap$/.test(name),
    )
    if (manifestName === undefined || installerName === undefined || blockmapName === undefined) {
      throw new Error('发布需要同时上传 latest.yml、安装包与 blockmap')
    }
    if (blockmapName !== `${installerName}.blockmap`) {
      throw new Error('blockmap 与安装包不匹配')
    }

    const manifestPath = join(this.stagingRoot, manifestName)
    const installerPath = join(this.stagingRoot, installerName)
    const blockmapPath = join(this.stagingRoot, blockmapName)

    if ((await fs.stat(manifestPath)).size > MAX_MANIFEST_BYTES)
      throw new Error('latest.yml 超过 1 MiB')
    const manifest = await fs.readFile(manifestPath, 'utf8')
    const version = yamlScalar(manifest, 'version')
    const entry = yamlFileEntry(manifest)
    if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new Error('latest.yml 缺少合法 version')
    }
    if (entry.url !== installerName) throw new Error('latest.yml 指向的安装包不匹配')

    // 校验与清单生成全部走流式哈希：安装包不再整块读进内存（与上传同理）。
    const installer = await digestFile(installerPath)
    if (entry.size !== installer.size) throw new Error('latest.yml size 与实际安装包不一致')
    if (entry.sha512 !== installer.sha512) throw new Error('latest.yml sha512 与实际安装包不一致')
    const blockmap = await digestFile(blockmapPath)
    const manifestInfo = await digestFile(manifestPath)

    const targetDir = join(this.filesRoot, version)
    const tempDir = join(this.filesRoot, `.publish-${randomBytes(4).toString('hex')}`)
    await fs.mkdir(tempDir, { recursive: true })
    try {
      // 暂存区与 files/ 在同一分区：rename 是 O(1)、不占内存；跨设备时退回 copyFile。
      await moveFile(installerPath, join(tempDir, installerName))
      await moveFile(blockmapPath, join(tempDir, blockmapName))
      await moveFile(manifestPath, join(tempDir, manifestName))
      await fs.rm(targetDir, { recursive: true, force: true })
      await fs.rename(tempDir, targetDir)
    } catch (error) {
      await fs.rm(tempDir, { recursive: true, force: true })
      throw error
    }

    const files: CenterReleaseFileInfo[] = [
      { name: installerName, ...installer, kind: 'installer' },
      { name: blockmapName, ...blockmap, kind: 'blockmap' },
      { name: manifestName, ...manifestInfo, kind: 'manifest' },
    ]
    let releaseNotes: string | undefined
    if (
      Object.prototype.hasOwnProperty.call(options, 'releaseNotes') &&
      options.releaseNotes !== undefined
    ) {
      releaseNotes = normalizeReleaseNotes(options.releaseNotes)
    } else if (this.index.current?.version === version) {
      releaseNotes = this.index.current.releaseNotes
    }
    const info: CenterReleaseInfo = {
      version,
      publishedAt: new Date().toISOString(),
      channel: 'latest',
      files,
      ...(releaseNotes === undefined ? {} : { releaseNotes }),
    }
    this.index = { version: 1, current: info }
    await this.indexStore.save(this.index)
    await fs.rm(this.stagingRoot, { recursive: true, force: true })
    await fs.mkdir(this.stagingRoot, { recursive: true })
    return structuredClone(info)
  }

  /** 当前 index 中某个公开资产的文件路径；未登记文件名返回 undefined。 */
  assetPath(name: string): string | undefined {
    if (basename(name) !== name) return undefined
    const current = this.index.current
    if (current === undefined) return undefined
    if (!current.files.some((file) => file.name === name)) return undefined
    return join(this.filesRoot, current.version, name)
  }
}

function normalizeReleaseNotes(value: unknown): string | undefined {
  if (typeof value !== 'string') throw new Error('releaseNotes 必须是字符串')
  const normalized = value.replace(/\r\n?/g, '\n').trim()
  if (normalized.length > CENTER_RELEASE_NOTES_MAX) {
    throw new Error(`更新说明超过 ${CENTER_RELEASE_NOTES_MAX} 字符上限`)
  }
  return normalized === '' ? undefined : normalized
}

function isAllowedReleaseFile(name: string): boolean {
  return (
    name === 'latest.yml' ||
    /^Aurora-Setup-\d+\.\d+\.\d+\.exe$/.test(name) ||
    /^Aurora-Setup-\d+\.\d+\.\d+\.exe\.blockmap$/.test(name)
  )
}

/** 流式算文件的字节数与 sha512（base64），不把文件读进内存。 */
async function digestFile(path: string): Promise<{ size: number; sha512: string }> {
  const hash = createHash('sha512')
  let size = 0
  const counter = new ByteLimit(Number.MAX_SAFE_INTEGER, (count) => {
    size = count
  })
  await pipeline(createReadStream(path), counter, hash)
  return { size, sha512: hash.digest('base64') }
}

/** 同分区直接 rename；跨设备（EXDEV）退回 copyFile + 删源。 */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await fs.copyFile(from, to)
    await fs.rm(from, { force: true })
  }
}

/** 统计流经字节数、超限时截断的 Transform（截断后由调用方删除半截文件）。 */
class ByteLimit extends Transform {
  private count = 0

  constructor(
    private readonly max: number,
    private readonly onCount: (count: number) => void,
  ) {
    super()
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: (error?: Error) => void): void {
    if (this.count + chunk.length > this.max) {
      done(new Error('发布文件超过大小上限'))
      return
    }
    this.count += chunk.length
    this.onCount(this.count)
    this.push(chunk)
    done()
  }
}

function yamlScalar(text: string, key: string): string | undefined {
  const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(text)
  return match?.[1]?.trim().replace(/^['"]|['"]$/g, '')
}

function yamlFileEntry(text: string): { url?: string; sha512?: string; size?: number } {
  const url = /-\s*url:\s*(.+)$/m.exec(text)?.[1]?.trim()
  const sha512 = /^\s*sha512:\s*(.+)$/m.exec(text)?.[1]?.trim()
  const rawSize = /^\s*size:\s*(\d+)\s*$/m.exec(text)?.[1]
  return {
    url,
    sha512,
    ...(rawSize === undefined ? {} : { size: Number(rawSize) }),
  }
}
