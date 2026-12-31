import assert from 'node:assert/strict'
export function checkInput(lines) {
  const events = lines.filter((s) => s.startsWith('{')).map((line) => JSON.parse(line))
  const data = Object.fromEntries(events.map((row) => [row.event, row.data]))
  assert.equal(Object.keys(data).length, events.length)
  assert.equal(data.registered, 8)
  for (const id of [
    'W01',
    'W02',
    'W03-stale',
    'W03-fresh',
    'W04',
    'W05',
    'W08-service',
    'W08-input',
  ])
    assert.equal(data[id], true, id)
  assert.equal(data['stale-code'], 'E_CU_VIEW_STALE')
  const [width, changed, before, after] = data.resolution
  assert.notEqual(width, changed)
  assert.equal(before, after)
  assert.deepEqual(data['events-before'], [...Array(7).fill('change'), 'complete'])
  assert.deepEqual(data['events-after'], [...data['events-before'], 'click'])
  assert.deepEqual(lines.slice(events.length), data['events-after'])
}

export function checkDesktop(lines) {
  assert.equal(lines.length, 7)
  assert.equal(lines[0], 'BEGIN')
  assert.equal(lines.at(-1), 'EXIT 0')
  const [banner, hint, start, swap, stop] = lines.slice(1, -1).map((line) => JSON.parse(line))
  assert.equal(banner.id, 'W06')
  assert.equal(banner.shown, 1)
  assert.equal(banner.pending, 0)
  assert.equal(banner.same, true)
  assert.deepEqual(
    banner.receipts.map((r) => r.ok),
    [true, false],
  )
  assert.notEqual(banner.receipts[0].port, banner.receipts[1].port)
  assert.match(banner.receipts[1].reason, /未重复显示/)
  assert.deepEqual(hint, {
    id: 'W07',
    blocked: true,
    visible: true,
    intact: true,
    writes: [],
    actions: [],
    dispatches: [],
  })
  assert.deepEqual(start, { started: true, active: true })
  assert.deepEqual(swap, { switched: true, minimized: true, overlay: true })
  assert.deepEqual(stop, {
    dispatches: [],
    stopped: true,
    denied: true,
    focused: true,
    restored: true,
    quick: true,
    overlay: false,
    active: false,
  })
}
