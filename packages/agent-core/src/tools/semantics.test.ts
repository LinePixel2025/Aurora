/**
 * 工具语义分类与重试门禁单测（docs/06 §4.1.1，阶段 03 T03.3）。
 */
import { describe, expect, it } from 'vitest'
import {
  READ_ONLY_TOOL_NAMES,
  VERIFIABLE_WRITE_TOOL_NAMES,
  digestOf,
  effectSemanticsOf,
  expectedWriteDigest,
  mayRetryToolOnce,
  sha256Hex,
} from './semantics.js'

describe('工具语义分类', () => {
  it('显式声明优先于内置名单与来源', () => {
    expect(effectSemanticsOf({ name: 'write_file', effectSemantics: 'read-only' }, 'builtin')).toBe(
      'read-only',
    )
    expect(
      effectSemanticsOf({ name: 'anything', effectSemantics: 'verifiable-write' }, 'plugin'),
    ).toBe('verifiable-write')
  })

  it('内置只读工具名单 → read-only；未分类内置工具默认 opaque', () => {
    for (const name of READ_ONLY_TOOL_NAMES) {
      expect(effectSemanticsOf({ name }, 'builtin')).toBe('read-only')
    }
    for (const name of VERIFIABLE_WRITE_TOOL_NAMES) {
      expect(effectSemanticsOf({ name }, 'builtin')).toBe('verifiable-write')
    }
    expect(effectSemanticsOf({ name: 'some_new_tool' }, 'builtin')).toBe('opaque')
    expect(effectSemanticsOf({ name: 'run_command' }, 'builtin')).toBe('opaque')
    expect(effectSemanticsOf({ name: 'notify_user' }, 'builtin')).toBe('opaque')
    expect(effectSemanticsOf({ name: 'computer_mouse' }, 'builtin')).toBe('opaque')
    expect(effectSemanticsOf({ name: 'todo_write' }, 'builtin')).toBe('opaque')
  })

  it('插件 / skill 一律 opaque；MCP 只有 readOnlyHint === true 才只读', () => {
    expect(effectSemanticsOf({ name: 'plugin.a.b' }, 'plugin')).toBe('opaque')
    expect(effectSemanticsOf({ name: 'skill_tool' }, 'skill')).toBe('opaque')
    expect(effectSemanticsOf({ name: 'read_file' }, 'plugin')).toBe('opaque')
    expect(effectSemanticsOf({ name: 'mcp.s.read' }, 'mcp')).toBe('opaque')
    expect(effectSemanticsOf({ name: 'mcp.s.read', readOnlyHint: true }, 'mcp')).toBe('read-only')
    expect(effectSemanticsOf({ name: 'mcp.s.read', readOnlyHint: false }, 'mcp')).toBe('opaque')
  })

  it('sensitivity 不参与语义推断：confirm 的只读工具仍是只读', () => {
    expect(effectSemanticsOf({ name: 'read_file' }, 'builtin')).toBe('read-only')
    const confirmRead = effectSemanticsOf({ name: 'mcp.s.run', readOnlyHint: true }, 'mcp')
    expect(confirmRead).toBe('read-only')
  })
})

describe('重试门禁', () => {
  const base = {
    tool: {
      name: 'mcp.s.query',
      idempotent: true,
      readOnlyHint: true,
      sensitivity: 'safe' as const,
    },
    source: 'mcp' as const,
    isError: true,
    errorKind: 'transient',
    sideEffects: false,
    attempt: 0,
  }

  it('只读 + transient + sideEffects:false + idempotent + 非 confirm 才允许重试一次', () => {
    expect(mayRetryToolOnce(base)).toBe(true)
    expect(mayRetryToolOnce({ ...base, attempt: 1 })).toBe(false)
    expect(mayRetryToolOnce({ ...base, isError: false })).toBe(false)
    expect(mayRetryToolOnce({ ...base, errorKind: 'permanent' })).toBe(false)
    expect(mayRetryToolOnce({ ...base, sideEffects: true })).toBe(false)
    expect(mayRetryToolOnce({ ...base, sideEffects: undefined })).toBe(false)
    expect(mayRetryToolOnce({ ...base, tool: { ...base.tool, idempotent: false } })).toBe(false)
    expect(mayRetryToolOnce({ ...base, tool: { ...base.tool, sensitivity: 'confirm' } })).toBe(
      false,
    )
  })

  it('已开始的步骤不得重试', () => {
    expect(mayRetryToolOnce({ ...base, alreadyStarted: true })).toBe(false)
  })

  it('可核对写入与不可确认副作用（含插件）不得盲重试', () => {
    const write = {
      ...base,
      tool: { name: 'write_file', idempotent: true, sensitivity: 'safe' as const },
      source: 'builtin' as const,
    }
    expect(mayRetryToolOnce(write)).toBe(false)
    expect(
      mayRetryToolOnce({
        ...base,
        tool: { name: 'plugin.x.y', idempotent: true, sensitivity: 'safe' as const },
        source: 'plugin',
      }),
    ).toBe(false)
    // 未声明只读的 MCP 即使 idempotent 也不重试
    expect(
      mayRetryToolOnce({
        ...base,
        tool: { name: 'mcp.s.write', idempotent: true, sensitivity: 'safe' as const },
      }),
    ).toBe(false)
  })

  it('兼容内置显式幂等且本次 sideEffects:false 的既有契约', () => {
    const flaky = {
      ...base,
      source: 'builtin' as const,
      tool: { name: 'flaky', idempotent: true, sensitivity: 'safe' as const },
    }
    expect(mayRetryToolOnce(flaky)).toBe(true)
    expect(mayRetryToolOnce({ ...flaky, sideEffects: true })).toBe(false)
  })
})

describe('摘要计算（不落原文）', () => {
  it('打开写文件 / 编辑的预期写后摘要', () => {
    const write = expectedWriteDigest('write_file', { path: 'a.txt', content: 'hi' })
    expect(write).toMatch(/^sha256:[0-9a-f]{32}$/)
    expect(write).not.toContain('a.txt')
    expect(write).not.toContain('hi')
    expect(
      expectedWriteDigest('write_file', { path: 'a.txt', content: 'hi', mode: 'overwrite' }),
    ).toBe(write)
    expect(
      expectedWriteDigest('write_file', { path: 'a.txt', content: 'hi', mode: 'append' }),
    ).not.toBe(write)
    expect(expectedWriteDigest('write_file', { path: 'a.txt', content: 'other' })).not.toBe(write)

    const edit = expectedWriteDigest('edit_file', { path: 'a.txt', oldString: 'a', newString: 'b' })
    expect(edit).toMatch(/^sha256:/)
    expect(expectedWriteDigest('edit_file', { path: 'a.txt', oldString: 'a' })).toBeUndefined()
    expect(expectedWriteDigest('write_file', null)).toBeUndefined()
    expect(expectedWriteDigest('run_command', { command: 'echo hi' })).toBeUndefined()
  })

  it('digestOf 空串 / undefined 不编造摘要；sha256Hex 稳定', () => {
    expect(digestOf(undefined)).toBeUndefined()
    expect(digestOf('')).toBeUndefined()
    expect(digestOf('abc')).toMatch(/^sha256:[0-9a-f]{32}$/)
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })
})
