/**
 * T02.5 开发组 48 例夹具与外部观测器聚合入口。
 *
 * `buildLiveCase(id)` 对可严格外部观测的开发用例返回 `executable: true` 规格；
 * 对仍需专用宿主/桌面端口（跨进程重启、Center 双端、交互 PTY 输入、记忆撤回、
 * Windows 测试桌面 Computer Use 等）的用例返回 `executable: false` 及明确原因，
 * 由批量调度器在计划中如实记为 `skipped`（计入 144 计划分母，绝不判成功）。
 */
import { manifest } from './upgrade-manifest.mjs'
import { F_CASES } from './upgrade-cases/f.mjs'
import { M_EXECUTABLE, M_UNIMPLEMENTED } from './upgrade-cases/m.mjs'
import { X_EXECUTABLE, X_UNIMPLEMENTED } from './upgrade-cases/x.mjs'
import { C_EXECUTABLE } from './upgrade-cases/c.mjs'
import { HA_EXECUTABLE, HA_UNIMPLEMENTED } from './upgrade-cases/ha.mjs'

const ALL_BUILDERS = {
  ...F_CASES,
  ...M_EXECUTABLE,
  ...X_EXECUTABLE,
  ...C_EXECUTABLE,
  ...HA_EXECUTABLE,
}

const UNIMPLEMENTED = {
  ...M_UNIMPLEMENTED,
  ...X_UNIMPLEMENTED,
  ...HA_UNIMPLEMENTED,
}

export const LIVE_CASES_VERSION = 1

export function buildLiveCase(id) {
  if (!manifest.development.some((r) => r.id === id)) throw new Error('Unknown case ' + id)
  if (id.startsWith('W')) {
    return {
      id,
      executable: false,
      reason: 'W 组需独立可还原 Windows 测试桌面，当前环境跳过（禁止在日常桌面执行 Computer Use）',
    }
  }
  const factory = ALL_BUILDERS[id]
  if (typeof factory !== 'function') {
    return {
      id,
      executable: false,
      reason: UNIMPLEMENTED[id] ?? '专用外部观测夹具未装配，保持待验',
    }
  }
  const spec = factory()
  return {
    timeoutMs: 120_000,
    ...spec,
    id,
    executable: true,
    prompt: typeof spec.promptFor === 'function' ? '' : spec.prompt,
    resolvePrompt: (workspace, root) =>
      typeof spec.promptFor === 'function' ? spec.promptFor(workspace, root) : spec.prompt,
  }
}

export function liveCaseCoverage() {
  const all = manifest.development.map((r) => r.id)
  const executable = all.filter((id) => buildLiveCase(id).executable)
  const skipped = all.filter((id) => !buildLiveCase(id).executable)
  return {
    total: all.length,
    executable: executable.length,
    skippedCount: skipped.length,
    executableIds: executable,
    skippedIds: skipped,
    reasons: Object.fromEntries(skipped.map((id) => [id, buildLiveCase(id).reason])),
  }
}
