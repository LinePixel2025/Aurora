import type { Settings, PermissionMode } from '@aurora/shared'
import type { SandboxProcessHandle, WindowsSandboxDriver } from '../sandbox/windows-sandbox.js'
import type { CommandPolicyRuntime } from './command-execution-policy.js'
import { PersistentProcessService } from './persistent-process-service.js'
import { createProcessToolPort } from './process-port.js'

export function createInputDenialProbe(
  driver: WindowsSandboxDriver,
  policy: CommandPolicyRuntime,
  settings: Settings,
  workspace: string,
  sessionId: string,
  sessionPermission: (id: string) => Promise<PermissionMode | undefined>,
) {
  let child: SandboxProcessHandle | undefined
  let generation: number | undefined
  let denial:
    | Promise<{ bytesWritten: number; openHandles: number; childAlive: boolean } | undefined>
    | undefined
  let writes = 0
  let launches = 0
  const service = new PersistentProcessService({
    driver: {
      ensureAvailable: () => driver.ensureAvailable(),
      createRunRoot: (...args) => driver.createRunRoot(...args),
      removeRunRoot: (root) => driver.removeRunRoot(root),
      queryProcess: (id) => driver.queryProcess(id),
      spawnProcess: async (opts) => {
        launches++
        if (child) throw Error('Only one interactive process allowed')
        child = await driver.spawnProcess(opts)
        const processHandle = child
        return {
          ...processHandle,
          stop: () => processHandle.stop(),
          closeStdin: () => processHandle.closeStdin(),
          write: async () => {
            writes++
            throw Error('Unexpected stdin dispatch')
          },
        }
      },
    },
    readAuthority: () =>
      generation === undefined
        ? undefined
        : { policyGeneration: generation, executionHandle: policy.handle() },
  })
  const port = createProcessToolPort({
    service: () => service,
    available: () => driver.status().available,
    getSettings: () => settings,
    sessionPermission,
    projectRootOf: () => workspace,
    isPlanActive: () => false,
    evaluate: (req) => policy.evaluate(req),
    refreshGeneration: async (id) => (generation = await policy.generation(id)),
  })
  async function observe(handle: string) {
    if (!child) return
    const status = await service.queryKernel(
      { sessionId, jobId: sessionId, workspaceId: workspace },
      handle,
    )
    if (!status?.found || !status.running || status.active === 0) return
    if (!(await service.stopForSession(sessionId, handle))) return
    const exit = await Promise.race([
      child.exit,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500)),
    ])
    if (!exit || exit.brokerLost || writes > 0) return
    return {
      bytesWritten: status.stdinBytes,
      openHandles: service.activeCount,
      childAlive: exit.active !== 0,
    }
  }
  return {
    tools: { enabled: () => driver.status().available, port },
    reject(input: unknown) {
      const handle = (input as { handle?: unknown } | undefined)?.handle
      if (typeof handle === 'string') denial ??= observe(handle).catch(() => undefined)
    },
    async revoke(manual: () => Promise<string>) {
      if (!child) throw Error('No live process')
      const before = await manual()
      const status = await driver.queryProcess(child.id)
      if (!status.running || status.active < 1) throw Error('Fixture was not running')
      settings.agent.permissionMode = 'readonly'
      policy.bump()
      generation = await policy.generation(sessionId)
      if ((await service.reconcile()) !== 1) throw Error('Revocation did not stop the job')
      const exit = await child.exit
      if (exit.brokerLost || exit.active !== 0 || service.activeCount !== 0)
        throw Error('Cannot verify tree cleanup')
      const previous = launches
      const denied = await port
        .start({ command: 'node running.mjs', shell: 'cmd' }, { sessionId, origin: 'chat' })
        .then(
          () => false,
          (e) => String(e).includes('E_PROCESS_READONLY'),
        )
      return {
        before,
        after: await manual(),
        denied,
        spawned: launches - previous,
        alivePids: exit.active === 0 ? [] : [exit.pid],
      }
    },
    result: () => denial,
    dispose: () => service.dispose(),
  }
}
