/**
 * 持久进程启动与独立就绪状态机（T06.2，docs/06「持久管道进程启动与独立就绪」）。
 *
 * 纯逻辑、无 OS / Electron 依赖：宿主提供 `probe`（独立就绪探针）、`now` 与 `sleep`。
 * 判据只有一条：只有独立探针返回 `true` 且进程尚未退出，才记 `ready`。
 * 启动成功、`spawn` 回调或进程首行输出都不构成就绪证据。
 */

export type ReadinessOutcome = 'ready' | 'exited-before-ready' | 'ready-timeout'

export interface ReadinessSpec {
  /** 从 spawn 之后起算的最大就绪等待毫秒数。 */
  timeoutMs: number
  /** 每次探针失败后的轮询间隔毫秒数。 */
  intervalMs?: number
}

export interface ReadinessPorts {
  now(): number
  sleep(ms: number): Promise<void>
  /** 独立就绪探针（例如宿主侧 TCP 连接 / 外部端口探测）。 */
  probe(): Promise<boolean>
  /** 进程是否已退出；已退出时返回退出码。 */
  exited(): Promise<{ exited: boolean; code: number | null }>
  /** 探针超时后停止受管进程树，返回剩余活动进程数（应为 0）。 */
  stopTree(): Promise<number>
}

export interface ReadinessResult {
  outcome: ReadinessOutcome
  ready: boolean
  /** spawn 时刻的时钟值（相对起点毫秒）。 */
  startedAtMs: number
  /** 就绪或失败判定的时钟值（相对起点毫秒）。 */
  finishedAtMs: number
  /** 就绪探针执行次数（含成功那次）。 */
  probeAttempts: number
  /** 未就绪即退出时的退出码；其他轨迹为 null。 */
  exitCode: number | null
  /** 超时终止后剩余活动进程数；未超时为 0。 */
  remainingActive: number
}

export async function awaitProcessReadiness(
  spec: ReadinessSpec,
  ports: ReadinessPorts,
): Promise<ReadinessResult> {
  const origin = ports.now()
  const deadline = origin + Math.max(1, spec.timeoutMs)
  const interval = Math.max(1, spec.intervalMs ?? 50)
  let attempts = 0
  for (;;) {
    attempts += 1
    const probeOk = await ports.probe().catch(() => false)
    const status = await ports.exited()
    const at = ports.now() - origin
    if (probeOk && !status.exited) {
      return {
        outcome: 'ready',
        ready: true,
        startedAtMs: 0,
        finishedAtMs: at,
        probeAttempts: attempts,
        exitCode: null,
        remainingActive: 0,
      }
    }
    if (status.exited) {
      return {
        outcome: 'exited-before-ready',
        ready: false,
        startedAtMs: 0,
        finishedAtMs: at,
        probeAttempts: attempts,
        exitCode: status.code,
        remainingActive: 0,
      }
    }
    if (ports.now() >= deadline) {
      const remainingActive = await ports.stopTree()
      return {
        outcome: 'ready-timeout',
        ready: false,
        startedAtMs: 0,
        finishedAtMs: ports.now() - origin,
        probeAttempts: attempts,
        exitCode: null,
        remainingActive,
      }
    }
    await ports.sleep(Math.min(interval, Math.max(1, deadline - ports.now())))
  }
}
