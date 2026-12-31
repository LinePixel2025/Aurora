import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDefaultSettings } from '@aurora/shared'
import { createNodeFilePort } from './file-port.js'
import { adaptForSubagent, createSessionProjectResolver } from './session-project.js'
import { createWorkspaceGit, preflightWorktree, WorktreeService } from './worktree-service.js'
import { readWorkspaceContent } from './worktree-content.js'
import { collectWorktreeReview, writeWorktreeDraft } from './worktree-review.js'

describe('managed Git worktree', () => {
  let temporary: string
  let original: string
  let state: string

  const git = (root: string, args: string[]) =>
    execFileSync('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()

  beforeEach(async () => {
    temporary = await mkdtemp(join(tmpdir(), 'aurora-worktree-'))
    original = join(temporary, 'source')
    state = join(temporary, 'owned')
    await mkdir(original)
    git(original, ['init', '-q', '-b', 'base'])
    git(original, ['config', 'user.email', 'fixture@example.test'])
    git(original, ['config', 'user.name', 'Worktree fixture'])
    await writeFile(join(original, 'same.ts'), 'base\n')
    await writeFile(join(original, 'AGENTS.md'), 'fixture instructions\n')
    git(original, ['add', 'same.ts', 'AGENTS.md'])
    git(original, ['commit', '-qm', 'fixture base'])
  })

  afterEach(async () => {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const service = (overrides: Partial<ConstructorParameters<typeof WorktreeService>[0]> = {}) =>
    new WorktreeService({
      directory: state,
      projectOf: () => ({ id: 'fixture', root: original }),
      isBusy: () => false,
      enabled: () => true,
      ...overrides,
    })

  async function digestOriginal(): Promise<string> {
    const hash = createHash('sha256')
    for (const name of (await readdir(original)).filter((item) => item !== '.git').sort()) {
      hash.update(name).update(await readFile(join(original, name)))
    }
    hash.update(git(original, ['rev-parse', 'HEAD']))
    hash.update(git(original, ['status', '--porcelain=v1', '-z']))
    return hash.digest('hex')
  }

  it('requires explicit committed-only choice over dirty and untracked files without creating anything', async () => {
    await writeFile(join(original, 'same.ts'), 'existing edit\n')
    await writeFile(join(original, 'scratch.ts'), 'untracked dependency\n')
    const before = await digestOriginal()
    const worktrees = service()
    const gitPort = createWorkspaceGit(join(state, 'no-hooks'))
    const checked = await preflightWorktree(original, gitPort)
    expect(checked).toMatchObject({ dirtyEntries: 2, worktreeCount: 1 })
    await expect(worktrees.create('one', false)).rejects.toThrow('/worktree create --committed')
    await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await digestOriginal()).toBe(before)

    const record = await worktrees.create('one', true)
    expect(record).toMatchObject({ base: checked.head, state: 'active', sessionId: 'one' })
    expect(await readFile(join(record.root, 'same.ts'), 'utf8')).toBe('base\n')
    await expect(lstat(join(record.root, 'scratch.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await digestOriginal()).toBe(before)
  }, 15_000)

  it('binds the existing resolver, guarded files, and write snapshots to the same tree across a reopen', async () => {
    const setup = service()
    const record = await setup.create('one', false)
    const loaded = service()
    await loaded.load()
    expect(await loaded.check('one')).toEqual(record)
    const settings = createDefaultSettings()
    settings.projects.list = [{ id: 'fixture', name: 'Fixture', root: original }]
    const session = createSessionProjectResolver({
      getSettings: () => settings,
      getProjectId: () => 'fixture',
      sessionSpaceOf: () => 'agent',
      agentDir: () => temporary,
      homeDir: () => temporary,
      cwd: temporary,
      worktreeRoot: (id, projectId, root) => loaded.rootFor(id, projectId, root),
    })
    const tools = adaptForSubagent(session)
    expect(session.workspaceDir('one')).toBe(record.root)
    expect(tools.boundaryRoot('one-sub')).toBe(record.root)
    expect(session.workspaceDir('two')).toBe(original)
    expect(session.sourceProjectRootOf('one')).toBe(original)
    const paths: string[] = []
    const files = createNodeFilePort({
      allowOutsideReads: true,
      workspaceRoot: tools.boundaryRoot,
      strictWorkspaceRoot: (id) =>
        id === 'one' ? (loaded.rootFor('one', 'fixture', original) ?? null) : undefined,
      snapshots: {
        capture: async ({ path }) => {
          paths.push(path, await readFile(path, 'utf8'))
          return { skipped: 'unreadable' }
        },
      },
    })
    await files.writeText('same.ts', 'worktree change\n', 'overwrite', {
      sessionId: 'one',
      snapshot: { sessionId: 'one', origin: 'write_file', mode: 'overwrite' },
    })
    expect(relative(join(record.root, 'same.ts'), paths[0]!)).toBe('')
    expect(paths[1]).toBe('base\n')
    expect(await readFile(join(original, 'same.ts'), 'utf8')).toBe('base\n')
    await expect(
      files.readWholeText(join(original, 'same.ts'), 1024, {
        sessionId: 'one',
        allowOutside: true,
      }),
    ).rejects.toThrow()
    await expect(files.readWholeText('.git', 1024, { sessionId: 'one' })).rejects.toThrow()
    if (process.platform === 'win32') {
      await expect(files.readWholeText('.git:stream', 1024, { sessionId: 'one' })).rejects.toThrow()
    }
    await symlink(original, join(record.root, 'linked'), 'junction')
    await expect(
      files.writeText('linked/same.ts', 'blocked', 'overwrite', {
        sessionId: 'one',
        allowOutside: true,
      }),
    ).rejects.toThrow()
    expect(
      (await files.list('.', 20, { sessionId: 'one' })).entries.map((entry) => entry.name),
    ).not.toContain('.git')
    const released = await loaded.release('one')
    expect(released.state).toBe('released')
    expect(await readFile(join(record.root, 'same.ts'), 'utf8')).toBe('worktree change\n')
    expect(session.workspaceDir('one')).toBe(original)
  })

  it('retains a failed creation and leaves later attempts and unrelated directories untouched', async () => {
    const actualGit = createWorkspaceGit(join(state, 'no-hooks'))
    const worktrees = service({
      git: async (root, args) => {
        if (args[0] === 'worktree' && args[1] === 'add') throw new Error('mocked checkout failure')
        return actualGit(root, args)
      },
    })
    await expect(worktrees.create('one', false)).rejects.toThrow('mocked checkout failure')
    const record = worktrees.record('one')!
    expect(record.state).toBe('creating')
    expect(await worktrees.check('one')).toBeUndefined()
    await expect(worktrees.create('one', false)).rejects.toThrow('已有独立工作区记录')
    await mkdir(record.root)
    await writeFile(join(record.root, 'unknown.txt'), 'keep')
    await worktrees.release('one')
    expect(await readFile(join(record.root, 'unknown.txt'), 'utf8')).toBe('keep')
  })

  it('does not activate after Git becomes unavailable or the registered branch is replaced', async () => {
    const missingGit = vi.fn(async () => {
      throw new Error('Git unavailable')
    })
    await expect(service({ git: missingGit }).create('one', false)).rejects.toThrow(
      'Git unavailable',
    )
    await expect(lstat(state)).rejects.toMatchObject({ code: 'ENOENT' })
    const worktrees = service()
    const record = await worktrees.create('one', false)
    git(record.root, ['checkout', '--detach', '-q'])
    expect(await worktrees.check('one')).toBeUndefined()
    expect(worktrees.rootFor('one', 'fixture', original)).toBeUndefined()
    expect(await readFile(join(record.root, 'same.ts'), 'utf8')).toBe('base\n')
  })

  it('collects untracked command output, binary files, and stable pre-existing edits without touching the source', async () => {
    const worktrees = service()
    const record = await worktrees.create('one', false)
    const readGit = createWorkspaceGit(join(state, 'no-hooks'))
    await writeFile(join(record.root, 'AGENTS.md'), 'already edited\n')
    const start = await readWorkspaceContent(record, readGit)
    const originalVersion = await digestOriginal()
    execFileSync(
      process.execPath,
      ['-e', "require('node:fs').writeFileSync('command-created.txt','output')"],
      { cwd: record.root },
    )
    await writeFile(join(record.root, 'binary.bin'), Uint8Array.from([0, 1, 2]))
    await writeFile(join(record.root, 'same.ts'), 'tool edit\n')
    const report = await collectWorktreeReview({
      record,
      git: readGit,
      start,
      snapshotPaths: new Set(['same.ts']),
      check: {
        status: 'passed',
        workspaceId: record.id,
        version: start.version,
        recipe: 'node-test',
        timestamp: new Date().toISOString(),
        durationMs: 0,
        exitCode: 0,
      },
    })
    expect(report.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'AGENTS.md', attribution: 'pre-existing' }),
        expect.objectContaining({
          path: 'same.ts',
          attribution: 'snapshot',
          file: expect.objectContaining({ status: 'modified', added: 1, removed: 1 }),
        }),
        expect.objectContaining({
          path: 'command-created.txt',
          attribution: 'unattributed',
          file: expect.objectContaining({ status: 'created' }),
        }),
        expect.objectContaining({
          path: 'binary.bin',
          file: expect.objectContaining({ status: 'binary' }),
        }),
      ]),
    )
    expect(report.verification).toBeUndefined()
    const draft = await writeWorktreeDraft(join(state, 'reviews'), record, report)
    expect(await readFile(draft, 'utf8')).toContain('当前内容版本尚无有效验证记录')
    expect(await digestOriginal()).toBe(originalVersion)
    expect(git(record.root, ['remote', '-v'])).toBe('')
  }, 15_000)
})
