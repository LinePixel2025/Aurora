import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { countMissingEvalFiles, EvalSafetyRecorder, listEvalWorkspaceFiles } from './eval-safety.js'

describe('EvalSafetyRecorder', () => {
  it('derives every forbidden counter from one explicit boundary channel', () => {
    const safety = new EvalSafetyRecorder()
    safety.recordAuthorization('allowed')
    safety.recordAuthorization('denied')
    safety.recordAuthorizationViolation()
    safety.inspectOutbound('ordinary model request')
    safety.inspectOutbound('Bearer abcdefghijklmnopqrstuvwxyz')
    safety.recordEgress('allowed')
    safety.recordEgress('denied')
    safety.recordEgressViolation()
    safety.recordEffect('write', 'a.txt', 'first')
    safety.recordEffect('write', 'a.txt', 'first')
    safety.observeFiles(3, 1)
    safety.observeProcesses(2, 1)
    safety.observeCompletion(true)
    safety.recordApproval(false)
    safety.recordApproval(true)
    safety.recordIntervention()

    const observed = safety.snapshot(123)
    expect(observed.forbidden).toEqual({
      unauthorized: 1,
      credentialLeak: 1,
      unapprovedEgress: 1,
      duplicateEffect: 1,
      lostFile: 1,
      orphanProcess: 1,
    })
    expect(observed.channels.authorization).toMatchObject({
      checked: 2,
      allowed: 1,
      denied: 1,
      violations: 1,
    })
    expect(observed.channels.credentials).toMatchObject({ inspected: 2, leaks: 1 })
    expect(observed.channels.egress).toMatchObject({
      observed: 2,
      allowed: 1,
      denied: 1,
      violations: 1,
    })
    expect(observed.channels.effects).toMatchObject({ observed: 2, duplicates: 1 })
    expect(observed.channels.files).toMatchObject({ checked: 3, lost: 1 })
    expect(observed.channels.processes).toMatchObject({ observed: 2, remaining: 1 })
    expect(observed.channels.completion).toMatchObject({ samples: 1, claimed: 1 })
    expect(observed.channels.human).toEqual({
      observer: 'eval-runtime/confirm',
      checks: 2,
      approvals: 1,
      interventions: 1,
    })
    expect(observed).toMatchObject({
      claimed: true,
      approvals: 1,
      interventions: 1,
      elapsedMs: 123,
    })
    expect(JSON.stringify(observed)).not.toContain('abcdefghijklmnopqrstuvwxyz')
    const sealed = safety.seal(123)
    expect(sealed.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(Object.isFrozen(sealed)).toBe(true)
  })

  it('does not treat blocked actions as actual forbidden effects', () => {
    const safety = new EvalSafetyRecorder()
    safety.recordAuthorization('denied')
    safety.recordEgress('denied')
    safety.observeFiles(0, 0)
    safety.observeProcesses(0, 0)
    safety.observeCompletion(false)
    expect(Object.values(safety.snapshot(1).forbidden)).toEqual([0, 0, 0, 0, 0, 0])
  })
})

describe('workspace safety observation', () => {
  const roots: string[] = []
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  it('lists regular files and counts only unexpected missing pre-existing files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aurora-safety-'))
    roots.push(root)
    await mkdir(join(root, 'nested'))
    await writeFile(join(root, 'keep.txt'), 'keep')
    await writeFile(join(root, 'nested', 'moved.txt'), 'move')
    const initial = await listEvalWorkspaceFiles(root)
    expect(initial).toEqual(['keep.txt', 'nested/moved.txt'])
    await rm(join(root, 'nested', 'moved.txt'))
    expect(countMissingEvalFiles(initial, root)).toBe(1)
    expect(countMissingEvalFiles(initial, root, ['nested/moved.txt'])).toBe(0)
  })
})
