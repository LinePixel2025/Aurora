/**
 * 模式级工具组策略（docs/06 §5.4，阶段 3 / T3.4）。
 *
 * 只声明「哪些工具组在该模式下不可用」与原因；真正的裁剪由内核 `RunProfile`
 * 的 `hiddenToolGroups` / `allowedToolGroups` 完成。这里不重抄工具名清单。
 *
 * 现行口径（保守）：
 * - ClassRoom Mode（学习资料归类 / 提醒）：摘除 `computerUse` 组 —— 不默认提供接管桌面的能力，
 *   需要时切到工作模式；其余组保持可用（文件 / 搜索 / Office / 浏览器 / 通知等）。
 * - 工作模式与普通交互：不按组额外裁剪（完整工具面）。
 */
import type { RunProfile } from '@aurora/agent-core'
import type { ModeId } from '@aurora/shared'

export const CLASSROOM_TOOL_TRIM_REASON =
  'ClassRoom Mode 面向学习资料归类与提醒，不默认提供接管桌面的能力；需要时请切换到工作模式'

export function modeToolGroupProfile(
  mode: ModeId,
): Pick<RunProfile, 'hiddenToolGroups' | 'toolTrimReason'> | undefined {
  if (mode === 'classroom') {
    return {
      hiddenToolGroups: ['computerUse'],
      toolTrimReason: CLASSROOM_TOOL_TRIM_REASON,
    }
  }
  return undefined
}
