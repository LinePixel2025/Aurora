import { describe, expect, it } from 'vitest'
import { createMemoryLogger } from '@aurora/shared'
import { createToolInputValidator } from './tool-schema-validator.js'

const schema = {
  type: 'object' as const,
  properties: { text: { type: 'string' }, count: { type: 'number' } },
  required: ['text'],
}

describe('工具入参 JSON Schema 校验', () => {
  it('合法入参通过，缺必填与类型错指出字段 / 期望 / 实际', () => {
    const validate = createToolInputValidator()
    expect(validate({ toolName: 't', schema, value: { text: 'ok' } })).toEqual({ ok: true })
    const missing = validate({ toolName: 't', schema, value: {} })
    expect(missing.ok).toBe(false)
    expect(missing.message).toContain('text')
    expect(missing.message).toContain('缺失')
    const wrong = validate({ toolName: 't', schema, value: { text: 42 } })
    expect(wrong.ok).toBe(false)
    expect(wrong.message).toContain('字段 text')
    expect(wrong.message).toContain('string')
    expect(wrong.message).toContain('number')
  })

  it('未显式禁用的多余字段不报错', () => {
    const validate = createToolInputValidator()
    expect(validate({ toolName: 't', schema, value: { text: 'ok', extra: true } })).toEqual({
      ok: true,
    })
  })

  it('schema 编译失败时跳过校验并记 warning，不阻断工具', () => {
    const logger = createMemoryLogger()
    const validate = createToolInputValidator(logger)
    const result = validate({
      toolName: 'broken',
      schema: { type: 'object', properties: {}, $ref: '#/$defs/missing' },
      value: { anything: true },
    })
    expect(result).toMatchObject({ ok: true, skipped: true })
    expect(logger.entries.some((line) => line.includes('schema 编译失败'))).toBe(true)
  })
})
