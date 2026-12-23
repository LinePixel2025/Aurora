/**
 * Center 远程项目目录浏览与新建文件夹（docs/12 §6.3 `project.browse` / `project.mkdir`）。
 *
 * 纯 Node、不 import Electron，便于独立单测；connector 负责 `allowRemoteSession` 闸门。
 * 只列子目录、不读文件正文；只创建空目录、不执行任何脚本。
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CenterDirectoryEntry, CenterDirectoryListing } from '@aurora/shared'

export const MAX_BROWSE_ENTRIES = 500
const MAX_PATH_LENGTH = 2048

export interface ProjectFsError {
  ok: false
  code: string
}

function asCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ENOENT') return 'E_NOT_FOUND'
  if (code === 'ENOTDIR') return 'E_NOT_DIRECTORY'
  if (code === 'EACCES' || code === 'EPERM') return 'E_FORBIDDEN_PATH'
  return 'E_IO'
}

function isAbsoluteAnyPlatform(value: string): boolean {
  return path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/** Windows 盘符根（`D:\` 的 parent 仍是自身，不应显示「上一级」） */
function parentOf(target: string): string | undefined {
  const parent = path.dirname(target)
  if (parent === target) return undefined
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}\\`
  return parent
}

async function listWindowsDrives(): Promise<string[]> {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
  const checks = await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:\\`
      try {
        const stat = await fs.stat(root)
        return stat.isDirectory() ? root : undefined
      } catch {
        return undefined
      }
    }),
  )
  return checks.filter((item): item is string => item !== undefined)
}

export async function browseClientDirectory(
  rawPath?: unknown,
): Promise<{ ok: true; data: CenterDirectoryListing } | ProjectFsError> {
  if (rawPath !== undefined && typeof rawPath !== 'string') {
    return { ok: false, code: 'E_INVALID_ARGUMENT' }
  }
  const requested = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (requested.length > MAX_PATH_LENGTH) return { ok: false, code: 'E_INVALID_ARGUMENT' }

  const windows = process.platform === 'win32'
  if (requested === '') {
    if (windows) {
      const drives = await listWindowsDrives()
      return {
        ok: true,
        data: {
          path: '',
          drives,
          entries: drives.map((drive) => ({ name: drive, path: drive })),
        },
      }
    }
    return browseClientDirectory(os.homedir())
  }
  if (!isAbsoluteAnyPlatform(requested)) return { ok: false, code: 'E_INVALID_ARGUMENT' }

  const target = path.resolve(requested)
  let stat
  try {
    stat = await fs.stat(target)
  } catch (error) {
    return { ok: false, code: asCode(error) }
  }
  if (!stat.isDirectory()) return { ok: false, code: 'E_NOT_DIRECTORY' }

  let dirents
  try {
    dirents = await fs.readdir(target, { withFileTypes: true })
  } catch (error) {
    return { ok: false, code: asCode(error) }
  }
  const entries: CenterDirectoryEntry[] = []
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    if (dirent.name.startsWith('.')) continue
    entries.push({ name: dirent.name, path: path.join(target, dirent.name) })
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  const truncated = entries.length > MAX_BROWSE_ENTRIES
  const visible = truncated ? entries.slice(0, MAX_BROWSE_ENTRIES) : entries
  const parent = parentOf(target)
  const drives = windows && parent === undefined ? await listWindowsDrives() : undefined
  return {
    ok: true,
    data: {
      path: target,
      ...(parent === undefined ? {} : { parent }),
      ...(drives === undefined ? {} : { drives }),
      entries: visible,
    },
  }
}

export async function mkdirClientDirectory(
  parent: unknown,
  name: unknown,
): Promise<{ ok: true; data: { path: string } } | ProjectFsError> {
  if (typeof parent !== 'string' || typeof name !== 'string') {
    return { ok: false, code: 'E_INVALID_ARGUMENT' }
  }
  const parentPath = parent.trim()
  const folderName = name.trim()
  if (
    parentPath === '' ||
    parentPath.length > MAX_PATH_LENGTH ||
    !isAbsoluteAnyPlatform(parentPath)
  ) {
    return { ok: false, code: 'E_INVALID_ARGUMENT' }
  }
  if (
    folderName === '' ||
    folderName.length > 120 ||
    folderName === '.' ||
    folderName === '..' ||
    /[\\/:*?"<>|]/.test(folderName) ||
    [...folderName].some((char) => char.charCodeAt(0) < 32) ||
    /[. ]$/.test(folderName)
  ) {
    return { ok: false, code: 'E_INVALID_ARGUMENT' }
  }

  try {
    const parentStat = await fs.stat(parentPath)
    if (!parentStat.isDirectory()) return { ok: false, code: 'E_NOT_DIRECTORY' }
  } catch (error) {
    return { ok: false, code: asCode(error) }
  }

  const target = path.join(path.resolve(parentPath), folderName)
  try {
    await fs.mkdir(target)
  } catch (error) {
    if ((error as { code?: string })?.code === 'EEXIST') {
      try {
        const existing = await fs.stat(target)
        if (!existing.isDirectory()) return { ok: false, code: 'E_NOT_DIRECTORY' }
      } catch (statError) {
        return { ok: false, code: asCode(statError) }
      }
    } else {
      return { ok: false, code: asCode(error) }
    }
  }
  return { ok: true, data: { path: target } }
}
