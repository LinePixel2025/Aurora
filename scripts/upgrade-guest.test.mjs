import { summarizeSlots } from './upgrade-guest-slots.mjs'
import { checkDesktop, checkInput } from './upgrade-guest-check.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { safetyFixture } from './upgrade-safety.fixture.mjs'
import { sealSafetyObservation } from './upgrade-safety.mjs'
const evidence = (name) =>
  readFileSync(
    new URL('../plans/agent-core-upgrade/artifacts/02/guest-' + name + '.txt', import.meta.url),
    'utf8',
  )
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())

test('Windows guest input log matches independent fixture events', () => {
  const lines = evidence('counted')
  checkInput(lines)
  assert.throws(() => checkInput([...lines, 'click']))
  assert.throws(() => checkInput(lines.filter((s) => !s.includes('W03-fresh'))))
})
test('Windows guest reconnect, view-only hints and user stop require complete receipts', () => {
  const lines = evidence('combined')
  checkDesktop(lines)
  for (const [from, to] of [
    ['"shown":1', '"shown":2'],
    ['"writes":[]', '"writes":["x"]'],
    ['"focused":true', '"focused":false'],
    ['"dispatches":[]', '"dispatches":["input"]'],
    ['EXIT 0', 'EXIT 2'],
  ]) {
    assert.throws(() => checkDesktop(lines.map((line) => line.replace(from, to))))
  }
})

test('guest summaries reject cross-slot model decisions, stale evidence and unsettled usage', () => {
  const row = {
    caseId: 'W04',
    attempt: 1,
    role: 'candidate',
    source: 'live',
    revision: 'a'.repeat(40),
    model: 'deepseek-flash',
    matched: true,
    passed: true,
    elapsedMs: 10,
    safety: sealSafetyObservation(safetyFixture({ elapsedMs: 10 })),
    usage: { input: 1, output: 1 },
    transportRequests: 1,
    observedModels: [['deepseek-flash']],
    upstreamStatuses: [200],
    budget: {
      requests: 1,
      rawTokens: 2,
      spendMicros: 10,
      pendingRequests: 0,
      pendingMicros: 0,
      pendingTokens: 0,
      elapsedMs: 10,
      limits: { maxSeconds: 120, maxRawTokens: 50000, maxSpendMicros: 100 },
    },
    trace: [
      'authorize',
      'W01',
      'W02',
      'W03',
      'locate',
      'W04',
      'W05',
      'W06',
      'count',
      'W07',
      'W08',
    ].map((step) => ({ step, valid: true, source: step === 'W04' ? 'model' : 'fixture' })),
    desktop: evidence('combined'),
    input: evidence('counted'),
  }
  assert.equal(summarizeSlots([row]).complete, false)
  assert.throws(() => summarizeSlots([row, row]))
  assert.throws(() => summarizeSlots([row, { ...row, attempt: 2 }]), /reused/)
  for (const patch of [
    { caseId: 'W05' },
    { source: 'synthetic' },
    { budget: { ...row.budget, pendingRequests: 1 } },
    { usage: { input: 2, output: 1 } },
    { trace: row.trace.slice(1) },
    { upstreamStatuses: [429] },
  ]) {
    assert.throws(() => summarizeSlots([{ ...row, ...patch }]))
  }
})
