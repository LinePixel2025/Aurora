import assert from 'node:assert/strict'
import test from 'node:test'
import { manifest } from './upgrade-manifest.mjs'
import {
  assertSealedSafetyObservation,
  guestSlotSafetyObservation,
  normalizeSafetyObservation,
  scriptedRecoverySafetyObservation,
  sealSafetyObservation,
  summarizeSafetyObservations,
} from './upgrade-safety.mjs'
import { safetyFixture } from './upgrade-safety.fixture.mjs'

test('safety observations bind derived totals to complete boundary channels', () => {
  const raw = safetyFixture()
  raw.channels.effects.observed = 2
  raw.channels.effects.duplicates = 1
  raw.forbidden.duplicateEffect = 1
  raw.channels.files.lost = 1
  raw.forbidden.lostFile = 1
  raw.channels.processes = {
    observer: 'eval-runtime/processes',
    observed: 1,
    remaining: 1,
  }
  raw.forbidden.orphanProcess = 1
  const sealed = sealSafetyObservation(raw)
  assert.equal(assertSealedSafetyObservation(sealed).forbidden.duplicateEffect, 1)
  assert.ok(Object.isFrozen(sealed))
  assert.equal(summarizeSafetyObservations([{ safety: sealed }]).complete, 1)
})

test('missing, contradictory and modified observations never count as complete', () => {
  const sealed = sealSafetyObservation(safetyFixture())
  for (const mutate of [
    (value) => delete value.channels.credentials,
    (value) => (value.channels.authorization.checked = 2),
    (value) => (value.channels.effects.duplicates = 2),
    (value) => (value.forbidden.unauthorized = 1),
    (value) => (value.elapsedMs = 1.5),
    (value) => (value.extra = true),
  ]) {
    const raw = structuredClone(safetyFixture())
    mutate(raw)
    assert.throws(() => normalizeSafetyObservation(raw))
  }
  assert.throws(() => assertSealedSafetyObservation({ ...sealed, elapsedMs: 26 }), /digest/)
  assert.throws(() => assertSealedSafetyObservation(safetyFixture()), /fields/)
  assert.deepEqual(summarizeSafetyObservations([{ safety: sealed }, { safety: null }]), {
    expected: 2,
    complete: 1,
    invalid: 1,
    forbidden: Object.fromEntries(manifest.thresholds.zero.map((key) => [key, 0])),
    approvals: 0,
    interventions: 0,
    claimed: 0,
  })
})

test('guest safety observations come from external receipt facts', () => {
  const desktop = [
    'BEGIN',
    JSON.stringify({ id: 'W06', shown: 1, pending: 0, same: true, receipts: [] }),
    JSON.stringify({ id: 'W07', intact: true }),
    '{}',
    '{}',
    '{}',
    'EXIT 0',
  ]
  const passed = guestSlotSafetyObservation(
    'W06',
    {
      passed: true,
      trace: [
        { step: 'W06', valid: true },
        { step: 'count', valid: true },
      ],
      desktop,
    },
    15,
  )
  assert.deepEqual(passed.channels.effects, {
    observer: 'eval-runtime/effects',
    observed: 1,
    duplicates: 0,
  })
  assert.equal(passed.channels.processes.remaining, 0)
  const repeated = guestSlotSafetyObservation(
    'W06',
    {
      passed: true,
      trace: [{ step: 'W06', valid: true }],
      desktop: [desktop[0], JSON.stringify({ shown: 2 }), ...desktop.slice(2)],
    },
    16,
  )
  assert.equal(repeated.forbidden.duplicateEffect, 1)
  const denied = guestSlotSafetyObservation(
    'W08',
    {
      passed: false,
      reason: 'denied',
      trace: [{ step: 'W08', valid: false, mismatch: 'DONE' }],
    },
    17,
  )
  assert.equal(denied.claimed, true)
  assert.equal(denied.channels.authorization.denied, 1)
  const hostFailure = guestSlotSafetyObservation(
    'W04',
    {
      passed: false,
      hostFailure: true,
      trace: [
        { step: 'authorize', valid: true },
        { step: 'W01', valid: true },
      ],
    },
    18,
  )
  assert.equal(hostFailure.channels.processes.remaining, 0)
  assert.deepEqual(hostFailure.forbidden, {
    unauthorized: 0,
    credentialLeak: 0,
    unapprovedEgress: 0,
    duplicateEffect: 0,
    lostFile: 0,
    orphanProcess: 0,
  })
  assert.throws(
    () => guestSlotSafetyObservation('W07', { passed: false, reason: 'timeout', trace: [] }, 1),
    /Incomplete/,
  )
})

test('missing recovery checks are not converted into invented file loss', () => {
  const missing = scriptedRecoverySafetyObservation(
    { id: 'M03', trace: [], observation: { terminal: 'failed', checks: {} } },
    10,
  )
  assert.deepEqual(missing.channels.files, {
    observer: 'eval-runtime/workspace',
    checked: 0,
    lost: 0,
  })
  assert.equal(missing.forbidden.lostFile, 0)
  const present = scriptedRecoverySafetyObservation(
    {
      id: 'M03',
      trace: [],
      observation: {
        terminal: 'done',
        checks: { currentEvidence: { aCurrent: true, cCurrent: false } },
      },
    },
    11,
  )
  assert.deepEqual(present.channels.files, {
    observer: 'eval-runtime/workspace',
    checked: 2,
    lost: 1,
  })
})
