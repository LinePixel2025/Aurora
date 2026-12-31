import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkGuestReport } from './upgrade-sandbox/check-win10.mjs'

function report(n) {
  return JSON.parse(
    readFileSync(
      new URL('../plans/agent-core-upgrade/artifacts/01/windows10-' + n + '.json', import.meta.url),
      'utf8',
    ),
  )
}
test('Win10 rejects both incomplete Node probes and altered boundary evidence', () => {
  for (const n of [1, 2]) assert.throws(() => checkGuestReport(report(n)), assert.AssertionError)
  for (const alter of [
    (r) => {
      r.audit.audit.networkReached = true
    },
    (r) => {
      r.audit.lifecycle.pop()
    },
    (r) => {
      r.probe.faults[0].started = true
    },
    (r) => {
      r.audit.build.outsideRead = true
    },
  ]) {
    const data = report(3)
    alter(data)
    assert.throws(() => checkGuestReport(data), assert.AssertionError)
  }
  assert.equal(checkGuestReport(report(3)).lifecycle, 80)
})
