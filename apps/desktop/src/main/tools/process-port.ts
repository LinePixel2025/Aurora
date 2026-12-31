/**
 * 持久进程工具的主进程端口适配（T06.6，docs/06「持久进程工具面与任务可见性」）。
 *
 * 把内核 `createProcessTools` 的调用接到 `PersistentProcessService`：
 * - 仅内部受限开关开启 + 隔离驱动实时就绪时可用（关闭 / 失活拒绝，零宿主回落）；
 * - 只读档、计划模式、自动化、子代理、后台来源一律拒绝；
 * - `start` / `write` 执行前刷新策略代次并复核 `commandPolicyRuntime.evaluate`，
 *   旧批准、撤权、换档位、换项目绑定或换执行端都会让批准失效。
 */
import type { ProcessToolPort, ToolContext } from '@aurora/agent-core'
import {
  resolvePermissionMode,
  type Logger,
  type PermissionMode,
  type Settings,
} from '@aurora/shared'
import type { PersistentProcessService, ProcessScope } from './persistent-process-service.js'

const LOCAL_FOREGROUND_ORIGINS = new Set(['chat', 'edge-bar', 'resume'])

export interface ProcessToolPortDeps {
  service(): PersistentProcessService | undefined
  /** `restrictedExecutionEnabled() && restrictedSandboxReady()` 实时合取。 */
  available(): boolean
  getSettings(): Settings
  sessionPermission(sessionId: string): Promise<PermissionMode | undefined>
  isPlanActive(sessionId: string): boolean
  projectRootOf(sessionId: string): string | undefined
  evaluate(request: {
    sessionId: string
    origin?: string
    confirmation?: 'machine' | 'user'
    signal?: AbortSignal
    policyGeneration?: number
    executionHandle?: string
  }): Promise<string>
  refreshGeneration(sessionId: string): Promise<number>
  logger?: Logger
}

interface ResolvedContext {
  sessionId: string
  service: PersistentProcessService
  scope: ProcessScope
}

export function createProcessToolPort(deps: ProcessToolPortDeps): ProcessToolPort {
  const resolveContext = async (ctx: ToolContext): Promise<ResolvedContext> => {
    const sessionId = ctx.sessionId?.trim() ?? ''
    if (!sessionId) throw new Error('E_PROCESS_SESSION_REQUIRED')
    if (sessionId.endsWith('-sub') || sessionId.startsWith('auto-')) {
      throw new Error('E_PROCESS_ORIGIN_DENIED')
    }
    if (ctx.origin === undefined || !LOCAL_FOREGROUND_ORIGINS.has(ctx.origin)) {
      throw new Error('E_PROCESS_ORIGIN_DENIED')
    }
    if (deps.available() !== true) throw new Error('E_PROCESS_UNAVAILABLE')
    if (deps.isPlanActive(sessionId)) throw new Error('E_PROCESS_PLAN_MODE')
    const settings = deps.getSettings()
    if (!settings.agent.tools.enabled || !settings.agent.tools.terminal.enabled) {
      throw new Error('E_PROCESS_DISABLED')
    }
    const globalMode = resolvePermissionMode(settings)
    const override = await deps.sessionPermission(sessionId)
    const mode = globalMode === 'readonly' ? globalMode : (override ?? globalMode)
    if (mode === 'readonly') throw new Error('E_PROCESS_READONLY')
    const root = deps.projectRootOf(sessionId)?.trim() ?? ''
    if (!root) throw new Error('E_PROCESS_PROJECT_REQUIRED')
    const service = deps.service()
    if (service === undefined) throw new Error('E_PROCESS_UNAVAILABLE')
    // 每次动作都刷新策略代次：句柄表据此发现撤权 / 换档位 / 换项目绑定 / 换执行端。
    await deps.refreshGeneration(sessionId)
    return {
      sessionId,
      service,
      scope: { sessionId, jobId: sessionId, workspaceId: root },
    }
  }

  const evaluateCommand = async (ctx: ToolContext, sessionId: string): Promise<string> => {
    await deps.refreshGeneration(sessionId)
    const confirmation = ctx.confirmation ?? (ctx.approvedByUser === true ? 'user' : undefined)
    return deps.evaluate({
      sessionId,
      ...(ctx.origin === undefined ? {} : { origin: ctx.origin }),
      ...(confirmation === undefined ? {} : { confirmation }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      ...(ctx.policyGeneration === undefined ? {} : { policyGeneration: ctx.policyGeneration }),
      ...(ctx.executionHandle === undefined ? {} : { executionHandle: ctx.executionHandle }),
    })
  }

  return {
    async start(req, ctx) {
      const { sessionId, service, scope } = await resolveContext(ctx)
      const decision = await evaluateCommand(ctx, sessionId)
      if (decision !== 'allow') throw new Error(`E_PROCESS_POLICY:${decision}`)
      const result = await service.start({
        scope,
        command: req.command,
        shell: req.shell,
        projectRoot: scope.workspaceId,
        ...(req.readyFile !== undefined ? { readyProbe: { file: req.readyFile } } : {}),
        ...(req.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: req.readyTimeoutMs }),
        ...(req.pty === true ? { pty: true } : {}),
      })
      switch (result.outcome) {
        case 'ready':
          return {
            outcome: 'ready',
            ready: true,
            handle: result.handle,
            message: '已在隔离私有副本启动后台进程并通过独立就绪探针',
          }
        case 'started':
          return {
            outcome: 'started',
            ready: false,
            handle: result.handle,
            message: '已在隔离私有副本启动后台进程（未提供独立就绪探针，不能视为服务已就绪）',
          }
        case 'ready-timeout':
          return {
            outcome: 'ready-timeout',
            ready: false,
            ...(result.handle === undefined ? {} : { handle: result.handle }),
            message: '等待独立就绪探针超时：已终止整棵进程树并释放句柄',
          }
        default:
          return {
            outcome: 'exited-before-ready',
            ready: false,
            ...(result.handle === undefined ? {} : { handle: result.handle }),
            message: `进程在就绪前已退出（退出码 ${result.exitCode ?? '未知'}）`,
          }
      }
    },
    async list(ctx) {
      const { sessionId, service } = await resolveContext(ctx)
      return service.listForSession(sessionId).map((p) => ({
        handle: p.handle,
        commandSummary: p.commandSummary,
        state: p.state,
        readiness: p.readiness,
        exitCode: p.exitCode,
        lastOutput: p.lastOutput,
      }))
    },
    async read(req, ctx) {
      const { service, scope } = await resolveContext(ctx)
      const r = await service.read(scope, req.handle, req.cursor, req.maxBytes)
      return {
        text: r.text,
        nextCursor: r.nextCursor,
        lostBytes: r.lostBytes,
        truncated: r.truncated,
        state: r.state,
        readiness: r.readiness,
        exitCode: r.exitCode,
      }
    },
    async write(req, ctx) {
      const { sessionId, service, scope } = await resolveContext(ctx)
      const decision = await evaluateCommand(ctx, sessionId)
      if (decision !== 'allow') {
        // 策略拒绝也必须确保 0 字节写入并释放句柄（撤权 / 失效批准统一停树）。
        if (ctx.signal?.aborted === true) {
          await service
            .writeInput(scope, req.handle, req.text, { confirmed: false, signal: ctx.signal })
            .catch(() => undefined)
        } else {
          await service
            .writeInput(scope, req.handle, req.text, { confirmed: false })
            .catch(() => undefined)
        }
        throw new Error(`E_PROCESS_POLICY:${decision}`)
      }
      const result = await service.writeInput(scope, req.handle, req.text, {
        confirmed: true,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      })
      if (result.written) {
        return {
          written: true,
          bytesWritten: result.bytesWritten,
          message: `已向句柄 ${req.handle} 写入 ${result.bytesWritten} 字节（本次输入已获批准）`,
        }
      }
      const message =
        result.refused === 'password-prompt'
          ? '检测到密码/令牌输入提示：禁止模型代填，已写入 0 字节并停止释放句柄，请改用非交互方式或交由用户处理'
          : result.refused === 'cancelled'
            ? '输入已取消：写入 0 字节并已释放句柄'
            : result.refused === 'exited'
              ? '进程已退出：写入 0 字节'
              : '本次输入未获批准：写入 0 字节并已释放句柄'
      return { written: false, bytesWritten: 0, refused: result.refused, message }
    },
    async stop(req, ctx) {
      const { service, scope } = await resolveContext(ctx)
      await service.stop(scope, req.handle)
      return { message: `已停止句柄 ${req.handle} 的隔离进程树并释放句柄（重复调用幂等）` }
    },
  }
}
