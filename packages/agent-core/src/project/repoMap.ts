import type { ToolDefinition } from '../tools/registry.js'

export const REPO_MAP_TOOL_NAME = 'repo_map'
export const REPO_MAP_LIMIT = 5
const MAX_TERM = 200
const MAX_SCOPE = 240
const QUERY_KINDS = ['symbol', 'path', 'package', 'dependency', 'script', 'test'] as const

export interface RepoMapQuery {
  kind: (typeof QUERY_KINDS)[number]
  term: string
  scope?: string
}

export interface RepoMapHit {
  path: string
  line: number
  reason: 'export' | 're-export' | 'vue-binding' | 'path' | 'manifest' | 'import' | 'test' | 'text'
  /** SHA-256 of the exact file bytes at the reported location. */
  version: string
}

export interface RepoMapResult {
  source: 'index' | 'text' | 'unavailable'
  hits: readonly RepoMapHit[]
  incomplete: boolean
  reason?: 'no-project' | 'binding-changed' | 'worker-unavailable' | 'scope-unavailable'
}

export interface RepoMapPort {
  query(sessionId: string, query: RepoMapQuery, signal?: AbortSignal): Promise<RepoMapResult>
}

export function readRepoMapQuery(input: unknown): RepoMapQuery | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined
  const { kind, term, scope } = input as Record<string, unknown>
  if (Object.keys(input).some((key) => key !== 'kind' && key !== 'term' && key !== 'scope')) {
    return undefined
  }
  const validKind = QUERY_KINDS.find((value) => value === kind)
  if (validKind === undefined || typeof term !== 'string' || term.length > MAX_TERM)
    return undefined
  if (term.trim() === '' || hasControlCharacters(term)) return undefined
  if (scope === undefined) return { kind: validKind, term: term.trim() }
  if (typeof scope !== 'string' || scope.length > MAX_SCOPE || hasControlCharacters(scope)) {
    return undefined
  }
  // Accept both separators, including on POSIX, so drive, UNC and parent paths never pass.
  const normalizedScope = scope.replaceAll('\\', '/').replace(/\/$/, '')
  if (
    /[:*?"<>|]/.test(normalizedScope) ||
    normalizedScope.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    return undefined
  }
  return { kind: validKind, term: term.trim(), scope: normalizedScope }
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
}

export function createRepoMapTool(port: RepoMapPort): ToolDefinition {
  return {
    name: REPO_MAP_TOOL_NAME,
    description:
      '在会话已绑定的项目中定位符号、路径、包、静态依赖、脚本或测试。最多返回五个候选的相对路径、行号、命中依据和文件版本。用 read_file 核对原文后再编辑。',
    sensitivity: 'safe',
    effectSemantics: 'read-only',
    timeoutMs: 22_000,
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: [...QUERY_KINDS] },
        term: { type: 'string', minLength: 1, maxLength: MAX_TERM },
        scope: { type: 'string', maxLength: MAX_SCOPE, description: '可选的项目相对子目录' },
      },
      required: ['kind', 'term'],
      additionalProperties: false,
    },
    async execute(input, ctx) {
      const query = readRepoMapQuery(input)
      if (query === undefined) {
        return { isError: true, content: '请输入有效查询和项目相对子目录。' }
      }
      const result = await port.query(ctx.sessionId, query, ctx.signal)
      const summary = result.reason
        ? {
            'no-project': '当前会话未绑定可查询的项目',
            'binding-changed': '项目绑定已变化，请重新查询',
            'worker-unavailable': '项目地图暂不可用，可用 grep 或 glob 继续定位',
            'scope-unavailable': '项目子目录不可用',
          }[result.reason]
        : `${result.source === 'text' ? '文本检索' : '项目地图'}找到 ${result.hits.length} 个候选${result.incomplete ? '，扫描可能不完整' : ''}`
      return { content: `${summary}\n${JSON.stringify(result)}`, summary }
    },
  }
}
