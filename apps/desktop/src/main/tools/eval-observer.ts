import { copyFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { WindowsSandboxDriver } from '../sandbox/windows-sandbox.js'
import { resolveWithin } from './file-port.js'

export interface EvalNodeCheck {
  script: string
  cwd: string
  test?: boolean
  workspaceArgument?: boolean
}

function within(root: string, path: string): boolean {
  const pathFromRoot = relative(root, path)
  return pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot)
}

export function createEvalNodeObserver(driver: WindowsSandboxDriver, root: string) {
  return async ({ script, cwd, test, workspaceArgument }: EvalNodeCheck) => {
    if (!(await driver.ensureAvailable())) throw new Error('Observer requires an isolated driver')
    const scope = { strictWorkspaceRoot: () => root }
    const safeCwd = await resolveWithin(cwd, false, scope)
    const safeScript = await resolveWithin(script, false, scope)
    const runRoot = driver.createRunRoot(safeCwd)
    const work = join(runRoot, 'work')
    try {
      let scriptArgument = relative(safeCwd, safeScript)
      if (!within(safeCwd, safeScript)) {
        if (!within(join(root, '.observer'), safeScript)) {
          throw new Error('Observer script is outside the fixture')
        }
        const copy = join(runRoot, 'scratch', 'observer.mjs')
        await copyFile(safeScript, copy)
        scriptArgument = relative(work, copy)
      }
      const chunks: Buffer[] = []
      let bytes = 0
      const collect = (chunk: Buffer): void => {
        bytes += chunk.length
        if (bytes <= 256 * 1024) chunks.push(chunk)
      }
      const handle = await driver.spawnProcess({
        exe: 'node',
        args: [
          ...(test ? ['--test', '--test-isolation=none', '--test-reporter=tap'] : []),
          `.${sep}${scriptArgument}`,
          ...(workspaceArgument ? ['.'] : []),
        ],
        rootDir: runRoot,
        cwd: work,
        timeoutMs: 15_000,
        onStdout: collect,
        ...(test ? { onStderr: collect } : {}),
      })
      void handle.closeStdin().catch(() => undefined)
      const exit = await handle.exit
      if (exit.brokerLost || exit.timedOut || exit.active !== 0 || bytes > 256 * 1024) {
        throw new Error('Isolated observer did not return a bounded result')
      }
      return { code: exit.code, output: Buffer.concat(chunks).toString('utf8') }
    } finally {
      driver.removeRunRoot(runRoot)
    }
  }
}
