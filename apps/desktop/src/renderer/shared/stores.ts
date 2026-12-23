/**
 * 渲染层共享状态（Pinia）。
 *
 * 四个方向：
 * - 设置（settings:get / settings:changed）
 * - 模式与引导（mode:* / mode:changed / guide:*）
 * - 窗口可见性（window:* / window:stateChanged）
 * - 自动更新（update:* / update:stateChanged）
 */
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import type { Result } from '@aurora/shared'
import type {
  AppInfo,
  ModeChangedEvent,
  ModeId,
  ModeSummary,
  PerceptionSummary,
  Settings,
  UpdateState,
  WindowName,
  WindowState,
} from '@aurora/shared'
import { deepClone } from '@aurora/shared/utils/object'
import { applyAppearance } from './appearance.js'
import { createLoadGate } from './load-gate.js'

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<Settings | null>(null)
  const appInfo = ref<AppInfo | null>(null)
  const error = ref<string | null>(null)
  const loading = ref(false)

  // 外观跟随（v21 强调色；v32 起连毛玻璃一起）：settings 的每一条落回路径
  // （load / update / reset / bind 推送）都会写 `settings.value`，在这里统一应用，
  // 四个窗口无需各接一遍。明暗档位不在这里 —— 它落在主进程的 nativeTheme（见 appearance.ts）。
  watch(settings, (next) => applyAppearance(next?.appearance), { immediate: true })

  // 「首读不许盖掉更晚的广播」的序号闸门：理由见 `load-gate.ts` 头注释
  //（启动期先 load 再 bind 会永久丢掉落在两者之间的 settings:changed）。
  const loadGate = createLoadGate()

  async function load(): Promise<void> {
    loading.value = true
    error.value = null
    // 快照必须在**发起读取之前**取：读取期间到达的推送要么属于"更新"，要么就是本次的病态窗口
    const mark = loadGate.snapshot()
    const [settingsResult, infoResult] = await Promise.all([
      window.aurora.settings.get(),
      window.aurora.app.getInfo(),
    ])
    // 首读期间收到过推送 → 放弃这份可能更旧的快照（推送的载荷同样是主进程的权威全量设置）
    loadGate.write(mark, settingsResult, (result) => {
      if (result.ok) settings.value = result.value
    })
    if (settingsResult.ok !== true) error.value = settingsResult.message
    if (infoResult.ok) appInfo.value = infoResult.value
    loading.value = false
  }

  async function update(
    patch: Parameters<typeof window.aurora.settings.update>[0],
  ): Promise<boolean> {
    // `deepClone` 而不是直接发：`ipcRenderer.invoke` 用结构化克隆传参，**Proxy 不可克隆**。
    // 设置页的 patch 由 `{ ...settings.value.modes }` 这类展开构造，嵌套子对象仍是 Vue 的
    // reactive Proxy → 整次保存会以 DataCloneError 静默失败（既不写盘也不报错，实测踩过）。
    // `deepClone` 内部先试 structuredClone、失败回落 JSON，正好把 Proxy 变成纯数据。
    const result = await window.aurora.settings.update(deepClone(patch))
    if (result.ok) {
      settings.value = result.value
      error.value = null
      return true
    }
    error.value = result.message
    return false
  }

  async function reset(): Promise<boolean> {
    const result = await window.aurora.settings.reset()
    if (result.ok) {
      settings.value = result.value
      await refreshAppInfo()
      return true
    }
    error.value = result.message
    return false
  }

  async function setSecrets(entries: Record<string, string>): Promise<boolean> {
    const result = await window.aurora.settings.setSecrets(entries)
    if (result.ok) {
      await load()
      return true
    }
    error.value = result.message
    return false
  }

  async function refreshAppInfo(): Promise<void> {
    const result = await window.aurora.app.getInfo()
    if (result.ok) appInfo.value = result.value
  }

  function bind(): () => void {
    return window.aurora.settings.onChanged((next) => {
      loadGate.onPush()
      settings.value = next
    })
  }

  const needsOnboarding = computed(() => appInfo.value?.needsOnboarding ?? true)
  const cryptoAvailable = computed(() => appInfo.value?.cryptoAvailable ?? true)
  const activeProvider = computed(() => {
    const current = settings.value
    if (!current || current.llm.active === '') return null
    const provider = current.llm.providers[current.llm.active]
    return provider ? { id: current.llm.active, ...provider } : null
  })

  return {
    settings,
    appInfo,
    error,
    loading,
    load,
    update,
    reset,
    setSecrets,
    refreshAppInfo,
    bind,
    needsOnboarding,
    cryptoAvailable,
    activeProvider,
  }
})

export const useModeStore = defineStore('modes', () => {
  const modes = ref<ModeSummary[]>([])
  const error = ref<string | null>(null)

  /**
   * 「首读不许盖掉更晚的广播」的序号闸门（2026-10-10，配 `bootstrap.ts` 的
   * 「先订阅、再加载」）。理由见 `load-gate.ts` 头注释：
   *
   * 启动期先 `load()` 再 `bind()` 会**永久丢掉**落在两者之间的 `mode:changed`
   *（`load()` 拿到的是「切换前」的快照，丢失的广播不会再补）→ 主进程当前模式已是新值、
   * 渲染层却永久停在旧值；而 `mode.set` 在「主进程已是目标值」时是 no-op
   *（`packages/modes/src/manager.ts` 相同 id 提前 return、不 emit）→ 面板自己永远回不来。
   * 改成先订阅之后，`load()` 的应答可能比广播**更晚**返回，所以首读期间收到过推送时
   * 放弃这次写值（推送的载荷同样是主进程的权威全量状态，而且比这份快照新）。
   */
  const loadGate = createLoadGate()

  async function load(): Promise<void> {
    const mark = loadGate.snapshot()
    const result = await window.aurora.mode.list()
    loadGate.write(mark, result, (value) => {
      if (value.ok) modes.value = value.value
    })
    if (result.ok !== true) error.value = result.message
  }

  async function setCurrent(id: ModeId): Promise<boolean> {
    const result = await window.aurora.mode.set(id)
    if (result.ok) {
      modes.value = result.value
      error.value = null
      return true
    }
    error.value = result.message
    return false
  }

  async function resetGuide(id: ModeId): Promise<void> {
    const result = await window.aurora.mode.resetGuide(id)
    if (result.ok) modes.value = result.value
  }

  async function completeGuide(id: ModeId): Promise<void> {
    const result = await window.aurora.mode.completeGuide(id)
    if (result.ok) modes.value = result.value
  }

  function bind(): () => void {
    return window.aurora.mode.onChanged((event: ModeChangedEvent) => {
      loadGate.onPush()
      modes.value = event.modes
    })
  }

  const current = computed(() => modes.value.find((mode) => mode.active) ?? null)
  const needsGuide = computed(() => current.value !== null && !current.value.guideCompleted)

  return { modes, error, load, setCurrent, resetGuide, completeGuide, bind, current, needsGuide }
})

export const useWindowStore = defineStore('windows', () => {
  const state = ref<WindowState>({ visible: {}, primary: null })

  async function load(): Promise<void> {
    const result = await window.aurora.window.getState()
    if (result.ok) state.value = result.value
  }

  async function show(name: WindowName): Promise<void> {
    const result = await window.aurora.window.show(name)
    if (result.ok) state.value = result.value
  }

  async function hide(name: WindowName): Promise<void> {
    const result = await window.aurora.window.hide(name)
    if (result.ok) state.value = result.value
  }

  async function toggle(name: WindowName): Promise<void> {
    const result = await window.aurora.window.toggle(name)
    if (result.ok) state.value = result.value
  }

  async function showChat(): Promise<void> {
    const result = await window.aurora.window.showChat()
    if (result.ok) state.value = result.value
  }

  /** 提示条收起态（8px 竖条）/ 展开态（面板）切换（docs/07 §2.2） */
  async function setEdgeBarExpanded(expanded: boolean): Promise<void> {
    const result = await window.aurora.window.setEdgeBarExpanded(expanded)
    if (result.ok) state.value = result.value
  }

  /** Windows 式标题栏：真最小化进任务栏（chat / 设置可用） */
  async function minimize(name: WindowName): Promise<void> {
    const result = await window.aurora.window.minimize(name)
    if (result.ok) state.value = result.value
  }

  /** 切换最大化（标题栏双击 / caption 按钮） */
  async function toggleMaximize(name: WindowName): Promise<void> {
    const result = await window.aurora.window.toggleMaximize(name)
    if (result.ok) state.value = result.value
  }

  function bind(): () => void {
    return window.aurora.window.onStateChanged((next) => {
      state.value = next
    })
  }

  return {
    state,
    load,
    show,
    hide,
    toggle,
    showChat,
    setEdgeBarExpanded,
    minimize,
    toggleMaximize,
    bind,
  }
})

export const usePerceptionStore = defineStore('perception', () => {
  const summary = ref<PerceptionSummary | null>(null)

  async function refresh(): Promise<void> {
    const result = await window.aurora.perception.summary()
    if (result.ok) summary.value = result.value
  }

  return { summary, refresh }
})

/** 自动更新状态（docs/09 §5）：设置页与托盘共用同一份状态机快照 */
export const useUpdateStore = defineStore('update', () => {
  const state = ref<UpdateState | null>(null)
  const busy = ref(false)
  const savingAutoCheck = ref(false)
  const error = ref<string | null>(null)

  async function load(): Promise<void> {
    const result = await window.aurora.update.getState()
    if (result.ok) state.value = result.value
  }

  async function run(action: () => Promise<Result<UpdateState>>): Promise<void> {
    busy.value = true
    error.value = null
    try {
      const result = await action()
      if (result.ok) state.value = result.value
      else error.value = result.message
    } finally {
      busy.value = false
    }
  }

  const check = (): Promise<void> => run(() => window.aurora.update.check())
  const download = (): Promise<void> => run(() => window.aurora.update.download())

  /**
   * 自动更新开关：不做前端乐观更新，以主进程「写盘成功 → 状态切换」后的快照为准。
   * 失败时只暴露 error，开关保持旧值。
   */
  async function setAutoCheck(enabled: boolean): Promise<void> {
    if (savingAutoCheck.value) return
    savingAutoCheck.value = true
    error.value = null
    try {
      const result = await window.aurora.update.setAutoCheck(enabled)
      if (result.ok) state.value = result.value
      else error.value = result.message
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      savingAutoCheck.value = false
    }
  }

  async function install(): Promise<void> {
    // 安装会结束当前进程，失败时（未下载完成）返回 false
    const result = await window.aurora.update.install()
    if (!result.ok) error.value = result.message
  }

  function bind(): () => void {
    return window.aurora.update.onStateChanged((next) => {
      const previous = state.value
      // 广播剥离了 releaseNotes / releaseDate：同一状态下的进度 tick 保留已加载的说明；
      // 状态或版本变化时换新快照，由窗口按状态变化重新 getState 拉全量。
      state.value =
        previous !== null &&
        next.status === previous.status &&
        next.availableVersion === previous.availableVersion
          ? { ...previous, ...next }
          : next
      if (next.status === 'error' && next.error !== undefined) error.value = next.error
    })
  }

  /**
   * 更新说明窗口回执（07 §2.2.4）：`ignore` = 忽略此版本，否则按「稍后」记 seen。
   * 成功时主进程会关闭说明窗；返回 false 表示当前没有匹配的可用更新。
   */
  async function ackNotice(ignore: boolean): Promise<boolean> {
    const version = state.value?.availableVersion ?? ''
    if (version === '') return false
    try {
      const result = await window.aurora.update.ackNotice({ version, ignore })
      if (result.ok) return result.value
      error.value = result.message
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
    }
    return false
  }

  return {
    state,
    busy,
    savingAutoCheck,
    error,
    load,
    check,
    download,
    setAutoCheck,
    install,
    bind,
    ackNotice,
  }
})
