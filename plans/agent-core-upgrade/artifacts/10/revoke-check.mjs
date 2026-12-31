import process from 'node:process'
import { app } from 'electron'
import { realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { manualProbe } from '../../../../apps/desktop/src/main/tools/eval-manual-probe.ts'
import { createWindowsSandboxDriver } from '../../../../apps/desktop/src/main/sandbox/windows-sandbox.ts'
import { PersistentProcessService } from '../../../../apps/desktop/src/main/tools/persistent-process-service.ts'

const root = realpathSync(process.env.AURORA_REVOKE_TMP)
assert.equal(dirname(root), realpathSync(tmpdir()))
assert.match(basename(root), /^aurora-revoke-[a-zA-Z0-9]{6}$/)
app.setPath('userData', root)
app.on('window-all-closed', () => {})
async function check() {
  const driver = createWindowsSandboxDriver({ baseDir: join(root, 'sandbox') })
  let authority = { policyGeneration: 1, executionHandle: 'test' }
  const handles = []
  const service = new PersistentProcessService({
    driver: {
      ensureAvailable: () => driver.ensureAvailable(),
      createRunRoot: (...a) => driver.createRunRoot(...a),
      removeRunRoot: (...a) => driver.removeRunRoot(...a),
      queryProcess: (...a) => driver.queryProcess(...a),
      async spawnProcess(opts) {
        const h = await driver.spawnProcess(opts)
        handles.push(h)
        return h
      },
    },
    readAuthority: () => authority,
  })
  const scope = { sessionId: 'parent', jobId: 'job', workspaceId: 'isolated' }
  const manual = manualProbe(root)
  try {
    const before = await manual.read()
    await driver.probe(true)
    const started = await service.start({
      scope,
      script: `import {spawn} from 'node:child_process';const child=spawn(process.execPath,['-e','setInterval(()=>{},2000)'],{stdio:'ignore'});child.once('spawn',()=>console.log('READY'));setInterval(()=>{},2000)`,
      readyProbe: { stdout: 'READY' },
      readyTimeoutMs: 12000,
      pollIntervalMs: 50,
    })
    assert.equal(started.outcome, 'ready')
    const count = (await service.queryKernel(scope, started.handle)).active
    assert(count >= 2)
    authority = undefined
    const begin = Date.now()
    await Promise.all([
      service.reconcile(),
      assert.rejects(
        service.start({ scope: { ...scope, sessionId: 'child' }, script: 'process.exit(1)' }),
        /E_PROCESS_UNAVAILABLE/,
      ),
    ])
    assert.equal(handles.length, 1)
    const exit = await handles[0].exit
    assert.equal(exit.active, 0)
    assert.equal(service.activeCount, 0)
    assert.equal(await manual.read(), before)
    console.info(
      JSON.stringify({
        before: count,
        after: exit.active,
        manualIntact: true,
        childDenied: true,
        elapsedMs: Date.now() - begin,
      }),
    )
  } finally {
    manual.close()
    await service.dispose()
    await driver.dispose()
  }
}
app
  .whenReady()
  .then(check)
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e)
      app.exit(2)
    },
  )
