import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChangedFileInfo } from '@aurora/shared'
import {
  readWorkspaceContent,
  readWorkspaceFile,
  type WorkspaceContent,
} from './worktree-content.js'
import { formatWorktreeCheck, type CheckResult } from './worktree-verification.js'
import type { WorkspaceGit, WorktreeRecord } from './worktree-service.js'

interface ReviewChange {
  path: string
  file: ChangedFileInfo
  attribution: 'snapshot' | 'pre-existing' | 'unattributed'
}

export interface WorktreeReview {
  version: string
  files: readonly ReviewChange[]
  verification?: CheckResult
}

export async function collectWorktreeReview(input: {
  record: WorktreeRecord
  git: WorkspaceGit
  start?: WorkspaceContent
  snapshotPaths?: ReadonlySet<string>
  check?: CheckResult
}): Promise<WorktreeReview> {
  const { record, git } = input
  const end = await readWorkspaceContent(record, git)
  const options = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '-z']
  const [status, lineCounts, untracked] = await Promise.all([
    git(record.root, [...options, '--name-status', record.base, '--']),
    git(record.root, [...options, '--numstat', record.base, '--']),
    git(record.root, ['ls-files', '-z', '--others', '--exclude-standard']),
  ])
  const counts = new Map(
    lineCounts
      .split('\0')
      .filter(Boolean)
      .map((row) => {
        const first = row.indexOf('\t')
        const second = row.indexOf('\t', first + 1)
        return [row.slice(second + 1), [row.slice(0, first), row.slice(first + 1, second)]] as const
      }),
  )
  const fields = status.split('\0').filter(Boolean)
  const files: ReviewChange[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const kind = fields[i]!
    const path = fields[i + 1]!
    if (!end.files.has(path) && kind !== 'D') throw new Error('改动清单和工作区内容不一致。')
    const lineCount = counts.get(path)
    const binary = lineCount?.[0] === '-'
    const file: ChangedFileInfo = {
      path: join(record.root, path),
      display: path,
      status: binary
        ? 'binary'
        : kind === 'A'
          ? 'created'
          : kind === 'D'
            ? 'deleted'
            : kind === 'M'
              ? 'modified'
              : 'unknown',
      ...(lineCount && !binary
        ? { added: Number(lineCount[0]), removed: Number(lineCount[1]) }
        : {}),
    }
    files.push({ path, file, attribution: attribution(path, input, end) })
  }
  const listed = new Set(files.map(({ path }) => path))
  for (const path of untracked.split('\0').filter(Boolean)) {
    if (listed.has(path)) continue
    const bytes = await readWorkspaceFile(record.root, path)
    if (!bytes || !end.files.has(path)) throw new Error('未跟踪文件在核对期间已变化。')
    const file: ChangedFileInfo = {
      path: join(record.root, path),
      display: path,
      status: bytes.includes(0) ? 'binary' : 'created',
    }
    files.push({ path, file, attribution: attribution(path, input, end) })
  }
  if ((await readWorkspaceContent(record, git)).version !== end.version) {
    throw new Error('工作区在核对期间已变化，请重新生成交付清单。')
  }
  return {
    version: end.version,
    files,
    ...(input.check?.version === end.version && input.check.workspaceId === record.id
      ? { verification: input.check }
      : {}),
  }
}

function attribution(
  path: string,
  input: { start?: WorkspaceContent; snapshotPaths?: ReadonlySet<string> },
  end: WorkspaceContent,
): ReviewChange['attribution'] {
  if (input.start && input.start.files.get(path) === end.files.get(path)) return 'pre-existing'
  if (input.snapshotPaths?.has(path)) return 'snapshot'
  return 'unattributed'
}

export async function writeWorktreeDraft(
  directory: string,
  record: WorktreeRecord,
  review: WorktreeReview,
): Promise<string> {
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${record.id}.md`)
  const temp = `${path}.${randomUUID()}.tmp`
  const status = {
    created: '新增',
    modified: '修改',
    deleted: '删除',
    binary: '二进制',
    oversized: '超限',
    unknown: '待核对',
  } as const
  const source = {
    snapshot: '本轮有写前快照',
    'pre-existing': '开始时已存在',
    unattributed: '来源待核对',
  } as const
  const rows = review.files.map(
    ({ path, file, attribution }) =>
      `| ${markdownCell(path)} | ${status[file.status]} | ${source[attribution]} | ${file.added ?? '—'} | ${file.removed ?? '—'} |`,
  )
  const markdown = [
    '# 独立工作区交付草稿',
    '',
    `- 工作树分支 ${record.branch}`,
    `- Git 基点 ${record.base}`,
    `- 内容版本 ${review.version}`,
    '',
    '## 验证',
    '',
    review.verification
      ? formatWorktreeCheck(review.verification)
      : '当前内容版本尚无有效验证记录。',
    '',
    '## 文件变更',
    '',
    '| 路径 | 状态 | 来源 | 新增行 | 删除行 |',
    '| --- | --- | --- | ---: | ---: |',
    ...rows,
    '',
    '只有标为本轮有写前快照的变更可通过对应快照核对或恢复。',
    '',
  ].join('\n')
  await writeFile(temp, markdown, { encoding: 'utf8', flag: 'wx' })
  await rename(temp, path)
  return path
}

function markdownCell(value: string): string {
  return value.replace(/\r\n|\r|\n|\t/g, ' ').replace(/[\\|`*_<>[\]]/g, '\\$&')
}
