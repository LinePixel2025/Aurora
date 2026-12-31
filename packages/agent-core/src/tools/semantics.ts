/**
 * 工具语义分类（docs/06 §4.1.1，阶段 03 T03.3）。
 *
 * 独立于 `sensitivity`（权限档）—— 只读 ≠ 无副作用、confirm ≠ 不可重试。
 * 未声明 `effectSemantics` 的工具按来源与内置名单判定：
 * - 纯读取：仅明确枚举的内置 / MCP `readOnlyHint` 工具；
 * - 可核对写入：`write_file` / `edit_file`（带写前快照，可核对写后摘要）；
 * - 其余一律按不可确认副作用（opaque）：命令、通知、鼠标点击、剪贴板写、插件、
 *   未声明只读的 MCP、以及未分类的内置工具。
 */
import { createHash } from 'node:crypto'
import type { EffectSemantics } from '../jobs/effects.js'
import type { ToolDefinition, ToolSourceKind } from './registry.js'

/** 明确无外部副作用的只读工具名。 */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'grep',
  'glob',
  'todo_read',
  'office_read',
  'office_help',
  'web_fetch',
  'skill_read',
  'center_status',
  'automation_list',
  'automation_history',
  'computer_screenshot',
  'computer_window',
  'computer_wait',
  'browser_snapshot',
  'browser_read',
  'browser_wait',
  'browser_screenshot',
  'screenshot',
  'show_image',
  'image_read',
])

/** 带写前快照、可核对目标摘要的写入工具名。 */
export const VERIFIABLE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(['write_file', 'edit_file'])

/**
 * 判定一个工具的副作用语义。
 *
 * 优先级：工具显式声明 → 来源（插件 / MCP / skill）→ 内置名单 → 默认 opaque。
 * 特别注意：MCP 只有显式 `readOnlyHint === true` 才算只读，未声明一律 opaque；
 * 插件与 skill 一律 opaque（它们可能执行任意脚本）。
 */
export function effectSemanticsOf(
  tool: Pick<ToolDefinition, 'name' | 'effectSemantics' | 'readOnlyHint'>,
  source?: ToolSourceKind,
): EffectSemantics {
  if (tool.effectSemantics !== undefined) return tool.effectSemantics
  if (source === 'plugin' || source === 'skill') return 'opaque'
  if (source === 'mcp') return tool.readOnlyHint === true ? 'read-only' : 'opaque'
  if (VERIFIABLE_WRITE_TOOL_NAMES.has(tool.name)) return 'verifiable-write'
  if (READ_ONLY_TOOL_NAMES.has(tool.name) || tool.readOnlyHint === true) return 'read-only'
  return 'opaque'
}

/** SHA-256 十六进制摘要（只保存摘要，不落原文）。 */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * 目标摘要：去掉路径 / 参数原文后稳定的短标识（带 `sha256:` 前缀）。
 * 传 `undefined` / 空串返回 undefined（不编造摘要）。
 */
export function digestOf(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  return `sha256:${sha256Hex(value).slice(0, 32)}`
}

/**
 * 可核对写入的预期写后摘要：从工具入参取「写入路径 + 写入内容」计算。
 * 只用于一致性核对（不记录原文）；参数缺失或形状不对时返回 undefined。
 */
export function expectedWriteDigest(tool: string, input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  if (tool === 'write_file') {
    const path = record['path']
    const content = record['content']
    if (typeof path !== 'string' || typeof content !== 'string') return undefined
    const mode = record['mode'] === 'append' ? 'append' : 'overwrite'
    return digestOf(JSON.stringify({ tool, path, content, mode }))
  }
  if (tool === 'edit_file') {
    const path = record['path']
    const oldString = record['oldString']
    const newString = record['newString']
    if (
      typeof path !== 'string' ||
      typeof oldString !== 'string' ||
      typeof newString !== 'string'
    ) {
      return undefined
    }
    const replaceAll = record['replaceAll'] === true
    return digestOf(JSON.stringify({ tool, path, oldString, newString, replaceAll }))
  }
  return undefined
}

/**
 * 是否允许循环层对一次瞬时错误重试一次（docs/06 §4.1.1 / 原 §5 口径）。
 *
 * 五条同时满足才重试：首次尝试、`transient`、工具自报 `sideEffects === false`、
 * `idempotent === true`、非 confirm 档；且语义必须是**纯读取**（可核对写入 / 不可确认
 * 副作用即使声明了 idempotent 也不得盲重试）。已经开始的步骤不得换尝试号重来。
 */
export function mayRetryToolOnce(input: {
  tool: Pick<
    ToolDefinition,
    'name' | 'effectSemantics' | 'readOnlyHint' | 'idempotent' | 'sensitivity'
  >
  source?: ToolSourceKind
  isError: boolean
  errorKind?: string
  sideEffects?: boolean
  attempt: number
  alreadyStarted?: boolean
}): boolean {
  if (input.attempt !== 0) return false
  if (!input.isError || input.errorKind !== 'transient') return false
  if (input.sideEffects !== false) return false
  if (input.tool.idempotent !== true) return false
  if (input.tool.sensitivity === 'confirm') return false
  if (input.alreadyStarted === true) return false
  const semantics = effectSemanticsOf(input.tool, input.source)
  if (semantics === 'read-only') return true
  // 兼容既有契约：内置工具显式声明 idempotent:true 且本次明确 sideEffects:false
  // 的未归类内置工具（opaque 且未在只读 / 可核对写入名单里）仍允许一次瞬时重试；
  // 插件、MCP（除 readOnlyHint）、可核对写入与已开始的步骤一律不得盲重试。
  return (
    semantics === 'opaque' &&
    (input.source === undefined || input.source === 'builtin') &&
    input.tool.effectSemantics === undefined &&
    input.tool.readOnlyHint !== true
  )
}
