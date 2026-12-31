import { createHash } from 'node:crypto'
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import type { WorkspaceGit, WorktreeRecord } from './worktree-service.js'

const MAX_FILES = 20_000
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 96 * 1024 * 1024

export interface WorkspaceContent {
  version: string
  files: ReadonlyMap<string, string | null>
}

export async function readWorkspaceContent(
  record: WorktreeRecord,
  git: WorkspaceGit,
): Promise<WorkspaceContent> {
  if (relative(record.root, await realpath(record.root)) !== '')
    throw new Error('独立工作区的真实路径已变化。')
  const head = (await git(record.root, ['rev-parse', '--verify', 'HEAD'])).trim()
  const paths = [
    ...new Set(
      (await git(record.root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']))
        .split('\0')
        .filter(Boolean),
    ),
  ].sort()
  if (paths.length > MAX_FILES) throw new Error('工作区文件数量超过核验上限。')
  const files = new Map<string, string | null>()
  let bytes = 0
  for (let i = 0; i < paths.length; i += 16) {
    const group = await Promise.all(
      paths
        .slice(i, i + 16)
        .map(async (path) => ({ path, file: await readWorkspaceFile(record.root, path) })),
    )
    for (const { path, file } of group) {
      files.set(path, file ? createHash('sha256').update(file).digest('hex') : null)
      bytes += file?.length ?? 0
      if (bytes > MAX_TOTAL_BYTES) throw new Error('工作区文件体积超过核验上限。')
    }
  }
  return {
    version: createHash('sha256')
      .update(JSON.stringify([record.id, record.base, head, [...files]]))
      .digest('hex'),
    files,
  }
}

export async function materializeVerificationInputs(
  record: WorktreeRecord,
  snapshot: WorkspaceContent,
  destination: string,
): Promise<void> {
  for (const [path, expected] of snapshot.files) {
    if (expected === null) continue
    const bytes = await readWorkspaceFile(record.root, path)
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== expected) {
      throw new Error('核验输入版本已变化。')
    }
    const target = join(destination, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes, { flag: 'wx' })
  }
}

export async function readWorkspaceFile(root: string, path: string): Promise<Buffer | undefined> {
  if (
    isAbsolute(path) ||
    path
      .split('/')
      .some(
        (part) =>
          part === '' ||
          part === '.' ||
          part === '..' ||
          part.toLowerCase() === '.git' ||
          part.includes('\\') ||
          part.includes(':'),
      )
  ) {
    throw new Error('工作区文件路径不可核验。')
  }
  const target = join(root, path)
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!info) return undefined
  if (
    !info.isFile() ||
    info.size > MAX_FILE_BYTES ||
    relative(target, await realpath(target)) !== ''
  ) {
    throw new Error('工作区含无法核验的链接、非普通文件或大文件。')
  }
  const handle = await open(target, 'r')
  try {
    const current = await handle.stat()
    if (
      !current.isFile() ||
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      current.size !== info.size
    ) {
      throw new Error('核验期间工作区文件已变化。')
    }
    const bytes = Buffer.allocUnsafe(info.size + 1)
    let total = 0
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total)
      if (!bytesRead) break
      total += bytesRead
    }
    const end = await lstat(target)
    if (
      info.size !== total ||
      end.mtimeMs !== info.mtimeMs ||
      end.ctimeMs !== info.ctimeMs ||
      end.ino !== info.ino ||
      relative(target, await realpath(target)) !== ''
    ) {
      throw new Error('核验期间工作区文件已变化。')
    }
    return bytes.subarray(0, total)
  } finally {
    await handle.close()
  }
}
