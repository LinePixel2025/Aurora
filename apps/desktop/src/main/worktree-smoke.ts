import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BrowserWindow } from 'electron'
import type { ToolRegistry } from '@aurora/agent-core'
import type { Settings } from '@aurora/shared'

const exec = promisify(execFile)

export async function runWorktreeSmoke(input: {
  window: BrowserWindow
  workspace: string
  tools: ToolRegistry
  installProjects: (projects: Settings['projects']['list']) => void
  bind: (sessionId: string, projectId: string) => Promise<unknown>
  sandboxReady: () => boolean
  afterVerification?(sessionId: string): Promise<void>
  record: (name: string, pass: boolean) => void
}): Promise<void> {
  const projectRoot = join(input.workspace, 'worktree-origin')
  const projectId = 'stage07-fixture'
  const sessionId = 'smoke-stage07'
  await mkdir(projectRoot, { recursive: true })
  const git = (args: string[]) => exec('git', ['-C', projectRoot, ...args], { windowsHide: true })
  await git(['init', '-q', '-b', 'base'])
  await git(['config', 'user.name', 'Aurora Smoke'])
  await git(['config', 'user.email', 'smoke@example.test'])
  await writeFile(join(projectRoot, 'source.ts'), 'export const auroraStageSeven = 42\n')
  await writeFile(join(projectRoot, 'package.json'), '{"scripts":{"typecheck":"tsc --noEmit"}}\n')
  await writeFile(
    join(projectRoot, 'tsconfig.json'),
    '{"compilerOptions":{"strict":true,"skipLibCheck":true},"files":["source.ts"]}\n',
  )
  await writeFile(
    join(projectRoot, 'source.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { auroraStageSeven } from './source.ts'\ntest('fixture', () => assert.equal(auroraStageSeven, 42))\n",
  )
  await git(['add', 'source.ts', 'source.test.mjs', 'package.json', 'tsconfig.json'])
  await git(['-c', 'commit.gpgsign=false', 'commit', '-qm', 'stage07 smoke'])
  await writeFile(join(projectRoot, 'source.ts'), 'export const auroraStageSeven = 7\n')
  await writeFile(join(projectRoot, 'untracked.txt'), 'Keep in source directory\n')
  input.installProjects([{ id: projectId, name: 'Stage 07 fixture', root: projectRoot }])
  await input.bind(sessionId, projectId)

  if (input.window.webContents.isLoading()) {
    await new Promise<void>((resolve) =>
      input.window.webContents.once('did-finish-load', () => resolve()),
    )
  }
  const send = (text: string, id = sessionId) =>
    input.window.webContents.executeJavaScript(
      `window.aurora.chat.send(${JSON.stringify({ sessionId: id, origin: 'chat', text })})`,
    ) as Promise<{
      ok?: boolean
      value?: { handled?: { summary?: string } }
      message?: string
    }>
  const dirty = await send('/worktree create')
  input.record('dirty source rejected without acknowledgment', dirty.ok === false)
  const created = await send('/worktree create --committed')
  input.record('committed base activated through chat IPC', created.ok === true)
  if (!created.ok) return

  const map = input.tools.get('repo_map')
  const candidate = await map?.execute({ kind: 'symbol', term: 'auroraStageSeven' }, { sessionId })
  const expected =
    (candidate?.content ?? '').includes('"source":"index"') &&
    (candidate?.content ?? '').includes('"path":"source.ts","line":1')
  input.record('real utility process found the bound worktree symbol', expected)
  const original = await readFile(join(projectRoot, 'source.ts'), 'utf8')
  const sourceStatus = await git(['status', '--porcelain=v1'])
  input.record(
    'source edit and untracked data preserved',
    original.includes('= 7') && sourceStatus.stdout.includes('?? untracked.txt'),
  )

  const deadline = Date.now() + 8000
  while (!input.sandboxReady() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 100))
  const verified = await send('/worktree check node-test')
  input.record(
    `real isolated Node test bound to committed contents (${verified.value?.handled?.summary ?? verified.message ?? 'no result'})`,
    verified.ok === true && (verified.value?.handled?.summary ?? '').includes('通过（执行 1 项）'),
  )
  if (verified.ok) await input.afterVerification?.(sessionId)
  input.record('local review draft generated', (await send('/worktree review')).ok === true)
  input.record(
    'release preserved the independent tree',
    (await send('/worktree release')).ok === true,
  )
  const typecheckSession = `${sessionId}-tsc`
  await input.bind(typecheckSession, projectId)
  const typecheckCreated = await send('/worktree create --committed', typecheckSession)
  const typecheck = await send('/worktree check typecheck', typecheckSession)
  input.record(
    `real isolated TypeScript check (${typecheck.value?.handled?.summary ?? typecheck.message ?? 'no result'})`,
    typecheckCreated.ok === true && typecheck.value?.handled?.summary === 'typecheck 通过',
  )
  const writer = input.tools.get('write_file')
  const changed = await writer?.execute(
    { path: 'source.ts', content: 'export const auroraStageSeven: number = "type error"\n' },
    { sessionId: typecheckSession },
  )
  const broken = await send('/worktree check typecheck', typecheckSession)
  input.record(
    'real isolated TypeScript error is a regression',
    changed !== undefined &&
      changed.isError !== true &&
      broken.value?.handled?.summary === 'typecheck 当前改动未通过检查',
  )
}
