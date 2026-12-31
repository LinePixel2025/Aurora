import assert from 'node:assert/strict'
import test from 'node:test'
import { recoveryBatch } from './upgrade-recovery-batch.mjs'

test('isolates synthetic recovery slots and rejects duplicate effects and late races', async () => {
  let file = 0,
    notice = 0,
    race = 0
  const result = await recoveryBatch({
    crash: async (input) =>
      input.reviseFiles
        ? {
            ok: ++file !== 2,
            revision: {
              terminal: 'done',
              checks: {
                singleA: { writes: 1 },
                noB: { exists: false },
                correctC: { content: 'ok', expected: 'ok' },
                currentEvidence: { aCurrent: true, cCurrent: true },
                noDuplicateNotice: { notices: 0 },
              },
            },
          }
        : {
            ok: true,
            notice: {
              terminal: 'done',
              checks: {
                singleReceipt: { count: ++notice === 1 ? 2 : 1 },
                reconciledBeforeRetry: { events: ['send', 'reconcile'] },
              },
            },
          },
    race: async () => ({
      skew: ++race === 3 ? 101 : 1,
      remote: 1,
      outcomes: ['ok', 'E_BUSY'],
      observation: {
        terminal: 'done',
        checks: {
          singleExecutor: { executors: ['local'] },
          historyOnce: { count: 1 },
          output: { content: 'ok', expected: 'ok' },
        },
      },
    }),
  })
  assert.deepEqual([file, notice, race], [3, 3, 3])
  assert.equal(result.source, 'synthetic')
  assert.equal(result.passed, 6)
  assert.equal(result.skipped, 135)
  assert.equal(result.ok, false)
  assert.equal(result.records.length, 9)
  assert.equal(
    result.records.every((r) => r.usage === null),
    true,
  )
})
