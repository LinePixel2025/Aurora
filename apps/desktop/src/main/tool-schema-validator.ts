/**
 * 工具入参 JSON Schema 校验端口（docs/06 §4.0.2 / T2.4）。
 *
 * Ajv 与编译缓存都留在主进程；内核只在 JSON.parse 成功后调用这个纯函数端口。
 */
import Ajv, { type ValidateFunction } from 'ajv'
import type { ToolInputValidator } from '@aurora/agent-core'
import type { Logger } from '@aurora/shared'

function valueType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function formatPath(path: string): string {
  if (path === '') return '根对象'
  return path.replace(/^\//, '').replaceAll('/', '.')
}

export function createToolInputValidator(logger?: Logger): ToolInputValidator {
  const ajv = new Ajv({
    strict: false,
    allErrors: true,
    // 不自动改写模型输入；additionalProperties 的宽松由 schema 默认语义决定。
    removeAdditional: false,
  })
  const compiled = new Map<string, ValidateFunction | null>()

  return ({ toolName, schema, value }) => {
    let validate = compiled.get(toolName)
    if (validate === undefined) {
      try {
        validate = ajv.compile(schema)
      } catch (error) {
        compiled.set(toolName, null)
        logger?.warn('工具参数 schema 编译失败，已跳过校验', {
          tool: toolName,
          error: error instanceof Error ? error.message : String(error),
        })
        return { ok: true, skipped: true }
      }
      compiled.set(toolName, validate)
    }
    if (validate === null) return { ok: true, skipped: true }
    if (validate(value)) return { ok: true }

    const error = validate.errors?.[0]
    if (error === undefined) return { ok: true, skipped: true }
    const field = formatPath(error.instancePath)
    const expected =
      typeof error.params['type'] === 'string'
        ? error.params['type']
        : error.keyword === 'required'
          ? `必填字段 ${String(error.params['missingProperty'] ?? '')}`
          : String(error.message ?? error.keyword)
    const actual =
      error.keyword === 'required'
        ? '缺失'
        : valueType(
            error.instancePath
              .split('/')
              .filter((part) => part !== '')
              .reduce<unknown>(
                (current, part) =>
                  typeof current === 'object' && current !== null
                    ? (current as Record<string, unknown>)[part]
                    : undefined,
                value,
              ),
          )
    const target =
      error.keyword === 'required'
        ? formatPath(error.instancePath) + '.' + String(error.params['missingProperty'] ?? '')
        : field
    return {
      ok: false,
      message: `工具参数校验失败：字段 ${target} 期望 ${expected}，实际为 ${actual}；请修正后重试。`,
    }
  }
}
