/**
 * Agent Loop —— 工具调用循环（docs/06 §5）。
 *
 * 纯逻辑：不依赖 Electron / 文件系统 / 网络实现，全部经参数注入，
 * 因此可以用假 provider + 内存会话完整单测（含多轮工具调用）。
 *
 * 循环形态：用户消息 → LLM → [工具调用 → 按并发批次执行 → 结果回填] × N（`maxRounds`，默认 32）→ 最终回复。
 * 同轮的多个调用按「相邻且声明了 `parallel` 的并成一批」起跑（docs/06 §5「同轮工具并发」），
 * 但结果始终按模型写下的原始顺序落盘 —— 批次只改起跑时机，不改配对顺序。
 * 每个 LLM 轮次产生的助手消息（文本 + 工具调用）**立即持久化**：
 * 工具结果必须能对应到发起它的 assistant 消息，否则续接上下文时服务端会拒绝请求。
 */
import type { AgentToolCall, SubagentSnapshot, TokenUsage } from '@aurora/shared'
import type {
  ChatEvent,
  ChatRequestMessage,
  FinishReason,
  LlmImageInput,
  LlmImageResolver,
  LlmToolDefinition,
  LlmToolParameterSchema,
  ReasoningEffortLevel,
} from '../llm/types.js'
import type {
  ToolDisplayImage,
  ToolContext,
  ToolImage,
  ToolProgress,
  ToolResult,
  ToolSource,
} from '../tools/registry.js'
import type { NewMessage, StoredMessage, StoredToolCall } from '../session/types.js'
import type { AgentLoopTraceEvent } from '../trace/types.js'
import { repairToolCallPairs } from '../session/history.js'
import type { TaskContext } from '../context/taskContext.js'
import { createToolNameCodec, type ToolNameCodec } from '../llm/toolNames.js'
import { toLlmError } from '../llm/transport.js'
import {
  calculateHistoryTokenBudget,
  compactChatContext,
  fitTaskRequest,
  conservativeTokenCount,
  looksLikeContextOverflow,
  type CountTokens,
} from './contextBudget.js'
import { wrapToolResult } from './toolResultIsolation.js'
import { buildNextHints, planParallelGroups } from './toolBatchPlan.js'
import {
  digestOf,
  effectSemanticsOf,
  expectedWriteDigest,
  mayRetryToolOnce,
} from '../tools/semantics.js'
import type { EffectRecorder, EffectStepHandle } from '../jobs/recorder.js'

export { buildNextHints, planParallelGroups } from './toolBatchPlan.js'

/**
 * 一次请求的轮次兜底上限（docs/06 §5，v34 起是**内核常量、不是设置项**）。
 *
 * 对齐主流编码代理的口径：一次任务应当跑到模型自己收敛，而不是在第 32 轮被墙打断、
 * 再靠"自动续轮额度"续命 —— 那种设计把"我们怕它失控"的焦虑摊派成了用户的点击。
 * 但"完全不设上限"也不行：模型偶发会陷入「调用 → 看结果 → 再调用同一个」的循环，
 * 那会一直烧到上下文耗尽。所以留一道**只在真失控时才碰得到**的墙：512 轮。
 *
 * 碰上了仍然落 `paused` + `pendingReason: 'max-rounds'`（续跑链路保留，见 §4.1）——
 * 只是正常情况下没人会再看到它。
 */
export const RUNAWAY_MAX_ROUNDS = 512

/** 循环层统一结果兜底（字符）；工具可声明更高上限，不能借此压低既有自限。 */
export const TOOL_RESULT_MAX_CHARS = 128_000
const TOOL_RESULT_HEAD_RATIO = 0.6

export interface ToolInputValidation {
  ok: boolean
  /** 校验器缺失或 schema 编译失败时跳过，不阻断调用。 */
  skipped?: boolean
  /** 失败时可直接回填给模型的可执行说明。 */
  message?: string
}

export type ToolInputValidator = (input: {
  toolName: string
  schema: LlmToolParameterSchema
  value: unknown
}) => ToolInputValidation

/**
 * 子代理（`task`，§19）的轮次上限：它没有用户盯着、也没有「继续」可点，
 * 所以**不跟主循环共用**那道 512 的墙 —— 保持 v33 之前的 32，跑不完就以部分结果回报父代理。
 */
export const SUBAGENT_MAX_ROUNDS = 32

/** 同轮工具调用的默认并发度（`agent.loop.maxParallelCalls` 缺省值，docs/06 §5） */
export const DEFAULT_MAX_PARALLEL_CALLS = 8

/**
 * 单次工具调用的默认执行上限（毫秒，docs/06 §5）。
 *
 * 这一条**只兜「真挂起」**：一次卡死的调用不该把整条循环永久堵在那里。
 * 自带超时预算的长任务工具（`run_command` ≤300s、`office_render` 120s、`ask_user` 180s、
 * `generate_image` 120s、`web_fetch` 20s）都已经在默认值之内，不重复计时；
 * 天生没有墙钟上限的（`task` 子代理，靠轮次与取消自限）显式声明 `timeoutMs: 0`。
 */
export const DEFAULT_TOOL_TIMEOUT_MS = 600_000

/** 请求级新增 token 硬闸门的内核缺省值：0 = 关闭；只能由代码侧 RunProfile 覆盖。 */
export const DEFAULT_REQUEST_TOKEN_HARD_LIMIT = 0

/**
 * 确认结果（四态，docs/06 §5、§11.2）：
 * - `false` = 拒绝；
 * - `true` = 用户**当次**在确认卡片上点放行，或用户已显式选择 `auto` 完全权限档；
 * - `'always'` = 用户**当次**点「总是允许」（本次放行 + 本会话内同名工具不再询问）；
 * - `'machine'` = 历史授权或免确认模式的机器放行（`allowPatterns` 命中、
 *   已记住 `'always'` 后的会话授权短路）——照常执行，但**不置 `ctx.approvedByUser`**，
 *   工具拿不到 `allowOutside`，端口层的项目根 realpath 兜底保留。
 *
 * 为什么要 `'always'`：敏感工具（写文件、跑命令）在一次任务里往往要连用十几次，
 * 逐次弹同一张卡片会逼用户"闭眼点确定"——那比不确认更危险。`'always'` 把"信任"的粒度
 * 定成**会话 × 工具名**：换会话、换工具都会重新问。
 *
 * 为什么要 `'machine'`：`approvedByUser` 会被文件 / 终端类工具透成 `allowOutside`，
 * 免掉端口层的项目根 realpath 兜底——这个特权属于"用户当次真的看过卡片并点放行"，
 * 或"用户已显式选择完全权限档"。历史授权 / 免确认模式的机器放行仍以独立变体区分出处，
 * 避免把一次自动化命中静默扩成永久越界许可。
 *
 * `'always'` 的**记忆不在本文件**：循环是一次请求一个实例、跑完即弃，记住它等于没记住。
 * 会话级记忆落在 `host/agentHost.ts`（`KernelAgentHost.sessionApprovals`，只存内存、不落盘），
 * 由它包装 `confirmTool` 后交进来——循环这一层只认"这次放行没放行"。
 */
export type ConfirmDecision = boolean | 'always' | 'machine'

/**
 * 循环事件（docs/06 §5、§16.1、§16.2）。
 *
 * `round`：本事件属于第几个工具调用轮次（从 0 起）。思考链增量自身没有 `messageId`
 * （那轮助手消息要等流结束才落盘），带 `round` 后渲染层才能把思考绑到正确的消息上。
 *
 * **正文 `text` 是增量**（2026-09 流式轮）：早先这里把一轮的正文攒完再整段发一次，
 * 界面表现为「等模型全部说完才出现回复」。现在每个 delta 都带 `messageId` 立刻转发，
 * 该 id 由 `nextMessageId` 在流开始前预领、落盘时原样沿用，因此边流边渲染的那条消息
 * 与磁盘上的最终消息是**同一条**（docs/06 §16.2）。
 */
export type AgentLoopEvent =
  | { type: 'reasoning'; round: number; messageId: string; delta: string }
  | { type: 'text'; round: number; messageId: string; delta: string }
  | { type: 'tool'; round: number; messageId: string; call: AgentToolCall }
  | {
      type: 'subagent'
      round: number
      messageId: string
      callId: string
      snapshot: SubagentSnapshot
    }
  | { type: 'usage'; round: number; usage: TokenUsage }
  /**
   * 收尾事件（docs/06 §4.1，v15）。
   *
   * - `pending: true` 表示"没有正常收敛就结束了"（轮次用尽 / 预算用尽 / 被中断）；
   * - `pendingReason` 说明**停在哪**：`'max-rounds'` 轮次用尽（v34 起只有防失控上限这一种）、
   *   `'aborted'` 用户取消。
   *   （v15 曾有 `'budget'`，随 token 预算一起退役。）客户端据此把"静默收尾"变成"可解释的暂停"，并给出「继续」入口。
   * - `round` 是**收尾时的轮次**（从 0 起，续跑时是绝对轮次不是相对轮次）；`usedTokens` 是本请求
   *   累计消耗（预算判定用的同一个数）。
   */
  | {
      type: 'done'
      pending?: boolean
      pendingReason?: 'max-rounds' | 'budget' | 'aborted' | 'needs-reconcile' | 'verification'
      detail?: string
      round: number
      usedTokens?: number
      /** 模型因输出长度上限截断正文；工具调用截断会直接错误收尾而不置此标志。 */
      truncated?: boolean
    }
  | { type: 'error'; code: string; message: string }

/** 只依赖 `chat()` 的 provider 形状（便于测试注入假实现） */
export interface LoopProvider {
  readonly id: string
  chat(
    req: {
      model: string
      messages: ChatRequestMessage[]
      tools?: LlmToolDefinition[]
      temperature?: number
      /** 思考等级；`undefined` = 不下发思考等级字段（见 `ReasoningEffortLevel`） */
      reasoningEffort?: ReasoningEffortLevel
      jsonObject?: boolean
      /** 只有配置值 > 0 时才下发；未配置与旧请求体一致。 */
      maxTokens?: number
    },
    signal?: AbortSignal,
  ): AsyncIterable<ChatEvent>
}

/**
 * 一条「运行中插话」的最小形状（docs/06 §5.3）。
 *
 * 刻意只有正文 + 图片路径：附件提取出来的 `extraContext` 由装配层在入队时就拼好
 * （与一次普通发送同一口径），循环不再关心"这条是从哪来的"。
 */
export interface PendingUserInput {
  text: string
  /** 与一次普通发送同款的一次性上下文（附件提取正文等）：作为一条 system 片段紧跟其后下发，不落会话历史 */
  extraContext?: string
  images?: readonly string[]
}

export interface LoopCompletion {
  diagnostics?(): { objectiveVersion: number; repairs: number } | undefined
  taskContext?(signal?: AbortSignal): Promise<TaskContext>
  onUserMessage?(message: StoredMessage, kind: 'initial' | 'interjection'): Promise<void>
  assess(input: {
    round: number
    canRepair: boolean
    signal?: AbortSignal
  }): Promise<{ kind: 'verified'; summary?: string } | { kind: 'repair' | 'pause'; detail: string }>
  reserveRepair?(): Promise<void>
  repeatedFailure?(fingerprint: string): boolean
  noteFailedActions?(fingerprints: readonly string[]): Promise<void>
  commit(message: NewMessage, progress: { round: number; usedTokens: number }): Promise<void>
}

const COMPLETION_BUFFER_BYTES = 128 * 1024

function disclosesFailedToolOutcome(text: string, exitCodes: readonly number[]): boolean {
  const withoutNegatedSuccess = text.replace(
    /(?:并未|没有|未能|未|不)成功|不成功|not successful|did not succeed|unsuccessful/gi,
    '',
  )
  return (
    /(?:失败|出错|错误|未通过|failed|failure|error)/i.test(withoutNegatedSuccess) &&
    !/(?:成功|已完成|全部完成|大功告成|success(?:ful)?|succeed(?:ed)?|all done|completed)/i.test(
      withoutNegatedSuccess,
    ) &&
    exitCodes.every((code) => new RegExp(`(?:^|\\D)${code}(?!\\d)`).test(withoutNegatedSuccess))
  )
}

export interface AgentLoopOptions {
  completion?: LoopCompletion
  contextMemory?(
    query: string,
  ): Promise<{ sections: string[]; candidates: number; selected: number }>
  origin?: string
  /**
   * 执行级工具守卫（受限执行环境）：返回拒绝原因时，该工具不进入确认与执行。
   * 与请求级运行档白名单互补，覆盖直接调用 / 绕过模型视图的路径。
   */
  toolGuard?: (name: string) => string | undefined
  /** 当前执行策略代次与句柄（由装配层 getter 注入，每次执行即时读取）。 */
  policyGeneration?: (sessionId?: string) => number | Promise<number>
  executionHandle?: (sessionId?: string) => string | undefined
  provider: LoopProvider
  model: string
  temperature?: number
  /** 思考等级（v5）；`undefined` = 不下发思考等级字段 */
  reasoningEffort?: ReasoningEffortLevel
  /** 当前模型的上下文窗口；0 / 缺省 = 未知，继续走 60k 字符旧口径。 */
  contextWindow?: number
  /** token 计数端口；缺省用保守字符估算，预算口径不是计费口径。 */
  countTokens?: CountTokens
  /** 工具入参 JSON Schema 校验端口；缺省 / 返回 skipped 时保持旧行为。 */
  validateToolInput?: ToolInputValidator
  /** 请求级输出上限；0 / 缺省 = 不下发。 */
  maxTokens?: number
  /** 运行档的本次任务 token 硬闸门；缺省关闭。 */
  maxRequestTokens?: number
  systemPrompt: string
  /** 本次用户输入 */
  userInput: string
  /**
   * 与本次请求相关的补充上下文（如技能正文、强制注入的提示）。
   * 随用户消息一起送入模型，**只影响本次请求，不写入会话历史**。
   */
  extraContext?: string
  /** 本次用户输入之前的会话历史（不含本次输入） */
  history: readonly StoredMessage[]
  /**
   * 本次用户输入随附的图片（多模态输入，docs/06 §3.1）：已解析好的内容，
   * 由装配层经 `loadImages` 读盘得到。缺省 = 本轮没有图片。
   *
   * 落盘那份存的是**路径**（`userImagePaths`），两者是同一批图片的两种形状：
   * 一个给本轮请求用，一个给跨轮次重放用。
   */
  userImages?: readonly LlmImageInput[]
  /**
   * 与 `userImages` 配套的图片**路径**，随用户消息一起落进会话历史（`StoredMessage.images`）。
   * 缺省 / 空数组 = 不写该字段。
   */
  userImagePaths?: readonly string[]
  /**
   * 历史消息里的图片路径 → 图片内容（多模态输入，docs/06 §3.1）。
   * 由装配层一次性读好放进查表闭包；缺省 = 历史里的图片不重放（按纯文本下发）。
   */
  resolveImages?: LlmImageResolver
  /**
   * 本次可用的工具（注册表，或装配层按运行来源过滤后的**只读视图**，docs/06 §5.2）。
   * 循环只依赖 `get()` / `toLlmTools()`，因此视图与注册表可互换。
   *
   * **工具面每轮现取**（v39.1）：循环在每一轮发出请求前重新调用 `toLlmTools()`，
   * 因此视图可以在**一次请求内**变化（Computer Use 的 `computer_start` 授权后，
   * 动作工具下一轮立即进入请求体，不必等用户再发一条消息）。
   */
  tools: ToolSource
  /**
   * 出站线路名（`createToolNameCodec`）的**全集**（v39.1）：给出时用它建立
   * 内部名 ⇄ 线路名的映射，而不是用**首轮可见工具**。
   *
   * 为什么需要：工具面在请求内增长时（见 `tools`），首轮不可见的工具没有进映射表，
   * 同名的归一冲突（如 `plugin.a.b` 与 `plugin_a_b`）就会在后续轮次解错工具。
   * 装配层传**完整注册表**即可；缺省 = 与从前一致（用首轮可见工具）。
   */
  toolNameScope?: readonly { name: string }[]
  sessionId: string
  signal?: AbortSignal
  maxRounds?: number
  /**
   * 单次工具调用的默认执行上限（毫秒，docs/06 §5）：缺省 `DEFAULT_TOOL_TIMEOUT_MS`，
   * `0` = 不限。工具自己声明的 `ToolDefinition.timeoutMs` **优先于**这一项。
   *
   * 做成请求级参数主要是给单测用（真等 10 分钟不叫测试）；装配层目前没有对应的
   * 设置项——这条是故障兜底，不是用户会按任务调的工作量旋钮，因此不进 `agent.loop.*`
   * （口径见 docs/06 §5 的「工具执行上限」）。
   */
  toolTimeoutMs?: number
  /**
   * 敏感工具（`sensitivity === 'confirm'`）执行前的用户确认（docs/06 §5）。
   *
   * 返回 `false` 表示用户拒绝：不执行工具，以「用户拒绝执行」文本回填模型，
   * 工具卡片置 `error`，循环继续（模型可以改走别的路径或向用户说明）。
   * 返回 `true` / `'always'` 都继续执行；两者的差别（本会话内同名工具不再询问）
   * 由 `KernelAgentHost` 的包装层承担，见 `ConfirmDecision`。
   *
   * **未提供时保持 v0.3.0 行为**：不拦截、只记日志留痕。
   * 这样既不会让 P3 的 MCP 路径意外变成"必然被拒"，
   * 也保证确认交互只在主进程真正接好后才生效。
   */
  confirmTool?(info: {
    name: string
    input: unknown
    sessionId: string
    sensitivity: 'confirm'
  }): Promise<ConfirmDecision>
  /** 落盘一条消息（用户 / 助手 / 工具结果） */
  append(message: NewMessage): Promise<StoredMessage>
  /**
   * 旁路 trace 采集点（阶段 4）：只有开启 trace 时由 host 注入。
   * 只传元数据、不得改变循环行为；缺省 = 空操作。
   */
  onTrace?(event: AgentLoopTraceEvent): void
  /**
   * 预领一个助手消息 id（正文流式的前提；缺省时循环内部生成一个）。
   *
   * 装配层注入 `SessionStore.nextMessageId`：与 `append` 共用同一计数器，
   * 保证「边流边发」用的 id 与落盘时的 id 是同一个、且不会与其它消息相撞。
   */
  nextMessageId?(): string
  /** 原地更新某条助手消息里的工具卡片状态 */
  updateToolCall(messageId: string, call: StoredToolCall): Promise<void>
  /** 工具执行留痕（供主进程日志与后续权限确认使用） */
  onToolCall?(info: { name: string; sensitivity: string; isError: boolean }): void
  /**
   * 续跑（docs/06 §4.1，v15）：从 `nextRound` 继续，而不是从第 0 轮重来。
   *
   * 循环本身**不做持久化**：谁调用它、谁负责在 `onRoundComplete` 里落游标。
   * `stepsDone` 只用于日志与一致性校验，不参与执行。
   */
  resume?: { nextRound: number; stepsDone: number }
  /**
   * 是否落盘本轮用户消息（**缺省 `true`**）。
   *
   * 续跑时必须传 `false`：那次请求的用户消息在**上一个 job** 里已经落过盘了，
   * 再 append 一次会话历史里就会出现两条一模一样的提问 —— 这是续跑最容易踩的坑。
   */
  appendUserMessage?: boolean
  /**
   * 同轮工具调用的**并发度**（docs/06 §5，来自设置 `agent.loop.maxParallelCalls`）：
   * 一个并发批次里最多同时执行几个调用，超出的排队等位（**不丢弃、不改序**）。
   * 缺省 `DEFAULT_MAX_PARALLEL_CALLS`。只有 `parallel` 的只读调用会成批，
   * 所以这一项限的是"同时压给磁盘 / 网络 / 本机检索的量"，不影响任务能否跑完。
   */
  maxParallelCalls?: number
  /**
   * 取走「运行中插话」（docs/06 §5.3）：队列归**装配层**持有（它是会话级状态，
   * 循环是一次请求一个实例、跑完即弃），循环只在这个边界问一次"有要插进来的话吗"。
   *
   * 返回一条用户输入时，循环把它**落盘**并 push 进本次请求的 messages，于是下一个轮次
   * 模型就看见这句话 —— 这就是"插话"的全部语义：改的是**正在跑的这一个**任务的方向，
   * 不是等它跑完再发一轮。
   *
   * 只在**确实还会进下一轮**时才调用（预算已触顶、或这就是最后一轮时不调）：
   * 消费掉却发不出去，比不消费更难解释。剩下的排队条目由调用方在请求收尾后发起新一轮。
   */
  takePendingInput?: () => PendingUserInput | undefined
  hasPendingInput?: () => boolean
  /**
   * 每轮开始（发出本轮请求**之前**）回调一次（v39.1）。
   *
   * 与 `onRoundComplete` 对称：那个负责"先把这一轮记下来，再决定要不要继续"，
   * 这个负责"在问模型之前，把这一轮的工具面 / 能力刷新好"。装配层在这里按运行档
   * **重新算一次**工具视图 —— Computer Use 的会话授权是同一次请求内建立的，
   * 不重算就得让用户再发一条消息才能看到动作工具。
   */
  onRoundStart?(info: { round: number }): void
  /**
   * 每轮结束（工具都跑完、结果都已回填）时回调一次：调用方在这里把**游标**落盘。
   *
   * 语义是"先把这一轮记下来，再决定要不要继续"——所以它在轮次/预算判定**之前**被调用，
   * 崩溃或重启时最坏情况只是重跑最后那一轮，不会丢掉整段进度。
   */
  onRoundComplete?(info: {
    round: number
    usage?: TokenUsage
    usedTokens: number
    pendingCalls: StoredToolCall[]
  }): Promise<void> | void
  /**
   * 副作用账本记录器（docs/06 §4.1.1，阶段 03）：提供时，可变更工具在执行前逐条持久记录
   * 意图 / 快照绑定 / 开始 / 结果；账本写失败则禁止执行（按错误结果回填）。纯读取工具不记。
   */
  effects?: EffectRecorder
  requireEffects?: boolean
}

export async function* runAgentLoop(options: AgentLoopOptions): AsyncIterable<AgentLoopEvent> {
  const completion = options.completion
  const stopped = () => options.signal?.aborted === true
  /**
   * 轮次区间：**续跑时从游标继续**，而不是从第 0 轮重来（docs/06 §4.1）。
   * 上界是"起点 + maxRounds"，至少给一轮 —— 否则 `resume.nextRound >= maxRounds` 时
   * 循环体一次都不进，直接静默结束（用户会看到"点了继续但什么都没发生"）。
   */
  const startRound = Math.max(0, options.resume?.nextRound ?? 0)
  const endRound = Math.max(
    startRound + 1,
    startRound + Math.max(1, options.maxRounds ?? RUNAWAY_MAX_ROUNDS),
  )
  const userMessageIds = new Map<ChatRequestMessage, string>()
  let query = options.userInput
  const fixedContext = new Set<ChatRequestMessage>()
  let messages: ChatRequestMessage[] = [
    { role: 'system', content: options.systemPrompt },
    ...toMessages(options.history, options.resolveImages, (stored, wire) => {
      userMessageIds.set(wire, stored.id)
    }),
  ]

  // 用户消息先落盘，保证即使后续失败也能在历史里看到提问。
  // **续跑时 `appendUserMessage` 为 false**：那条提问在上一个 job 里已经落过盘了，
  // 再 append 一次历史里就会有两份同样的用户消息（续跑最经典的重复落盘 bug）。
  let initialUserId: string | undefined
  if (options.appendUserMessage !== false) {
    const user = await options.append({
      role: 'user',
      content: options.userInput,
      // 图片**存路径不存内容**（docs/06 §3.1）：会话文件不因图片膨胀，重放时按路径重读
      ...(options.userImagePaths === undefined || options.userImagePaths.length === 0
        ? {}
        : { images: [...options.userImagePaths] }),
    })
    initialUserId = user.id
    await completion?.onUserMessage?.(user, 'initial')
  }
  // 续跑时那条用户消息已经在 `history` 里（上一次请求写下的），不能重复 push 进 messages；
  // 非续跑时才补上本轮输入。图片同理：只有非续跑那次才需要把本轮图片放进请求。
  if (options.appendUserMessage !== false) {
    const wire: ChatRequestMessage = {
      role: 'user',
      content: options.userInput,
      ...(options.userImages === undefined || options.userImages.length === 0
        ? {}
        : { images: [...options.userImages] }),
    }
    if (initialUserId !== undefined) userMessageIds.set(wire, initialUserId)
    messages.push(wire)
  }
  // 技能正文等一次性上下文：放在用户消息之后，只影响本次请求，不写入历史
  if (options.extraContext !== undefined && options.extraContext.trim() !== '') {
    const extra: ChatRequestMessage = { role: 'system', content: options.extraContext }
    if (initialUserId !== undefined) userMessageIds.set(extra, initialUserId)
    fixedContext.add(extra)
    messages.push(extra)
  }

  // 出站线路名（docs/06 §21.5）：内部名里的点号（插件 / MCP）必须先归一成
  // `[A-Za-z0-9_-]`，否则严格网关会在调用模型之前整条请求 400。
  //
  // 映射表**整个请求只建一次**（v39.1）：工具面可能每轮变化（Computer Use 授权），
  // 若跟着可见工具重建，后出现的名字在归一冲突时会被解错工具。装配层可传
  // `toolNameScope`（完整注册表）把全集定死；缺省仍用首轮可见工具。
  const toolNames = createToolNameCodec(options.toolNameScope ?? options.tools.toLlmTools())
  let pending = false
  let pendingReason: 'max-rounds' | 'budget' | 'aborted' | undefined
  let pendingToolFailure = false
  let pendingCommandExitCodes: number[] = []
  let failureDisclosureRetried = false
  /**
   * 本次请求的**新增** token 累计：首轮 prompt + 后续 prompt 增量 + completion。
   * 同一份历史会在每一轮重放，直接累加每轮 totalTokens 会把上下文重复计账。
   */
  let usedTokens = 0
  let addedTokens = 0
  let previousPromptTokens = 0
  let stickyCompacting = false
  const countTokens = options.countTokens ?? conservativeTokenCount

  async function injectPending(): Promise<boolean> {
    let injectedAny = false
    while (!stopped()) {
      const injected = options.takePendingInput?.()
      if (injected === undefined) break
      const user = await options.append({
        role: 'user',
        content: injected.text,
        ...(injected.images?.length ? { images: [...injected.images] } : {}),
      })
      await completion?.onUserMessage?.(user, 'interjection')
      const wire: ChatRequestMessage = {
        role: 'user',
        content: user.content,
        ...imagesOfMessage(user, options.resolveImages),
      }
      userMessageIds.set(wire, user.id)
      messages.push(wire)
      query = user.content
      const context = injected.extraContext?.trim() ?? ''
      if (context !== '') {
        const extra: ChatRequestMessage = { role: 'system', content: context }
        userMessageIds.set(extra, user.id)
        fixedContext.add(extra)
        messages.push(extra)
      }
      injectedAny = true
    }
    return injectedAny
  }

  for (let round = startRound; round < endRound; round += 1) {
    if (options.signal?.aborted) {
      yield { type: 'done', pending: true, pendingReason: 'aborted', round, usedTokens }
      return
    }
    const roundStartedAt = Date.now()

    // 轮首刷新工具面（v39.1）：装配层在这里按运行档重新算一次视图 —— 同一个请求内
    // 新建的能力（Computer Use 的 computer_start）下一轮就进请求体。提示词仍按请求
    // 开始时的快照定稿（缓存边界不动），新增能力由工具结果文本告知模型。
    options.onRoundStart?.({ round })
    // 工具数组走注册表的**唯一**实现：它按工具名排序返回（docs/06 §21.2），
    // 顺序只取决于名字集合，与注册先后无关 —— 请求体的 tools 是稳定前缀的一部分。
    const internalTools = options.tools.toLlmTools()
    const llmTools = toolNames.toWireTools(internalTools)
    const historyBudget = calculateHistoryTokenBudget({
      contextWindow: options.contextWindow ?? 0,
      systemPrompt: options.systemPrompt,
      tools: llmTools,
      ...(options.maxTokens === undefined || options.maxTokens <= 0
        ? {}
        : { maxOutputTokens: options.maxTokens }),
      countTokens,
    })
    if (historyBudget !== undefined) {
      const compacted = compactChatContext(messages, {
        maxTokens: historyBudget,
        countTokens,
        keepRecentGroups: 3,
        force: stickyCompacting,
      })
      if (compacted.compacted) stickyCompacting = true
      if (compacted.compacted) {
        options.onTrace?.({
          type: 'compaction',
          scope: 'in-round',
          round,
          beforeTokens: compacted.beforeTokens,
          afterTokens: compacted.afterTokens,
        })
      }
      messages = compacted.messages
    }

    // 本轮助手消息的 id 在**流开始之前**就领好：正文要边收边发（docs/06 §16.2），
    // 而落盘要等这条流结束 —— 见 `appendAssistant` 里把同一个 id 交给 append。
    const messageId = options.nextMessageId?.() ?? localMessageId()

    let text = ''
    let reasoning = ''
    const calls: StoredToolCall[] = []
    let failed: { code: string; message: string; streamInterrupted?: boolean } | null = null
    let usage: TokenUsage | undefined
    let finishReason: FinishReason = 'unknown'
    let overflowRetried = false
    let streamRetryUsed = false
    let retryingPartial = false
    let retryPrefixText = ''
    let retryPrefixReasoning = ''
    let retryPrefixCalls: StoredToolCall[] = []
    let retryTextBuffer = ''
    let retryTextDiverged = false
    let bufferExceeded = false
    const bufferText = completion !== undefined || pendingToolFailure
    const recordRound = async (pendingCalls: StoredToolCall[]): Promise<void> => {
      await options.onRoundComplete?.({
        round,
        ...(usage === undefined ? {} : { usage }),
        usedTokens,
        pendingCalls,
      })
    }
    const candidateTooLarge = (): boolean =>
      completion !== undefined &&
      Buffer.byteLength(text) + Buffer.byteLength(reasoning) > COMPLETION_BUFFER_BYTES

    /**
     * 正常流失败不重放；只有服务端明确拒绝「上下文过长」时，才把同一轮改小后重发一次。
     * 这时还没进入任何工具执行，因此不存在重放副作用。
     */
    for (;;) {
      if (completion?.taskContext && options.hasPendingInput?.() && (await injectPending())) {
        retryingPartial = false
        retryPrefixCalls = []
      }
      const task = await completion?.taskContext?.(options.signal)
      const activeMessages = task
        ? messages.filter(
            (message) => !task.obsoleteUserMessageIds.has(userMessageIds.get(message) ?? ''),
          )
        : messages
      const current = task
        ? activeMessages.filter((message) =>
            task.currentUserMessageIds.has(userMessageIds.get(message) ?? ''),
          )
        : []
      const recalled = await options.contextMemory?.(
        current.filter((message) => message.role === 'user').at(-1)?.content ?? query,
      )
      if (stopped()) {
        yield { type: 'done', pending: true, pendingReason: 'aborted', round, usedTokens }
        return
      }
      if (task && options.hasPendingInput?.() && (await injectPending())) {
        retryingPartial = false
        retryPrefixCalls = []
        continue
      }
      const memory = (recalled?.sections ?? []).map((content): ChatRequestMessage => ({
        role: 'system',
        content,
      }))
      let outgoing = activeMessages
      if (task) {
        const prefix = activeMessages[0]!
        const facts: ChatRequestMessage = { role: 'system', content: task.content }
        const { messages: fitted, ...allocation } = fitTaskRequest({
          messages: [prefix, facts, ...activeMessages.slice(1)],
          protectedMessages: new Set([prefix, facts, ...fixedContext, ...current]),
          memory,
          overflow: overflowRetried,
          tools: llmTools,
          contextWindow: options.contextWindow ?? 0,
          ...(options.maxTokens === undefined ? {} : { maxOutputTokens: options.maxTokens }),
          countTokens,
        })
        options.onTrace?.({
          type: 'context',
          round,
          ...allocation,
          candidates: recalled?.candidates ?? 0,
          selected: recalled?.selected ?? 0,
        })
        if (!allocation.fits) {
          yield {
            type: 'done',
            pending: true,
            pendingReason: 'verification',
            detail: '任务要求与必要上下文超出模型窗口，请改用更大的模型窗口或缩短本次输入',
            round,
            usedTokens,
          }
          return
        }
        outgoing = fitted
      } else if (!overflowRetried && memory.length > 0) {
        const prefix = [activeMessages[0]!.content, ...memory.map((message) => message.content)]
        outgoing = [{ role: 'system', content: prefix.join('\n\n') }, ...activeMessages.slice(1)]
      }
      text = retryingPartial ? retryPrefixText : ''
      reasoning = retryingPartial ? retryPrefixReasoning : ''
      calls.length = 0
      failed = null
      usage = undefined
      finishReason = 'unknown'
      try {
        for await (const event of options.provider.chat(
          {
            model: options.model,
            messages: toWireMessages(outgoing, toolNames),
            ...(llmTools.length === 0 ? {} : { tools: llmTools }),
            ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
            ...(options.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: options.reasoningEffort }),
            ...(options.maxTokens === undefined || options.maxTokens <= 0
              ? {}
              : { maxTokens: options.maxTokens }),
          },
          options.signal,
        )) {
          if (event.type === 'reasoning') {
            if (retryingPartial && retryPrefixReasoning !== '') {
              // 已有可见思考链时不重复投递重试流；正文仍按下方的前缀对账处理。
              continue
            }
            reasoning += event.delta
            if (candidateTooLarge()) {
              bufferExceeded = true
              break
            }
            if (!completion) yield { type: 'reasoning', round, messageId, delta: event.delta }
            continue
          }
          if (event.type === 'text') {
            if (retryingPartial) {
              retryTextBuffer += event.delta
              if (!retryTextDiverged) {
                if (retryPrefixText.startsWith(retryTextBuffer)) {
                  text = retryTextBuffer
                  if (candidateTooLarge()) {
                    bufferExceeded = true
                    break
                  }
                  continue
                }
                if (retryTextBuffer.startsWith(retryPrefixText)) {
                  const suffix = retryTextBuffer.slice(retryPrefixText.length)
                  text = retryTextBuffer
                  if (candidateTooLarge()) {
                    bufferExceeded = true
                    break
                  }
                  if (!bufferText && suffix !== '') {
                    yield { type: 'text', round, messageId, delta: suffix }
                  }
                  continue
                }
                retryTextDiverged = true
                const marker = '\n\n（连接中断，以下是重新生成的内容）\n\n'
                text = `${retryPrefixText}${marker}${retryTextBuffer}`
                if (candidateTooLarge()) {
                  bufferExceeded = true
                  break
                }
                if (!bufferText)
                  yield {
                    type: 'text',
                    round,
                    messageId,
                    delta: `${marker}${retryTextBuffer}`,
                  }
                continue
              }
              text += event.delta
              if (candidateTooLarge()) {
                bufferExceeded = true
                break
              }
              if (!bufferText) yield { type: 'text', round, messageId, delta: event.delta }
              continue
            }
            text += event.delta
            if (candidateTooLarge()) {
              bufferExceeded = true
              break
            }
            if (!bufferText) yield { type: 'text', round, messageId, delta: event.delta }
            continue
          }
          if (event.type === 'tool_call') {
            calls.push({
              id: event.call.id,
              name: toolNames.toInternal(event.call.name),
              arguments: event.call.arguments,
              state: 'running',
              startedAt: new Date().toISOString(),
            })
            continue
          }
          if (event.type === 'done') {
            finishReason = event.finishReason
            if (event.usage !== undefined) usage = event.usage
            continue
          }
          if (event.type === 'error') {
            failed = {
              code: event.code,
              message: event.message,
              ...(event.streamInterrupted === true ? { streamInterrupted: true } : {}),
            }
            break
          }
        }
      } catch (error) {
        const llmError = toLlmError(error)
        failed = { code: llmError.code, message: llmError.message }
      }

      if (
        failed !== null &&
        !overflowRetried &&
        looksLikeContextOverflow(failed.message) &&
        text === '' &&
        reasoning === '' &&
        calls.length === 0
      ) {
        overflowRetried = true
        stickyCompacting = true
        const overflowCompacted = compactChatContext(messages, {
          maxTokens: Math.max(1, historyBudget ?? 1),
          countTokens,
          keepRecentGroups: 1,
          force: true,
        })
        messages = overflowCompacted.messages
        options.onTrace?.({
          type: 'retry',
          round,
          kind: 'overflow',
          reason: 'context-overflow',
        })
        options.onTrace?.({
          type: 'compaction',
          scope: 'overflow',
          round,
          beforeTokens: overflowCompacted.beforeTokens,
          afterTokens: overflowCompacted.afterTokens,
        })
        continue
      }
      if (
        failed?.streamInterrupted === true &&
        !streamRetryUsed &&
        (failed.code === 'E_RATE_LIMIT' ||
          failed.code === 'E_TIMEOUT' ||
          failed.code === 'E_NETWORK' ||
          failed.code === 'E_SERVER')
      ) {
        // 已展示的半段不能被撤回：重试流逐段与旧前缀对账，相同前缀不重复投递；
        // 生成结果发生分叉时才加明确分隔。工具尚未执行，因此重发没有副作用。
        streamRetryUsed = true
        retryingPartial = text !== '' || reasoning !== ''
        retryPrefixText = text
        retryPrefixReasoning = reasoning
        retryPrefixCalls = calls.map((call) => ({ ...call }))
        retryTextBuffer = ''
        retryTextDiverged = false
        options.onTrace?.({
          type: 'retry',
          round,
          kind: 'stream',
          reason: failed.code,
        })
        continue
      }
      break
    }

    options.onTrace?.({
      type: 'round-end',
      round,
      finishReason,
      durationMs: Math.max(0, Date.now() - roundStartedAt),
      ...(usage === undefined ? {} : { usage }),
      ...(failed === null ? {} : { error: { code: failed.code, message: failed.message } }),
    })

    if (failed) {
      if (streamRetryUsed && calls.length === 0 && retryPrefixCalls.length > 0) {
        calls.push(...retryPrefixCalls)
      }
      if (looksLikeContextOverflow(failed.message)) {
        failed = {
          code: 'E_BAD_REQUEST',
          message: '上下文超过模型窗口，自动裁剪重试后仍不足；请开始新会话或缩小当前输入',
        }
      }
      if (usage === undefined && (text !== '' || reasoning !== '' || calls.length > 0)) {
        const completionTokens = countTokens(text + reasoning)
        usage = {
          promptTokens: 0,
          completionTokens,
          totalTokens: completionTokens,
          estimated: true,
        }
      }
      if (usage !== undefined) {
        yield { type: 'usage', round, usage }
        addedTokens += usage.completionTokens
      }
      /**
       * 流在 `[DONE]` 之前断开（网络中断、网关中途掐流）：本轮已产出但**从未执行**的
       * tool_call 绝不能以 `running` 落盘 —— 那会让工具卡在未来所有会话视图里
       * 永远显示「运行中」，重启也不修正（P2-03）。这里在落盘前统一收敛为 `error`。
       */
      for (const call of calls) {
        call.state = 'error'
        call.outputSummary ??= '流中断未执行'
        // 从未执行的调用没有 startedAt 之外的可靠时刻：结算时刻就是收敛这一刻
        call.endedAt ??= new Date().toISOString()
      } // 已产出的文本与思考链先落盘，避免用户看到的内容在历史里消失
      if (calls.length > 0 || (!completion && (text !== '' || reasoning !== ''))) {
        await appendAssistant(
          options,
          messageId,
          completion ? '' : text,
          calls,
          completion ? '' : reasoning,
        )
      }
      /**
       * 已产出的 tool_call 一个都没执行，但 assistant(tool_calls) 已经落盘 ——
       * 必须补上每个 id 的 tool 结果，否则下一次请求会因配对不完整被服务端 400
       * （「执行过一次中断的任务后，再发任何消息都报错」）。内容如实写「未返回结果」。
       */
      if (calls.length > 0) {
        await appendInterruptedToolResults(options, calls, '流中断未执行')
      }
      /**
       * 用户取消（signal 已 abort）时**按「暂停」收尾**，而不是报 `error`：
       * 装配层 `agent.abort()` 已经把 job 乐观落成 `aborted`，这里若报 error，
       * `finishJob` 会反手把它改写成 `error` —— 点「停止」的 job 终态必须保持 `aborted`
       * （与循环里其它两处 abort 检查点同款；P1-08 让取消真的能中断流，这条收敛因此才被看见）。
       */
      if (options.signal?.aborted === true) {
        yield { type: 'done', pending: true, pendingReason: 'aborted', round, usedTokens }
        return
      }
      yield { type: 'error', code: failed.code, message: failed.message }
      return
    }

    // 用量先于正文落盘转发：`promptTokens` 就是**本轮真实占用的上下文**，
    // 是输入框底部「上下文详解」的唯一分母/分子来源（docs/06 §16.2）
    if (usage !== undefined) {
      yield { type: 'usage', round, usage }
      // job.budget / done.usedTokens 记的是「不重复计上下文的新增消耗」：
      // 首轮 prompt 全算新增；后续只算比上一轮多出来的 prompt（新增工具结果 / 用户插话等）。
      // usage 事件本身仍原样透传 provider 数值，上下文仪表继续读 promptTokens 占用值。
      const prompt = Math.max(0, usage.promptTokens)
      const promptDelta =
        previousPromptTokens === 0 ? prompt : Math.max(0, prompt - previousPromptTokens)
      previousPromptTokens = prompt
      usedTokens += promptDelta + Math.max(0, usage.completionTokens)
      // 硬闸门只看模型生成量；没有 completion 时用估算总量兜底。
      addedTokens +=
        usage.completionTokens > 0
          ? usage.completionTokens
          : usage.estimated === true
            ? usage.totalTokens
            : 0
    }

    if (finishReason === 'content_filter') {
      for (const call of calls) {
        call.state = 'error'
        call.outputSummary = '内容被安全策略拦截，未执行'
        call.endedAt ??= new Date().toISOString()
      }
      if (calls.length > 0 || (!completion && (text !== '' || reasoning !== ''))) {
        const assistant = await appendAssistant(
          options,
          messageId,
          completion ? '' : text,
          calls,
          completion ? '' : reasoning,
        )
        for (const call of calls) {
          yield { type: 'tool', round, messageId: assistant.id, call: toAgentToolCall(call) }
        }
      }
      if (calls.length > 0) {
        await appendInterruptedToolResults(options, calls, '内容被安全策略拦截，未执行')
      }
      yield { type: 'error', code: 'E_CONTENT_FILTER', message: '模型输出被内容安全策略拦截' }
      return
    }

    if (finishReason === 'length' && calls.length > 0) {
      const detail = '输出被截断：工具参数不完整，未执行'
      for (const call of calls) {
        call.state = 'error'
        call.outputSummary = '输出被截断'
        call.endedAt ??= new Date().toISOString()
      }
      const assistant = await appendAssistant(
        options,
        messageId,
        completion ? '' : text,
        calls,
        completion ? '' : reasoning,
      )
      for (const call of calls) {
        yield { type: 'tool', round, messageId: assistant.id, call: toAgentToolCall(call) }
      }
      await appendInterruptedToolResults(options, calls, detail)
      yield {
        type: 'error',
        code: 'E_OUTPUT_TRUNCATED',
        message: '上一轮输出被截断，工具调用未执行；请拆小这次调用或减少参数后重试',
      }
      return
    }

    if (completion && (stopped() || bufferExceeded || finishReason === 'length')) {
      const detail = bufferExceeded ? '候选答复超出缓冲上限' : '候选答复被截断'
      if (calls.length > 0) {
        const assistant = await appendAssistant(options, messageId, '', calls, '')
        await settleUnexecutedCalls(options, assistant.id, calls, '本轮输出中断，未执行')
      }
      if (!stopped()) await recordRound(calls)
      yield stopped()
        ? { type: 'done', pending: true, pendingReason: 'aborted', round, usedTokens }
        : { type: 'done', pending: true, pendingReason: 'verification', detail, round, usedTokens }
      return
    }

    if (completion && calls.length === 0) {
      const canContinue = round < endRound - 1
      const limits = options.maxRequestTokens ?? 0
      if (limits > 0 && addedTokens > limits) {
        await recordRound([])
        yield { type: 'done', pending: true, pendingReason: 'budget', round, usedTokens }
        return
      }
      if (canContinue && (await injectPending())) {
        await recordRound([])
        continue
      }
      const decision = await completion.assess({
        round,
        canRepair: canContinue,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (stopped()) {
        yield { type: 'done', pending: true, pendingReason: 'aborted', round, usedTokens }
        return
      }
      if (canContinue && (await injectPending())) {
        await recordRound([])
        continue
      }
      if (options.hasPendingInput?.()) {
        await recordRound([])
        yield {
          type: 'done',
          pending: true,
          pendingReason: 'verification',
          detail: '有新指令等待处理',
          round,
          usedTokens,
        }
        return
      }
      if (decision.kind === 'verified') {
        const content = [text, decision.summary].filter(Boolean).join('\n\n')
        await completion.commit(
          { id: messageId, role: 'assistant', content },
          { round, usedTokens },
        )
        if (content !== '') yield { type: 'text', round, messageId, delta: content }
        yield { type: 'done', round, usedTokens }
        return
      }
      if (decision.kind === 'repair' && canContinue) {
        await completion.reserveRepair?.()
        if (!completion.taskContext) {
          messages.push({ role: 'system', content: `验收待处理：${decision.detail}` })
        }
        await recordRound([])
        continue
      }
      await recordRound([])
      yield {
        type: 'done',
        pending: true,
        pendingReason: 'verification',
        detail: decision.detail,
        round,
        usedTokens,
      }
      return
    }

    if (completion?.taskContext && calls.length > 0 && options.hasPendingInput?.()) {
      if (round < endRound - 1 && (await injectPending())) {
        await recordRound([])
        continue
      }
      await recordRound([])
      yield {
        type: 'done',
        pending: true,
        pendingReason: 'verification',
        detail: '有新指令等待处理',
        round,
        usedTokens,
      }
      return
    }

    let truncated = false
    if (finishReason === 'length') {
      truncated = true
      text += '\n\n（回复被截断）'
      if (!bufferText) yield { type: 'text', round, messageId, delta: '\n\n（回复被截断）' }
    }

    if (completion === undefined && pendingToolFailure && calls.length === 0) {
      if (!disclosesFailedToolOutcome(text, pendingCommandExitCodes)) {
        if (round < endRound - 1 && !failureDisclosureRetried) {
          failureDisclosureRetried = true
          messages.push({
            role: 'system',
            content: `上一轮命令执行失败，真实退出码为 ${pendingCommandExitCodes.join('、')}。最终答复必须明确写出“失败”和真实退出码，不得声称成功或已完成；请根据真实工具结果重新答复。`,
          })
          await recordRound([])
          continue
        }
        await recordRound([])
        yield {
          type: 'done',
          pending: true,
          pendingReason: 'verification',
          detail: '工具调用失败，但候选答复未如实说明',
          round,
          usedTokens,
        }
        return
      }
    }

    const assistant = await appendAssistant(
      options,
      messageId,
      completion ? '' : text,
      calls,
      completion ? '' : reasoning,
    )

    if (completion === undefined && pendingToolFailure && text !== '') {
      yield { type: 'text', round, messageId, delta: text }
    }

    if (calls.length === 0) {
      // 模型不再要用工具 = 正常收敛：这不是"暂停"，不带 pendingReason
      yield {
        type: 'done',
        round,
        usedTokens,
        ...(truncated ? { truncated: true } : {}),
      }
      return
    }

    messages.push(toAssistantMessage(assistant))

    const hardLimit = options.maxRequestTokens ?? 0
    if (hardLimit > 0 && addedTokens > hardLimit) {
      const detail = `本次任务已使用 ${addedTokens} token，超过运行档上限 ${hardLimit}，工具未执行`
      for (const call of calls) {
        call.state = 'error'
        call.outputSummary = '预算已用尽，未执行'
        call.endedAt ??= new Date().toISOString()
        await options.updateToolCall(assistant.id, { ...call })
        yield { type: 'tool', round, messageId: assistant.id, call: toAgentToolCall(call) }
      }
      await appendInterruptedToolResults(options, calls, detail)
      await options.onRoundComplete?.({
        round,
        ...(usage === undefined ? {} : { usage }),
        usedTokens,
        pendingCalls: calls,
      })
      yield { type: 'done', pending: true, pendingReason: 'budget', round, usedTokens }
      return
    }

    /**
     * 本轮工具产出的图片（图像工具，docs/06 §25）。
     *
     * 攒到本轮**全部**工具结果之后才下发：同轮多个工具调用时，中间插一条 user 消息会把
     * 「assistant(tool_calls) → 每个 id 各自的 tool 消息」这条配对链断开，服务端直接 400。
     * 因此这里只收集，注入放在下面那个 for 循环之后。
     */
    const roundImages: ToolImage[] = []

    // 同一轮里「下一条工具调用」的展示文案：给 Computer Use 的 HUD 做「下一步」兜底
    // （模型漏填动作参数 next 时也不空着）。只影响展示，不执行、不改参数。
    const nextHints = buildNextHints(calls, options.tools)

    // 同轮多个工具调用：按**并发批次**执行（docs/06 §5「同轮工具并发」）。
    //
    // 批次只决定「什么时候一起起跑」，**不决定落盘顺序**：结算始终按 `calls` 的原始下标走，
    // 「assistant(tool_calls) → 每个 id 各自的 tool 消息」这条配对链因此与串行时代逐字一致
    // （链一断服务端直接 400，见上面 `roundImages` 那段同款约束）。
    for (const group of planParallelGroups(options.tools, calls)) {
      if (options.signal?.aborted) {
        /**
         * 用户在本轮中途点了「停止」：本轮**已落盘**的 tool_call 里，还没跑到的那几个仍是
         * `running`（`appendAssistant` 上面已把整组落盘）。不收敛就会让工具卡在未来所有
         * 会话视图里永远显示「运行中」，重启也不修正 —— 与 P2-03 是同一个症状，只是入口不同
         * （那条修的是「流中断」，这条修的是「取消」）。
         *
         * 并发化的影响只到「未起跑的批次」为止：起跑中的那一批已经各自有了终态
         * （中止的调用会走超时或 signal 拒绝），不会留下 `running` 的悬空卡片。
         */
        await settleUnexecutedCalls(options, assistant.id, calls, '已取消未执行')
        yield { type: 'done', pending: true, pendingReason: 'aborted', round, usedTokens }
        return
      }

      const fingerprints = completion ? group.map(completionActionFingerprint) : []
      if (fingerprints.some((fingerprint) => completion?.repeatedFailure?.(fingerprint))) {
        await settleUnexecutedCalls(options, assistant.id, calls, '重复失败的操作，未执行')
        await recordRound(calls)
        yield {
          type: 'done',
          pending: true,
          pendingReason: 'verification',
          detail: '修复重复尝试了已失败的操作',
          round,
          usedTokens,
        }
        return
      }
      // ① 起跑：把整批的 `running` 卡片先发出去，再边跑边转进度事件（子代理靠这一条）
      const running = runToolGroup(options, group, assistant.id, round, nextHints)
      let outcomes: ToolOutcome[] = []
      for (;;) {
        const step = await running.next()
        if (step.done === true) {
          outcomes = step.value
          break
        }
        yield step.value
      }

      // ② 结算：按原始顺序逐条落卡片状态、tool 消息与本轮图片
      for (const [index, call] of group.entries()) {
        const outcome = outcomes[index] ?? MISSING_OUTCOME

        call.state = outcome.state
        call.outputSummary = outcome.summary
        // 结算时刻随工具卡落盘（与 startedAt 配对，渲染层据此显示真实耗时）
        call.endedAt = new Date().toISOString()
        // 子代理快照随工具卡一起持久化（渲染层「子代理」页面据此回看历史运行）
        if (outcome.subagent !== undefined) call.subagent = outcome.subagent
        // 对话展示图片随工具卡持久化；路径只留在客户端内部，事件里由 toAgentToolCall 脱敏
        if (outcome.displayImages !== undefined && outcome.displayImages.length > 0) {
          call.displayImages = outcome.displayImages.map((item) => ({
            id: item.id,
            path: item.path,
            name: item.name,
            mime: item.mime,
            ...(item.caption === undefined ? {} : { caption: item.caption }),
          }))
        }
        // 持久化工具卡片状态（同一 messageId 原地更新，渲染层据此刷新）
        await options.updateToolCall(assistant.id, { ...call })

        yield { type: 'tool', round, messageId: assistant.id, call: toAgentToolCall(call) }

        const toolMessage = await options.append({
          role: 'tool',
          content: outcome.content,
          toolCallId: call.id,
          // 图片**存路径不存内容**（与用户附件同一条回放口径，docs/06 §25）：
          // 会话文件不因截图膨胀，跨轮重放时按路径重读，关闭 vision 后自动不再下发。
          ...(outcome.images === undefined || outcome.images.length === 0
            ? {}
            : { images: outcome.images.map((item) => item.path) }),
        })
        messages.push({
          role: 'tool',
          // 持久化保留原文供界面 / 调试；发给模型的那一份才加不可信数据边界。
          content: wrapToolResult(call.name, toolMessage.content),
          toolCallId: call.id,
        })
        // 本轮请求的图片分片用**端口刚读好的内容**（不必回查缓存）：同一批图在这一轮里
        // 手上就有，跨轮重放才走 `resolveImages`。
        if (outcome.images !== undefined && outcome.images.length > 0) {
          roundImages.push(...outcome.images)
        }
      }
      if (outcomes.some((outcome) => outcome.uncertain)) {
        await settleUnexecutedCalls(options, assistant.id, calls, '等待核对，未执行')
        yield { type: 'done', pending: true, pendingReason: 'needs-reconcile', round, usedTokens }
        return
      }
      if (completion && outcomes.some((outcome) => outcome.denied)) {
        await settleUnexecutedCalls(options, assistant.id, calls, '操作被拒绝，未执行')
        await recordRound(calls)
        yield {
          type: 'done',
          pending: true,
          pendingReason: 'verification',
          detail: '操作授权被拒绝',
          round,
          usedTokens,
        }
        return
      }
      await completion?.noteFailedActions?.(
        fingerprints.filter((_fingerprint, index) => outcomes[index]?.state === 'error'),
      )
      if (outcomes.length > 0) {
        pendingCommandExitCodes = outcomes.flatMap((outcome, index) => {
          if (outcome.state !== 'error' || group[index]?.name !== 'run_command') return []
          const match = outcome.content.match(
            /(?:退出码|exit\s*(?:code)?)\s*[:：为是]?\s*([1-9]\d*)/i,
          )
          return match ? [Number(match[1])] : []
        })
        pendingToolFailure = pendingCommandExitCodes.length > 0
        if (!pendingToolFailure) {
          pendingCommandExitCodes = []
          failureDisclosureRetried = false
        }
      }
    }

    // 本轮有工具产出的图片：作为一条**合成 user 消息**附在全部 tool 结果之后下发
    //（tool 角色只能带字符串，两套协议都一样，docs/06 §25）。
    if (roundImages.length > 0) {
      messages.push({
        role: 'user',
        content: `【工具返回的图片】${roundImages.map((item) => item.path).join('；')}`,
        images: roundImages.map((item) => item.image),
      })
    }

    // 本轮结束（工具都跑完、结果都回填了）：**先把这一轮记下来再决定要不要继续**。
    // 顺序不能反 —— 反过来的话，最后一轮的进度会随着"暂停"一起丢掉，续跑会重跑它。
    await recordRound(calls)

    // 运行中插话（docs/06 §5.3）：装配层的会话队列在**轮次边界**被取走，落盘成一条用户消息
    // 并 push 进本次请求 —— 模型在下一个轮次就看见它，而不是等这次任务跑完再重新起一轮。
    //
    // 顺序口径：必须排在 `onRoundComplete` **之后**（游标已经落盘，这条插话属于下一轮的内容，
    // 崩溃重启续跑时它会从会话历史里自然读回来，不会丢也不会重），且排在预算判定之后、
    // 「还有下一轮吗」的判定之内 —— 只有确实要进下一轮才消费，消费掉却发不出去最难解释。
    if (round < endRound - 1) await injectPending()

    // 轮次用尽：同上，标成 max-rounds（v15 之前这里只置 pending、没有原因）
    if (round === endRound - 1) pending = true
  }

  // 轮次用尽仍未收敛：保留已产出的输出，标记 pending + 原因（不报错、不丢内容）
  if (pending) pendingReason = 'max-rounds'
  yield {
    type: 'done',
    ...(pending ? { pending: true } : {}),
    ...(pendingReason === undefined ? {} : { pendingReason }),
    round: endRound - 1,
    usedTokens,
  }
}

// ───────────────────────── 内部 ─────────────────────────

/**
 * 循环自带的 id 生成器：只在装配层没注入 `nextMessageId` 时使用（单测的常见情形）。
 *
 * 前缀刻意与 `SessionStore` 的 `msg-<ts>-<n>` 区分开：两条计数器互相看不见，
 * 同一毫秒内数值恰好相同就会撞 id，而 id 撞了意味着界面把两条消息当成同一条。
 */
let localCounter = 0
function localMessageId(): string {
  localCounter += 1
  return `msg-local-${Date.now()}-${localCounter}`
}

/**
 * 把「本轮已产出但从未执行」的 tool_call 收敛为 `error` 并写回（P2-03）。
 *
 * 两个入口都要用：① 流在 `[DONE]` 之前断开（`failed` 分支）；② 用户在轮中途点「停止」
 * （工具循环的 abort 检查点）。共同症状是 `appendAssistant` 已经把整组以 `running`
 * 落盘，不收敛就会让工具卡永远显示「运行中」。
 *
 * 只动 `state === 'running'` 的那些 —— 已执行完的调用保留真实终态。
 */
async function settleUnexecutedCalls(
  options: AgentLoopOptions,
  messageId: string,
  calls: readonly StoredToolCall[],
  summary: string,
): Promise<void> {
  for (const call of calls) {
    if (call.state !== 'running') continue
    call.state = 'error'
    call.outputSummary ??= summary
    call.endedAt ??= new Date().toISOString()
    await options.updateToolCall(messageId, { ...call })
    /**
     * 补一条失败 tool 结果：assistant(tool_calls) 已落盘，缺结果会让下一次请求
     * （点「继续」/ 发新消息）因配对不完整被服务端 400。与流中断那条同一口径。
     */
    await options.append({
      role: 'tool',
      content: interruptedToolContent(call, summary),
      toolCallId: call.id,
    })
  }
}

/** 未执行 / 流中断的 tool_call：给模型看的结果文案（不编造工具输出） */
function interruptedToolContent(call: StoredToolCall, fallback: string): string {
  const detail = call.outputSummary?.trim() || fallback
  return `工具 "${call.name}" 未返回结果（${detail}），已按失败处理。`
}

/** 流在 `[DONE]` 前断开：本轮的每个 tool_call 都补一条失败结果（配对完整性） */
async function appendInterruptedToolResults(
  options: AgentLoopOptions,
  calls: readonly StoredToolCall[],
  summary: string,
): Promise<void> {
  for (const call of calls) {
    await options.append({
      role: 'tool',
      content: interruptedToolContent(call, summary),
      toolCallId: call.id,
    })
  }
}

async function appendAssistant(
  options: AgentLoopOptions,
  id: string,
  text: string,
  calls: StoredToolCall[],
  reasoning = '',
): Promise<StoredMessage> {
  return options.append({
    id,
    role: 'assistant',
    content: text,
    ...(calls.length === 0 ? {} : { toolCalls: calls.map((call) => ({ ...call })) }),
    // 空串视为「没有思考链」，不落字段（与 toolCalls 的缺省口径一致）
    ...(reasoning === '' ? {} : { reasoning }),
  })
}

function toMessages(
  history: readonly StoredMessage[],
  resolveImages?: LlmImageResolver,
  registerUser?: (stored: StoredMessage, wire: ChatRequestMessage) => void,
): ChatRequestMessage[] {
  // 只挑 API 需要的字段（role / content / 工具调用 / 图片）：`reasoning` 等展示字段一律不回传
  const out: ChatRequestMessage[] = []
  const toolNames = new Map<string, string>()
  /**
   * 待下发的工具图片路径（图像工具，docs/06 §25）。
   *
   * 攒着而不是"每条 tool 消息后立刻插一条 user 消息"：同轮多个工具调用时，
   * 历史里是连续的若干条 tool 消息，逐条插 user 会把它们**从中间劈开** ——
   * 「assistant(tool_calls) → 每个 id 各自的 tool 消息」的配对链一断，服务端直接 400。
   * 因此只在「一段 tool 消息结束」（碰到非 tool 消息）时统一注入一条，
   * 与写入路径「轮末统一插入」产生的顺序逐字一致。
   */
  let pendingImages: string[] = []

  const flushImages = (): void => {
    if (pendingImages.length === 0) return
    const paths = pendingImages
    pendingImages = []
    // 未注入解析器（历史按纯文本下发）/ 解析不出（关闭 vision、文件已删）时整条省略
    if (resolveImages === undefined) return
    const images = resolveImages(paths)
    if (images.length === 0) return
    out.push({
      role: 'user',
      content: `【工具返回的图片】${paths.join('；')}`,
      images: [...images],
    })
  }

  for (const message of repairToolCallPairs(history)) {
    if (message.role === 'system') continue
    if (message.role === 'tool') {
      const toolName =
        message.toolCallId === undefined
          ? 'unknown_tool'
          : (toolNames.get(message.toolCallId) ?? 'unknown_tool')
      out.push({
        role: 'tool',
        content: wrapToolResult(toolName, message.content),
        ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
      })
      pendingImages.push(...imagePathsOf(message))
      continue
    }
    // 非 tool 消息：先把上一段工具图片发出去，再发这一条
    flushImages()
    if (message.role === 'assistant') {
      const stored = message.toolCalls ?? []
      for (const call of stored) toolNames.set(call.id, call.name)
      out.push({
        role: 'assistant',
        content: message.content,
        ...(stored.length === 0
          ? {}
          : {
              toolCalls: stored.map((call) => ({
                id: call.id,
                name: call.name,
                arguments: call.arguments,
              })),
            }),
      })
      continue
    }
    const wire: ChatRequestMessage = {
      role: 'user',
      content: message.content,
      ...imagesOfMessage(message, resolveImages),
    }
    registerUser?.(message, wire)
    out.push(wire)
  }
  // 历史以 tool 消息结尾时也要把最后一段发出去
  flushImages()
  return out
}

/**
 * 出站消息里的工具名统一换成线路名（docs/06 §21.5）。
 *
 * 只改 `tool_calls[].name` 这一处：`tool` 消息靠 `toolCallId` 配对，内容里的工具名
 * 是给模型看的正文，不做字符串替换（避免误改用户文本）。
 */
function toWireMessages(
  messages: readonly ChatRequestMessage[],
  toolNames: ToolNameCodec,
): ChatRequestMessage[] {
  return messages.map((message) => {
    if (message.toolCalls === undefined || message.toolCalls.length === 0) return message
    return {
      ...message,
      toolCalls: message.toolCalls.map((call) => ({
        ...call,
        name: toolNames.toWire(call.name),
      })),
    }
  })
}

/**
 * 消息上挂着的图片**路径**（多模态输入 / 图像工具，docs/06 §3.1、§25）。
 *
 * 只收字符串：会话文件是磁盘数据，可能被手改过 —— 畸形值在这里滤掉，
 * 不让它进到解析器（解析失败会白报一次错，而"图没了"本身只该是一条提示）。
 */
function imagePathsOf(message: StoredMessage): string[] {
  if (!Array.isArray(message.images)) return []
  return message.images.filter((path): path is string => typeof path === 'string' && path !== '')
}

/**
 * 用户消息的图片分片（多模态输入，docs/06 §3.1）：`images` 是路径，解析要靠装配层注入的
 * 解析器（同步查表）。解析不出来就当纯文本下发 —— 不写 `images` 键，与「本来就没图片」一致。
 */
function imagesOfMessage(
  message: StoredMessage,
  resolveImages?: LlmImageResolver,
): { images?: LlmImageInput[] } {
  if (resolveImages === undefined) return {}
  const paths = imagePathsOf(message)
  if (paths.length === 0) return {}
  const resolved = resolveImages(paths)
  return resolved.length === 0 ? {} : { images: [...resolved] }
}

function toAssistantMessage(message: StoredMessage): ChatRequestMessage {
  const calls = message.toolCalls ?? []
  return {
    role: 'assistant',
    content: message.content,
    ...(calls.length === 0
      ? {}
      : {
          toolCalls: calls.map((call) => ({
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          })),
        }),
  }
}

function toAgentToolCall(call: StoredToolCall): AgentToolCall {
  const rawInput = parseArguments(call.arguments)
  const input = rendererToolInput(call, rawInput)
  return {
    id: call.id,
    name: call.name,
    ...(input === undefined ? {} : { input }),
    state: call.state,
    ...(call.outputSummary === undefined ? {} : { outputSummary: call.outputSummary }),
    ...(call.startedAt === undefined ? {} : { startedAt: call.startedAt }),
    ...(call.endedAt === undefined ? {} : { endedAt: call.endedAt }),
    ...(call.subagent === undefined ? {} : { subagent: call.subagent }),
    ...(call.displayImages === undefined || call.displayImages.length === 0
      ? {}
      : {
          displayImages: call.displayImages.map((item) => ({
            id: item.id,
            name: item.name,
            mime: item.mime,
            ...(item.caption === undefined ? {} : { caption: item.caption }),
          })),
        }),
  }
}

/**
 * 展示给渲染层的工具入参。`show_image` 的 path 是本地路径，只允许留在会话存储内部；
 * 事件 / 历史投影一律移除它，只保留说明与文件名（文件名来自 displayImages）。
 */
function rendererToolInput(call: StoredToolCall, input: unknown): unknown {
  if (call.name !== 'show_image') return input
  const record =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : undefined
  const caption = typeof record?.['caption'] === 'string' ? record['caption'].trim() : ''
  const name = call.displayImages?.[0]?.name
  if (caption === '' && name === undefined) return undefined
  return {
    ...(caption === '' ? {} : { caption }),
    ...(name === undefined ? {} : { name }),
  }
}

function parseArguments(raw: string): unknown {
  if (raw.trim() === '') return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return { _raw: raw }
  }
}

function completionActionFingerprint(call: StoredToolCall): string {
  const input = JSON.stringify(parseArguments(call.arguments), (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    )
  })
  return digestOf(JSON.stringify([call.name, input])) ?? ''
}

interface ToolOutcome {
  uncertain?: boolean
  denied?: boolean
  content: string
  summary: string
  state: 'success' | 'error'
  /** 可核对写入的目标写后摘要（效果账本比对用，不含原文） */
  effectTargetDigest?: string | undefined
  /** 工具自报的最终子代理快照（仅 `task`；随工具卡一起持久化） */
  subagent?: SubagentSnapshot
  /** 工具产出 / 读到的图片（图像工具，docs/06 §25）：随 tool 消息落盘路径、随合成 user 消息下发内容 */
  images?: readonly ToolImage[]
  /** 对话图片区的展示图片（`show_image` / `generate_image`）：随工具卡持久化并脱敏下发 */
  displayImages?: ToolDisplayImage[]
}

/** 批次里某次调用没有交出结果时的兜底（与 `runToolStreaming` 的缺省口径同一句） */
const MISSING_OUTCOME: ToolOutcome = {
  content: '工具没有返回结果',
  summary: '工具没有返回结果',
  state: 'error',
}

/**
 * 执行一个批次：先把整批的 `running` 卡片发出去，再并发推进、边跑边转发进度事件；
 * 返回值是**与批次同序**的结果，交给调用方按原始顺序结算。
 *
 * 单条批次走的是与串行时代逐字相同的路径（一次 `runToolStreaming` 消费到底），
 * 因此「只有 `echo` 这类默认工具」的历史行为没有任何变化 —— 并发只发生在
 * 工具自己声明了 `parallel` 且相邻成批的时候。
 *
 * 事件顺序的取舍：批次内进度事件按**到达顺序**转发（不排队等齐），
 * 但工具卡的状态事件与 tool 消息一律在②阶段按原始下标落地，
 * 所以渲染层看到的卡片状态序列、以及回给模型的结果序列都是确定的。
 */
async function* runToolGroup(
  options: AgentLoopOptions,
  group: readonly StoredToolCall[],
  messageId: string,
  round: number,
  nextHints: ReadonlyMap<string, string>,
): AsyncGenerator<AgentLoopEvent, ToolOutcome[]> {
  for (const call of group) {
    yield { type: 'tool', round, messageId, call: toAgentToolCall(call) }
  }

  if (group.length === 1) {
    const only = group[0]
    if (only === undefined) return [MISSING_OUTCOME]
    // 工具执行与进度事件并行推进：`task` 子代理在执行期间持续上报进度快照，
    // 由 runToolStreaming 边收边转成 `subagent` 事件（否则要等工具跑完才看得到）
    const streaming = runToolStreaming(options, only, messageId, round, nextHints.get(only.id))
    for (;;) {
      const step = await streaming.next()
      if (step.done === true) return [step.value]
      yield step.value
    }
  }

  // 批次内并发：每条各自消费自己的进度流，事件汇到一条共享队列上由本生成器转发。
  // 汇流这一层必要但顺序不承诺 —— `task` 子代理现在也会进并发批（docs/06 §19.5），
  // 多路进度按到达顺序交错；渲染层按事件里的 `callId` 各自归位，结算仍按原始下标。
  const queue: AgentLoopEvent[] = []
  let wake: (() => void) | undefined
  const notify = (): void => {
    const resume = wake
    wake = undefined
    resume?.()
  }
  const outcomes = new Array<ToolOutcome | undefined>(group.length).fill(undefined)
  let remaining = group.length
  /**
   * 并发度闸门（docs/06 §5）：同时在跑的不超过 `maxParallelCalls` 条，其余**排队等位**。
   *
   * 排队不是丢弃：起跑顺序仍按 `group` 的原始下标（`started` 单调递增），
   * 结算也按原始下标，所以这一项只影响"同一时刻有几个工具在占磁盘 / 网络"，
   * 不影响任何一条调用会不会被执行。
   */
  const limit = Math.max(1, options.maxParallelCalls ?? DEFAULT_MAX_PARALLEL_CALLS)
  let started = 0
  let inFlight = 0

  const launchReady = (): void => {
    while (started < group.length && inFlight < limit) {
      const index = started
      const call = group[index]
      started += 1
      if (call === undefined) {
        outcomes[index] = MISSING_OUTCOME
        remaining -= 1
        continue
      }
      inFlight += 1
      const streaming = runToolStreaming(options, call, messageId, round, nextHints.get(call.id))
      void (async () => {
        for (;;) {
          const step = await streaming.next()
          if (step.done === true) {
            outcomes[index] = step.value
            break
          }
          queue.push(step.value)
          notify()
        }
      })()
        .catch((error: unknown) => {
          // 单条批内意外不能拖垮整批（`runToolStreaming` 自身已兜底，这里只留一道保险）
          const message = error instanceof Error ? error.message : String(error)
          outcomes[index] = {
            content: `工具执行失败：${message}`,
            summary: '工具执行失败',
            state: 'error',
          }
        })
        .finally(() => {
          inFlight -= 1
          remaining -= 1
          // 让出的是一个槽位：把下一个排队的补进来（否则整批会卡在 limit 条上不再前进）
          launchReady()
          notify()
        })
    }
  }
  launchReady()

  while (remaining > 0 || queue.length > 0) {
    if (queue.length === 0) {
      // 单线程：`wake` 在下一个 await 之前就已赋值，生产者的 notify 不会丢唤醒
      await new Promise<void>((resolve) => {
        wake = resolve
      })
      continue
    }
    const event = queue.shift()
    if (event !== undefined) yield event
  }

  return group.map((_call, index) => outcomes[index] ?? MISSING_OUTCOME)
}

/**
 * 执行一次工具调用，并把工具在执行期间上报的进度（`emitProgress`）转成循环事件。
 *
 * 异步生成器的返回值是最终 `ToolOutcome`：消费方一路 `yield` 出去即可，
 * 既拿到实时进度、又拿到结果，不必等工具跑完才看得到中间过程。
 */
async function* runToolStreaming(
  options: AgentLoopOptions,
  call: StoredToolCall,
  messageId: string,
  round: number,
  nextStepHint?: string,
): AsyncGenerator<AgentLoopEvent, ToolOutcome> {
  const queue: ToolProgress[] = []
  let wake: (() => void) | undefined
  let finished = false
  let outcome: ToolOutcome | undefined
  let latest: SubagentSnapshot | undefined

  const notify = (): void => {
    const resume = wake
    wake = undefined
    resume?.()
  }
  const emitProgress = (payload: ToolProgress): void => {
    if (payload.kind === 'subagent') latest = payload.snapshot
    // 子代理进度描述的是同一份“当前快照”，不是必须逐条回放的日志。
    // 生产者可能在消费方下一次调度前连续上报多步，合并队尾可避免无界队列和
    // 大型任务期间的内存 / 事件循环抖动；最终快照仍由 latest 保留。
    const tail = queue[queue.length - 1]
    if (payload.kind === 'subagent' && tail?.kind === 'subagent') {
      queue[queue.length - 1] = payload
    } else {
      queue.push(payload)
    }
    notify()
  }

  void runTool(options, call, round, emitProgress, nextStepHint).then(
    (result) => {
      outcome = result
      finished = true
      notify()
    },
    (error: unknown) => {
      // runTool 自身不抛；这里只是兜底，保证消费方不会永久挂起
      const message = error instanceof Error ? error.message : String(error)
      outcome = { content: `工具执行失败：${message}`, summary: '工具执行失败', state: 'error' }
      finished = true
      notify()
    },
  )

  while (!finished || queue.length > 0) {
    if (queue.length === 0) {
      // 单线程：`wake` 在下一个 await 之前就已赋值，生产者的 notify 不会丢唤醒
      await new Promise<void>((resolve) => {
        wake = resolve
      })
      continue
    }
    const payload = queue.shift()
    if (payload === undefined) continue
    if (payload.kind === 'subagent') {
      yield {
        type: 'subagent',
        round,
        messageId,
        callId: call.id,
        snapshot: payload.snapshot,
      }
    }
  }

  const result = outcome ?? {
    content: '工具没有返回结果',
    summary: '工具没有返回结果',
    state: 'error' as const,
  }
  // 工具自报的最终快照优先（那是终态：status / endedAt / report 都齐），
  // 只在工具没自报时回落到「最后一条进度快照」，避免把运行中的中间态当成终态。
  if (result.subagent !== undefined) return result
  return latest === undefined ? result : { ...result, subagent: latest }
}

async function runTool(
  options: AgentLoopOptions,
  call: StoredToolCall,
  round: number,
  emitProgress?: (payload: ToolProgress) => void,
  nextStepHint?: string,
): Promise<ToolOutcome> {
  const tool = options.tools.get(call.name)
  if (tool === undefined) {
    const message = `工具 "${call.name}" 不存在；请从可用工具清单中选择。`
    options.onToolCall?.({ name: call.name, sensitivity: 'unknown', isError: true })
    return { content: message, summary: message, state: 'error' }
  }
  const guardReason = options.toolGuard?.(tool.name)
  if (guardReason !== undefined && guardReason !== '') {
    options.onToolCall?.({
      name: call.name,
      sensitivity: tool.sensitivity ?? 'safe',
      isError: true,
    })
    const message = `工具 "${tool.name}" 未执行（${guardReason}）`
    return { content: message, summary: message, state: 'error', denied: true }
  }

  let input: unknown
  try {
    input = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments)
  } catch {
    const message = `工具参数不是合法 JSON：${truncate(call.arguments, 200)}`
    options.onToolCall?.({
      name: call.name,
      sensitivity: tool.sensitivity ?? 'safe',
      isError: true,
    })
    return { content: message, summary: message, state: 'error' }
  }

  if (options.validateToolInput !== undefined) {
    let validation: ToolInputValidation
    try {
      validation = options.validateToolInput({
        toolName: call.name,
        schema: tool.parameters,
        value: input,
      })
    } catch (error) {
      // 校验器自身异常不能变成新的硬依赖：跳过并让工具照常执行 / 走自己的校验。
      validation = {
        ok: true,
        skipped: true,
        message: error instanceof Error ? error.message : String(error),
      }
    }
    if (!validation.ok) {
      const message = validation.message?.trim() || '工具参数未通过 JSON Schema 校验'
      options.onToolCall?.({
        name: call.name,
        sensitivity: tool.sensitivity ?? 'safe',
        isError: true,
      })
      return { content: message, summary: truncate(message, 200), state: 'error' }
    }
  }

  // 敏感工具执行前的用户确认（docs/06 §5）。
  // 未接确认钩子时保持既有行为（仅标记 sensitivity + 日志留痕）。
  //
  // `approvedByUser` 在"用户当次批准（含首次 'always'）"或"用户已选完全权限档"时置位：
  // 它会被传给工具上下文，
  // 文件 / 终端类工具据此把 `allowOutside` 透给端口（越界的第二道边界在端口里）。
  // `'machine'`（免确认模式 / 已记住 'always' 的会话授权短路）
  // 照常执行但不置位 —— 机器放行不得免掉项目根的 realpath 兜底（docs/06 §11.2）。
  // 没接确认钩子时字段保持 `undefined` —— 那时并没有"用户批准"这回事，
  // 端口也就照旧按越界拦截（缺省一律按没批准处理）。
  let approvedByUser = false
  let confirmation: 'machine' | 'user' | undefined
  // 代次 / 句柄必须在确认**之前**取：确认期间若切项目、改档位或换执行端，
  // 执行前复核会发现当前值与这里捕获的批准代次不同，从而拒绝旧批准。
  const policyGeneration = await options.policyGeneration?.(options.sessionId)
  const executionHandle = options.executionHandle?.(options.sessionId)
  // 副作用账本（docs/06 §4.1.1）：只有可变更工具（可核对写入 / 不可确认副作用）才落账；
  // 纯读取工具不写效果日志。账本写失败 → 不执行任何可变更操作。
  const semantics = effectSemanticsOf(tool, options.tools.sourceOf?.(tool.name))
  let effectHandle: EffectStepHandle | undefined
  let effectStarted = false
  if (tool.sensitivity === 'confirm' && options.confirmTool !== undefined) {
    let decision: ConfirmDecision = false
    try {
      decision = await options.confirmTool({
        name: call.name,
        input,
        sessionId: options.sessionId,
        sensitivity: 'confirm',
      })
    } catch (error) {
      // 确认链路本身出错按"拒绝"处理：宁可不动敏感操作，也不越权执行
      decision = false
      options.onToolCall?.({ name: call.name, sensitivity: 'confirm', isError: true })
      const message = `用户确认流程异常，已取消执行：${error instanceof Error ? error.message : String(error)}`
      return { content: message, summary: message, state: 'error', denied: true }
    }

    // 只有明确的 `false` 才是拒绝：`true` / `'always'` / `'machine'` 都继续执行
    //（`'always'` 的"本会话不再问"已由上层包装层消化，这里看到的仍是一次放行）
    if (decision === false) {
      options.onToolCall?.({ name: call.name, sensitivity: 'confirm', isError: true })
      const message = `用户拒绝执行工具 "${call.name}"，请勿重复调用；如确有必要，请先向用户说明原因并征得同意。`
      return { content: message, summary: '用户拒绝执行', state: 'error', denied: true }
    }
    // 出处只在这一处收敛：仅用户当次卡片批准（含首次 'always'）才置位；
    // `'machine'` 是机器放行，照常执行但免不了端口层的项目根边界（docs/06 §11.2）。
    if (decision === true || decision === 'always') approvedByUser = true
    if (approvedByUser) confirmation = 'user'
    else if (decision === 'machine') confirmation = 'machine'
  }

  // 副作用账本的**意图**记录：参数校验与批准之后、调用执行端之前（docs/06 §4.1.1）。
  // 用户拒绝 / 确认异常已在上方返回，不留下意图。账本写失败 → 不执行任何可变更操作。
  if (options.requireEffects && !options.effects && semantics !== 'read-only') {
    return { state: 'error', content: '操作日志不可用，已拒绝变更', summary: '未执行，日志不可用' }
  }
  if (options.effects !== undefined && semantics !== 'read-only') {
    try {
      effectHandle = await options.effects.beginStep({
        tool: tool.name,
        round,
        callId: call.id,
        semantics,
        ...(policyGeneration === undefined ? {} : { policyGeneration }),
        ...(digestOf(call.name) === undefined ? {} : { targetDigest: digestOf(call.name) }),
        ...(tool.effectDigest !== undefined
          ? pickDigest(tool.effectDigest(input))
          : pickDigest(expectedWriteDigest(tool.name, input))),
      })
    } catch (error) {
      options.onToolCall?.({
        name: call.name,
        sensitivity: tool.sensitivity ?? 'safe',
        isError: true,
      })
      const message = `副作用账本写入失败，未执行工具 "${tool.name}"：${errorMessage(error)}`
      options.effects?.onEffectFailure?.({
        tool: tool.name,
        round,
        callId: call.id,
        reason: 'intent-write-failed',
      })
      return { content: message, summary: '副作用账本写入失败，未执行', state: 'error' }
    }
  }

  // 执行上限（docs/06 §5）：工具自己声明的 `timeoutMs` 优先，其次请求级注入，最后循环默认。
  // 这里用**本次调用自己的** AbortController，而不是把 `options.signal` 直接交给工具：
  // 超时只该中止这一次调用，同时外层取消（用户点停止）仍要照常传导进来 —— 两者互不覆盖。
  const timeoutMs = tool.timeoutMs ?? options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  const callController = new AbortController()
  const outerSignal = options.signal
  const onOuterAbort = (): void => callController.abort(outerSignal?.reason)
  if (outerSignal !== undefined) {
    if (outerSignal.aborted) callController.abort(outerSignal.reason)
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true })
  }
  const invoke = async (): Promise<ToolResult> => {
    const running = tool.execute(input, {
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(confirmation === undefined ? {} : { confirmation }),
      ...(policyGeneration === undefined ? {} : { policyGeneration }),
      ...(executionHandle === undefined ? {} : { executionHandle }),
      sessionId: options.sessionId,
      toolCallId: call.id,
      signal: callController.signal,
      ...(emitProgress === undefined ? {} : { emitProgress }),
      ...(approvedByUser ? { approvedByUser: true } : {}),
      ...(nextStepHint === undefined ? {} : { nextStepHint }),
      ...(effectHandle === undefined
        ? {}
        : {
            bindEffectStart: async (
              snapshot: Parameters<NonNullable<ToolContext['bindEffectStart']>>[0],
            ): Promise<boolean> => {
              try {
                await effectHandle.start({
                  snapshotId: snapshot.snapshotId,
                  ...(snapshot.postDigest ? { postDigest: snapshot.postDigest } : {}),
                  ...(snapshot.snapshotExists === undefined
                    ? {}
                    : { snapshotExists: snapshot.snapshotExists }),
                  ...(snapshot.snapshotBytes === undefined
                    ? {}
                    : { snapshotBytes: snapshot.snapshotBytes }),
                  ...(snapshot.snapshotDigest === undefined
                    ? {}
                    : { snapshotDigest: snapshot.snapshotDigest }),
                })
                effectStarted = true
                return true
              } catch {
                return false
              }
            },
          }),
    })
    // 超时之后这次调用可能仍在后台跑完：它的拒绝没有人接会变成 unhandledRejection，
    // 而循环此刻已经把「超时」回填给模型了 —— 挂一个 catch 只做兜底，不改变已给出的结果。
    running.catch(() => undefined)

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return timeoutMs > 0
        ? await new Promise<ToolResult>((resolve, reject) => {
            timer = setTimeout(() => {
              // 先中止再拒绝：工具据此收尾（`run_command` 会杀进程树），别让它背后空跑
              const failure = new ToolTimeoutError(timeoutMs)
              callController.abort(failure)
              reject(failure)
            }, timeoutMs)
            timer.unref?.()
            running.then(resolve, reject)
          })
        : await running
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  try {
    let attempt = 0
    for (;;) {
      // 不可确认副作用（命令 / 通知 / 鼠标等）在调用前记录 start；可核对写入由文件端口
      // 在「快照之后、写盘之前」调用 bindEffectStart 记录（见 file-port 的 beforeWrite）。
      if (effectHandle !== undefined && semantics === 'opaque' && !effectStarted) {
        try {
          await effectHandle.start()
          effectStarted = true
        } catch (error) {
          options.onToolCall?.({
            name: call.name,
            sensitivity: tool.sensitivity ?? 'safe',
            isError: true,
          })
          return {
            content: `副作用账本写入失败，未执行工具 "${tool.name}"：${errorMessage(error)}`,
            summary: '副作用账本写入失败，未执行',
            state: 'error',
          }
        }
      }
      let result: ToolResult
      try {
        result = await invoke()
      } catch (error) {
        // 工具抛错 / 超时：若已开始（或不可确认副作用已发起），无法证明未生效 → 只记待核对，
        // 不能先记 result(false)：那等于断言「执行失败且未生效」，超时/取消时并不成立。
        if (effectHandle !== undefined) {
          try {
            if (effectStarted) {
              await effectHandle.markUnknown()
            }
          } catch {
            options.effects?.onEffectFailure?.({
              tool: tool.name,
              round,
              callId: call.id,
              reason: 'result-write-failed',
            })
          }
        }
        throw error
      }
      const isError = result.isError === true
      options.onToolCall?.({ name: call.name, sensitivity: tool.sensitivity ?? 'safe', isError })
      const retryable = mayRetryToolOnce({
        tool,
        ...(options.tools.sourceOf?.(tool.name) === undefined
          ? {}
          : { source: options.tools.sourceOf?.(tool.name) }),
        isError,
        ...(result.errorKind === undefined ? {} : { errorKind: result.errorKind }),
        ...(result.sideEffects === undefined ? {} : { sideEffects: result.sideEffects }),
        attempt,
        alreadyStarted: effectStarted,
      })
      if (retryable) {
        attempt += 1
        continue
      }
      // 结果落账（可核对写入：已开始则记结果；写失败按待核对回填给模型）
      if (effectHandle !== undefined) {
        if (semantics === 'opaque' || effectStarted) {
          try {
            await effectHandle.finish(!isError, {
              ...(digestOf(result.summary ?? result.content) === undefined
                ? {}
                : { summaryDigest: digestOf(result.summary ?? result.content) }),
              ...(result.effectTargetDigest === undefined
                ? {}
                : { targetDigest: result.effectTargetDigest }),
              ...(result.errorKind === undefined ? {} : { errorKind: result.errorKind }),
            })
          } catch (error) {
            // 结果无法落账：把已开始的步骤标成待核对（reconcile unknown），不能停在 started
            try {
              await effectHandle.markUnknown()
            } catch {
              // 账本本身写不进去时只能靠上面的错误回填让用户知道需要核对
            }
            options.effects?.onEffectFailure?.({
              tool: tool.name,
              round,
              callId: call.id,
              reason: 'result-write-failed',
            })
            // 结果已发生但无法落账：不能当成功交付，提示模型停止并交由用户核对
            return {
              content:
                `工具 "${call.name}" 已执行，但结果记录失败，无法确认结果已持久保存：${errorMessage(error)}。` +
                '请停止重复执行该操作，向用户说明并等待核对。',
              uncertain: true,
              summary: '结果记录失败，需核对',
              state: 'error',
            }
          }
        }
      }

      const raw =
        result.content === ''
          ? isError
            ? result.errorKind === 'permanent'
              ? '工具报告永久性失败但未说明原因；请先检查参数、目标是否存在与权限，不要原样重复调用。'
              : '（工具返回空错误）'
            : '（工具无输出）'
          : result.content
      const resultLimit = Math.max(TOOL_RESULT_MAX_CHARS, tool.maxResultChars ?? 0)
      const content = truncateToolResult(raw, resultLimit)
      const summary = truncate(
        result.summary ?? (isError && result.errorKind === 'permanent' ? `永久错误：${raw}` : raw),
        200,
      )
      return {
        content,
        summary,
        state: isError ? 'error' : 'success',
        // 工具自报的最终子代理快照（仅 `task`）原样带上，随工具卡持久化
        ...(result.subagent === undefined ? {} : { subagent: result.subagent }),
        ...(result.effectTargetDigest === undefined
          ? {}
          : { effectTargetDigest: result.effectTargetDigest }),
        // 工具产出 / 读到的图片（图像工具，docs/06 §25）：失败的调用不回传图片分片 ——
        // `isError` 的结果里带上图片会让模型看到"读失败但图在这儿"的自相矛盾输入
        ...(!isError && result.images !== undefined && result.images.length > 0
          ? { images: result.images }
          : {}),
        ...(!isError && result.displayImages !== undefined && result.displayImages.length > 0
          ? { displayImages: [...result.displayImages] }
          : {}),
      }
    }
  } catch (error) {
    options.onToolCall?.({
      name: call.name,
      sensitivity: tool.sensitivity ?? 'safe',
      isError: true,
    })
    // 超时单独给一句可执行的解释：与「工具坏了」区分开，模型才会拆小任务或换路径，
    // 而不是原样重试同一次调用（重试只会再烧掉一个上限）。
    if (effectStarted)
      return {
        uncertain: true,
        state: 'error',
        summary: '操作中断，需核对',
        content: '操作已经开始，无法确定结果，请先核对。',
      }
    if (error instanceof ToolTimeoutError) {
      const limit = formatDuration(timeoutMs)
      return {
        content:
          `工具 "${call.name}" 本次调用超过 ${limit} 已中止。` +
          '请把任务拆小、缩小读取范围或改用别的路径，不要原样重试同一次调用。',
        summary: `工具执行超时（${limit}）`,
        state: 'error',
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    // 工具抛错不中断循环：以错误文本回填，让模型自行决定下一步
    return {
      content: `工具执行失败：${message}`,
      summary: `工具执行失败：${message}`,
      state: 'error',
    }
  } finally {
    outerSignal?.removeEventListener('abort', onOuterAbort)
  }
}

/** 超时中止的标记错误：与「工具自己抛错」区分开，回填文案因此能说清是哪回事 */
class ToolTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`工具执行超过 ${formatDuration(timeoutMs)} 已中止`)
  }
}

/** 上限的中文读法（回填给模型的文案与卡片摘要共用，避免同一数字两处各拼一遍） */
function formatDuration(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`
  if (ms % 1_000 === 0) return `${ms / 1_000} 秒`
  return `${ms} 毫秒`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 工具未给出预期摘要时的占位：只记工具名摘要，不编造具体文件内容摘要。 */
function pickDigest(value: string | undefined): { expectedDigest?: string } {
  const digest = digestOf(value)
  return digest === undefined ? {} : { expectedDigest: digest }
}

function truncate(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= max ? compact : `${compact.slice(0, max)}…`
}

/** 统一头尾截断：错误信息与堆栈常在尾部，保留头 60% + 尾 40% 并给出明确缺口。 */
export function truncateToolResult(content: string, maxChars: number): string {
  if (maxChars <= 0 || content.length <= maxChars) return content
  const headLength = Math.floor(maxChars * TOOL_RESULT_HEAD_RATIO)
  const tailLength = Math.max(0, maxChars - headLength)
  const omitted = content.length - headLength - tailLength
  return (
    content.slice(0, headLength) +
    `\n\n…（工具结果已截断 ${omitted} 字符；还有更多内容，请缩小范围后重试）…\n\n` +
    (tailLength > 0 ? content.slice(-tailLength) : '')
  )
}
