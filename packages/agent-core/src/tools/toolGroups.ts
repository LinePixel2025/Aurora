/**
 * 工具组登记表（docs/06 §5.4，阶段 3 / T3.4）。
 *
 * 模式与运行档按**组**开关工具面，而不是在各处重抄工具名清单：这里集中维护
 * 「工具名 → 组」的唯一口径，`RunProfile` 只声明要保留 / 摘除哪些组。
 *
 * 约定：
 * - `core` 是 Agent 自身能力（task / ask_user / todo / use_skill / 设置 / 自感知 …），
 *   **不可被组开关裁掉**；未登记的新内置工具也默认归 `core`（宁可少裁，不可误裁）。
 * - `plugin` / `mcp` 按固定前缀归组：插件与 MCP 工具名分别以 `plugin.` / `mcp.` 开头。
 * - 这里只管「组」，不管 sensitivity / 注册门控：只读档与注册级门控仍在各自原处生效。
 */

export const TOOL_GROUP_IDS = [
  'file',
  'terminal',
  'search',
  'office',
  'browser',
  'computerUse',
  'notify',
  'automation',
  'center',
  'image',
  'plugin',
  'mcp',
  'core',
] as const

export type ToolGroupId = (typeof TOOL_GROUP_IDS)[number]

/** 不可被 `allowedToolGroups` / `hiddenToolGroups` 裁剪的核心组。 */
export const CORE_TOOL_GROUP: ToolGroupId = 'core'

/** 组的中文名（提示词「本轮不可用的工具」与日志共用）。 */
export const TOOL_GROUP_LABELS: Record<ToolGroupId, string> = {
  file: '文件',
  terminal: '终端',
  search: '搜索',
  office: 'Office',
  browser: '浏览器',
  computerUse: 'Computer Use',
  notify: '通知与展示',
  automation: '自动化',
  center: 'Center',
  image: '图像',
  plugin: '插件',
  mcp: 'MCP',
  core: '核心',
}

/** 名字精确匹配的内置工具分组（前缀族在 `toolGroupOf` 里单独处理）。 */
const TOOL_NAME_GROUPS: Readonly<Record<string, ToolGroupId>> = {
  read_file: 'file',
  write_file: 'file',
  edit_file: 'file',
  list_dir: 'file',
  open_path: 'file',
  clipboard_read: 'file',
  clipboard_write: 'file',
  run_command: 'terminal',
  grep: 'search',
  glob: 'search',
  repo_map: 'search',
  web_fetch: 'search',
  notify_user: 'notify',
  notify_banner: 'notify',
  show_preview: 'notify',
  show_image: 'notify',
  view_image: 'image',
  screenshot: 'image',
  clipboard_read_image: 'image',
  generate_image: 'image',
}

/** 按名字解析工具组；未知工具（含未来新增内置工具）归 `core`。 */
export function toolGroupOf(name: string): ToolGroupId {
  if (name.startsWith('plugin.')) return 'plugin'
  if (name.startsWith('mcp.')) return 'mcp'
  if (name.startsWith('browser_')) return 'browser'
  if (name.startsWith('computer_')) return 'computerUse'
  if (name.startsWith('automation_')) return 'automation'
  if (name.startsWith('center_')) return 'center'
  if (name.startsWith('office_')) return 'office'
  return TOOL_NAME_GROUPS[name] ?? CORE_TOOL_GROUP
}

/** 某个工具名是否属于给定组（供视图过滤与测试复用）。 */
export function toolBelongsToGroup(name: string, group: ToolGroupId): boolean {
  return toolGroupOf(name) === group
}
