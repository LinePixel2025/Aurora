import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandResult, TaskObjective } from '@aurora/agent-core'
import { WorktreeVerification } from './worktree-verification.js'
import type { WorkspaceGit, WorktreeRecord } from './worktree-service.js'

const exec = promisify(execFile)
const testFile = 'math.test.mjs'
const originalTest =
  "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from './math.mjs'\ntest('external check', () => assert.equal(value(), 42))\n"

describe('verification bound to a managed worktree', () => {
  let fixture: string
  let record: WorktreeRecord
  let run: ReturnType<typeof vi.fn<typeof runNode>>

  beforeEach(async () => {
    fixture = await mkdtemp(join(tmpdir(), 'aurora-worktree-check-'))
    const root = join(fixture, 'worktree')
    await mkdir(root)
    record = {
      id: '12345678-abcd-1234-abcd-123456789abc',
      sourceRoot: fixture,
      root,
      gitCommonDir: join(fixture, '.git'),
      projectId: 'check',
      sessionId: 'test',
      base: 'f'.repeat(40),
      branch: 'aurora/task-fixture',
      state: 'active',
    }
    await writeFile(join(root, 'math.mjs'), 'export const value = () => 42\n')
    await writeFile(join(root, testFile), originalTest)
    run = vi.fn(runNode)
  })

  afterEach(async () => {
    await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const git: WorkspaceGit = async (cwd, args) => {
    if (cwd !== record.root) throw new Error('Wrong workspace')
    if (args[0] === 'ls-files') return (await readdir(cwd)).join('\0') + '\0'
    if (args[0] === 'rev-parse') return record.base
    if (args[0] === 'status') return ''
    throw new Error('Unexpected Git invocation')
  }

  const verification = () =>
    new WorktreeVerification({
      directory: join(fixture, 'results'),
      git,
      workspaceForSession: (id) => (id === record.sessionId ? record : undefined),
      workspaceForId: async (id) => (id === record.id ? record : undefined),
      run,
    })

  it('runs real tests from exact private inputs, retrieves a valid version, and reopens the plan', async () => {
    const verifier = verification()
    const baseline = await verifier.freeze(record, 'node-test')
    expect(baseline).toMatchObject({ status: 'passed', executedTests: 1, exitCode: 0 })
    expect(run.mock.calls[0]?.[1]).not.toBe(record.root)
    expect(await readdir(join(fixture, 'results', 'inputs'))).toEqual([])
    await writeFile(join(record.root, 'math.mjs'), 'export function value() { return 21 * 2 }\n')
    const reopened = verification()
    await reopened.load()
    const result = await reopened.freeze(record, 'node-test')
    expect(result).toMatchObject({ status: 'passed', executedTests: 1 })
    expect(result.version).not.toBe(baseline.version)
  })

  it('detects a regression after a passing baseline', async () => {
    const verifier = verification()
    await verifier.freeze(record, 'node-test')
    await writeFile(join(record.root, 'math.mjs'), 'export const value = () => 7\n')
    expect(await verifier.freeze(record, 'node-test')).toMatchObject({
      status: 'regression',
      executedTests: 1,
    })
  })

  it('identifies a pre-existing failure and accepts its repair', async () => {
    await writeFile(join(record.root, 'math.mjs'), 'export const value = () => 4\n')
    const verifier = verification()
    expect((await verifier.freeze(record, 'node-test')).status).toBe('test-failed')
    expect((await verifier.freeze(record, 'node-test')).status).toBe('baseline-red')
    await writeFile(join(record.root, 'math.mjs'), 'export const value = () => 42\n')
    expect((await verifier.freeze(record, 'node-test')).status).toBe('passed')
  })

  it('does not promote zero tests or a test file with no declared assertions', async () => {
    await rm(join(record.root, testFile))
    const verifier = verification()
    expect((await verifier.freeze(record, 'node-test')).status).toBe('empty-tests')
    expect(run).not.toHaveBeenCalled()
    await writeFile(join(record.root, testFile), 'export const value = 0\n')
    expect((await verifier.freeze(record, 'node-test')).status).toBe('empty-tests')
  })

  it('reports a skipped baseline as incomplete', async () => {
    await writeFile(
      join(record.root, testFile),
      `${originalTest}\ntest.skip('skipped', () => {})\n`,
    )
    const verifier = verification()
    expect((await verifier.freeze(record, 'node-test')).status).toBe('skipped-tests')
    expect(verifier.hasBaseline(record.id)).toBe(false)
  })

  it('refuses a removed assertion or a deleted test before spawning a second process', async () => {
    const verifier = verification()
    await verifier.freeze(record, 'node-test')
    await writeFile(
      join(record.root, testFile),
      originalTest.replace('assert.equal(value(), 42)', 'value()'),
    )
    expect((await verifier.freeze(record, 'node-test')).status).toBe('tests-changed')
    await rm(join(record.root, testFile))
    expect((await verifier.freeze(record, 'node-test')).status).toBe('tests-changed')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('discards a passing run if workspace files change before settlement', async () => {
    const verifier = verification()
    await verifier.freeze(record, 'node-test')
    run.mockImplementationOnce(async (workspace, source, command) => {
      const result = await runNode(workspace, source, command)
      await writeFile(join(record.root, 'math.mjs'), 'export const value = () => 0\n')
      return result
    })
    expect((await verifier.freeze(record, 'node-test')).status).toBe('workspace-changed')
  })

  it('keeps missing typecheck dependencies out of evidence', async () => {
    await writeFile(join(record.root, 'package.json'), '{"scripts":{"typecheck":"tsc --noEmit"}}')
    const verifier = verification()
    expect((await verifier.freeze(record, 'typecheck')).status).toBe('environment')
    expect(run).not.toHaveBeenCalled()
    await writeFile(join(record.root, 'tsconfig.json'), '{}')
    run.mockImplementationOnce(async (_, source, command) => ({
      command,
      cwd: source,
      stdout: '',
      stderr: '',
      exitCode: 127,
      aborted: false,
      timedOut: false,
      durationMs: 1,
    }))
    expect((await verifier.freeze(record, 'typecheck')).status).toBe('environment')
    expect(run).toHaveBeenCalledWith(record, expect.any(String), 'tsc --noEmit', undefined, {
      typecheck: true,
    })
    expect(verifier.hasBaseline(record.id)).toBe(false)
  })

  it('produces fresh evidence only for the exact workspace and explicit local task', async () => {
    const verifier = verification()
    await verifier.freeze(record, 'node-test')
    const completion = verifier.completion({
      read: async () => undefined,
      write: async () => undefined,
    })
    const request = { sessionId: record.sessionId, origin: 'chat', text: '/worktree task Fix math' }
    expect(completion.entry({ ...request, origin: 'center' })).toBeUndefined()
    const entry = completion.entry(request)
    if (entry?.kind !== 'execute') throw new Error('Missing entry')
    const objective: TaskObjective = {
      ...entry.definition,
      jobId: 'j',
      originalUserMessageId: 'u',
      userMessageId: 'u',
      version: 1,
      criteria: entry.definition.criteria.map((item) => ({ ...item, revision: 1 })),
    }
    expect((await completion.observe({ ...objective, workspaceId: 'other' })).evidence).toEqual([])
    const evidence = await completion.observe(objective)
    expect(evidence.evidence).toMatchObject([
      {
        workspaceId: record.id,
        outcome: 'pass',
        executedTests: 1,
        objectVersion: evidence.versions.get('node-test'),
      },
    ])
    await writeFile(join(record.root, 'math.mjs'), 'export const value = () => 1\n')
    expect((await completion.observe(objective)).evidence).toEqual([])
  })
})

async function runNode(_: WorktreeRecord, source: string, command: string): Promise<CommandResult> {
  const paths = Array.from(command.matchAll(/"(\.\/[^"]+)"/g), (match) => match[1]!)
  const started = performance.now()
  try {
    const { stdout, stderr } = await exec(
      process.execPath,
      ['--test', '--test-isolation=none', '--test-reporter=tap', ...paths],
      { cwd: source, windowsHide: true },
    )
    return {
      command,
      cwd: source,
      stdout,
      stderr,
      exitCode: 0,
      timedOut: false,
      aborted: false,
      durationMs: performance.now() - started,
    }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return {
      command,
      cwd: source,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
      exitCode: failure.code ?? null,
      timedOut: false,
      aborted: false,
      durationMs: performance.now() - started,
    }
  }
}
