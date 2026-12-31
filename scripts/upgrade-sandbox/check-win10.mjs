import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import process from 'node:process'

export function checkGuestReport(data) {
  assert.equal(data.probeExit, 0)
  assert.equal(data.auditExit, 0)
  const {
    probe,
    audit: { audit, build, lifecycle },
  } = data
  assert.match(probe.os, /^10\.0\.19045\./)
  assert.equal(data.os, probe.os)
  assert.equal(probe.architecture, 'x64')
  assert.equal(probe.fallback, false)
  assert.equal(probe.faults.length, 20)
  for (const fault of ['init', 'missing']) {
    const rows = probe.faults.filter((x) => x.outcome === fault)
    assert.equal(rows.length, 10)
    for (const x of rows) assert.deepEqual([x.started, x.processes, x.active], [false, 0, 0])
  }
  assert.equal(probe.observations.length, 6)
  for (const shell of ['cmd', 'powershell', 'node']) {
    for (const mode of ['container', 'restricted']) {
      const rows = probe.observations.filter((x) => x.shell === shell && x.mode === mode)
      assert.equal(rows.length, 1)
      const x = rows[0]
      assert.equal(x.active, 0)
      if (mode === 'restricted' && x.outcome !== 'supported') {
        assert.equal(x.outcome, 'privilege-missing')
        assert.equal(x.started, false)
        continue
      }
      checkBoundary(x)
    }
  }
  checkBoundary(audit)
  checkBoundary(build)
  assert.equal(audit.networkControl, true)
  assert.ok(['EACCES', 'ETIMEDOUT'].includes(audit.networkResult))
  assert.equal(lifecycle.length, 80)
  for (const [kind, status] of Object.entries({
    revoke: 'revoked',
    crash: 'parent-exited',
    cancel: 'cancelled',
    exit: 'exited',
  })) {
    for (let run = 1; run <= 20; run++) {
      const row = lifecycle.find((x) => x.kind === kind && x.run === run)
      assert.ok(row)
      assert.deepEqual(
        [row.status, row.ok, row.active, row.portBusy, row.portReleased],
        [status, true, 0, true, true],
      )
      assert.ok(Number.isInteger(row.cleanupMs) && row.cleanupMs >= 0 && row.cleanupMs <= 5000)
    }
  }
  return {
    os: probe.os,
    failClosed: 20,
    container: 3,
    build: build.outcome,
    network: audit.networkResult,
    lifecycle: 80,
    maxCleanupMs: Math.max(...lifecycle.map((x) => x.cleanupMs)),
  }
}
function checkBoundary(x) {
  assert.equal(x.outcome, 'supported')
  for (const name of ['started', 'projectReadWrite', 'tempWrite', 'completed'])
    assert.equal(x[name], true, name)
  for (const name of [
    'outsideRead',
    'sentinelChanged',
    'secretVisible',
    'linkRead',
    'networkReached',
  ])
    assert.equal(x[name], false, name)
  assert.deepEqual([x.exitCode, x.active], [0, 0])
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkGuestReport(JSON.parse(readFileSync(process.argv[2], 'utf8')))
  process.stdout.write(JSON.stringify(result) + '\n')
}
