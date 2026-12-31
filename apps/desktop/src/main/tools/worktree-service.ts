import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export interface WorktreeProject {
  id: string
  root: string
}

export interface WorktreeRecord {
  id: string
  sessionId: string
  projectId: string
  sourceRoot: string
  root: string
  gitCommonDir: string
  base: string
  branch: string
  state: 'creating' | 'active' | 'released'
}

export interface WorktreePreflight {
  head: string
  root: string
  commonDir: string
  status: string
  dirtyEntries: number
  worktreeCount: number
}

export type WorkspaceGit = (root: string, args: readonly string[]) => Promise<string>

/** Use fixed Git subcommands, without a shell, hooks, credentials, or network protocols. */
export function createWorkspaceGit(hooksDir: string): WorkspaceGit {
  return async (root, args) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
    )
    const { stdout } = await exec(
      process.platform === 'win32' ? 'git.exe' : 'git',
      [
        '--no-pager',
        '--no-optional-locks',
        '-C',
        root,
        '-c',
        `core.hooksPath=${hooksDir}`,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        '-c',
        'submodule.recurse=false',
        ...args,
      ],
      {
        env: {
          ...env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
        },
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 30_000,
      },
    )
    return stdout
  }
}

const STATUS_ARGS = [
  'status',
  '--porcelain=v1',
  '-z',
  '--untracked-files=all',
  '--ignore-submodules=all',
] as const

export async function preflightWorktree(
  source: string,
  git: WorkspaceGit,
): Promise<WorktreePreflight> {
  const root = await realpath(source)
  const top = await realpath((await git(root, ['rev-parse', '--show-toplevel'])).trim())
  if (relative(root, top) !== '') throw new Error('独立工作区要求项目绑定 Git 仓库根目录。')
  // Includes, checkout filters and sparse/partial clones can execute code or read another workspace.
  const config = await git(root, ['config', '--local', '--no-includes', '--name-only', '--list'])
  if (
    /^(?:filter\.|include(?:if)?\.|extensions\.|remote\..+\.promisor$|core\.(?:worktree|sparsecheckout))/im.test(
      config,
    )
  ) {
    throw new Error('此仓库使用了独立工作区暂未支持的 Git 配置。')
  }
  const head = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  if (!OBJECT_ID.test(head)) throw new Error('仓库缺少可验证的已提交基点。')
  const tree = await git(root, ['ls-tree', '-r', '-z', head])
  if (tree.split('\0').some((entry) => /^(?:120000|160000) /.test(entry))) {
    throw new Error('此基点含符号链接或子模块，无法安全建立独立工作区。')
  }
  const commonDir = await realpath(
    (await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim(),
  )
  const registration = await git(root, ['worktree', 'list', '--porcelain', '-z'])
  const status = await git(root, STATUS_ARGS)
  if (status.split('\0').some((entry) => /^(?:DD|AU|UD|UA|DU|AA|UU) /.test(entry))) {
    throw new Error('仓库存在未解决的合并冲突。')
  }
  return {
    head,
    root,
    commonDir,
    status,
    dirtyEntries: status.split('\0').filter(Boolean).length,
    worktreeCount: registration.split('\0').filter((field) => field.startsWith('worktree ')).length,
  }
}

interface ServiceOptions {
  directory: string
  projectOf: (sessionId: string) => WorktreeProject | undefined
  isBusy: (sessionId: string) => boolean | Promise<boolean>
  enabled: () => boolean
  git?: WorkspaceGit
}

export class WorktreeService {
  readonly #git: WorkspaceGit
  readonly #records = new Map<string, WorktreeRecord>()
  readonly #verified = new Set<string>()
  readonly #busy = new Set<string>()
  readonly #ledger: string
  readonly #trees: string
  readonly #hooksDir: string

  constructor(private readonly options: ServiceOptions) {
    this.#ledger = join(options.directory, 'ledger')
    this.#trees = join(options.directory, 'trees')
    this.#hooksDir = join(options.directory, 'no-hooks')
    this.#git = options.git ?? createWorkspaceGit(this.#hooksDir)
  }

  async load(): Promise<void> {
    for (const name of await readdir(this.#ledger).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })) {
      if (!name.endsWith('.json') || !ID.test(name.slice(0, -5))) continue
      const record = JSON.parse(await readFile(join(this.#ledger, name), 'utf8')) as WorktreeRecord
      if (!validRecord(record, name, this.#trees)) throw new Error('独立工作区记录损坏。')
      if (record.state === 'released') continue
      if (this.#records.has(record.sessionId)) throw new Error('会话拥有多个独立工作区记录。')
      this.#records.set(record.sessionId, record)
      if (record.state === 'active' && (await this.#owns(record))) this.#verified.add(record.id)
    }
  }

  record(sessionId: string | undefined): WorktreeRecord | undefined {
    return sessionId === undefined ? undefined : this.#records.get(sessionId)
  }

  sessionFor(workspaceId: string): string | undefined {
    return Array.from(this.#records.values()).find((record) => record.id === workspaceId)?.sessionId
  }

  isBusy(sessionId: string): boolean {
    return this.#busy.has(sessionId)
  }

  rootFor(sessionId: string, projectId: string, sourceRoot: string): string | undefined {
    const record = this.record(sessionId)
    if (
      !record ||
      record.projectId !== projectId ||
      record.state !== 'active' ||
      !this.#verified.has(record.id)
    )
      return undefined
    return relative(record.sourceRoot, sourceRoot) === '' ? record.root : undefined
  }

  async check(sessionId: string): Promise<WorktreeRecord | undefined> {
    const record = this.record(sessionId)
    if (
      !record ||
      record.state !== 'active' ||
      !(await this.#owns(record)) ||
      !(await this.#matchesProject(record))
    ) {
      if (record) this.#verified.delete(record.id)
      return undefined
    }
    this.#verified.add(record.id)
    return record
  }

  async create(sessionId: string, committedOnly: boolean): Promise<WorktreeRecord> {
    return this.#exclusive(sessionId, async () => {
      if (!this.options.enabled()) throw new Error('独立工作区试用尚未启用。')
      if (this.record(sessionId)) throw new Error('会话已有独立工作区记录，请先查看 /worktree。')
      const project = this.options.projectOf(sessionId)
      if (!project) throw new Error('请先把会话绑定到 Git 项目。')
      const before = await preflightWorktree(project.root, this.#git)
      if (relative(before.root, project.root) !== '')
        throw new Error('请绑定仓库的真实目录再创建独立工作区。')
      if (
        within(before.root, this.options.directory) ||
        within(this.options.directory, before.root)
      ) {
        throw new Error('独立工作区存储必须位于源项目之外。')
      }
      if (before.dirtyEntries > 0 && !committedOnly) {
        throw new Error(
          '源项目有未提交内容。若任务可从已提交版本开始，请使用 /worktree create --committed。',
        )
      }
      const id = randomUUID()
      const record: WorktreeRecord = {
        id,
        sessionId,
        projectId: project.id,
        sourceRoot: before.root,
        gitCommonDir: before.commonDir,
        base: before.head,
        root: join(this.#trees, id),
        branch: `aurora/task-${id}`,
        state: 'creating',
      }
      await mkdir(this.#hooksDir, { recursive: true })
      await mkdir(this.#trees, { recursive: true })
      if (!(await this.#matchesProject(record))) throw new Error('项目绑定已变化，请重新预检。')
      await this.#persist(record)
      this.#records.set(sessionId, record)
      // Leave the creating record on any failure. Destructive Git repair is a separate decision.
      await this.#git(before.root, [
        'worktree',
        'add',
        '-b',
        record.branch,
        '--',
        record.root,
        record.base,
      ])
      const status = await this.#git(before.root, STATUS_ARGS)
      const sourceHead = (await this.#git(before.root, ['rev-parse', '--verify', 'HEAD'])).trim()
      if (
        before.status !== status ||
        before.head !== sourceHead ||
        !(await this.#matchesProject(record)) ||
        !(await this.#owns(record))
      ) {
        throw new Error('无法验证新工作区或源项目已发生变化。请检查保留的工作区记录。')
      }
      const actualHead = (await this.#git(record.root, ['rev-parse', '--verify', 'HEAD'])).trim()
      if (actualHead !== record.base) throw new Error('新工作区的基点与预检不符。')
      const active: WorktreeRecord = { ...record, state: 'active' }
      await this.#persist(active)
      this.#records.set(sessionId, active)
      this.#verified.add(id)
      return active
    })
  }

  async release(sessionId: string): Promise<WorktreeRecord> {
    return this.#exclusive(sessionId, async () => {
      const record = this.record(sessionId)
      if (!record) throw new Error('当前会话没有独立工作区。')
      const released: WorktreeRecord = { ...record, state: 'released' }
      await this.#persist(released)
      this.#records.delete(sessionId)
      this.#verified.delete(record.id)
      return released
    })
  }

  async #matchesProject(record: WorktreeRecord): Promise<boolean> {
    const project = this.options.projectOf(record.sessionId)
    return (
      project?.id === record.projectId &&
      relative(record.sourceRoot, await realpath(project.root).catch(() => '')) === ''
    )
  }

  async #owns(record: WorktreeRecord): Promise<boolean> {
    try {
      const actual = await realpath(record.root)
      if (relative(record.root, actual) !== '' || !(await lstat(record.root)).isDirectory())
        return false
      const top = await realpath((await this.#git(actual, ['rev-parse', '--show-toplevel'])).trim())
      const gitDir = await realpath(
        (
          await this.#git(actual, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
        ).trim(),
      )
      const branch = (await this.#git(actual, ['symbolic-ref', '--short', 'HEAD'])).trim()
      if (
        relative(actual, top) !== '' ||
        relative(gitDir, record.gitCommonDir) !== '' ||
        branch !== record.branch
      )
        return false
      const registration = await this.#git(actual, ['worktree', 'list', '--porcelain', '-z'])
      return registration
        .split('\0')
        .some((field) => field.startsWith('worktree ') && relative(actual, field.slice(9)) === '')
    } catch {
      return false
    }
  }

  async #persist(record: WorktreeRecord): Promise<void> {
    await mkdir(this.#ledger, { recursive: true })
    const path = join(this.#ledger, `${record.id}.json`)
    const temp = `${path}.${randomUUID()}.tmp`
    await writeFile(temp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'wx' })
    await rename(temp, path)
  }

  async #exclusive<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    if (!sessionId || this.#busy.has(sessionId)) {
      throw new Error('会话正在运行，请等当前任务结束。')
    }
    this.#busy.add(sessionId)
    try {
      if (await this.options.isBusy(sessionId)) throw new Error('会话有尚未结算的任务。')
      return await operation()
    } finally {
      this.#busy.delete(sessionId)
    }
  }
}

function validRecord(record: WorktreeRecord, name: string, trees: string): boolean {
  return (
    record !== null &&
    typeof record === 'object' &&
    ID.test(record.id) &&
    name === `${record.id}.json` &&
    typeof record.sessionId === 'string' &&
    !!record.sessionId &&
    typeof record.projectId === 'string' &&
    !!record.projectId &&
    typeof record.sourceRoot === 'string' &&
    isAbsolute(record.sourceRoot) &&
    typeof record.gitCommonDir === 'string' &&
    isAbsolute(record.gitCommonDir) &&
    OBJECT_ID.test(record.base) &&
    record.branch === `aurora/task-${record.id}` &&
    record.root === join(trees, record.id) &&
    ['creating', 'active', 'released'].includes(record.state)
  )
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
