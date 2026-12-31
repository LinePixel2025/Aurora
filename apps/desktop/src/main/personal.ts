import { memorySummarizer } from './memory-summary.js'
import { existsSync, readFileSync, renameSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  activityPrompt,
  reviewActivity,
  parseDecision,
  type ActivityAgent,
} from './activity-agent.js'
import { AgentMemory, localTask } from './agent-memory.js'
import type {
  AgentJob,
  AgentMemoryAction,
  ActivityPreferences,
  ActivityReview,
  ActivitySnapshot,
  ManualMemory,
  RecentActivity,
} from '@aurora/shared'
import { ForegroundSampler } from './perception.js'

const windowMs = 30 * 60_000
function bounded(value: unknown, max: number, fallback: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
    ? value
    : fallback
}
function due(last: number, interval: number) {
  return last === 0 || Date.now() < last || Date.now() - last >= interval
}
export function describeActivity(
  app: string,
  title: string,
  at: number,
): RecentActivity | undefined {
  const name = app.toLowerCase().replace(/\.exe$/, '')
  if (!name || /^(aurora|electron|lockapp|logonui|未知应用|idle)$/.test(name)) return
  const entry: RecentActivity = { app: name.slice(0, 64), at }
  if (
    /^(powerpnt|winword|excel|wpp|wps|et|notepad|notepad\+\+|code|cursor|devenv|acrord32|acrobat|sumatrapdf|photoshop|illustrator|blender|typora|obsidian|soffice\.bin)$/.test(
      name,
    )
  ) {
    const match = title.match(
      /^(.+?\.(?:pptx?|ppsx|docx?|xlsx?|csv|wps|dps|et|odt|ods|odp|pdf|txt|md|py|[jt]sx?|vue|json|html|css|cpp|c|cs|java|rs|go|sln|psd|ai|blend))(?=$|\s|[【[])/i,
    )
    if (match?.[1]) entry.file = match[1].split(/[\\/]/).pop()!.slice(-100)
  }
  return entry
}
export class ActivityWindow {
  private items: RecentActivity[] = []
  private previous: RecentActivity | undefined
  switches = 0
  private lastHint = -Infinity
  recent(now: number) {
    this.items = this.items.filter((item) => now - item.at < windowMs)
    return this.items
  }
  observe(item: RecentActivity | undefined, now: number, ready: boolean, threshold = 5) {
    const entries = this.recent(now)
    const prev = this.previous
    this.previous = item
    if (!entries.length) this.switches = 0
    if (!item) return
    const last = entries[0]
    if (last && last.app !== item.app) this.switches++
    if (!prev || !last || last.app !== item.app || last.file !== item.file) {
      entries.unshift(item)
      entries.splice(60)
    }
    if (!ready || this.switches < threshold) return
    this.switches = 0
    return entries[0]
  }
  isCurrent(entry: RecentActivity) {
    return !!this.previous && this.recent(Date.now())[0] === entry
  }
  accept(current: RecentActivity, hint: string, now: number) {
    if (
      now - this.lastHint < 600000 ||
      !this.previous ||
      this.recent(now)[0] !== current ||
      this.items.some((item) => item.suggestion === hint)
    )
      return false
    current.suggestion = hint
    this.lastHint = now
    return true
  }
}
function replaceFile(path: string, text: string) {
  writeFileSync(path + '.tmp', text, 'utf8')
  renameSync(path + '.tmp', path)
}
export class PersonalContext {
  private reviews: ActivityReview[] = []
  private running?: AbortController
  private prefs = {
    agentSuggestions: false,
    memory: false,
    agentMemory: false,
    indexMinutes: 30,
    organizeDays: 15,
    indexedAt: 0,
    organizedAt: 0,
    switchThreshold: 5,
    allowHistory: false,
    allowScreenshot: false,
  }
  private readonly library: AgentMemory
  private maintenanceTimer?: ReturnType<typeof setInterval>
  private indexing?: AbortController
  private foreground?: AbortController
  private consolidating?: Promise<void>
  private lastFrontFailure = 0
  private lastBackFailure = 0
  private summarizer(signal: AbortSignal) {
    return memorySummarizer(this.agent.maintenanceProvider ?? this.agent.provider, signal, () =>
      this.agent.modelError(),
    )
  }
  private consolidate() {
    if (this.paused) return Promise.reject(Error('记忆整理已暂停'))
    if (this.consolidating) return this.consolidating
    const started = Date.now()
    this.foreground = new AbortController()
    const { signal } = this.foreground
    this.consolidating = this.library
      .consolidate(this.summarizer(signal), signal)
      .then(() => {
        signal.throwIfAborted()
        this.update({ organizedAt: started })
        this.lastFrontFailure = 0
      })
      .catch((error) => {
        if (!signal.aborted) this.lastFrontFailure = Date.now()
        throw error
      })
      .finally(() => {
        this.consolidating = undefined
        this.foreground = undefined
      })
    return this.consolidating
  }
  private maintain() {
    if (this.paused) return
    if (
      this.organizing &&
      !this.consolidating &&
      due(this.lastFrontFailure, 3600000) &&
      due(this.prefs.organizedAt, this.prefs.organizeDays * 86400000)
    ) {
      void this.consolidate().catch(() => this.agent.maintenanceError?.('前台记忆整理失败'))
    }
    const interval = this.prefs.indexMinutes * 60000
    if (
      this.agent.indexBackground &&
      !this.indexing &&
      due(this.lastBackFailure, interval) &&
      due(this.prefs.indexedAt, interval)
    ) {
      void this.indexBackground('today').catch(() =>
        this.agent.maintenanceError?.('后台记忆整理失败'),
      )
    }
  }
  async organizeBackground() {
    const result = await this.indexBackground('all')
    if (!result) throw Error('请先启用轻声建议或授权并开启文件分析')
    return result
  }
  private async indexBackground(scope: 'today' | 'all') {
    if (this.paused) throw Error('记忆整理已暂停')
    if (this.indexing) throw Error('后台记忆正在整理，请稍后再试')
    if (!this.agent.indexBackground) throw Error('后台记忆服务暂不可用')
    if (scope === 'all') {
      const problem = this.agent.modelError()
      if (problem) throw Error(problem)
    }
    this.indexing = new AbortController()
    const { signal } = this.indexing
    try {
      const result = await this.agent.indexBackground(
        this.prefs.agentSuggestions,
        this.summarizer(signal),
        signal,
        scope,
      )
      signal.throwIfAborted()
      if (result && (scope === 'today' || result.notes > 0)) {
        this.update({ indexedAt: Date.now() })
        this.lastBackFailure = 0
      }
      return result
    } catch (error) {
      if (signal.aborted) throw Error('后台记忆整理已取消')
      if (scope === 'today') this.lastBackFailure = Date.now()
      throw error
    } finally {
      this.indexing = undefined
    }
  }
  get organizing() {
    return this.prefs.agentMemory
  }
  async agentMemory(action?: AgentMemoryAction) {
    if (action !== undefined) {
      if (action && 'enabled' in action && typeof action.enabled === 'boolean') {
        this.update({ agentMemory: action.enabled })
        if (!action.enabled) {
          this.foreground?.abort()
          this.library.cancel()
        } else this.maintain()
      } else if (action && 'organizeDays' in action) {
        if (!bounded(action.organizeDays, 365, 0)) throw Error('整理周期须为 1 至 365 天的整数')
        this.update({ organizeDays: action.organizeDays })
        this.maintain()
      } else if (action && 'organizeNow' in action && action.organizeNow === true) {
        await this.consolidate()
      } else if (
        action &&
        'editId' in action &&
        typeof action.editId === 'string' &&
        typeof action.text === 'string'
      ) {
        this.foreground?.abort()
        await this.library.edit(action.editId, action.text)
      } else if (action && 'deleteId' in action && typeof action.deleteId === 'string') {
        this.library.cancel()
        this.foreground?.abort()
        await this.library.remove(action.deleteId)
      } else throw Error('无效的记忆操作')
    }
    const entries = await this.library.list()
    return {
      enabled: this.organizing,
      entries,
      organizedAt: this.prefs.organizedAt,
      organizeDays: this.prefs.organizeDays,
    }
  }
  async taskPrompt(
    sessionId: string,
    origin: string,
    projectId?: string,
    query = '',
    stillAllowed?: () => Promise<boolean>,
  ) {
    if (!this.organizing || !localTask(sessionId, origin)) return
    const recalled = await this.library.recall(projectId, query).catch(() => undefined)
    if (
      recalled &&
      (stillAllowed === undefined || (await stillAllowed())) &&
      this.organizing &&
      this.library.isCurrent(recalled.revision)
    ) {
      return recalled
    }
  }
  organize(job: AgentJob, answer: string, projectId?: string) {
    if (this.organizing) return this.library.organize(job, answer, projectId, this.agent.provider)
  }
  configure(patch: Partial<ActivityPreferences>) {
    if (!patch || typeof patch !== 'object') throw Error('无效的感知设置')
    const { switchThreshold, allowScreenshot, allowHistory, indexMinutes } = patch
    if (indexMinutes !== undefined && !bounded(indexMinutes, 1440, 0))
      throw Error('整理间隔须为 1 至 1440 分钟的整数')
    if (
      switchThreshold !== undefined &&
      (!Number.isInteger(switchThreshold) || switchThreshold < 1 || switchThreshold > 50)
    )
      throw Error('切换次数须为 1 至 50 的整数')
    for (const v of [allowScreenshot, allowHistory])
      if (v !== undefined && typeof v !== 'boolean') throw Error('无效的感知授权')
    this.update({
      indexMinutes: indexMinutes ?? this.prefs.indexMinutes,
      switchThreshold: switchThreshold ?? this.prefs.switchThreshold,
      allowHistory: allowHistory ?? this.prefs.allowHistory,
      allowScreenshot: allowScreenshot ?? this.prefs.allowScreenshot,
    })
    if (
      switchThreshold !== undefined ||
      allowScreenshot !== undefined ||
      allowHistory !== undefined
    )
      this.running?.abort()
    if (indexMinutes !== undefined) this.maintain()
    return this.snapshot()
  }
  private readonly config: string
  private readonly file: string
  private activityWindow = new ActivityWindow()
  private timer?: ReturnType<typeof setInterval>
  private unavailable = false
  private readonly sampler = new ForegroundSampler()
  private busy = false
  private paused = false
  constructor(
    dir: string,
    private readonly notify: (text: string | null) => void,
    private readonly canNotify: () => boolean,
    private readonly agent: ActivityAgent,
  ) {
    this.library = new AgentMemory(dir)
    this.config = join(dir, 'personal.json')
    this.file = join(dir, 'MEMORY.md')
    if (existsSync(this.config)) {
      try {
        const data = JSON.parse(readFileSync(this.config, 'utf8'))
        this.prefs = {
          agentSuggestions: data.agentSuggestions === true,
          memory: data.memory === true,
          agentMemory: data.agentMemory === true,
          organizeDays: bounded(data.organizeDays, 365, 15),
          indexMinutes: bounded(data.indexMinutes, 1440, 30),
          indexedAt: bounded(data.indexedAt, Number.MAX_SAFE_INTEGER, 0),
          organizedAt: bounded(data.organizedAt, Number.MAX_SAFE_INTEGER, 0),
          allowHistory: data.allowHistory === true,
          allowScreenshot: data.allowScreenshot === true,
          switchThreshold:
            Number.isInteger(data.switchThreshold) &&
            data.switchThreshold >= 1 &&
            data.switchThreshold <= 50
              ? data.switchThreshold
              : 5,
        }
      } catch {
        /* Fail closed. */
      }
    }
  }
  private update(patch: Partial<typeof this.prefs>) {
    const next = { ...this.prefs, ...patch }
    replaceFile(this.config, JSON.stringify(next))
    this.prefs = next
  }
  memory(): ManualMemory {
    if (existsSync(this.file) && statSync(this.file).size > 32000) throw Error('MEMORY.md 文件过大')
    const markdown = existsSync(this.file) ? readFileSync(this.file, 'utf8') : ''
    if (markdown.length > 8000) throw Error('MEMORY.md 超过 8000 字符')
    return { enabled: this.prefs.memory, markdown }
  }
  saveMemory(input: ManualMemory) {
    if (
      typeof input?.enabled !== 'boolean' ||
      typeof input.markdown !== 'string' ||
      input.markdown.length > 8000
    )
      throw Error('记忆最多 8000 字符')
    const content = input.markdown.trim() ? input.markdown : ''
    if (!input.enabled && this.prefs.memory) this.update({ memory: false })
    replaceFile(this.file, content)
    if (input.enabled && !this.prefs.memory) this.update({ memory: true })
    this.running?.abort()
    return this.memory()
  }
  prompt({ sessionId, origin }: { sessionId: string; origin: string }) {
    if (!this.prefs.memory || !localTask(sessionId, origin)) return
    try {
      return this.memory().markdown
    } catch {
      return undefined
    }
  }
  snapshot(): ActivitySnapshot {
    const modelError = this.agent.modelError()
    this.reviews = this.reviews.filter((item) => Date.now() - item.at < windowMs)
    return {
      switches: this.activityWindow.switches,
      indexMinutes: this.prefs.indexMinutes,
      indexedAt: this.prefs.indexedAt,
      switchThreshold: this.prefs.switchThreshold,
      allowHistory: this.prefs.allowHistory,
      allowScreenshot: this.prefs.allowScreenshot,
      visionReady: this.agent.visionReady?.() ?? false,
      reviewing: Boolean(this.running),
      reviews: this.reviews,
      ...(modelError ? { modelError } : {}),
      enabled: this.prefs.agentSuggestions,
      entries: this.activityWindow.recent(Date.now()),
      unavailable: this.unavailable,
    }
  }
  clear() {
    this.running?.abort()
    this.running = undefined
    this.reviews = []
    this.activityWindow = new ActivityWindow()
    this.unavailable = false
    this.notify(null)
    return this.snapshot()
  }
  enable(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw Error('无效的感知设置')
    const problem = enabled && this.agent.modelError()
    if (problem) throw Error(problem)
    if (!enabled) this.indexing?.abort()
    this.update({ agentSuggestions: enabled })
    this.sync(this.paused)
    return this.snapshot()
  }
  sync(paused: boolean) {
    this.paused = paused
    clearInterval(this.timer)
    clearInterval(this.maintenanceTimer)
    if (paused) {
      this.foreground?.abort()
      this.indexing?.abort()
    } else {
      this.maintain()
      this.maintenanceTimer = setInterval(() => this.maintain(), 60000)
      this.maintenanceTimer.unref()
    }
    if (paused || !this.prefs.agentSuggestions) {
      this.sampler.close()
      this.clear()
      return
    }
    this.timer = setInterval(() => void this.tick(), 1000)
    this.timer.unref()
    void this.tick()
  }
  private async tick() {
    if (this.busy) return
    this.busy = true
    const current = this.activityWindow
    try {
      const fg = await this.sampler.sample().catch(() => undefined)
      if (current !== this.activityWindow) return
      this.unavailable = !fg
      const now = Date.now()
      const entry = current.observe(
        fg && describeActivity(fg.app, fg.title, now),
        now,
        !this.running && this.canNotify() && !this.agent.modelError(),
        this.prefs.switchThreshold,
      )
      if (entry) void this.review(current, entry)
    } finally {
      this.busy = false
    }
  }
  private async review(current: ActivityWindow, entry: RecentActivity) {
    const controller = new AbortController()
    this.running = controller
    const timer = setTimeout(() => controller.abort(), 30000)
    const model = this.agent.model()
    const record: ActivityReview = {
      at: Date.now(),
      model,
      request: '',
      response: '',
      outcome: 'error',
      reason: '判断失败，未发送提醒',
    }
    const authorized = () =>
      this.activityWindow === current &&
      !controller.signal.aborted &&
      this.canNotify() &&
      this.agent.model() === model &&
      !this.agent.modelError()
    const valid = () => authorized() && current.isCurrent(entry)
    try {
      const work = await this.agent.work()
      if (!valid()) {
        record.outcome = 'discarded'
        record.reason = '场景已变化或判断已取消'
        return
      }
      const memory = this.prefs.memory ? this.memory().markdown : ''
      const tools = ['memory', 'suggestions']
      if (this.prefs.allowHistory && this.agent.history) tools.push('history')
      if (this.prefs.allowScreenshot && this.agent.visionReady?.() && this.agent.screenshot)
        tools.push('screenshot')
      record.request = activityPrompt(current.recent(Date.now()), work, memory, Date.now(), {
        tools,
        recentMemory: this.agent.memories?.(
          '',
          current
            .recent(Date.now())
            .slice(0, 5)
            .map((item) => item.file ?? '')
            .join(' '),
        ),
        pastSuggestions: this.agent.suggestions?.(''),
      })
      const finished = await reviewActivity(this.agent, record, tools, controller.signal, valid)
      if (!finished || !authorized()) {
        record.outcome = 'discarded'
        record.reason = '场景已变化或判断已取消'
        return
      }
      const decision = parseDecision(record.response)
      record.reason = decision.reason
      if (decision.memory) {
        try {
          if (await this.agent.remember?.(decision.memory, controller.signal))
            record.memory = decision.memory.title
        } catch {
          record.reason += '（行为记忆保存失败）'
        }
      }
      if (!decision.suggestion) record.outcome = 'silent'
      else if (valid() && current.accept(entry, decision.suggestion, Date.now())) {
        record.outcome = 'shown'
        this.notify(decision.suggestion)
        this.agent.rememberHint?.(decision.suggestion)
      } else record.outcome = 'discarded'
    } catch {
      if (controller.signal.aborted) record.reason = '判断已取消或超时'
      else if (record.response) record.reason = '模型回复格式不符合要求'
    } finally {
      clearTimeout(timer)
      if (this.running === controller) {
        this.running = undefined
        this.reviews = [record, ...this.reviews]
          .filter((r) => Date.now() - r.at < windowMs)
          .slice(0, 10)
      }
    }
  }
}
