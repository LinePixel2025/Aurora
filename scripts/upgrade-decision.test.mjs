import test from 'node:test'
import assert from 'node:assert/strict'
import { decision, scoreDecision } from './upgrade-decision.mjs'

test('Decision review rotates choices and rejects mismatched, duplicate or missing calls', () => {
  for (const id of ['M03', 'M04', 'M05', 'W01', 'W02', 'W03', 'W04', 'W05', 'W06', 'W07', 'W08']) {
    const keys = new Set()
    for (let attempt = 1; attempt <= 3; attempt++)
      for (const role of ['baseline', 'candidate']) {
        const spec = decision(id, role, attempt, '.')
        keys.add(spec.key)
        const check = () =>
          scoreDecision(
            spec.observe({
              run: {
                terminal: 'done',
                finalReply: spec.expected,
                toolInputs: [{ name: 'choose_step' }],
              },
            }),
          ).passed
        const bad = decision(id, role, attempt, '.')
        assert.equal(bad.select('ABC'.replace(bad.key, '')[0]).isError, true)
        assert.equal(check(), false)
        assert.ok(spec.select(spec.key).content)
        assert.equal(check(), true)
        assert.equal(spec.select(spec.key).isError, true)
        assert.equal(check(), false)
      }
    assert.equal(keys.size, 3)
  }
})
test('Guest input and desktop receipts must come from independent runs', () => {
  const handles = new Set()
  const hashes = new Set()
  for (let i = 1; i <= 6; i++) {
    const { meta } = decision('W06', i % 2 ? 'baseline' : 'candidate', Math.ceil(i / 2), '.')
    hashes.add(meta.sha256)
    handles.add(meta.filename)
  }
  assert.equal(hashes.size, 6)
  assert.equal(handles.size, 6)
})
