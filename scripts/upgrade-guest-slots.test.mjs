import test from 'node:test'
import assert from 'node:assert/strict'
import { guestSlotSteps } from './upgrade-guest-live.mjs'
test('each guest decision belongs to exactly one slot', () => {
  const groups = Array.from({ length: 8 }, (_, i) => guestSlotSteps('W0' + (i + 1)))
  assert.deepEqual(groups, [
    ['authorize', 'W01'],
    ['W02'],
    ['W03', 'locate'],
    ['W04'],
    ['W05'],
    ['W06', 'count'],
    ['W07'],
    ['W08'],
  ])
  for (const id of ['W09', 'W10', 'F01', null, ['W01']]) assert.throws(() => guestSlotSteps(id))
})
