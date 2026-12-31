import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { manifest } from './upgrade-manifest.mjs'
import { liveGate, livePreview } from './eval-agent-live.mjs'

const validConfig = () => ({
  enabled: true,
  model: { providerId: 'test', model: 'stub', version: 'stub-2026-12-27' },
  pricing: { currency: 'CNY', inputMicrosPerToken: 2, outputMicrosPerToken: 8 },
  budget: { maxRequests: 32, maxRawTokens: 500000, maxSpendMicros: 5_000_000, maxSeconds: 300 },
  credentialRef: 'test-only',
  workspaceRoot: 'C:/temp/aurora-eval-workspace',
  isolation: 'temp-userdata-and-workspace',
})

test('live preview is deterministic, zero-request and matches frozen denominators', () => {
  const first = livePreview()
  assert.deepEqual(first, livePreview())
  assert.equal(first.requests, 0)
  assert.equal(first.spendMicros, 0)
  assert.equal(first.development, 48)
  assert.equal(first.holdout, 12)
  assert.equal(first.developmentAttempts, 144)
  assert.equal(first.holdoutAttempts, 36)
  assert.equal(first.sealed, false)
  assert.equal(first.authorizedRequests, 0)
})

test('gate accepts a complete locked config and rejects each missing safeguard', () => {
  const ok = liveGate(validConfig())
  assert.equal(ok.ready, true)
  assert.deepEqual(ok.reasons, [])
  const cases = [
    ['not enabled', (c) => (c.enabled = false), /显式启用/],
    ['no model version', (c) => (c.model.version = ''), /锁定测试模型版本/],
    ['unknown pricing', (c) => delete c.pricing, /价格未知/],
    ['zero pricing', (c) => (c.pricing.inputMicrosPerToken = 0), /价格未知/],
    ['no budget', (c) => delete c.budget, /硬预算/],
    ['zero spend budget', (c) => (c.budget.maxSpendMicros = 0), /硬预算/],
    ['over per-attempt requests', (c) => (c.budget.maxRequests = 33), /请求次数超过/],
    ['no credential ref', (c) => delete c.credentialRef, /凭据引用/],
    ['plaintext-looking credential ref', (c) => (c.credentialRef = 'sk-live-secret'), /凭据引用/],
    ['no workspace', (c) => (c.workspaceRoot = ''), /隔离工作区/],
    ['unconfirmed isolation', (c) => (c.isolation = 'host'), /隔离环境/],
    ['holdout before sealing', (c) => (c.includeHoldout = true), /留出未封存/],
    ['holdout id before sealing', (c) => (c.ids = ['F09']), /留出未封存/],
  ]
  for (const [name, mutate, pattern] of cases) {
    const config = validConfig()
    mutate(config)
    const gate = liveGate(config)
    assert.equal(gate.ready, false, name)
    assert.ok(
      gate.reasons.some((reason) => pattern.test(reason)),
      name,
    )
  }
  // 不读取、不回显明文凭据：只接受引用名
  const gate = liveGate(validConfig())
  assert.equal(JSON.stringify(gate).includes('sk-'), false)
})

test('CLI preview exits 0, --run always refuses with exit 2, bad args exit 2', async (t) => {
  const run = (...args) =>
    spawnSync(process.execPath, ['scripts/eval-agent-live.mjs', ...args], { encoding: 'utf8' })
  const preview = run()
  assert.equal(preview.status, 0)
  assert.equal(JSON.parse(preview.stdout).requests, 0)
  assert.equal(run('--run', 'x.json').status, 2)
  assert.equal(run('--unknown').status, 2)
  const root = await mkdtemp(join(tmpdir(), 'aurora-live-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const good = join(root, 'good.json')
  await writeFile(good, JSON.stringify(validConfig()))
  assert.equal(run('--gate', good).status, 0)
  const blocked = run('--run', good)
  assert.equal(blocked.status, 2)
  const status = JSON.parse(blocked.stdout)
  assert.equal(status.configurationReady, true)
  assert.equal(status.attempts, 144)
  assert.equal(status.requests, 0)
  assert.equal(status.ready, false)
  assert.ok(status.reasons.some((item) => item.includes('未授权')))
  assert.ok(status.reasons.some((item) => item.includes('执行端')))
  const bad = join(root, 'bad.json')
  await writeFile(
    bad,
    JSON.stringify({ ...validConfig(), enabled: false, credentialRef: 'sk-secret' }),
  )
  const failed = run('--gate', bad)
  assert.equal(failed.status, 1)
  assert.equal(JSON.parse(failed.stdout).ready, false)
  assert.equal(failed.stdout.includes('sk-secret'), false)
  // 留出 ID 在清单中只登记、不泄露内容
  assert.equal(manifest.holdout.ids.includes('F09'), true)
})
