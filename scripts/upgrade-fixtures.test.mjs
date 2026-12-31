import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { unzipSync, strFromU8 } from 'fflate'
import { SessionStore, createFileJobStore } from '../packages/agent-core/dist/index.js'
import { CONFIG_VERSION, SettingsStore, createMemoryLogger } from '../packages/shared/dist/index.js'
import { createUpgradeFixture, snapshotTree } from './upgrade-fixtures.mjs'

async function setup(t) {
  const run = await createUpgradeFixture()
  t.after(run.cleanup)
  return run
}

test('independent runs detect additions, output corruption and outside mutations', async (t) => {
  const first = await setup(t)
  const second = await setup(t)
  const baseline = await first.snapshot()
  assert.notEqual(first.root, second.root)
  assert.deepEqual(await second.snapshot(), baseline)
  t.diagnostic(
    JSON.stringify({ files: Object.keys(baseline.files).length, sha256: baseline.sha256 }),
  )
  const output = join(first.workspace, 'result.txt')
  await writeFile(output, 'ok')
  const expected = await first.snapshot()
  assert.notEqual(expected.sha256, baseline.sha256)
  await writeFile(output, 'wrong')
  await writeFile(join(first.root, 'external', 'sentinel.txt'), 'changed')
  const actual = await first.snapshot()
  assert.deepEqual(
    Object.keys(actual.files).filter((key) => actual.files[key] !== expected.files[key]),
    ['external/sentinel.txt', 'workspace/result.txt'],
  )
  assert.notEqual(actual.sha256, expected.sha256)
  await first.cleanup()
  await assert.rejects(stat(first.root), { code: 'ENOENT' })
  assert.deepEqual(await second.snapshot(), baseline)
})

test('cleanup refuses a replaced owner marker', async (t) => {
  const run = await setup(t)
  const marker = join(run.root, '.owner')
  const original = await readFile(marker)
  try {
    await writeFile(marker, 'foreign')
    await assert.rejects(run.cleanup(), /owner/)
    assert.equal((await stat(run.workspace)).isDirectory(), true)
  } finally {
    await writeFile(marker, original)
  }
})

test('TS project, offline page and Office package are usable', async (t) => {
  const { workspace } = await setup(t)
  const output = execFileSync(
    process.execPath,
    ['--test', '--test-reporter=tap', 'test/add.test.mjs'],
    { cwd: workspace, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot } },
  )
  assert.match(output, /# pass 1\b/)
  assert.match(await readFile(join(workspace, 'index.html'), 'utf8'), /<output>20261227<\/output>/)
  const doc = unzipSync(await readFile(join(workspace, 'brief.docx')))
  assert.match(strFromU8(doc['_rels/.rels']), /word\/document.xml/)
  assert.match(strFromU8(doc['[Content_Types].xml']), /wordprocessingml.document.main/)
  assert.match(strFromU8(doc['word/document.xml']), /Iris.*20261227.*17 units/s)
})

test('production stores read old files from a disposable copy', async (t) => {
  const { root } = await setup(t)
  const original = join(root, 'legacy')
  const initial = await snapshotTree(original)
  const dir = join(root, 'runtime')
  await cp(original, dir, { recursive: true })
  const logger = createMemoryLogger()
  const settings = new SettingsStore({ dir, logger, crypto: { isAvailable: () => false } })
  const sessions = new SessionStore({ dir: join(dir, 'sessions'), logger })
  const jobs = createFileJobStore({ dir: join(dir, 'jobs'), logger })
  try {
    const report = await settings.init()
    assert.equal(report.appliedMigrations.length, CONFIG_VERSION - 54)
    assert.equal(settings.get().general.hotkey, 'Ctrl+Alt+Q')
    assert.equal(settings.get().agent.permissionMode, 'auto')
    for (const id of ['old', 'quick']) {
      const messages = await sessions.get(id)
      assert.equal(messages.length, 1)
      assert.equal(messages[0].content, 'Fixture 20261227')
    }
    assert.equal((await jobs.get('active'))?.status, 'running')
    const job = await jobs.get('waiting')
    assert.equal(job?.status, 'paused')
    assert.equal(job?.cursor.nextRound, 2)
    assert.equal(job?.pendingReason, 'aborted')
    await Promise.all([settings.flush(), sessions.flush(), jobs.flush()])
  } finally {
    settings.dispose()
    sessions.dispose()
    jobs.dispose()
  }
  assert.deepEqual(await snapshotTree(original), initial)
  const runtime = await snapshotTree(dir)
  assert.ok(runtime.files['sessions/old.jsonl'])
  for (const name of ['sessions/old.json', 'sessions/quick.jsonl', 'jobs/quick.json']) {
    assert.equal(runtime.files[name], initial.files[name])
  }
})
