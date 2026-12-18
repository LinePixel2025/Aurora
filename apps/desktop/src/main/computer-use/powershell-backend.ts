/**
 * PowerShell 后端（默认，v39 行为零变化）——薄包装 `ComputerUseInputHost`。
 *
 * 每条方法都是旧 `port.ts` 里对应 host op 的 1:1 迁移：
 * - 指针落点校验、`withModifiers`（key_down → 动作 → key_up）、`window_active` 的列表回落
 *   都保持既有顺序与文案；
 * - 回执不填 `effect` / `note`，所以 `port.ts` 生成的模型可见文案与重构前逐字一致；
 * - 同一个实例同时实现 `ComputerUseGuardProbe`：Cua 模式下它负责静态缺口 op（命中测试 /
 *   窗口信息 / 指针移动 / 窗口显隐关闭等），**不会**因为 Cua 运行时拒绝而承接输入动作。
 */
import type {
  BackendActionOutcome,
  BackendClickRequest,
  BackendDragRequest,
  BackendHealth,
  BackendHotkeyRequest,
  BackendPoint,
  BackendScrollRequest,
  BackendTypeRequest,
  BackendUiActionRequest,
  BackendUiActionResult,
  BackendUiFindFilter,
  BackendUiNode,
  BackendUiTreeOptions,
  BackendWindowInfo,
  ComputerUseBackend,
  ComputerUseGuardProbe,
} from './backend.js'
import { backendPointDistance } from './backend.js'
import { HostCommandError, type ComputerUseInputHost } from './input-host.js'
import type { LaunchHostResult } from './launch.js'

export class PowerShellBackend implements ComputerUseBackend, ComputerUseGuardProbe {
  readonly kind = 'powershell' as const
  private readonly host: ComputerUseInputHost

  constructor(host: ComputerUseInputHost) {
    this.host = host
  }

  get available(): boolean {
    return process.platform === 'win32'
  }

  private health(info: { powershell: string; uia: boolean }): BackendHealth {
    return {
      kind: 'powershell',
      ready: true,
      version: info.powershell,
      uia: info.uia,
      details: { powershell: info.powershell },
    }
  }

  async ensureReady(): Promise<BackendHealth> {
    const info = await this.host.ensureReady()
    return this.health(info)
  }

  async diagnose(): Promise<BackendHealth> {
    const info = await this.host.diagnose()
    return this.health(info)
  }

  async endSession(): Promise<void> {
    // 常驻宿主持久化：会话结束不杀宿主（下一次授权继续复用）。
  }

  async dispose(): Promise<void> {
    await this.host.stop()
  }

  // ── 指针 / 输入 ──────────────────────────────────────────────────────────

  async cursorGet(): Promise<BackendPoint> {
    return this.host.request<BackendPoint>('cursor_get')
  }

  /**
   * 把真实指针移到物理点并校验落点（旧 `port.movePointer` 的逐字迁移）：
   * 第一次按给定时长移动；落点偏差 >2px 或没有回执时再做一次 0ms 的瞬移校验。
   */
  async mouseMove(point: BackendPoint, durationMs: number): Promise<BackendPoint> {
    const requested = { x: Math.round(point.x), y: Math.round(point.y) }
    const first = await this.host.request<BackendPoint>('mouse_move', {
      ...requested,
      durationMs,
    })
    if (first !== undefined && backendPointDistance(first, requested) <= 2) return first
    const second = await this.host.request<BackendPoint>('mouse_move', {
      ...requested,
      durationMs: 0,
    })
    if (second === undefined || backendPointDistance(second, requested) > 2) {
      throw new Error('指针没有落到目标位置（可能被系统 / 其他程序拦截），已取消后续动作。')
    }
    return second
  }

  async click(request: BackendClickRequest): Promise<BackendActionOutcome> {
    // 旧端口顺序：先把指针瞬移到落点（movePointer(start, 0)），再按住修饰键点击。
    await this.mouseMove(request.point, 0)
    await this.withModifiers(request.modifiers, async () => {
      const response = await this.host.request<BackendPoint>('mouse_click', {
        button: request.button,
        count: request.count,
      })
      if (response === undefined) throw new Error('点击没有回执')
    })
    return { delivery: 'foreground' }
  }

  async drag(request: BackendDragRequest): Promise<BackendActionOutcome> {
    await this.mouseMove(request.from, 0)
    await this.withModifiers(request.modifiers, async () => {
      await this.host.request('mouse_drag', {
        x: Math.round(request.from.x),
        y: Math.round(request.from.y),
        toX: Math.round(request.to.x),
        toY: Math.round(request.to.y),
        button: request.button,
        durationMs: request.durationMs,
      })
    })
    return { delivery: 'foreground' }
  }

  async scroll(request: BackendScrollRequest): Promise<BackendActionOutcome> {
    // 带坐标的滚轮：旧端口先 movePointer(start, 0)；不带坐标则保持指针不动。
    if (request.positionPointer === true) await this.mouseMove(request.at, 0)
    await this.withModifiers(request.modifiers, async () => {
      await this.host.request('mouse_scroll', { dx: request.dx, dy: request.dy })
    })
    return { delivery: 'foreground' }
  }

  async typeText(request: BackendTypeRequest): Promise<BackendActionOutcome & { chars: number }> {
    // 旧端口不向宿主传目标窗口（前台窗口已由 port 校验）；target 仅 Cua 使用。
    const response = await this.host.request<{ chars: number }>('key_type', {
      text: request.text,
      submit: request.submit,
      delayMs: request.delayMs,
    })
    return { delivery: 'foreground', chars: response?.chars ?? request.text.length }
  }

  async hotkey(request: BackendHotkeyRequest): Promise<BackendActionOutcome> {
    await this.host.request('key_chord', { keys: request.keys })
    return { delivery: 'foreground' }
  }

  private async withModifiers(
    modifiers: string[] | undefined,
    run: () => Promise<void>,
  ): Promise<void> {
    const keys = modifiers ?? []
    try {
      for (const key of keys) await this.host.request('key_down', { key })
      await run()
    } finally {
      for (const key of [...keys].reverse()) {
        try {
          await this.host.request('key_up', { key })
        } catch {
          // 释放失败不掩盖主错误；宿主退出前还有 release_all
        }
      }
    }
  }

  // ── 守卫读 + 窗口 / 启动 / UIA ───────────────────────────────────────────

  async systemInfo(): Promise<{ powershell: string; uia: boolean }> {
    const info = await this.host.request<{ powershell: string; uia: boolean }>('system_info')
    return { powershell: info.powershell, uia: info.uia }
  }

  async releaseAll(): Promise<void> {
    try {
      await this.host.request('release_all')
    } catch {
      // 退出清理：宿主可能已退出，失败不阻塞
    }
  }

  async hitTest(point: BackendPoint): Promise<BackendWindowInfo | undefined> {
    return this.host.request<BackendWindowInfo | undefined>('hit_test', {
      x: Math.round(point.x),
      y: Math.round(point.y),
    })
  }

  async windowList(): Promise<BackendWindowInfo[]> {
    const result = await this.host.request<{ windows: BackendWindowInfo[] }>('window_list', {})
    return result?.windows ?? []
  }

  async windowActive(): Promise<BackendWindowInfo | null> {
    try {
      const active = await this.host.request<BackendWindowInfo | null>('window_active')
      if (active != null) return active
    } catch (error) {
      // window_active 偶发拿不到（前台切换瞬间 / 系统弹层），保留 error 仅用于注释说明
      void error
    }
    try {
      const windows = await this.windowList()
      return windows.find((item) => item.foreground) ?? null
    } catch {
      return null
    }
  }

  async windowInfo(windowId: string): Promise<BackendWindowInfo | undefined> {
    try {
      return await this.host.request<BackendWindowInfo>('window_info', { windowId })
    } catch {
      return undefined
    }
  }

  async windowActivate(windowId: string): Promise<{ activated: boolean; message?: string }> {
    const response = await this.host.request<{ activated?: boolean; message?: string }>(
      'window_activate',
      { windowId },
    )
    return {
      activated: response?.activated === true,
      ...(response?.message === undefined ? {} : { message: response.message }),
    }
  }

  async windowMove(request: {
    windowId: string
    x: number
    y: number
    width: number
    height: number
  }): Promise<BackendWindowInfo> {
    return this.host.request<BackendWindowInfo>('window_move', {
      windowId: request.windowId,
      x: request.x,
      y: request.y,
      width: request.width,
      height: request.height,
    })
  }

  async windowShow(
    windowId: string,
    state: 'minimize' | 'maximize' | 'restore',
  ): Promise<BackendWindowInfo> {
    return this.host.request<BackendWindowInfo>('window_show', { windowId, state })
  }

  async windowClose(windowId: string): Promise<void> {
    await this.host.request('window_close', { windowId })
  }

  async appLaunch(command: string, args: string[]): Promise<LaunchHostResult> {
    return this.host.request<LaunchHostResult>('app_launch', { command, args })
  }

  async uiTree(
    windowId: string,
    options: BackendUiTreeOptions,
  ): Promise<{ nodes: BackendUiNode[]; truncated: boolean }> {
    const tree = await this.host.request<{ nodes: BackendUiNode[]; truncated: boolean }>(
      'ui_tree',
      { windowId, maxDepth: options.maxDepth, maxNodes: options.maxNodes },
    )
    return tree ?? { nodes: [], truncated: false }
  }

  async uiFind(
    windowId: string,
    filter: BackendUiFindFilter,
  ): Promise<{ candidates: BackendUiNode[] }> {
    const result = await this.host.request<{ candidates: BackendUiNode[] }>('ui_find', {
      windowId,
      nameContains: filter.nameContains,
      role: filter.role,
    })
    return result ?? { candidates: [] }
  }

  async uiAction(
    windowId: string,
    request: BackendUiActionRequest,
  ): Promise<BackendUiActionResult> {
    const node = await this.host.request<BackendUiNode | undefined>('ui_action', {
      windowId,
      path: request.path,
      action: request.action,
      value: request.value,
    })
    return node === undefined ? {} : { node }
  }
}

/** 供单测 / 诊断：把 host 抛出的 HostCommandError 转成可读字符串（不改变错误本身）。 */
export function describeHostError(error: unknown): string {
  if (error instanceof HostCommandError) return error.message
  return error instanceof Error ? error.message : String(error)
}
