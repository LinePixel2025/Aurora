/**
 * KernelAgentHost —— 把内核各模块装配成 `AgentHost`（docs/02 §3.1、docs/06 §5）。
 *
 * 纯逻辑：所有系统能力（模型凭据解密、模式提示词、感知摘要、会话存储）
 * 由主进程以依赖形式注入，因此可在 Node 里完整单测。
 */
import type {
  AgentCompactOutcome,
  AgentEvent,
  AgentHost as AgentHostContract,
  AgentToolCall,
} from '@aurora/shared'
import type { Logger } from '@aurora/shared'
import {
  createJob,
  toJobSummary,
  MAX_JOB_STEPS,
  type AgentJob,
  type JobPendingReason,
  type JobTodoSnapshot,
} from '../jobs/types.js'
import type { JobPatch, JobStore } from '../jobs/store.js'
import type { EffectLogPort } from '../jobs/effect-log.js'
import { needsReconcile } from '../jobs/effects.js'
import type { EffectRecorder } from '../jobs/recorder.js'
import { EffectLedgerRecorder } from '../jobs/recorder.js'
import { collectToolResultIds, planJobRecovery } from '../jobs/recovery.js'
import { createCompletion, hasCommittedAnswer, type CompletionPorts } from '../jobs/completion.js'
import { createNoopLogger } from '@aurora/shared'
import { createToolNameCodec } from '../llm/toolNames.js'
import { ImageLruCache } from './imageCache.js'
import { collectImagePaths, primeImageCache } from './imageInputs.js'
import {
  buildMemorySections,
  buildSystemPrompt,
  buildToolGuidance,
  describeTools,
} from '../context/systemPrompt.js'
import {
  DEFAULT_MAX_PARALLEL_CALLS,
  DEFAULT_REQUEST_TOKEN_HARD_LIMIT,
  RUNAWAY_MAX_ROUNDS,
  runAgentLoop,
  type ConfirmDecision,
  type LoopProvider,
  type LoopCompletion,
  type ToolInputValidator,
} from '../loop/agentLoop.js'
import {
  calculateHistoryTokenBudget,
  conservativeTokenCount,
  type CountTokens,
} from '../loop/contextBudget.js'
import type { LlmImageInput, LlmImageResolver, ReasoningEffortLevel } from '../llm/types.js'
import type { SkillsBridge } from '../skills/bridge.js'
import {
  compressHistory,
  DEFAULT_MAX_CHARS,
  filterMessagesWithinWindow,
  trimForSummary,
  type SummarizeFn,
} from '../session/history.js'
import type { SessionStore } from '../session/store.js'
import type { NewMessage, StoredMessage, StoredToolCall } from '../session/types.js'
import { AgentTraceCollector } from '../trace/collector.js'
import type { AgentTraceRecord, AgentTraceSink } from '../trace/types.js'
import {
  allowTools,
  capToolFace,
  filterTools,
  TOOL_FACE_MAX_TOTAL,
  type DroppedTool,
  type ToolRegistry,
  type ToolSource,
} from '../tools/registry.js'
import {
  CORE_TOOL_GROUP,
  TOOL_GROUP_LABELS,
  toolGroupOf,
  type ToolGroupId,
} from '../tools/toolGroups.js'

export interface ProviderConfig {
  provider: LoopProvider
  model: string
  temperature?: number
  /** 思考等级（v5）；`undefined` = 不下发思考等级字段 */
  reasoningEffort?: ReasoningEffortLevel
  /**
   * 该模型是否支持**图片输入**（多模态，docs/06 §3.1，v22）：
   * 由装配层按当前生效模型的 `llm.providers.<id>.modelParams.<模型 id>.vision` 透传。**缺省 = 不支持** ——
   * 对不支持视觉的模型发图片分片会被服务端 400（整个对话都用不了），
   * 因此「没说不支持」不能当成支持；关闭时图片按未读取降级为一行文字。
   */
  vision?: boolean
  /** 当前生效模型的上下文窗口；0 表示未知。 */
  contextWindow?: number
  /** 当前生效模型的请求级输出上限；0 / 缺省表示不下发。 */
  maxOutputTokens?: number
  modelProfileVersion?: 'output-1024-v1'
}

/** 一次图片读盘的结果（`image` 缺省 = 这张图读不出来，按未读取处理）。 */
export interface LoadedImage {
  path: string
  image?: LlmImageInput
}

/** 显式指定模型（v46，docs/06 §19.6）：子代理配置里选定的 `(providerId, model)` */
export interface ProviderModelTarget {
  providerId: string
  model: string
}

export interface AgentProviderFactory {
  /**
   * 每次请求即时构造（保证设置页改 Key 后立即生效）。
   *
   * `allowFallback` 只由**装配层的自愈路径**使用（step-02 §6）：配置被写坏、导致
   * `llm.active` 指向不存在的 provider 时，回退到「有 baseUrl + model + 可用 Key」的
   * 最近可用条目，避免 AI 彻底失能。缺省 `false`——正常路径行为与从前完全一致。
   *
   * `sessionId`（docs/06 §3 会话级模型）：给了它就按该会话的覆盖 `(providerId, model)`
   * 构造；未覆盖 / 覆盖失效（provider 已删）时回落全局档 —— 回落由装配层的实现负责，
   * 内核只传 id。**刻意是同步的**：调用点在 `send()` 的 `E_BUSY` 检查与 `active.set` 之间，
   * 那里不能出现 await（否则防双跑守卫失效）。缺省不传 = 全局档，与从前逐字一致。
   *
   * `model`（v46，docs/06 §19.6 子代理独立模型）：**优先级最高的显式目标**，
   * 用于「这个子代理固定用这个模型」。不可用（provider 已删 / 未配 Key / 官方模型下线）
   * 时由装配层回落会话 / 全局档并记日志，**不把整次请求打挂** —— 子代理是可选增强，
   * 配置漂移不该让一次调研直接失败；回落事实由 `task` 工具比对实际模型后写进结果与快照。
   */
  create(options?: {
    allowFallback?: boolean
    sessionId?: string
    model?: ProviderModelTarget
  }): ProviderConfig | undefined
}

/**
 * 一次运行的「运行档」（v20，docs/06 §5.2）：按 `origin` 定制人设、场景说明与工具面。
 *
 * 三个字段都可缺省，缺省即"与普通会话相同"：
 * - `persona` 替换 `BASE_PERSONA`（系统提示词的第一段）；
 * - `runContext` 渲染成独立的「## 本次运行」小节（紧随「## 当前模式」）；
 * - `hiddenTools` 是**本次运行从工具面摘除的工具名**：模型在「## 可用工具」里看不到它们，
 *   请求体的 `tools` 数组里也没有，调用时循环会回填「工具不存在」——三层同时成立。
 */
export interface RunProfile {
  persona?: string
  runContext?: string
  hiddenTools?: readonly string[]
  /**
   * 白名单工具面。给出时，仅列出的工具对本次运行可见；与 `hiddenTools` 同时存在时，
   * 白名单先生效，再应用隐藏项。空数组 = 无工具（文件自感知分析使用）。
   */
  allowedTools?: readonly string[]
  /**
   * 工具组白名单（阶段 3，docs/06 §5.4）：给出时只保留这些非核心组；
   * `core` 组始终保留。与 `allowedTools` / `hiddenTools` 叠加生效。
   */
  allowedToolGroups?: readonly ToolGroupId[]
  /** 工具组黑名单：摘除这些组（`core` 组不可摘除）。 */
  hiddenToolGroups?: readonly ToolGroupId[]
  /** 组裁剪原因的说明文案（进入「本轮不可用的工具」小节）；缺省用统一文案。 */
  toolTrimReason?: string
  /**
   * 可选的本任务 token 硬闸门。它不是用户配置，只有代码侧运行档可给；
   * 缺省 / <= 0 = 关闭，正常交互行为逐字不变。
   */
  maxRequestTokens?: number
}

/** 一条「本轮不可用」的工具说明（组裁剪或跨来源总闸摘除）。 */
interface ToolTrimNotice {
  name: string
  group: ToolGroupId
  reason: string
}

export interface AgentHostDeps {
  completion?: CompletionPorts
  sessions: SessionStore
  provider: AgentProviderFactory
  tools: ToolRegistry
  skills: SkillsBridge
  logger?: Logger
  /** 当前模式提示词片段 */
  modePrompt?(): string
  /**
   * 按运行来源定制的「运行档」（v20，docs/06 §5.2）。
   *
   * 使用场景只有一个：**自动化触发的会话**。它与交互式会话有两条硬差别 ——
   * ① 没人在旁边回答问题（不能把任务留给下一轮对话），② 它不得再管理 / 触发自动化
   * （否则「自动化 → 会话 → 自动化」是自我延续的闭环）。
   * 前者靠替换人设 + 注入「## 本次运行」小节表达，后者靠 `hiddenTools` 摘除工具名。
   *
   * 返回 `undefined` 时一切与从前逐字一致（普通会话因此完全不受影响）；
   * 抛错按「无运行档」降级（提示词与工具面都退回默认，不拖垮请求）。
   */
  runProfileFor?(context: { sessionId: string; origin: string }): RunProfile | undefined
  /** 当前命令执行策略代次与句柄（执行前复核用；缺省不参与旧批准失效判定）。 */
  policyGeneration?: (sessionId?: string) => number | Promise<number>
  executionHandle?: (sessionId?: string) => string | undefined
  /** 执行级工具守卫（受限执行环境；返回原因即拒绝，不进入确认与执行）。 */
  toolGuard?: (context: { sessionId: string; origin: string; name: string }) => string | undefined
  /** 系统感知摘要 */
  perceptionSummary?(): Promise<string>
  /** 单次请求的会话历史字符预算 */
  maxChars?: number
  /** 预算 token 计数端口；缺省为保守字符估算，T2.3 可注入真实 tokenizer。 */
  countTokens?: CountTokens
  /** 工具入参 JSON Schema 校验端口；缺省 / 跳过时保持旧行为。 */
  validateToolInput?: ToolInputValidator
  /**
   * 长上下文摘要（docs/06 §4）：截断丢弃的旧消息交给它压成一段摘要，
   * 跨轮次累计后注入系统提示词。未注入 / 失败时行为与纯截断一致。
   */
  summarize?: SummarizeFn
  /**
   * quick 会话滑动窗口（docs/06 §4）：> 0 时，`sessionId === 'quick'` 的请求只把
   * 最近 `quickContextWindowMs` 内的消息交给上下文组装，更早的仅留在存储 / 界面历史；
   * 窗口模式下同步跳过滚动摘要（不读、不写 summaries）。缺省 0 = 不启用，
   * 行为与从前完全一致（全量历史进组装）。
   */
  quickContextWindowMs?: number
  /**
   * 敏感工具执行前的用户确认（docs/06 §5）。
   * 未注入时保持 v0.3.0 行为（不拦截，仅由 `onToolCall` 留痕）。
   *
   * 返回 `'always'` 表示「本次放行，且本会话内同名工具不再询问」——那份会话级记忆
   * 由本类持有（`sessionApprovals`），**不会再问第二遍**：确认卡片的语义是"减少打扰"，
   * 逐次弹同一张卡只会训练用户闭眼点确定。
   */
  confirmTool?(info: {
    name: string
    input: unknown
    sessionId: string
    sensitivity: 'confirm'
  }): Promise<ConfirmDecision>
  /**
   * 「Agent 可修改的设置」清单（docs/06 §17 提到的正式通道）：
   * 原样注入 systemPrompt 的独立小节；抛错时省略该节，不中断请求。
   */
  settingsHint?(): string
  /**
   * 当前会话任务清单摘要（docs/06 §18，`renderTodoList` 的结果）；
   * 返回空串时整段省略；读取失败降级为省略，不中断请求。
   */
  todoSummary?(sessionId: string): Promise<string>
  agentMemory?(context: {
    sessionId: string
    origin: string
    query: string
  }): Promise<{ text: string; candidates: number; selected: number } | undefined>
  manualMemory?(context: { sessionId: string; origin: string }): string | undefined
  /**
   * 任务清单的**结构化快照**（docs/06 §4.1 的 `job.todos`，2026-10-17 接线）：
   * 装配层从会话级清单文件（§18 的 `userData/todos/<sessionId>.json`）读一份
   * `{ id, text, status }` 回来，每轮结束时随游标一起写进 job，只给任务时间线看。
   *
   * 与 `todoSummary` 是同一份数据的两种形状（一个给模型读、一个给界面画），
   * **两边都不回写**：清单本体永远只有会话级那一份。
   * 未注入 / 抛错时该字段整个不动（保留上一轮的快照），绝不影响这次请求。
   */
  jobTodos?(sessionId: string): Promise<JobTodoSnapshot[]>
  /**
   * 项目级约定（docs/06 §5.1，v13）：从项目根到当前工作目录逐层收集的 `AGENTS.md` 文本。
   * 入参是**发起请求的会话**：装配层据此解析会话绑定的项目（未绑定回落全局当前项目），
   * 两个绑定不同项目的会话各拿各的 AGENTS.md。
   * 返回空串 / undefined / 抛错时整段省略（降级为"无项目约定"，不中断请求）。
   */
  projectInstructions?(sessionId: string): Promise<string | undefined>
  /**
   * 会话生效工作目录提示（docs/06 §4 会话三分 / §5.1，2026-09-30）：按会话解析
   * 回落链结果（Agent 空间 → `桌面\Aurora`、Work 空间 → 模式工作目录、项目对话 → 项目根），
   * 渲染为「## 工作目录」易变小节。返回空串 / undefined / 抛错时整段省略（不中断请求）。
   */
  workspaceHint?(sessionId: string): Promise<string | undefined>
  /**
   * 图片附件**读盘**（多模态输入，docs/06 §3.1）：把绝对路径读成可下发的图片内容。
   *
   * 内核不碰文件系统，因此这里是注入端口（与 `confirmTool` / `summarize` 同款）：
   * 主进程实现里带单图大小上限与失败降级。**未注入时图片一律不重放**（历史按纯文本下发、
   * 本轮的图片路径只落盘不发送），行为与 v22 之前完全一致。
   *
   * 返回与入参**一一对应**（读不出的条目 `image` 缺省），调用方据此只放行读成功的那些。
   */
  loadImages?(paths: readonly string[]): Promise<readonly LoadedImage[]>
  /**
   * Job 存储（docs/06 §4.1，v15）：有了它，一次请求就是一条可查询 / 可续跑的 job；
   * 未注入时行为与 v15 之前完全一致（不落 job、不发 `job` 事件）。
   */
  jobs?: JobStore
  /**
   * 同轮工具调用的并发度（**getter**，`agent.loop.maxParallelCalls`，v34）：
   * 设置页改完下一次请求即生效 —— 上限类配置一律走 getter，写成构造期常量就是
   * "改了不生效"的死字段（AGENTS.md 硬规则）。
   *
   * v34 删掉的三个同源依赖：`maxRounds`（轮次上限回到内核常量 `RUNAWAY_MAX_ROUNDS`）、
   * `maxTotalTokens`（token 只统计不限制）、`autoContinueRounds`（没有"轮次用尽"就没有"续几轮"）。
   */
  maxParallelCalls?: () => number
  /**
   * 覆盖本次请求的轮次上限。**生产不传**（缺省即内核常量 `RUNAWAY_MAX_ROUNDS`，
   * v34 起它不再是设置项），留给两类真实需要：
   * ① 单测要造出「跑到上限 → paused → 续跑」的时序（不然得真跑 512 轮）；
   * ② 将来按运行档给无人值守会话一个**比交互档更小**的天花板（RunProfile 的同类口子）。
   */
  maxRounds?: () => number
  /** 时钟注入（单测用它造确定性的时间戳；缺省 `new Date()`） */
  clock?: () => Date
  /**
   * 结构化 trace（阶段 4）：开关 getter 在每次请求开始时读一次；关闭时不创建采集器。
   * `traceSink` 只接收不含正文 / 工具入参的元数据记录，落盘由主进程实现。
   */
  traceEnabled?: () => boolean
  traceSink?: AgentTraceSink
  /**
   * 副作用日志端口（docs/06 §4.1.1，阶段 03）：提供时每个 job 在独立追加日志里记录
   * 意图 / 快照 / 开始 / 结果，并在启动与续跑前做恢复核对。缺省 = 保持旧行为
   * （不写效果日志、不做恢复核对；测试与新壳层可渐进装配）。
   */
  effects?: EffectLogPort
  verifyInterruptedWrite?: (
    sessionId: string,
    snapshotId: string,
    callId: string,
    digest: string,
  ) => Promise<boolean>
}

export const ERROR_NO_MODEL = 'E_NO_MODEL'
export const ERROR_BUSY = 'E_BUSY'
/** 续跑时 job 不处于 `paused`（已完成 / 在跑 / 出错）：拒绝而不是"假装续跑" */
export const ERROR_JOB_STATE = 'E_JOB_STATE'
/** 排队上限（docs/06 §5.3）：超了直接回绝，而不是让队列无界长下去把 token 预算摊薄 */
export const ERROR_QUEUE_FULL = 'E_QUEUE_FULL'
export const MAX_QUEUED_INPUTS = 8

/**
 * 一条「运行中插话」的排队条目（docs/06 §5.3）。
 *
 * 保留 `requestId`：发送方拿到的就是这个 id，注入时广播的 `user-message` 也带它 ——
 * 渲染层据此把气泡上的「排队中」摘掉，而不是靠文本比对。
 */
interface QueuedInput {
  requestId: string
  text: string
  origin: string
  extraContext?: string
  images?: readonly string[]
  independent?: boolean
}

interface ActiveRequest {
  requestId: string
  controller: AbortController
  controlled?: boolean
  committing?: boolean
  terminalPublished?: boolean
}

/** 手动压缩结局：形状定义在 shared（`AgentCompactOutcome`，contracts 与内核共用一份） */
export type CompactOutcome = AgentCompactOutcome

/**
 * 发出事件时的入参形状：`seq` 由 `emit` 统一分配（docs/06 §16.1），
 * 调用点不必、也不该自己编号 —— 序号是「发出顺序」的单一事实来源。
 */
type AgentEventInput = AgentEvent extends infer T
  ? T extends { seq: number }
    ? Omit<T, 'seq'>
    : never
  : never

/**
 * `run()` 的终态口径（v15，docs/06 §4.1）：四选一，且各自要把话说清楚 ——
 * `paused` 必须带原因（否则界面只能显示"停了"），`error` 必须带消息。
 *
 * 做成联合类型而不是"一个 status 加几个可选字段"：后者允许构造出
 * `{ status: 'error' }`（没有 error）这种自相矛盾的终态，落盘后界面就只剩一个红点。
 */
type JobTerminal =
  | { status: 'paused'; pendingReason: Exclude<JobPendingReason, 'aborted'>; detail?: string }
  | { status: 'aborted' }
  | { status: 'done' }
  | { status: 'error'; error: string }

/**
 * 续跑：把存储里那条 `paused` job 变成"本次请求正在跑"（v15，docs/06 §4.1）。
 *
 * 刻意只动**内存副本**（随后 `update` 落盘），且**不碰**这些字段：
 * - `origin`：它记录的是"这条 job 最初从哪来"（chat / edge-bar），续跑**不改写**它 ——
 *   否则界面上一条从主界面发出的任务，续跑一次就变成了"resume 来源"；
 * - `createdAt` / `stepsDone` / `budget.usedTokens`：都是这段任务的历史账本，
 *   重置它们等于"续跑就洗掉之前的进度与已用额度"。
 *
 * 清掉上一次的收尾结论（`pendingReason` / `error`）：那是**上一段**的结论，
 * 续跑开始后界面不该一边显示"正在跑"一边挂着"轮次用尽"。
 */
function reviveJob(paused: AgentJob, requestId: string, clock: () => Date): AgentJob {
  const next: AgentJob = {
    ...paused,
    status: 'running',
    requestId,
    updatedAt: clock().toISOString(),
  }
  delete next.pendingReason
  delete next.error
  return next
}

export class KernelAgentHost implements AgentHostContract {
  private readonly deps: AgentHostDeps
  private readonly logger: Logger
  /** 跨来源总闸的「上次已告警摘除集合」：同一集合只在变化时 warn（每轮重算不刷屏）。 */
  private readonly capLogKeys = new Map<string, string>()
  private readonly listeners = new Set<(event: AgentEvent) => void>()
  private readonly active = new Map<string, ActiveRequest>()
  /**
   * 每个会话的「运行中插话」队列（docs/06 §5.3）。
   *
   * 为什么放在内核而不是渲染层：渲染层的"等这次跑完再发"只是把两条请求排成两个任务，
   * 模型永远看不到"用户在任务中途改过口"；插话的价值正是改**正在跑的这一个**。
   * 队列按会话隔离（键是 sessionId），因此快速会话与主会话互不影响。
   *
   * 只在内存：它是"这一次运行"的临时缓冲，进程重启后原样恢复反而会把用户早就不想要的话
   * 发出去 —— 与 `sessionApprovals` 同一条「不落盘」的理由。
   */
  private readonly pending = new Map<string, QueuedInput[]>()
  /**
   * requestId → 本次请求的 job（v15）。
   *
   * 为什么需要这张表：`abort(requestId)` 手上只有 requestId，而 job 是按 id / 会话组织的；
   * 存一张"在跑的请求"的小表把两者对上，比在 abort 里线性扫全部会话便宜，
   * 也不会误伤已经跑完的历史 job。`run()` 开始时写入、`finally` 里删除。
   */
  private readonly jobsByRequest = new Map<string, AgentJob>()
  /** 每个会话的累计历史摘要（内存态；进程重启后由后续轮次重新压缩得出） */
  private readonly summaries = new Map<string, string>()
  /** 图片路径 → 已读好的内容；条数 / 字节双上限，按 LRU 淘汰。 */
  private readonly imageCache = new ImageLruCache()
  /**
   * 会话级「已授权不再询问」的工具名表（`confirmTool` 返回 `'always'` 时写入）。
   *
   * 为什么放在这里而不是主进程：许可的粒度是**会话 × 工具名**，而"会话"这个概念
   * 在内核里就有（`sessionId`）、在主进程里反而要靠 IPC 上下文去猜；放在内核既少一层
   * 跨进程状态，也让"换会话就重新问"成为天然行为（键就是会话）。
   *
   * **只存内存、不落盘**：它是"用户此刻愿意信任这个工具"的表达，
   * 不该跨进程重启继承——重启后重新问一次是刻意的保守选择。
   */
  private readonly sessionApprovals = new Map<string, Set<string>>()
  private counter = 0
  /**
   * 事件序号（docs/06 §16.1）：单调递增，随每个 `AgentEvent` 下发。
   * 渲染层据此排序消息、识别陈旧请求的迟到事件 —— 事件本身没有时间戳，
   * 只靠 IPC 到达顺序无法区分「新一轮」与「上一轮的迟到事件」。
   */
  private seqCounter = 0

  constructor(deps: AgentHostDeps) {
    this.deps = deps
    this.logger = deps.logger ?? createNoopLogger()
  }

  isReady(): boolean {
    return this.deps.provider.create() !== undefined
  }

  async send(request: {
    sessionId: string
    text: string
    origin: string
    /** Trusted callers can queue a new job instead of revising the current one. */
    independent?: boolean
    /**
     * 额外上下文（附件提取文本等，docs/07 §2.3）。
     * 由装配层在发送前准备好并拼进本轮用户消息，内核只负责透传。
     */
    extraContext?: string
    /**
     * 随本轮消息一起发出的**图片附件路径**（多模态输入，docs/06 §3.1）。
     *
     * 由装配层（主进程）按扩展名从附件里挑出来；内核经注入的 `loadImages` 读成内容，
     * 路径本身落进会话历史（`StoredMessage.images`）供跨轮次重放。
     * 当前 provider 的 `ProviderConfig.vision` 为假时**只落盘不发送** —— 能力开关那一层的
     * 判断在装配层已经做过一次（降级文案也在那边），这里是防止其它调用方绕过它。
     */
    images?: readonly string[]
    /**
     * 续跑哪条 job（v15，docs/06 §4.1）：只接受**同会话**且 `status === 'paused'` 的 job，
     * 其余一律回 `E_JOB_STATE` 且不开始执行。给了它时本轮**不重复落盘**那条用户消息。
     */
    resumeJobId?: string
    /**
     * 复用既有的 requestId（**只由 `flushPending` 内部传入**，IPC 请求不带）。
     * 排队那条消息的界面气泡是按它认领的，收尾补发时换 id 会让「排队中」永远挂着。
     */
    requestId?: string
  }): Promise<{ requestId: string; queued?: boolean }> {
    const sessionId = request.sessionId
    this.counter += 1
    const requestId = request.requestId ?? `req-${Date.now()}-${this.counter}`

    this.emit({ type: 'queued', sessionId, requestId })

    const text = request.text.trim()
    if (text === '') {
      this.emit({
        type: 'error',
        sessionId,
        requestId,
        code: 'E_INVALID_ARGUMENT',
        message: '消息内容为空',
      })
      return { requestId }
    }

    /**
     * 会话正忙：普通发送**排队**（docs/06 §5.3，对齐主流 Agent 的插话），
     * 但带 `resumeJobId` 的续跑照旧回 `E_BUSY` —— 续跑不是"再说一句话"，
     * 它是"从那条 paused 的 job 的游标继续"，插进正在跑的请求里既没有游标可对，
     * 又会让用户以为在续跑、实际变成了另一个任务。
     */
    if (this.active.has(sessionId)) {
      if (request.resumeJobId !== undefined) {
        this.emitBusy(sessionId, requestId)
        return { requestId }
      }
      return this.enqueue(sessionId, requestId, text, request.origin, request)
    }

    const config = this.deps.provider.create({ sessionId })
    if (config === undefined) {
      this.emit({
        type: 'error',
        sessionId,
        requestId,
        code: ERROR_NO_MODEL,
        message: '还没有可用的 AI 模型配置：请在「设置 → AI 模型」中填写并保存 API Key',
      })
      return { requestId }
    }

    // 续跑判定（v15，docs/06 §4.1）：刻意放在 `E_NO_MODEL` **之后**、建 AbortController
    // **之前**。往前挪会改变"没配置模型"的报错优先口径；往后挪则会让一次被拒的续跑占住
    // 会话的 active 槽 —— 用户得等一个"其实什么都没跑"的请求收尾才能再发消息。
    let resumeJob: AgentJob | undefined
    if (request.resumeJobId !== undefined) {
      const job = await this.deps.jobs?.get(request.resumeJobId)
      // 三种拒绝：job 不存在 / 不是这个会话的 / 不在 `paused`（在跑、已完成、出错）。
      // 一律明确拒绝，**不降级成一次新请求**：那会让用户以为在续跑，实际从头再来一遍
      // （还可能把那条提问写进历史两次）。
      if (job === undefined || job.sessionId !== sessionId || job.status !== 'paused') {
        this.emit({
          type: 'error',
          sessionId,
          requestId,
          code: ERROR_JOB_STATE,
          message: '这条任务已不在可继续的状态（可能已完成或正在执行），请刷新后重试',
        })
        return { requestId }
      }
      // 待核对（阶段 03）不可直接续跑：是否生效尚未确认，需要用户先处理；
      // 续跑前按效果日志再核对一次——日志损坏或仍有未确认步骤时拒绝，不重复执行。
      if (job.pendingReason === 'needs-reconcile' || job.controlled) {
        const blocked = await this.resumeBlockedByReconcile(job)
        if (blocked !== undefined) {
          this.emit({
            type: 'error',
            sessionId,
            requestId,
            code: ERROR_JOB_STATE,
            message: blocked,
          })
          return { requestId }
        }
      }
      if (job.controlled && this.deps.completion === undefined) {
        this.emit({
          type: 'error',
          sessionId,
          requestId,
          code: ERROR_JOB_STATE,
          message: '任务需要原有验收端才能继续',
        })
        return { requestId }
      }
      resumeJob = job
      // `jobs.get` 是本方法里**唯一一个 await**：两次快速连点「继续」会双双通过上面那次
      // E_BUSY 检查、然后一起跑起来 —— 同会话两条循环并行时 `active` 只记得住后一条
      //（abort 因此取消不掉前一条，两边的 token 也会重复计）。等完再确认一次"会话仍空闲"，
      // 把这条缝焊上：检查与 `active.set` 之间没有 await，因此不可能双双通过。
      if (this.active.has(sessionId)) {
        this.emitBusy(sessionId, requestId)
        return { requestId }
      }
    }

    const controller = new AbortController()
    const active: ActiveRequest = {
      requestId,
      controller,
      controlled: this.deps.completion !== undefined,
    }
    this.active.set(sessionId, active)

    // 后台推进；事件通过 onEvent 推送，异常不越过 IPC 边界
    void this.run({
      sessionId,
      requestId,
      text,
      origin: request.origin,
      config,
      controller,
      active,
      ...(request.extraContext === undefined ? {} : { extraContext: request.extraContext }),
      ...(request.images === undefined || request.images.length === 0
        ? {}
        : { images: request.images }),
      ...(resumeJob === undefined ? {} : { resumeJob }),
    })
    return { requestId }
  }

  abort(requestId: string): boolean {
    for (const [sessionId, entry] of this.active) {
      if (entry.requestId !== requestId) continue
      if (entry.committing || entry.terminalPublished) return false
      entry.controller.abort()
      // 「停止」= 这条别答了、排队的也别发（docs/06 §5.3）：清掉队列，
      // 否则取消之后 `finally` 会立刻拿队首补发一次，用户看到的却是"点了停止又开新一轮"。
      // 渲染层同时把自己那边的排队气泡收回输入框（两边各清一份，不靠事件回传）。
      this.pending.delete(sessionId)
      this.logger.info('已取消 Agent 请求', { requestId, sessionId })
      if (entry.controlled) return true
      this.active.delete(sessionId)
      // job 侧同步乐观落 `aborted`（v15）：**不 await** —— 见 `markJobAborted`
      this.markJobAborted(requestId)
      // 立即结束渲染层的 loading 状态；循环内部的 abort 会自然退出
      entry.terminalPublished = true
      this.emit({ type: 'done', sessionId, requestId, pending: true, pendingReason: 'aborted' })
      return true
    }
    return false
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 当前是否已有请求在跑（供测试与状态展示） */
  isBusy(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  /**
   * 启动恢复核对（docs/06 §4.1.1，阶段 03 T03.4）。
   *
   * 扫描所有遗留 `running` 任务，结合会话历史与副作用日志：
   * - 可按日志确认结果的步骤补一条 tool 消息（不重复执行）；
   * - 把任务转成 `paused` + `pendingReason: 'needs-reconcile'`，不自动续跑、不恢复授权；
   * - 仍需人工核对的步骤随结果返回，日志只记计数与原因，不记正文。
   *
   * 未注入 `effects` / `jobs` 或存储读取失败时安全返回（不抛错）。
   */
  async reconcileInterrupted(): Promise<{
    scanned: number
    paused: number
    projected: number
    reconcile: number
  }> {
    const jobs = this.deps.jobs
    const effects = this.deps.effects
    const summary = { scanned: 0, paused: 0, projected: 0, reconcile: 0 }
    if (jobs === undefined || effects === undefined) return summary
    let running: AgentJob[]
    try {
      running = await jobs.list({ status: 'running', limit: 0 })
    } catch (error) {
      this.logger.warn('恢复核对：列出遗留任务失败', { error: messageText(error) })
      return summary
    }
    for (const job of running) {
      // 当前进程正在跑的任务不属于「遗留」：不能抢占活跃请求
      if (job.requestId !== undefined && this.jobsByRequest.get(job.requestId)?.id === job.id) {
        continue
      }
      if (this.active.has(job.sessionId)) {
        const activeJob = [...this.jobsByRequest.values()].find((item) => item.id === job.id)
        if (activeJob !== undefined) continue
      }
      summary.scanned += 1
      try {
        const messages = await this.deps.sessions.get(job.sessionId)
        const ref = { sessionId: job.sessionId, jobId: job.id }
        let log = await effects.read(ref)
        if (log.recoveryAllowed && this.deps.verifyInterruptedWrite) {
          for (const step of Object.values(log.state.steps)) {
            if (
              step.status !== 'started' ||
              step.ref.jobId !== job.id ||
              step.ref.sessionId !== job.sessionId ||
              !step.snapshotId ||
              !step.postDigest ||
              !['write_file', 'edit_file'].includes(step.tool)
            )
              continue
            if (
              !(await this.deps
                .verifyInterruptedWrite(
                  job.sessionId,
                  step.snapshotId,
                  step.ref.callId,
                  step.postDigest,
                )
                .catch(() => false))
            )
              continue
            const writer = effects.openWriter(ref)
            try {
              await writer.append({
                type: 'result',
                ...step.ref,
                attempt: step.attempt,
                at: new Date().toISOString(),
                ok: true,
                targetDigest: step.postDigest,
              })
            } finally {
              writer.close()
            }
            log = await effects.read(ref)
          }
        }
        const plan = planJobRecovery({ job, messages, effects: log })
        if (
          job.controlled &&
          this.deps.completion &&
          jobs.sync &&
          log.exists &&
          log.recoveryAllowed &&
          !log.corruption &&
          plan.reconcileSteps.length === 0 &&
          plan.projected === 0
        ) {
          const record = await this.deps.completion.store.read(job.id).catch(() => undefined)
          if (record && hasCommittedAnswer(record, messages)) {
            await jobs.update(job.id, {
              status: 'done',
              pendingReason: undefined,
              error: undefined,
            })
            await jobs.sync(job.id)
            continue
          }
        }
        summary.reconcile += plan.reconcileSteps.length
        for (const action of plan.actions) {
          if (action.kind === 'project') {
            const appended = await this.projectRecoveredToolMessage(job, action, log)
            if (appended) summary.projected += 1
            continue
          }
          const at = (this.deps.clock ?? ((): Date => new Date()))().toISOString()
          const updated = await jobs.update(job.id, {
            status: 'paused',
            pendingReason: 'needs-reconcile',
            updatedAt: at,
          })
          if (updated !== undefined) {
            summary.paused += 1
            this.logger.warn('恢复核对：遗留任务已转为待核对暂停', {
              jobId: job.id,
              sessionId: job.sessionId,
              reason: action.reason,
            })
          }
        }
      } catch (error) {
        this.logger.warn('恢复核对单个任务失败，保留原状态', {
          jobId: job.id,
          error: messageText(error),
        })
      }
    }
    return summary
  }

  /** 补一条已确认结果的 tool 消息并记投影（重复重启不重复补）。 */
  private async projectRecoveredToolMessage(
    job: AgentJob,
    action: Extract<ReturnType<typeof planJobRecovery>['actions'][number], { kind: 'project' }>,
    log: Awaited<ReturnType<EffectLogPort['read']>>,
  ): Promise<boolean> {
    const effects = this.deps.effects
    if (effects === undefined) return false
    const messages = await this.deps.sessions.get(job.sessionId)
    const step = Object.values(log.state.steps).find(
      (item) =>
        item.ref.callId === action.callId &&
        item.ref.jobId === job.id &&
        item.ref.round === action.ref.round &&
        item.ref.instructionVersion === action.ref.instructionVersion,
    )
    if (step === undefined || step.projectedToolMessageId !== undefined) return false
    if (collectToolResultIds(messages).has(action.callId)) return false
    const writer = effects.openWriter({ sessionId: job.sessionId, jobId: job.id })
    try {
      const appended = await this.deps.sessions.append(job.sessionId, {
        role: 'tool',
        content: action.content,
        toolCallId: action.callId,
        ...(job.requestId === undefined ? {} : { requestId: job.requestId }),
      })
      await writer.append({
        type: 'projection',
        ...action.ref,
        attempt: action.attempt,
        at: (this.deps.clock ?? ((): Date => new Date()))().toISOString(),
        toolMessageId: appended.id,
        stepDone: action.ok,
      })
      // 补 job 步骤（已存在同一 round + tool 的步则跳过，避免重复）
      if (job.stepsDone.length === 0) {
        await this.deps.jobs?.update(job.id, {
          stepsDone: [
            { round: action.ref.round, tool: action.tool, ok: action.ok, at: appended.createdAt },
          ],
        })
      }
      return true
    } catch (error) {
      this.logger.warn('恢复核对：补投影失败，保留待核对', {
        jobId: job.id,
        callId: action.callId,
        error: messageText(error),
      })
      return false
    } finally {
      writer.close()
    }
  }

  /**
   * 清空某会话的「不再询问」授权（会话被删除 / 新建同名会话时由主进程调用）。
   *
   * 为什么必须有这个出口：授权表的键只有 `sessionId`，会话删掉又重建（或换个项目复用
   * 同一个 id）时，旧授权会**静默继承**到新会话上——那是"用户批准过一次，之后永久免检"，
   * 与"会话 × 工具名"的口径不符。
   */
  clearSessionApprovals(sessionId: string): void {
    this.sessionApprovals.delete(sessionId)
  }

  /**
   * 续跑前的待核对判定（docs/06 §4.1.1）：返回拒绝文案，或 undefined 表示允许续跑。
   *
   * 口径：
   * - 日志损坏 / 读取失败：拒绝（不能确认上次操作是否已生效）。
   * - 存在「已开始无结果」或「待核对」步骤：拒绝，必须先由用户确认（`resolveReconcile`）。
   * - 只有意图 / 快照尚未开始的步骤：允许续跑（它们尚未执行，重新校验权限后由循环重新落账）。
   * - 未注入效果日志时保持旧行为（允许续跑）。
   */
  private async resumeBlockedByReconcile(job: AgentJob): Promise<string | undefined> {
    const effects = this.deps.effects
    if (effects === undefined) return undefined
    let log: Awaited<ReturnType<EffectLogPort['read']>>
    try {
      log = await effects.read({ sessionId: job.sessionId, jobId: job.id })
    } catch {
      return '无法读取上次操作的记录；请先在任务里核对，再继续'
    }
    if (!log.exists) return '缺少可核对的操作记录，无法确认上次操作是否生效；请先核对再继续'
    if (!log.recoveryAllowed) {
      return '上次操作记录损坏，无法确认是否已生效；请先核对再继续'
    }
    const blocking = Object.values(log.state.steps).filter(
      (step) =>
        step.ref.jobId === job.id &&
        (step.status === 'started' || step.status === 'needs-reconcile'),
    )
    if (blocking.length > 0) {
      return '上次操作尚未核对（可能已执行但结果未确认）；请先核对并标记已处理，再继续'
    }
    return undefined
  }

  /**
   * 处理待核对步骤（docs/06 §4.1.1，阶段 03）：用户确认后把步骤推进到可续跑态。
   *
   * - `outcome: 'applied'`：确认外部效果已生效 → 补记结果（不重复执行）；
   * - `outcome: 'not-started'`：确认执行端未启动 → 回到意图态，下次续跑重新校验权限后再开始；
   * - `outcome: 'unknown'`（缺省）：仍无法确认 → 保持待核对。
   *
   * 用户确认只解除「待核对」这个暂停原因，不会自动开始执行；且不把用户确认当外部成功证据。
   */
  async resolveReconcile(
    sessionId: string,
    jobId: string,
    outcome: 'applied' | 'not-started' | 'unknown' = 'unknown',
    stepKey?: string,
  ): Promise<{ ok: boolean; message: string }> {
    const jobs = this.deps.jobs
    const effects = this.deps.effects
    if (jobs === undefined || effects === undefined) {
      return { ok: false, message: '任务或副作用日志存储尚未装配' }
    }
    const job = await jobs.get(jobId)
    if (job === undefined || job.sessionId !== sessionId) {
      return { ok: false, message: '未找到该会话的任务' }
    }
    if (job.status !== 'paused' || job.pendingReason !== 'needs-reconcile')
      return { ok: false, message: '任务状态已变化' }
    if (this.active.has(sessionId)) {
      return { ok: false, message: '该会话正在运行，请先等待或停止当前请求' }
    }
    let writer: ReturnType<EffectLogPort['openWriter']>
    try {
      writer = effects.openWriter({ sessionId, jobId })
    } catch (error) {
      return { ok: false, message: `无法打开操作记录：${messageText(error)}` }
    }
    try {
      const log = await writer.read()
      if (!log.exists || !log.recoveryAllowed) {
        return { ok: false, message: '操作记录不存在或已损坏，无法核对' }
      }
      if (outcome === 'unknown') {
        return { ok: true, message: '仍标记为待核对，未改变步骤状态' }
      }
      const at = (this.deps.clock ?? ((): Date => new Date()))().toISOString()
      const targets = Object.values(log.state.steps).filter(
        (step) =>
          step.ref.jobId === jobId &&
          (step.status === 'started' || step.status === 'needs-reconcile'),
      )
      const selected = targets.filter((step) =>
        stepKey === undefined ? targets.length === 1 : step.key === stepKey,
      )
      if ((targets.length && !selected.length) || (!targets.length && stepKey !== undefined))
        return { ok: false, message: '请刷新后逐项核对' }
      for (const step of selected) {
        await writer.append({
          type: 'reconcile',
          ...step.ref,
          attempt: step.attempt,
          at,
          outcome,
        })
      }
      if (targets.length > selected.length)
        return { ok: true, message: '已记录，请继续核对其余操作' }
      // 用户已确认全部待核对步骤：保留 paused 状态、清除待核对原因（不会自动开始执行，
      // 用户仍需点「继续」）；下次续跑会按日志里的步骤状态继续。
      const updated = await jobs.update(jobId, {
        status: 'paused',
        pendingReason: undefined,
        updatedAt: at,
      })
      if (updated !== undefined) {
        this.emit({
          type: 'job',
          sessionId,
          requestId: job.requestId ?? '',
          job: toJobSummary(updated),
        })
      }
      return {
        ok: true,
        message:
          outcome === 'applied'
            ? '已记录为已生效（未重复执行），可继续任务'
            : '已记录为未启动，续跑时会重新校验权限',
      }
    } catch (error) {
      return { ok: false, message: `核对失败：${messageText(error)}` }
    } finally {
      writer.close()
    }
  }

  /**
   * 手动压缩会话上下文（`/compact`，2026-10-03，docs/06 §4）：把**当时的全部消息**
   * 交给注入的 summarizer 压成一段摘要，写进 `meta.compact`（随会话文件落盘）。
   *
   * 三条口径：
   * - **消息本体不删**：历史仍完整留在会话文件 / 界面上；压缩只改变「组装请求」的口径 ——
   *   `run()` 组装历史时只取 `compact.upToMessageId` **之后**的消息，摘要注入 systemPrompt；
   * - 在跑的会话**拒绝压缩**（E_BUSY 语义）：压缩点取「当前最后一条消息」，与在跑请求
   *   正在追加的消息会产生竞态（压完又长出窗口外的内容，摘要覆盖不全）；
   * - 内存 `summaries` Map **同步覆盖**为这份摘要：进程内的自动压缩链从它续写
   *   （`run()` 的 previousSummary 取值优先内存 Map，重启后才回落 `meta.compact`）。
   */
  async compact(sessionId: string): Promise<CompactOutcome> {
    if (this.active.has(sessionId)) {
      return { ok: false, error: '该会话正在回复中，请等待或先停止当前回复再压缩' }
    }
    const summarize = this.deps.summarize
    if (summarize === undefined) {
      return { ok: false, error: '当前没有可用的摘要能力（未配置模型或 summarizer 未注入）' }
    }
    const stored = await this.deps.sessions.get(sessionId)
    if (stored.length === 0) {
      return { ok: false, error: '会话还没有可压缩的内容' }
    }
    try {
      const text = await summarize({
        dropped: trimForSummary(stored),
        previousSummary: this.summaries.get(sessionId),
      })
      const summary = text.trim()
      if (summary === '') {
        return { ok: false, error: '摘要结果为空，未做压缩' }
      }
      const last = stored[stored.length - 1]
      await this.deps.sessions.setCompact(sessionId, {
        summary,
        at: (this.deps.clock ?? ((): Date => new Date()))().toISOString(),
        upToMessageId: last?.id ?? '',
      })
      this.summaries.set(sessionId, summary)
      this.logger.info('已手动压缩会话上下文', {
        sessionId,
        summaryChars: summary.length,
        coveredMessages: stored.length,
      })
      return { ok: true, summaryChars: summary.length, coveredMessages: stored.length }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  // ───────────────────────── 内部 ─────────────────────────

  /**
   * 解析本次运行的运行档（v20，docs/06 §5.2）。
   *
   * 装配层抛错时**降级为默认档**并记一条 warn：宁可让这次请求按普通会话跑，也不能
   * 因为「算提示词」失败而整个请求失败 —— 运行档是提示词层面的优化，不是请求的前置条件。
   */
  private resolveRunProfile(sessionId: string, origin: string): RunProfile | undefined {
    if (this.deps.runProfileFor === undefined) return undefined
    try {
      return this.deps.runProfileFor({ sessionId, origin })
    } catch (error) {
      this.logger.warn('运行档解析失败，已按默认档继续', {
        sessionId,
        origin,
        error: String(error),
      })
      return undefined
    }
  }

  /**
   * 按运行档造一份工具视图（v20 / v39.1）：白名单先生效，再应用 `hiddenTools`。
   *
   * 两处消费、两种时机：
   * - **请求开始**：结果同时喂给提示词（工具清单 / 使用规范）与循环的首个视图；
   * - **每轮开始**（`onRoundStart`）：只重算视图 —— 运行档的 `hiddenTools` 可能因为
   *   请求内的能力变化（Computer Use 授权 / 退出）而不同，提示词则保持请求开始时的快照。
   *
   * 拿不到运行档时退回**完整注册表**（既有降级口径，不在这一层加安全承诺：
   * 执行级仍有 `computerUseService.ensureCallAllowed` 等端口闸门）。
   */
  private buildToolSurface(
    sessionId: string,
    origin: string,
  ): { profile: RunProfile | undefined; tools: ToolSource; trimmed: ToolTrimNotice[] } {
    const profile = this.resolveRunProfile(sessionId, origin)
    let tools: ToolSource = this.deps.tools
    if (profile?.allowedTools !== undefined) {
      tools = allowTools(tools, profile.allowedTools)
    }
    if (profile?.hiddenTools !== undefined && profile.hiddenTools.length > 0) {
      tools = filterTools(tools, profile.hiddenTools)
    }
    const trimmed: ToolTrimNotice[] = []
    // 工具组裁剪（阶段 3，docs/06 §5.4）：只影响非核心组；core 组始终保留。
    const allowGroups =
      profile?.allowedToolGroups === undefined ? undefined : new Set(profile.allowedToolGroups)
    const hiddenGroups = new Set(profile?.hiddenToolGroups ?? [])
    const groupReason = profile?.toolTrimReason?.trim() || '当前模式 / 运行档未启用该工具组'
    if (allowGroups !== undefined || hiddenGroups.size > 0) {
      const removed: string[] = []
      for (const tool of tools.list()) {
        const group = toolGroupOf(tool.name)
        if (group === CORE_TOOL_GROUP) continue
        const blockedByAllow = allowGroups !== undefined && !allowGroups.has(group)
        const blockedByHidden = hiddenGroups.has(group)
        if (!blockedByAllow && !blockedByHidden) continue
        removed.push(tool.name)
        trimmed.push({
          name: tool.name,
          group,
          reason: groupReason,
        })
      }
      if (removed.length > 0) tools = filterTools(tools, removed)
    }
    // 跨来源总闸（T3.5）：对运行档过滤后的可见工具再按数量封顶。
    const capped = capToolFace(tools, TOOL_FACE_MAX_TOTAL)
    tools = capped.tools
    if (capped.dropped.length === 0) {
      this.capLogKeys.delete(sessionId)
    } else {
      this.logCapDrops(sessionId, capped.dropped)
      for (const item of capped.dropped) {
        trimmed.push({
          name: item.name,
          group: toolGroupOf(item.name),
          reason: `工具总数超过上限 ${TOOL_FACE_MAX_TOTAL}，按跨来源优先级摘除`,
        })
      }
    }
    trimmed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return { profile, tools, trimmed }
  }

  /** 总闸摘除写日志：同一会话的摘除集合不变时不重复 warn（每轮重算会反复调用）。 */
  private logCapDrops(sessionId: string, dropped: readonly DroppedTool[]): void {
    const key = dropped.map((item) => `${item.name}:${item.tier}`).join('\n')
    if (this.capLogKeys.get(sessionId) === key) return
    this.capLogKeys.set(sessionId, key)
    this.logger.warn('工具总数超过跨来源上限，已按优先级摘除', {
      sessionId,
      limit: TOOL_FACE_MAX_TOTAL,
      dropped: dropped.length,
      tools: dropped.slice(0, 20).map((item) => item.name),
      tiers: dropped.slice(0, 20).map((item) => `${item.name}:${item.tier}`),
    })
  }

  private async run(input: {
    sessionId: string
    requestId: string
    text: string
    origin: string
    config: ProviderConfig
    controller: AbortController
    active: ActiveRequest
    extraContext?: string
    /** 本轮的图片附件路径（多模态输入，docs/06 §3.1） */
    images?: readonly string[]
    /** 续跑的目标 job（`send` 已校验过：同会话 + `paused`）；缺省 = 一次全新请求 */
    resumeJob?: AgentJob
  }): Promise<void> {
    const { sessionId, requestId } = input
    const jobs = this.deps.jobs
    const clock = this.deps.clock ?? ((): Date => new Date())
    // 并发度是 **getter**（v34）：设置页改完下一次请求即生效，不必重启。
    // 轮次上限不再来自设置 —— 缺省是内核的防失控常量 `RUNAWAY_MAX_ROUNDS`（docs/06 §5），
    // `deps.maxRounds` 只是单测 / 将来运行档的覆盖口子。
    const maxParallelCalls = Math.max(
      1,
      this.deps.maxParallelCalls?.() ?? DEFAULT_MAX_PARALLEL_CALLS,
    )
    const maxRoundsLimit = Math.max(1, this.deps.maxRounds?.() ?? RUNAWAY_MAX_ROUNDS)
    /**
     * trace 默认关闭：只有开关为真且装配层注入了 sink 才创建采集器。
     * 关闭时整条链只有这一次布尔判断，后续所有采集点均为 `trace === undefined` 空操作。
     */
    const trace =
      this.deps.traceEnabled?.() === true && this.deps.traceSink !== undefined
        ? new AgentTraceCollector(
            {
              requestId,
              sessionId,
              origin: input.origin,
              model: input.config.model,
              providerId: input.config.provider.id,
              startedAt: clock().toISOString(),
            },
            () => clock().getTime(),
          )
        : undefined
    const finishTrace = async (info: {
      status: AgentTraceRecord['status']
      pendingReason?: string
      error?: { code?: string; message: string }
      truncated?: boolean
    }): Promise<void> => {
      if (trace === undefined) return
      try {
        const ledger = await effectWriter?.read().catch(() => undefined)
        const unresolvedEffects = ledger?.recoveryAllowed
          ? Object.values(ledger.state.steps).filter(needsReconcile).length
          : undefined
        const diagnostics = {
          ...completion?.diagnostics?.(),
          ...(unresolvedEffects === undefined ? {} : { unresolvedEffects }),
          ...(input.config.contextWindow ? { modelWindow: input.config.contextWindow } : {}),
          ...(input.config.maxOutputTokens ? { outputLimit: input.config.maxOutputTokens } : {}),
          ...(input.config.modelProfileVersion
            ? { modelProfileVersion: input.config.modelProfileVersion }
            : {}),
        }
        this.deps.traceSink?.(trace.finish({ ...info, diagnostics }))
      } catch (error) {
        this.logger.warn('trace 记录失败', { requestId, error: String(error) })
      }
    }
    /**
     * 本次请求的运行档与工具面快照（v20 / v39.1）：人设与「## 本次运行」按这里定稿，
     * 而**工具面每轮现取**（见下面的 `loopTools`）—— Computer Use 的 `computer_start`
     * 在同一次请求内建立授权，动作工具必须立刻可用，不能等用户再发一条消息。
     */
    const { profile, tools, trimmed } = this.buildToolSurface(sessionId, input.origin)
    /**
     * 循环消费的**活**工具视图：`roundTools` 在每轮开始前由 `onRoundStart` 重建。
     * 提示词（工具清单 / 使用规范）仍用上面那份请求级快照，缓存边界不动；
     * 请求内新增的能力靠 `computer_start` 的结果文本告诉模型。
     */
    let roundTools: ToolSource = tools
    const loopTools: ToolSource = {
      get: (name) => roundTools.get(name),
      list: () => roundTools.list(),
      toLlmTools: () => roundTools.toLlmTools(),
    }
    /** 本请求的 job；未注入 `jobs` 时恒为 undefined，行为与 v15 之前完全一致 */
    let job: AgentJob | undefined
    let completion: LoopCompletion | undefined
    let countedTokens = 0
    /**
     * 副作用记录器（docs/06 §4.1.1）：每个任务一个独立追加日志的写者；只有提供了
     * `effects` 端口且建档成功时才开启。运行中插话会递增指令版本，使新指令产生新步骤。
     */
    let effectWriter: ReturnType<EffectLogPort['openWriter']> | undefined
    let resumedUserIds: ReadonlySet<string> | undefined
    let effects: EffectRecorder | undefined
    /** 用户指令版本：每次请求从 1 开始；运行中插话落地一次递增一次（新指令 → 新步骤）。 */
    let instructionVersion = 1

    /**
     * 落终态 + 广播一条 `job` 事件（闭包持有本次请求的 job / 会话 / requestId）。
     *
     * 存储层的 `update` 永不抛（内部降级为 warn），因此"落终态"本身不会成为新的失败源。
     */
    const finishJob = async (terminal: JobTerminal): Promise<void> => {
      if (job === undefined || jobs === undefined) return
      if (job.controlled && (terminal.status === 'paused' || terminal.status === 'aborted')) {
        const latest = (await this.deps.sessions.get(sessionId)).at(-1)
        if (
          latest?.requestId === requestId &&
          !(await this.deps.sessions.syncMessage(sessionId, latest.id))
        ) {
          throw new Error('任务的最后一条消息写入失败')
        }
      }
      const at = clock().toISOString()
      const patch: JobPatch = { status: terminal.status, updatedAt: at }
      if (terminal.status === 'paused') {
        patch.pendingReason = terminal.pendingReason
        patch.error = terminal.detail
      } else if (terminal.status === 'aborted') {
        patch.pendingReason = 'aborted'
      } else if (terminal.status === 'done') {
        patch.pendingReason = undefined
      } else {
        patch.error = terminal.error
      }
      const updated = await jobs.update(job.id, patch)
      if (job.controlled && (!updated || !(await jobs.sync?.(job.id)))) {
        throw new Error('任务结论写入失败')
      }
      Object.assign(job, patch)
      this.emit({ type: 'job', sessionId, requestId, job: toJobSummary(job) })
    }

    const publishTerminal = (event: AgentEventInput): void => {
      if (input.active.terminalPublished) return
      input.active.terminalPublished = true
      this.emit(event)
    }

    try {
      // user 消息广播（docs/06 §4）：user 消息此前没有任何事件，其它窗口（如提示条面板）
      // 看不到主界面发出的提问。content 用 trim 后的原始输入（不含技能改写），不带消息 id。
      // 事件早于 send 的 invoke 返回到达，渲染层按「末尾 30 秒内同文本 user 消息已存在则
      // 跳过」去重 —— requestId 过滤在这里不可靠（发送方此刻还没拿到 requestId）。
      this.emit({
        type: 'user-message',
        sessionId,
        requestId,
        content: input.text,
        createdAt: Date.now(),
      })

      // job 建档（v15，docs/06 §4.1）：一次请求 = 一条 job。
      // 时机：user-message 之后（事件顺序上那条提问仍然最先）、组装历史之前 ——
      // 建档越早，"异常也有终态可落"的覆盖面越大。
      const completionPorts = this.deps.completion
      const planActive =
        completionPorts !== undefined && (await this.deps.sessions.planOf(sessionId)).active
      const entry =
        input.resumeJob === undefined && !planActive ? completionPorts?.entry(input) : undefined
      if (entry?.kind === 'execute' && (!jobs?.sync || !this.deps.effects)) {
        throw new Error('受控任务缺少持久存储或操作日志')
      }
      if (jobs !== undefined) {
        const paused = input.resumeJob
        if (paused === undefined) {
          job = createJob(
            {
              sessionId,
              text: input.text,
              origin: input.origin as AgentJob['origin'],
              maxRounds: maxRoundsLimit,
              requestId,
            },
            { clock },
          )
          // `createJob` 本就置 `status: 'running'`；这里显式再写一次，是为了让
          // 「新请求从 running 起」这条口径在调用点肉眼可见，不依赖别处的默认值
          job.status = 'running'
          if (entry?.kind === 'execute') job.controlled = true
        } else {
          job = reviveJob(paused, requestId, clock)
          // 轮次上限按**本次实际生效的值**重写：老 job 文件里可能存着 v33 时代用户配的 8 / 32，
          // 留着会让 Job 记录写「3 / 8」而循环其实按新的上限在跑 ——
          // 循环用新值、诊断数据用旧值，数字对不上就是误导。
          job.maxRounds = maxRoundsLimit
        }
        input.active.controlled = job.controlled === true
        // 副作用日志写者：一个任务一个单写者句柄；取不到（已被占用）时按无账本降级，
        // 不能让「打不开账本」阻断已经通过权限检查的一次纯对话。
        if (this.deps.effects !== undefined && effectWriter === undefined) {
          try {
            effectWriter = this.deps.effects.openWriter({ sessionId, jobId: job.id })
          } catch (error) {
            this.logger.warn('副作用日志写者占用，本次请求不记录效果账本', {
              jobId: job.id,
              error: messageText(error),
            })
          }
        }
        if (effectWriter !== undefined) {
          const writer = effectWriter
          const recorder = new EffectLedgerRecorder({
            sessionId,
            jobId: job.id,
            writer,
            instructionVersion: () => `instr-${instructionVersion}`,
            logger: this.logger,
            now: clock,
          })
          effects = recorder
        }
        if (job.controlled && completionPorts) {
          const currentJob = job
          if (planActive && paused) throw new Error('请先退出计划模式，再继续受控任务')
          const writer = effectWriter
          if (!writer?.initialize || !jobs.sync) throw new Error('受控任务缺少持久存储或操作日志')
          await writer.initialize()
          const record = paused ? await completionPorts.store.read(job.id) : undefined
          if (paused && (!record || record.objective.jobId !== job.id))
            throw new Error('未找到原任务的验收目标')
          if (
            record?.decision &&
            hasCommittedAnswer(record, await this.deps.sessions.get(sessionId))
          ) {
            throw new Error('验收答复已提交，请刷新任务状态')
          }
          const objectiveEntry = record
            ? { kind: 'resume' as const, objective: record.objective }
            : entry
          if (!objectiveEntry) throw new Error('未找到验收入口')
          if (record) {
            resumedUserIds = new Set([
              record.objective.userMessageId,
              ...(record.additionalUserMessageIds ?? []),
            ])
          }
          completion = createCompletion({
            jobId: job.id,
            requestId,
            entry: objectiveEntry,
            ...(record === undefined ? {} : { record }),
            ports: completionPorts,
            readLedger: async () => {
              const log = await writer.read()
              if (!log.exists || !log.recoveryAllowed || log.corruption !== undefined) {
                throw new Error('无法读取可信的操作记录')
              }
              return log.state
            },
            syncUser: async (message) => {
              if (!(await this.deps.sessions.syncMessage(sessionId, message.id))) {
                throw new Error('用户指令写入失败')
              }
            },
            commit: async (message, progress) => {
              if (input.controller.signal.aborted) throw new Error('任务已取消')
              if (this.hasInterjection(sessionId)) throw new Error('有新指令等待处理')
              input.active.committing = true
              const final = await this.deps.sessions.append(sessionId, { ...message, requestId })
              if (!(await this.deps.sessions.syncMessage(sessionId, final.id))) {
                throw new Error('验收答复写入失败')
              }
              currentJob.round = progress.round
              currentJob.cursor.nextRound = progress.round + 1
              currentJob.budget.usedTokens += progress.usedTokens - countedTokens
              await jobs.update(currentJob.id, {
                round: currentJob.round,
                cursor: currentJob.cursor,
                budget: currentJob.budget,
              })
              await finishJob({ status: 'done' })
            },
          })
        }
        job.updatedAt = clock().toISOString()
        if (paused === undefined) {
          await jobs.create(job)
        } else {
          // 续跑走 `update` 而不是 `create`：`create` 的语义是"追加一条新 job"，
          // 对着同一条 job 再 create 一次，存储里就会出现两条同 id 记录
          await jobs.update(job.id, {
            requestId,
            status: 'running',
            pendingReason: undefined,
            error: undefined,
            maxRounds: maxRoundsLimit,
            updatedAt: job.updatedAt,
          })
        }
        if (job.controlled && !(await jobs.sync?.(job.id))) throw new Error('受控任务建档失败')
        this.jobsByRequest.set(requestId, job)
        this.emit({ type: 'job', sessionId, requestId, job: toJobSummary(job) })
      }

      const explicit = this.deps.skills.parseExplicitInvocation(input.text)
      const userInput =
        explicit === undefined ? input.text : explicit.rest === '' ? input.text : explicit.rest
      // 技能正文与附件文本共用 extraContext：都是「本轮要额外给模型看的内容」
      const extraContext = joinSections([
        explicit === undefined ? undefined : this.deps.skills.render(explicit.skillName),
        input.extraContext,
      ])

      // v34 起一次请求只跑**一个**循环实例：自动续轮（"轮次用尽后再给它几轮"）随
      // 「轮次上限」这个用户可配概念一起退役（docs/06 §4.1 / §5），所以这里不再有 attempt 循环。
      /** 是否落盘本轮用户消息：续跑不落（那条提问在上一个 job 里已经写过了） */
      const appendUserMessage = input.resumeJob === undefined
      /** 收尾结论（在下面 switch 的 `done` / `error` 分支里捕获） */
      let pendingReason: JobPendingReason | undefined
      let pendingDetail: string | undefined
      let terminalEvent: AgentEventInput | undefined
      let errorMessage: string | undefined
      let errorCode: string | undefined
      let truncated = false
      // 历史与系统提示**在每个 attempt 内重算**（docs/06 §4.1）：自动续轮等价于一次自动
      // resume，`appendUserMessage = false` 的语义前提正是"提问已在 history 里"——只有
      // 在这里重读会话才成立。放在循环外算的话，续轮拿到的是**请求前**的旧快照：
      // 既没有本轮提问、也没有上一 attempt 已落盘的助手 / 工具消息，模型会重复
      // 已执行的写 / 命令操作。每 attempt 重算滚动摘要同样是本不变量的既定行为
      // （超预算时每次可能多一次 summarize 调用、压缩日志可能多条），不是回归。
      //
      // 会话压缩：超预算时把丢弃的旧消息压成摘要（跨轮次累计，存在内存里）。
      // summarizer 缺失 / 抛错时 compressHistory 会退回纯截断，不会让请求失败。
      //
      // quick 会话滑动窗口（docs/06 §4）：窗口启用时先把窗外消息滤掉再交给压缩组装，
      // 更早的仅留在存储 / 界面历史（过滤后为空 = 只有本轮输入，compressHistory 对
      // 空输入安全返回空历史）。窗口模式下同步跳过滚动摘要 —— 旧摘要本身就是同样的
      // 污染源：不读 previousSummary、不写 summaries，compression.summary 恒为
      // undefined，buildSystemPrompt 的 historySummary 小节随之自动省略。
      const quickWindowMs = this.deps.quickContextWindowMs ?? 0
      const quickWindowActive = sessionId === 'quick' && quickWindowMs > 0
      // 这些提示片段与压缩相互独立，先读取；预算要靠完整系统提示才能只扣一次。
      const settingsHint = this.readSettingsHint()
      const todoSummary = await this.readTodoSummary(sessionId)
      const projectInstructions = await this.readProjectInstructions(sessionId)
      const workspaceHint = await this.readWorkspaceHint(sessionId)
      const perceptionSummary =
        this.deps.perceptionSummary === undefined ? undefined : await this.deps.perceptionSummary()
      const requestToolList = tools.toLlmTools()
      const requestWireTools = createToolNameCodec(requestToolList).toWireTools(requestToolList)
      const unavailableTools =
        trimmed.length === 0
          ? undefined
          : trimmed
              .map((item) => `- ${item.name}（${TOOL_GROUP_LABELS[item.group]}）：${item.reason}`)
              .join('\n')
      const decisions =
        input.resumeJob && effectWriter && !completion?.taskContext
          ? Object.values((await effectWriter.read()).state.steps)
              .filter((step) => step.reconciledApplied || step.reconciledNotStarted)
              .map((step) =>
                JSON.stringify({
                  round: step.ref.round,
                  call: step.ref.callId.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 100),
                  tool: step.tool.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80),
                  outcome: step.reconciledApplied ? 'applied' : 'not-started',
                }),
              )
          : []
      const makeSystemPrompt = (historySummary: string | undefined): string =>
        buildSystemPrompt({
          ...(profile?.persona === undefined ? {} : { persona: profile.persona }),
          ...(profile?.runContext === undefined ? {} : { runContext: profile.runContext }),
          ...(this.deps.modePrompt === undefined ? {} : { modePrompt: this.deps.modePrompt() }),
          ...(perceptionSummary === undefined ? {} : { perceptionSummary }),
          ...(historySummary === undefined && decisions.length === 0
            ? {}
            : {
                historySummary: [
                  historySummary,
                  decisions.length
                    ? '用户核对记录（applied 不要重复执行，not-started 需重新校验权限）：' +
                      decisions.join('\n')
                    : undefined,
                ]
                  .filter(Boolean)
                  .join('\n'),
              }),
          ...(todoSummary === undefined || completion?.taskContext ? {} : { todoSummary }),
          ...(workspaceHint === undefined ? {} : { workspaceHint }),
          ...(projectInstructions === undefined ? {} : { projectInstructions }),
          skillCatalog: this.deps.skills.catalogPrompt,
          ...(() => {
            const catalog = describeTools(requestWireTools)
            return catalog === undefined ? {} : { toolCatalog: catalog }
          })(),
          ...(unavailableTools === undefined ? {} : { unavailableTools }),
          ...(() => {
            const guidance = buildToolGuidance(tools.list().map((tool) => tool.name))
            return guidance === undefined ? {} : { toolGuidance: guidance }
          })(),
          ...(settingsHint === undefined ? {} : { settingsHint }),
        })
      const storedMessages = await this.deps.sessions.get(sessionId)
      // 手动压缩游标（/compact，docs/06 §4）：`upToMessageId` **之前**的消息不进组装，
      // 由 `meta.compact.summary` 顶替（元文本进 systemPrompt，下一条 compressHistory
      // 的 previousSummary 优先取内存 Map——compact() 会把两者写成同一份，
      // 进程内它总是最新的；重启后内存 Map 为空，才回落落盘的 meta.compact）。
      // 游标 id 已被条数环挤掉（找不到）时按「全部进组装」兜底：摘要链仍然连续，
      // 只是这部分旧消息会被重复计入 —— 这是极端长会话下的可接受退化。
      const compacted = await this.deps.sessions.compactOf(sessionId)
      const scopedMessages = sliceAfterCompact(
        quickWindowActive
          ? filterMessagesWithinWindow(storedMessages, quickWindowMs)
          : storedMessages,
        compacted?.upToMessageId,
      )
      const persistedAuto = quickWindowActive
        ? undefined
        : await this.deps.sessions.autoSummaryOf(sessionId)
      const persistedCompact = compacted?.summary === '' ? undefined : compacted?.summary
      // 两份摘要各有独立语义：手动压缩可能晚于最后一次自动压缩，重启后取时间较新的一份，
      // 不能让更早的自动摘要反压用户刚做过的手动压缩。
      const persistedSummary =
        persistedAuto?.summary !== undefined && persistedCompact !== undefined
          ? Date.parse(persistedCompact) >= Date.parse(persistedAuto.at)
            ? persistedCompact
            : persistedAuto.summary
          : (persistedAuto?.summary ?? persistedCompact)
      const inMemorySummary = this.summaries.get(sessionId) ?? persistedSummary
      const taskContextActive = completion?.taskContext !== undefined
      const summaryDisabled = quickWindowActive || taskContextActive
      const previousSummary = summaryDisabled ? undefined : inMemorySummary
      const rawCountTokens = this.deps.countTokens ?? conservativeTokenCount
      const countTokens: CountTokens = (text) => rawCountTokens(text, input.config.model)
      const historyTokenBudget = calculateHistoryTokenBudget({
        contextWindow: input.config.contextWindow ?? 0,
        systemPrompt: makeSystemPrompt(previousSummary),
        tools: requestWireTools,
        ...(input.config.maxOutputTokens === undefined || input.config.maxOutputTokens <= 0
          ? {}
          : { maxOutputTokens: input.config.maxOutputTokens }),
        countTokens,
      })
      const compression = await compressHistory(scopedMessages, {
        ...(historyTokenBudget === undefined
          ? { maxChars: this.deps.maxChars ?? DEFAULT_MAX_CHARS }
          : { maxChars: 0, maxTokens: historyTokenBudget, countTokens }),
        ...(summaryDisabled || this.deps.summarize === undefined
          ? {}
          : { summarize: this.deps.summarize }),
        ...(previousSummary === undefined ? {} : { previousSummary }),
      })
      if (!summaryDisabled && compression.summary !== undefined) {
        this.summaries.set(sessionId, compression.summary)
        if (compression.compressed && compression.summary !== persistedAuto?.summary) {
          await this.deps.sessions.setAutoSummary(sessionId, {
            summary: compression.summary,
            at: clock().toISOString(),
            truncatedWithoutSummary: false,
          })
        }
      }
      if (compression.compressed) {
        this.logger.info('已完成历史摘要压缩', {
          sessionId,
          dropped: compression.dropped,
          summaryChars: compression.summary?.length ?? 0,
        })
      }
      if (!summaryDisabled && compression.summaryIssue !== undefined) {
        this.logger.warn('历史已截断但自动摘要不可用', {
          sessionId,
          reason: compression.summaryIssue,
          dropped: compression.dropped,
        })
        await this.deps.sessions.setAutoSummary(sessionId, {
          ...(compression.summary === undefined ? {} : { summary: compression.summary }),
          at: clock().toISOString(),
          truncatedWithoutSummary: true,
        })
      }
      if (
        trace !== undefined &&
        (compression.compressed || compression.summaryIssue !== undefined)
      ) {
        trace.recordHistoryCompaction({
          droppedMessages: compression.dropped,
          summaryChars: compression.summary?.length ?? 0,
          persisted:
            !summaryDisabled &&
            compression.summary !== undefined &&
            compression.summary !== persistedAuto?.summary,
          summarizerFailed: compression.summaryIssue !== undefined,
        })
      }
      const history = compression.messages
      if (resumedUserIds) {
        const missing = new Set(resumedUserIds)
        const selected = new Set<string>(history.map((message) => message.id))
        for (const message of storedMessages) {
          if (message.role === 'user' && missing.delete(message.id)) selected.add(message.id)
        }
        if (missing.size > 0) throw new Error('任务原始指令已缺失，无法安全继续')
        history.splice(
          0,
          history.length,
          ...storedMessages.filter((message) => selected.has(message.id)),
        )
      }

      /**
       * 图片附件读盘（多模态输入，docs/06 §3.1）。
       *
       * 只在**当前 provider 声明支持图片输入**（`vision`）且装配层注入了 `loadImages` 时读：
       * 关掉开关的模型收到图片分片会被服务端 400，所以降级必须在**发出去之前**完成
       * （降级文案由装配层在 `extraContext` 里给出，内核这边只是不读、不发）。
       *
       * 缓存跨 attempt 复用（自动续轮会重进这个循环）：读过的路径不再读第二遍，
       * 因此续轮不会因为"重新读一遍图"而变慢；读不出的路径**不缓存**，
       * 于是也不会把一次偶发失败永久记成本轮失败。
       */
      const visionEnabled = input.config.vision === true
      const loadImages = this.deps.loadImages
      let currentImages = new Map<string, LlmImageInput>()
      if (visionEnabled && loadImages !== undefined) {
        currentImages = await primeImageCache(
          [...collectImagePaths(history), ...(input.images ?? [])],
          loadImages,
          this.imageCache,
          this.logger,
        )
      }
      const resolveImages: LlmImageResolver = (paths) => {
        /**
         * 能力开关**在解析处再判一次**，而不是只判「要不要读盘」。
         *
         * `imageCache` 是进程级缓存，因此「先开着开关跑一轮（图进了缓存）→ 再关掉」时，
         * 缓存里那几张图不能被解析出来 ——
         * 于是关闭态仍然把图片发了出去。这条路径是 smoke 实测出来的：
         * 同一个进程里连续两次发送（开 / 关），第二次的内容分片里仍然有 `image_url`。
         */
        if (!visionEnabled) return []
        const out: LlmImageInput[] = []
        for (const path of paths) {
          const image = currentImages.get(path) ?? this.imageCache.get(path)
          if (image !== undefined) out.push(image)
          else this.logger.warn('图片不在本轮内容或缓存中，按未读取处理', { path })
        }
        return out
      }
      const userImages = resolveImages(input.images ?? [])

      const systemPrompt = makeSystemPrompt(compression.summary)

      /** 已计入 job 的累计用量（见 `onRoundComplete` 里的差值累加） */
      // 游标现读一次：新请求的游标是 0，与"不传 resume"等价；续跑则从被中断的那一轮接着跑
      const resume =
        job === undefined
          ? undefined
          : { nextRound: job.cursor.nextRound, stepsDone: job.stepsDone.length }

      const loop = runAgentLoop({
        ...(completion === undefined
          ? {}
          : {
              completion,
              hasPendingInput: () => this.hasInterjection(sessionId),
            }),
        origin: input.origin,
        ...(this.deps.policyGeneration === undefined
          ? {}
          : { policyGeneration: this.deps.policyGeneration }),
        ...(this.deps.executionHandle === undefined
          ? {}
          : { executionHandle: this.deps.executionHandle }),
        ...(this.deps.toolGuard === undefined
          ? {}
          : {
              toolGuard: (name: string) =>
                this.deps.toolGuard?.({ sessionId, origin: input.origin, name }),
            }),
        provider: input.config.provider,
        model: input.config.model,
        ...(input.config.temperature === undefined
          ? {}
          : { temperature: input.config.temperature }),
        // 思考等级（`auto` 已在装配层映射成 undefined，这里只做透传）
        ...(input.config.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: input.config.reasoningEffort }),
        ...(input.config.contextWindow === undefined
          ? {}
          : { contextWindow: input.config.contextWindow }),
        ...(input.config.maxOutputTokens === undefined
          ? {}
          : { maxTokens: input.config.maxOutputTokens }),
        maxRequestTokens: profile?.maxRequestTokens ?? DEFAULT_REQUEST_TOKEN_HARD_LIMIT,
        countTokens,
        ...(this.deps.validateToolInput === undefined
          ? {}
          : { validateToolInput: this.deps.validateToolInput }),
        systemPrompt,
        ...(this.deps.agentMemory === undefined && this.deps.manualMemory === undefined
          ? {}
          : {
              contextMemory: async (query: string) => {
                const context = { sessionId, origin: input.origin }
                const agentMemory = await this.deps
                  .agentMemory?.({ ...context, query })
                  .catch(() => undefined)
                const manualMemory = this.deps.manualMemory?.(context)
                return {
                  sections: buildMemorySections({
                    ...(agentMemory?.text ? { agentMemory: agentMemory.text } : {}),
                    ...(manualMemory ? { manualMemory } : {}),
                  }),
                  candidates: agentMemory?.candidates ?? 0,
                  selected: agentMemory?.selected ?? 0,
                }
              },
            }),
        userInput,
        ...(extraContext === undefined ? {} : { extraContext }),
        history,
        // 图片（docs/06 §3.1）：本轮读好的内容 + 供跨轮次重放的同步解析器。
        // 路径**无条件**落盘（即使 vision 关着）：用户后来在设置页打开开关，
        // 历史里那张图应该立刻能被重放，而不是要求他重新发一次。
        ...(userImages.length === 0 ? {} : { userImages }),
        ...(input.images === undefined || input.images.length === 0
          ? {}
          : { userImagePaths: input.images }),
        resolveImages,
        // 循环消费**活**视图：每轮 `onRoundStart` 重建 `roundTools`（v39.1）
        tools: loopTools,
        // 线路名按**完整注册表**定死：请求内新增的工具（Computer Use 动作工具）
        // 也必须沿用同一套内部名 ⇄ 线路名映射
        toolNameScope: this.deps.tools.toLlmTools(),
        sessionId,
        signal: input.controller.signal,
        // 轮次上限 = 内核的防失控墙（v34 起不再来自设置），与 job 上记的那个数同一个来源
        maxRounds: maxRoundsLimit,
        // 续跑（v15）：从游标那一轮继续，而不是从第 0 轮重来
        ...(resume === undefined ? {} : { resume }),
        // 续跑时**不落盘**用户消息：那条提问在上一个 job 里已经写过了，
        // 再 append 一次会话历史里就会出现两条一模一样的提问（续跑最经典的坑）
        appendUserMessage,
        // 同轮并发度走上面的 getter：改设置后下一次请求即生效
        maxParallelCalls,
        // 轮首重算工具面（v39.1）：请求内建立的能力（Computer Use 授权）下一轮立即生效。
        // 提示词不跟着重算 —— 见 `buildToolSurface` 的注释。
        onRoundStart: () => {
          roundTools = this.buildToolSurface(sessionId, input.origin).tools
        },
        // trace 关闭时不注入回调（真正零开销）；开启时只记元数据，不改变循环输出。
        ...(trace === undefined ? {} : { onTrace: (event) => trace.recordLoopEvent(event) }),
        // 每轮结束（工具都跑完、结果都回填）时把游标 / 进度 / 用量落盘，
        // **在决定是否继续之前**：顺序反过来的话，"暂停"会把最后一轮的进度一起丢掉，
        // 续跑只能重跑它
        onRoundComplete: async ({ round, usedTokens, pendingCalls }) => {
          if (job === undefined || jobs === undefined) return
          const at = clock().toISOString()
          job.round = round
          job.cursor.nextRound = round + 1
          job.stepsDone.push(
            ...pendingCalls.map((call) => ({
              round,
              tool: call.name,
              // 走到这里工具都已执行完、`state` 已是终态：只有 `error` 算失败
              ok: call.state !== 'error',
              at,
            })),
          )
          // 步数上限（docs/06 §4.1）：job 落盘是**整表重写**，不设上限会让长任务的
          // 记录随轮次二次方膨胀，最后一轮比第一轮贵几十倍。丢最早的、留最近的。
          if (job.stepsDone.length > MAX_JOB_STEPS) {
            job.stepsDone.splice(0, job.stepsDone.length - MAX_JOB_STEPS)
          }
          // 待办快照（docs/06 §4.1）：桌面完整任务账本已移除，`job.todos` 仍作为
          // 诊断 / 历史兼容字段随游标补一份拷贝。
          const snapshot = await this.readJobTodos(sessionId)
          // 空清单且上一份也空 → 不进补丁：不让"没有清单"的会话每轮多写一个空数组
          const carry =
            snapshot !== undefined && (snapshot.length > 0 || job.todos.length > 0)
              ? snapshot
              : undefined
          if (carry !== undefined) job.todos = carry
          // `usedTokens` 是**本次请求**从 0 起的累计值，不是本轮增量 ——
          // 直接相加会在每次回调里把前面几轮重复计一遍
          job.budget.usedTokens += usedTokens - countedTokens
          countedTokens = usedTokens
          job.updatedAt = at
          await jobs.update(job.id, {
            round: job.round,
            cursor: { ...job.cursor },
            stepsDone: [...job.stepsDone],
            ...(carry === undefined ? {} : { todos: [...carry] }),
            budget: { usedTokens: job.budget.usedTokens },
            updatedAt: at,
          })
          if (job.controlled && !(await jobs.sync?.(job.id))) throw new Error('任务游标写入失败')
          this.emit({ type: 'job', sessionId, requestId, job: toJobSummary(job) })
        },
        // 运行中插话（docs/06 §5.3）：循环在轮次边界问一次队列。
        //
        // **身份校验代替"是否已取消"**：`active` 里还是本次请求才允许取队首。
        // 用户点了停止（`active` 已删、队列已清）或取消后立刻又发了一条（`active` 换了主人）时，
        // 这个还在收尾的旧循环都可能越过边界把不属于它的排队话抢走 —— 表现为"停止之后又长出一句提问"。
        takePendingInput: () => {
          if (this.active.get(sessionId)?.requestId !== requestId) return undefined
          if (!this.hasInterjection(sessionId)) return undefined
          const next = this.dequeue(sessionId)
          if (next === undefined) return undefined
          // 用户的新指令（运行中插话）落地：后续动作属于新的指令版本，可再次执行同参数操作
          instructionVersion += 1
          // 广播归属**正在跑的这一次请求**（不是那条插话自己的 requestId）：
          // 这条消息确实是这次请求历史的一部分，而渲染层正是按 `activeRequest` 过滤事件的
          // （见 useChat 的 user-message 分支）——用排队时的旧 id，事件会被当成"别的请求"整条丢掉。
          // 界面那个「排队中」气泡靠既有的文本对账（`matchUserMessageEcho`）认领，不需要新 id。
          this.emit({
            type: 'user-message',
            sessionId,
            requestId,
            content: next.text,
            createdAt: Date.now(),
          })
          this.logger.info('插话已注入正在运行的请求', {
            sessionId,
            requestId: next.requestId,
            runningRequestId: requestId,
          })
          return {
            text: next.text,
            ...(next.extraContext === undefined ? {} : { extraContext: next.extraContext }),
            ...(next.images === undefined ? {} : { images: next.images }),
          }
        },
        ...(this.deps.confirmTool === undefined
          ? {}
          : { confirmTool: this.wrapConfirmTool(sessionId) }),
        append: (message: NewMessage) =>
          this.deps.sessions.append(sessionId, { ...message, requestId }),
        // 正文流式的 id 预领（docs/06 §16.2）：与 append 共用同一个计数器，
        // 因此「边流边发」用的 id 就是落盘后的 id，渲染层那条消息不需要被替换
        nextMessageId: () => this.deps.sessions.nextMessageId(),
        updateToolCall: (messageId: string, call: StoredToolCall) =>
          this.deps.sessions.updateToolCall(messageId, call),
        onToolCall: (info) => {
          this.logger.info('工具调用', {
            name: info.name,
            sensitivity: info.sensitivity,
            isError: info.isError,
          })
        },
        requireEffects: this.deps.effects !== undefined,
        ...(effects === undefined ? {} : { effects }),
      })

      for await (const event of loop) {
        switch (event.type) {
          case 'reasoning': {
            // 思考链增量（Design/betav2-spec.md §5/§6）：带该轮预领的 messageId，
            // 渲染层据此把「正在思考」挂在正确的消息上（docs/06 §16.1）。
            this.emit({
              type: 'reasoning',
              sessionId,
              requestId,
              round: event.round,
              messageId: event.messageId,
              delta: event.delta,
            })
            break
          }
          case 'text': {
            this.emit({
              type: 'text',
              sessionId,
              requestId,
              round: event.round,
              messageId: event.messageId,
              delta: event.delta,
            })
            break
          }
          case 'tool': {
            const definition = this.deps.tools.get(event.call.name)
            const started =
              event.call.startedAt === undefined ? NaN : Date.parse(event.call.startedAt)
            const ended = event.call.endedAt === undefined ? NaN : Date.parse(event.call.endedAt)
            trace?.recordTool(event.round, {
              name: event.call.name,
              ...(definition === undefined ? {} : { sensitivity: definition.sensitivity }),
              isError: event.call.state === 'error',
              ...(event.call.startedAt === undefined ? {} : { startedAt: event.call.startedAt }),
              ...(event.call.endedAt === undefined ? {} : { endedAt: event.call.endedAt }),
              ...(Number.isFinite(started) && Number.isFinite(ended)
                ? { durationMs: Math.max(0, ended - started) }
                : {}),
            })
            this.emit({
              type: 'tool',
              sessionId,
              requestId,
              round: event.round,
              messageId: event.messageId,
              call: event.call,
            })
            break
          }
          case 'subagent': {
            // 子代理进度（docs/06 §19）：只转发，不落盘 —— 最终快照会随工具卡持久化
            this.emit({
              type: 'subagent',
              sessionId,
              requestId,
              round: event.round,
              messageId: event.messageId,
              callId: event.callId,
              subagent: event.snapshot,
            })
            break
          }
          case 'usage': {
            trace?.recordUsage(event.round, event.usage)
            // token 用量（docs/06 §16.2）：展示之外，本轮起同步累加进会话 meta
            //（meta.usage，随会话落盘）——渲染层切回会话时以它为种子恢复累计口径。
            // 刻意**先累计、后广播**：渲染层若在「累计之后、种子之前」的窗口里收到事件，
            // 种子（meta）也已包含这一轮，不会少计。
            void this.deps.sessions.addUsage(sessionId, event.usage).catch(() => undefined)
            this.emit({
              type: 'usage',
              sessionId,
              requestId,
              round: event.round,
              usage: event.usage,
            })
            break
          }
          case 'done': {
            // 收尾原因先收下来：终态判定靠它（渲染层同样需要，
            // 客户端据此把"静默收尾"变成"可解释的暂停"）
            pendingReason = event.pendingReason
            if (event.truncated === true) truncated = true
            pendingDetail = event.detail
            terminalEvent = {
              type: 'done',
              sessionId,
              requestId,
              ...(event.pending === true ? { pending: true } : {}),
              ...(event.pendingReason === undefined ? {} : { pendingReason: event.pendingReason }),
              round: event.round,
              ...(event.usedTokens === undefined ? {} : { usedTokens: event.usedTokens }),
              ...(event.truncated === true ? { truncated: true } : {}),
            }
            break
          }
          case 'error': {
            errorMessage = event.message
            errorCode = event.code
            terminalEvent = {
              type: 'error',
              sessionId,
              requestId,
              code: event.code,
              message: event.message,
            }
            break
          }
          default:
            break
        }
      }

      // 循环自报的 error 事件 = 本次请求就此结束（`error` 在循环里就是终止语义）
      if (errorMessage !== undefined) {
        await finishJob({ status: 'error', error: errorMessage })
        await finishTrace({
          status: 'error',
          error: {
            ...(errorCode === undefined ? {} : { code: errorCode }),
            message: errorMessage,
          },
        })
        if (terminalEvent) publishTerminal(terminalEvent)
        return
      }

      // 终态：`max-rounds`（防失控墙，正常碰不到）→ `paused`（可续跑），
      // `aborted` → `aborted`，**没有 pendingReason** = 正常收敛 → `done`
      if (
        pendingReason === 'max-rounds' ||
        pendingReason === 'budget' ||
        pendingReason === 'needs-reconcile' ||
        pendingReason === 'verification'
      ) {
        await finishJob({
          status: 'paused',
          pendingReason,
          ...(pendingDetail === undefined ? {} : { detail: pendingDetail }),
        })
        await finishTrace({ status: 'paused', pendingReason, truncated })
      } else if (pendingReason === 'aborted') {
        await finishJob({ status: 'aborted' })
        await finishTrace({ status: 'aborted', pendingReason: 'aborted', truncated })
      } else {
        if (job?.status !== 'done') await finishJob({ status: 'done' })
        await finishTrace({ status: 'done', ...(truncated ? { truncated: true } : {}) })
      }
      if (terminalEvent) publishTerminal(terminalEvent)
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger.error('Agent 请求失败', { requestId, sessionId, error: message })
      const aborted = input.controller.signal.aborted && !input.active.committing
      if (job?.status === 'running' && !input.active.committing) {
        try {
          await finishJob(aborted ? { status: 'aborted' } : { status: 'error', error: message })
        } catch (persistError) {
          this.logger.error('Agent 任务终态写入失败', {
            requestId,
            error: messageText(persistError),
          })
        }
      }
      if (aborted) {
        await finishTrace({ status: 'aborted', pendingReason: 'aborted' })
        publishTerminal({
          type: 'done',
          sessionId,
          requestId,
          pending: true,
          pendingReason: 'aborted',
        })
      } else {
        await finishTrace({ status: 'error', error: { code: 'E_UNKNOWN', message } })
        publishTerminal({ type: 'error', sessionId, requestId, code: 'E_UNKNOWN', message })
      }
    } finally {
      const entry = this.active.get(sessionId)
      if (entry?.requestId === requestId) this.active.delete(sessionId)
      // 请求结束就不再是"在跑的请求"：abort 只认在跑的请求，历史 job 由存储层负责
      this.jobsByRequest.delete(requestId)
      // 副作用日志写者按任务释放（单写者锁跟着放开；未关闭会让下次续跑打不开账本）
      effectWriter?.close()
      // 排队的话不能跟着这次请求一起消失（docs/06 §5.3）：模型直接收敛、边界从未到来时，
      // 队首在这里补发一次全新请求；被 `abort()` 清过队列则自然什么都不做
      this.flushPending(sessionId)
    }
  }

  private emit(event: AgentEventInput): void {
    const withSeq = { ...event, seq: (this.seqCounter += 1) } as AgentEvent
    for (const listener of this.listeners) {
      try {
        listener(withSeq)
      } catch (error) {
        this.logger.warn('Agent 事件监听器抛错', { error: String(error) })
      }
    }
  }

  /**
   * 「该会话正在回复中」的固定回绝（E_BUSY 的几个调用点共用同一句文案）。
   *
   * 普通发送不再走这里（改为排队，见 `enqueue`）；仍走这里的只有**续跑**与 `/compact`：
   * 两者都不是"再说一句话"，插进正在跑的请求里没有意义。
   */
  private emitBusy(sessionId: string, requestId: string): void {
    this.emit({
      type: 'error',
      sessionId,
      requestId,
      code: ERROR_BUSY,
      message: '该会话正在回复中，请等待或先停止当前回复',
    })
  }

  /**
   * 会话正忙时把这条发送排进队列（docs/06 §5.3）。
   *
   * 满队回绝而**不挤掉最早的**：早那句是用户先说出口、界面已经显示出去的话，
   * 悄悄丢掉比拒绝更难发现；这里宁可用完额度，让用户等一次边界。
   */
  private enqueue(
    sessionId: string,
    requestId: string,
    text: string,
    origin: string,
    request: { extraContext?: string; images?: readonly string[]; independent?: boolean },
  ): { requestId: string; queued: boolean } {
    const queue = this.pending.get(sessionId) ?? []
    if (queue.length >= MAX_QUEUED_INPUTS) {
      this.emit({
        type: 'error',
        sessionId,
        requestId,
        code: ERROR_QUEUE_FULL,
        message: `排队中的消息已达 ${MAX_QUEUED_INPUTS} 条，请等当前任务告一段落，或先停止再发`,
      })
      return { requestId, queued: false }
    }
    queue.push({
      requestId,
      text,
      origin,
      ...(request.independent ? { independent: true } : {}),
      ...(request.extraContext === undefined ? {} : { extraContext: request.extraContext }),
      ...(request.images === undefined || request.images.length === 0
        ? {}
        : { images: request.images }),
    })
    this.pending.set(sessionId, queue)
    this.logger.info('会话正在运行，消息已排队', {
      sessionId,
      requestId,
      position: queue.length,
    })
    return { requestId, queued: true }
  }

  /** 取走队首一条（纯出队，不广播 —— 谁来通知界面由调用点决定，见 `run()` 的注入钩子与 `flushPending`） */
  private dequeue(sessionId: string): QueuedInput | undefined {
    const queue = this.pending.get(sessionId)
    if (queue === undefined || queue.length === 0) return undefined
    const next = queue.shift()
    if (queue.length === 0) this.pending.delete(sessionId)
    return next
  }

  private hasInterjection(sessionId: string): boolean {
    const next = this.pending.get(sessionId)?.[0]
    return next !== undefined && next.independent !== true
  }

  /**
   * 一次请求收尾后，队列里剩下的要有个去处（docs/06 §5.3）。
   *
   * 注入只发生在**轮次边界**，而"模型这一轮没再调工具、直接收敛"那条路径上边界从未到来 ——
   * 不做这一步，用户看着气泡发出去了，界面从此再没有任何反应（排队里最难查的一类问题）。
   * 这里取队首**发起一次全新请求**：事件、job 建档与首次发送逐字同构，不另开一条路。
   *
   * `requestId` 沿用排队那一条的：界面那个「排队中」气泡正是按它认领的，
   * 换新 id 就等于让那条气泡永远挂着。
   */
  private flushPending(sessionId: string): void {
    if (this.active.has(sessionId)) return
    const next = this.dequeue(sessionId)
    if (next === undefined) return
    void this.send({
      sessionId,
      text: next.text,
      origin: next.origin,
      requestId: next.requestId,
      ...(next.extraContext === undefined ? {} : { extraContext: next.extraContext }),
      ...(next.images === undefined ? {} : { images: next.images }),
    }).catch((error: unknown) => {
      // 收尾路径上的一次失败不该冒泡（`finally` 里抛出会盖掉本次请求自己的结论）
      this.logger.error('排队消息补发失败', {
        sessionId,
        requestId: next.requestId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  /**
   * 把某请求的 job 乐观标记成 `aborted`（v15），**刻意不 await**。
   *
   * `abort()` 是同步方法，"是否真的取消了"这个返回值不能被落盘速度绑架 ——
   * 用户点「停止」的瞬间界面就必须响应。落盘失败只记 warn：`run()` 的终态兜底
   * 还会再落一次，而内存里这一份已经改了，本次进程内的状态展示是对的。
   */
  private markJobAborted(requestId: string): void {
    const job = this.jobsByRequest.get(requestId)
    const jobs = this.deps.jobs
    if (job === undefined || jobs === undefined) return
    // 已经落过终态的不覆盖：done / error / aborted 是那条 job 的真实结论
    //（用户点停止时循环可能已经收敛），迟到的 abort 不该把它改写
    if (job.status !== 'running' && job.status !== 'paused') return
    const at = (this.deps.clock ?? ((): Date => new Date()))().toISOString()
    job.status = 'aborted'
    job.pendingReason = 'aborted'
    job.updatedAt = at
    void jobs
      .update(job.id, { status: 'aborted', pendingReason: 'aborted', updatedAt: at })
      .catch((error: unknown) => {
        this.logger.warn('job 落 aborted 失败，等循环收尾时再落一次', {
          jobId: job.id,
          error: String(error),
        })
      })
  }

  /**
   * 包一层 `confirmTool`：给循环的那份钩子自带「本会话已授权」的短路。
   *
   * 三条口径（缺一不可）：
   * ① 该会话已授权该工具名 → **直接返回 `'machine'`，不调用 `deps.confirmTool`**
   *    （不再打扰用户是 `'always'` 的全部意义，多调一次就可能多弹一张卡；
   *    但这是**历史授权**的机器放行，不是用户当次看卡片——不得免项目根边界，docs/06 §11.2）；
   * ② 否则照常问；答 `'always'` 时记入授权表并原样返回 `'always'`（首次仍是用户当次批准，
   *    调用方按一次带 `approvedByUser` 的放行处理）；
   * ③ 其余（`true` / `'machine'` / `false` / 抛错）原样透传 —— 拒绝与异常的处理**只在循环那一层**，
   *    这里不做二次解释，否则两处判定迟早漂移。
   *
   * 每次 `run()` 现包一个闭包：钩子本身绑定了 `sessionId`，不会串会话。
   */
  private wrapConfirmTool(
    sessionId: string,
  ): (info: {
    name: string
    input: unknown
    sessionId: string
    sensitivity: 'confirm'
  }) => Promise<ConfirmDecision> {
    const confirm = this.deps.confirmTool
    return async (info) => {
      // `run()` 只在 deps.confirmTool 存在时才包装；这里再判一次是为了让类型收窄不依赖调用点。
      // 返回 `'machine'` 而非 `true`：没有人看过卡片，不得算作"用户当次批准"
      if (confirm === undefined) return 'machine'
      // 已记住的会话授权是历史放行：照常跳过卡片，但出处算机器放行
      if (this.sessionApprovals.get(sessionId)?.has(info.name) === true) return 'machine'
      const decision = await confirm(info)
      if (decision === 'always') {
        const approved = this.sessionApprovals.get(sessionId) ?? new Set<string>()
        approved.add(info.name)
        this.sessionApprovals.set(sessionId, approved)
      }
      return decision
    }
  }

  /** 任务清单的 job 快照：读失败保留上一份（`undefined` = 这一项整个不动），不中断这次请求 */
  private async readJobTodos(sessionId: string): Promise<JobTodoSnapshot[] | undefined> {
    if (this.deps.jobTodos === undefined) return undefined
    try {
      return await this.deps.jobTodos(sessionId)
    } catch (error) {
      this.logger.warn('任务清单快照读取失败，本轮沿用上一份', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  /** 「Agent 可修改的设置」清单：抛错时 warn 留痕并省略该节（不中断请求） */
  private readSettingsHint(): string | undefined {
    if (this.deps.settingsHint === undefined) return undefined
    try {
      return this.deps.settingsHint()
    } catch (error) {
      this.logger.warn('settingsHint 生成失败，本次请求省略该小节', {
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  /** 任务清单摘要：空串交由 buildSystemPrompt 的 normalize 省略；读取失败同样降级 */
  private async readTodoSummary(sessionId: string): Promise<string | undefined> {
    if (this.deps.todoSummary === undefined) return undefined
    try {
      return await this.deps.todoSummary(sessionId)
    } catch (error) {
      this.logger.warn('任务清单摘要读取失败，本次请求省略该小节', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  /**
   * 项目级约定（docs/06 §5.1）：空串交由 buildSystemPrompt 的 normalize 省略；
   * 无项目 / 读取失败同样降级为省略，**绝不因为读不到 AGENTS.md 就让整轮请求失败**。
   * 按会话解析项目根（会话绑定 > 全局当前项目，docs/06 §5.1）。
   */
  private async readProjectInstructions(sessionId: string): Promise<string | undefined> {
    if (this.deps.projectInstructions === undefined) return undefined
    try {
      return await this.deps.projectInstructions(sessionId)
    } catch (error) {
      this.logger.warn('项目约定读取失败，本次请求省略该小节', {
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  /** 会话工作目录提示（docs/06 §4 会话三分）：同一条降级口径 —— 读不到就省略该小节 */
  private async readWorkspaceHint(sessionId: string): Promise<string | undefined> {
    if (this.deps.workspaceHint === undefined) return undefined
    try {
      return await this.deps.workspaceHint(sessionId)
    } catch (error) {
      this.logger.warn('工作目录解析失败，本次请求省略该小节', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }
}

export type { AgentToolCall }

/** 拼接若干可选文本段（去掉空段，用空行分隔）。 */
function joinSections(parts: Array<string | undefined>): string | undefined {
  const kept = parts.map((part) => part?.trim() ?? '').filter((part) => part !== '')
  return kept.length === 0 ? undefined : kept.join('\n\n')
}

/** 错误信息短读（日志 / 降级文案用；不越界暴露内部对象）。 */
function messageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 取「手动压缩游标之后」的消息（`run()` 组装用）：找不到游标 id（被条数环挤掉 /
 * 会话刚清理过）时**全量返回** —— 宁可让摘要与历史有一段重叠，也不能把窗口之后的
 * 真实历史丢掉。
 */
function sliceAfterCompact(
  messages: readonly StoredMessage[],
  upToMessageId: string | undefined,
): StoredMessage[] {
  if (upToMessageId === undefined || upToMessageId === '') return [...messages]
  let index = messages.length - 1
  while (index >= 0 && messages[index]?.id !== upToMessageId) index -= 1
  return index < 0 ? [...messages] : messages.slice(index + 1)
}
