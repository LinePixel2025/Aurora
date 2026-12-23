/**
 * 后台 LLM 请求的统一提示词前缀。
 *
 * 标题、摘要、起草等请求不是用户正在等待的主对话：它们不能进入主对话计数，也不能进入
 * prompt-cache 定型快照。各调用方只定义自己的 kind，由这里保证所有标记共享同一前缀；
 * 离线桩据此自动隔离，避免新增后台链路顶掉按计数寻址的冒烟请求。
 */
export const BACKGROUND_PROMPT_MARKER_PREFIX = 'AURORA_BACKGROUND_REQUEST'

/** 生成某个后台任务专属的稳定标记；kind 只描述用途，不携带用户输入。 */
export function backgroundPromptMarker(kind: string): string {
  const normalized = kind.trim()
  if (normalized === '') throw new Error('background prompt marker kind 不能为空')
  return `${BACKGROUND_PROMPT_MARKER_PREFIX}:${normalized}`
}

/** 判断任意消息文本是否带后台请求前缀；非字符串一律返回 false。 */
export function hasBackgroundPromptMarker(content: unknown): boolean {
  return typeof content === 'string' && content.includes(`${BACKGROUND_PROMPT_MARKER_PREFIX}:`)
}
