/**
 * 开发自测（仅 `isDev` 下由主进程调用）。
 *
 * 目的：在**真实 Electron + 真实 preload + 真实 IPC** 上跑一遍关键链路，
 * 覆盖单测覆盖不到的部分（contextBridge 暴露面、sandbox 下的 preload、
 * IPC 序列化、safeStorage 加密落盘、窗口状态机）。
 *
 * 由 `main/index.ts` 在 `AURORA_SMOKE=1` 时通过 `webContents.executeJavaScript` 注入执行，
 * 结果以 `AURORA_SMOKE_RESULT:` 前缀打印到主进程日志。
 */
import { CONFIG_VERSION } from '@aurora/shared'
import { RUN_COMMAND_MARKER } from './smoke-llm.js'

export const SMOKE_FLAG = 'AURORA_SMOKE'
export const SMOKE_RESULT_PREFIX = 'AURORA_SMOKE_RESULT:'
/**
 * 注入到渲染进程执行的自测脚本（字符串形式，避免被打包器当作模块依赖）。
 *
 * `stubBaseUrl` / `stubModel` 由主进程在启动本地桩 LLM 后传入：
 * 对话链路需要一个**离线可断言**的响应源。
 * `watchDir` 是本轮自测的临时感知文件夹——引导步骤必须写回它，
 * 否则会把配置指向开发者的真实目录，破坏隔离且让多次运行互相干扰。
 */
export function smokeScript(
  stubBaseUrl: string,
  stubModel: string,
  watchDir: string,
  pluginDir: string,
  planStubMarker: string,
  planExecutedMarker: string,
  planTitle: string,
  planSubmittedMarker: string,
): string {
  return String.raw`
(async () => {
  const STUB_BASE = ${JSON.stringify(stubBaseUrl)}
  const STUB_MODEL = ${JSON.stringify(stubModel)}
  const WATCH_DIR = ${JSON.stringify(watchDir)}
  // 示例插件目录（仓库 examples/plugins/hello-aurora）：空串 = 找不到，本轮跳过插件断言
  const PLUGIN_DIR = ${JSON.stringify(pluginDir)}
  // 终端工具场景的提问标记（标记之后那一行就是命令）：与桩 LLM 共用同一个常量，避免两处各写一份
  const RUN_COMMAND_MARKER = ${JSON.stringify(RUN_COMMAND_MARKER)}
  // 计划模式场景标记（docs/06 §29）：与桩 LLM / 夹具共用同一份常量
  const PLAN_MARKER = ${JSON.stringify(planStubMarker)}
  const PLAN_EXECUTED_MARKER = ${JSON.stringify(planExecutedMarker)}
  const PLAN_TITLE = ${JSON.stringify(planTitle)}
  const PLAN_SUBMITTED_MARKER = ${JSON.stringify(planSubmittedMarker)}
  // 期望的配置版本由主进程注入（不再写死数字：Schema 升版时这里必须跟着走，否则自测会假 FAIL）
  const EXPECTED_CONFIG_VERSION = ${CONFIG_VERSION}
  const results = []
  const record = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail: String(detail ?? '') })
  const expectOk = (name, result) => {
    if (result && result.ok) return result.value
    record(name, false, result ? result.message : 'result 为 undefined')
    return null
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /** 轮询直到条件满足或超时；返回最后一次读取的值 */
  const waitFor = async (read, done, timeoutMs) => {
    const started = Date.now()
    let value = await read()
    while (!done(value) && Date.now() - started < timeoutMs) {
      await wait(150)
      value = await read()
    }
    return value
  }

  /** 轮询分类流水直到条件满足 */
  const waitForClassification = async (predicate, timeoutMs) => {
    const list = await waitFor(
      async () => {
        const result = await window.aurora.classification.history()
        return result && result.ok ? result.value : []
      },
      predicate,
      timeoutMs,
    )
    return list
  }

  /**
   * 投放文件并等待其被处理。
   *
   * 为什么要重试：Windows 上「同名文件被移走后又写回原路径」时，
   * chokidar 的 awaitWriteFinish 轮询偶发漏掉这次 add（已用真实 chokidar + FS 探针
   * 确认 re-add 本身会被上报，因此这是事件时序问题而非监听缺陷）。
   * 真实用户重复拖入也会自然重试，所以这里做**有界重试**并回报尝试次数，
   * 而不是靠拉长超时把偶发失败盖过去。
   */
  const dropAndWait = async (fileName, content, predicate, timeoutMs) => {
    let list = []
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const dropped = await window.aurora.app.smokeDropFile({ fileName, content })
      if (!dropped || !dropped.ok) {
        return { list, attempts: attempt, error: dropped ? dropped.message : 'drop 失败' }
      }
      list = await waitForClassification(predicate, timeoutMs)
      if (predicate(list)) return { list, attempts: attempt }
    }
    return { list, attempts: 3 }
  }

  /** 轮询自测诊断（仅 AURORA_SMOKE=1 可用）直到课前提醒触发过 */
  const waitForPreClass = async (timeoutMs) => {
    const diagnostics = await waitFor(
      async () => {
        const result = await window.aurora.app.getSmokeDiagnostics()
        return result && result.ok ? result.value : { enabled: false }
      },
      (value) => Array.isArray(value.preClassFired) && value.preClassFired.length > 0,
      timeoutMs,
    )
    return diagnostics && diagnostics.preClassFired ? diagnostics.preClassFired[0] : null
  }

  /** 渲染层任何路径都不得看到密文或明文（docs/08 §1.1 的 apiKeySet / envSet 约定） */
  const PLAINTEXT_MARKER = 'sk-smoke-plaintext-marker'
  const assertNoSecretLeak = (name, payload) => {
    const json = JSON.stringify(payload)
    const leakedCipher = /"apiKeyEnc"\s*:\s*"[^"]+"/.test(json)
    const leakedEnv = /"envEnc"\s*:\s*\{[^}]+\}/.test(json)
    const leakedPlain = json.includes(PLAINTEXT_MARKER)
    record(name, !leakedCipher && !leakedEnv && !leakedPlain, leakedPlain ? '出现明文' : leakedCipher || leakedEnv ? '出现密文' : '无密文/明文')
  }

  if (!window.aurora) {
    return { fatal: 'window.aurora 未暴露：preload 加载失败' }
  }

  try {
    // 0. 广播脱敏：订阅 settings:changed，确保推送路径同样不泄漏凭据
    const changedPayloads = []
    const offChanged = window.aurora.settings.onChanged((next) => changedPayloads.push(next))

    // 1. 应用信息
    const info = expectOk('app.getInfo', await window.aurora.app.getInfo())
    if (info) {
      record('app.getInfo.platform', typeof info.platform === 'string' && info.platform.length > 0, info.platform)
      record('app.getInfo.cryptoAvailable', info.cryptoAvailable === true, String(info.cryptoAvailable))
      record('app.getInfo.userDataDir 已隔离', /(Aurora|aurora-smoke-)/i.test(info.userDataDir), info.userDataDir)
    }

    // 2. 配置读写（IPC 层）
    const settings = expectOk('settings.get', await window.aurora.settings.get())
    if (settings) {
      record('settings.get.version', settings.version === EXPECTED_CONFIG_VERSION, String(settings.version))
      // 自测前置把科目裁剪为「数学 / 物理 / 语文」，断言随之对齐（不再是九科模板）
      record('settings.get 科目列表已就绪', settings.modes.classroom.subjects.length === 3, String(settings.modes.classroom.subjects.length))
      record('settings.get 不回传密文', settings.llm.providers === undefined || Object.values(settings.llm.providers).every((p) => p.apiKeyEnc === ''), 'apiKeyEnc 已清空')
      assertNoSecretLeak('settings.get 无凭据字段', settings)
    }

    // 2.1 外观四件套（v32 三件套 + v33 流光开关，docs/07 §5.1）：默认值 + 「改完即时生效」的**真链路**。
    //     主题档位走 settings:update → 主进程 nativeTheme.themeSource → 渲染层
    //     prefers-color-scheme；毛玻璃走 settings:changed → 文档根 data-glass → theme.css 令牌降级；
    //     流光开关走 settings:update → 主进程 shouldShowAwarenessGlow 的闸门 → awareness:status
    //     的 glowEnabled（渲染层与主进程读同一份配置）。
    //     三条都**必须还原**：后面的用例不该看到被这一节改过的外观（截图与探针同样依赖默认档）。
    //     注意本段在 String.raw 里：不用反引号、不用带反斜杠的正则。
    if (settings) {
      record('appearance 默认主题为跟随系统', settings.appearance && settings.appearance.theme === 'system', String(settings.appearance && settings.appearance.theme))
      record('appearance 默认开启毛玻璃', settings.appearance && settings.appearance.glass === true, String(settings.appearance && settings.appearance.glass))
      record('appearance 默认开启流光特效', settings.appearance && settings.appearance.awarenessGlow === true, String(settings.appearance && settings.appearance.awarenessGlow))
    }

    // 原生材质降级（2026-11-18）：Win10 没有 DWM Acrylic，Electron 在 Win11 22H2 以下
    // 对 setBackgroundMaterial 静默 no-op。判据必须先在主进程按 build 门控 —— 非 Win11
    // 不得把窗口记成「已挂材质」；渲染层同时把 data-glass 压成 off，否则半透明面板
    // 会叠在无模糊的透明窗口上（提示条直接裸漏桌面）。
    {
      const smokeDiag = await window.aurora.app.getSmokeDiagnostics()
      const nativeGlass = smokeDiag && smokeDiag.ok === true ? smokeDiag.value.nativeGlass : undefined
      record(
        '原生材质状态与系统版本一致（非 Win11 不得标记 Acrylic）',
        Boolean(nativeGlass) && (nativeGlass.supported ? nativeGlass.windows.indexOf('chat') !== -1 : nativeGlass.windows.length === 0),
        nativeGlass ? JSON.stringify(nativeGlass) : '无诊断',
      )
      record(
        'data-glass 与原生材质可用性一致',
        document.documentElement.getAttribute('data-glass') === (nativeGlass && nativeGlass.supported ? 'on' : 'off'),
        String(document.documentElement.getAttribute('data-glass')),
      )
    }

    const waitColorScheme = async (mode) => {
      const hit = await waitFor(
        async () => (window.matchMedia && window.matchMedia('(prefers-color-scheme: ' + mode + ')').matches ? mode : ''),
        (value) => value === mode,
        3000,
      )
      return hit === mode
    }

    const darkApplied = expectOk('settings.update(appearance.theme=dark)', await window.aurora.settings.update({ appearance: { theme: 'dark' } }))
    record('切暗色后 prefers-color-scheme 变为 dark', await waitColorScheme('dark'), darkApplied ? darkApplied.appearance.theme : '')
    const lightApplied = expectOk('settings.update(appearance.theme=light)', await window.aurora.settings.update({ appearance: { theme: 'light' } }))
    record('切亮色后 prefers-color-scheme 变为 light', await waitColorScheme('light'), lightApplied ? lightApplied.appearance.theme : '')

    expectOk('settings.update(appearance.glass=false)', await window.aurora.settings.update({ appearance: { glass: false } }))
    // 毛玻璃与主题一样走异步 settings:changed 广播回写 data-glass，必须 waitFor 等回执落 DOM。
    await waitFor(() => document.documentElement.getAttribute('data-glass'), (value) => value === 'off', 3000)
    const glassMark = document.documentElement.getAttribute('data-glass')
    record('关闭毛玻璃后文档根标记为 off', glassMark === 'off', String(glassMark))
    await waitFor(() => getComputedStyle(document.documentElement).getPropertyValue('--glass-filter').trim(), (value) => value === 'none', 2000)
    const glassFilter = getComputedStyle(document.documentElement).getPropertyValue('--glass-filter').trim()
    record('关闭毛玻璃后玻璃滤镜令牌降级为 none', glassFilter === 'none', glassFilter)

    // 原生材质那半（Acrylic 卸没卸）渲染层读不到，由截图工具的原生断言覆盖（capture.ts nativeGlassCheck）。
    expectOk('settings.update(appearance.awarenessGlow=false)', await window.aurora.settings.update({ appearance: { awarenessGlow: false } }))
    const glowOff = await window.aurora.awareness.status()
    record('关闭流光后 awareness.status 回报 glowEnabled=false', glowOff && glowOff.ok === true && glowOff.value.glowEnabled === false, glowOff && glowOff.ok ? String(glowOff.value.glowEnabled) : glowOff ? glowOff.message : '无结果')
    // 流光浮层本身原生窗口的显隐归主进程（渲染层读不到），这里只断言配置→状态的这一段真链路；
    // 「窗口真的不显示」由 awareness-glow.test.ts 的可见性单测 + 截图工具的原生矩形断言覆盖。
    expectOk('settings.update(appearance.awarenessGlow=true)', await window.aurora.settings.update({ appearance: { awarenessGlow: true } }))
    const glowOn = await window.aurora.awareness.status()
    record('重新开启流光后 glowEnabled 恢复 true', glowOn && glowOn.ok === true && glowOn.value.glowEnabled === true, glowOn && glowOn.ok ? String(glowOn.value.glowEnabled) : glowOn ? glowOn.message : '无结果')

    const appearanceRestored = expectOk('settings.update(appearance 还原)', await window.aurora.settings.update({ appearance: { theme: 'system', glass: true, awarenessGlow: true } }))
    record('外观已还原（主题跟随系统 / 毛玻璃开 / 流光开）', Boolean(appearanceRestored) && appearanceRestored.appearance.theme === 'system' && appearanceRestored.appearance.glass === true && appearanceRestored.appearance.awarenessGlow === true && document.documentElement.getAttribute('data-glass') === 'on', appearanceRestored ? JSON.stringify(appearanceRestored.appearance) : '')

    // 2.2 流光提醒（2026-10-24，docs/07 §2.2.3）：独立于系统通知与 ClassIsland 提醒的第三条通道。
    //     真实来源（Agent 工具 / 插件 / 提问）都不适合当自测触发器，因此走 app:smokeBanner
    //     这个仅开发自测的口子；断言的是「默认不显示 → show 后两扇窗真的可见 → dismiss 后都不可见」
    //     这一段真链路（窗口可见性渲染层读不到，只能由主进程诊断回报）。
    {
      const readBanner = async () => {
        const result = await window.aurora.app.getSmokeDiagnostics()
        return result && result.ok ? result.value.banner : undefined
      }
      const before = await readBanner()
      record('流光提醒默认不显示', before !== undefined && before.visible === false && before.cardVisible === false && before.glowVisible === false, JSON.stringify(before))

      const shown = await window.aurora.app.smokeBanner('show')
      const shownDiag = shown && shown.ok ? shown.value : undefined
      const visible = await waitFor(
        readBanner,
        (value) => Boolean(value && value.visible === true && value.cardVisible === true && value.glowVisible === true),
        4000,
      )
      record('smokeBanner(show) 后卡片窗与光带窗都可见', Boolean(visible && visible.visible === true && visible.cardVisible === true && visible.glowVisible === true), JSON.stringify(visible ?? shownDiag))

      const dismissed = await window.aurora.app.smokeBanner('dismiss')
      const hidden = await waitFor(
        readBanner,
        (value) => Boolean(value && value.visible === false && value.cardVisible === false && value.glowVisible === false),
        4000,
      )
      record('smokeBanner(dismiss) 后两扇窗都不可见', Boolean(hidden && hidden.visible === false && hidden.cardVisible === false && hidden.glowVisible === false), JSON.stringify(hidden ?? (dismissed && dismissed.ok ? dismissed.value : undefined)))
    }

    // 2.3 默认提醒方式（v37，docs/07 §4）：设置页「提醒」的唯一字段。
    //     断言的是**真实路由**：默认系统通知 → 切到流光后 notifications.test 真的落到流光窗口
    //     → 切到不打扰后不投递 → 还原。
    {
      const readChannel = async () => {
        const result = await window.aurora.settings.get()
        return result && result.ok ? result.value.notifications.channel : ''
      }
      const initial = await readChannel()
      record('默认提醒方式为系统通知', initial === 'system', String(initial))

      const invalid = await window.aurora.settings.update({ notifications: { channel: 'bogus' } })
      record('非法的默认提醒方式被拒绝', Boolean(invalid) && invalid.ok === false, invalid ? (invalid.ok ? '意外成功' : invalid.message) : '无结果')

      expectOk('settings.update(notifications.channel=banner)', await window.aurora.settings.update({ notifications: { channel: 'banner' } }))
      const bannerTest = await window.aurora.notifications.test()
      const bannerVisible = await waitFor(
        async () => {
          const result = await window.aurora.app.getSmokeDiagnostics()
          return result && result.ok ? result.value.banner : undefined
        },
        (value) => Boolean(value && value.visible === true && value.cardVisible === true),
        4000,
      )
      const bannerRouteOk = Boolean(bannerTest && bannerTest.ok && bannerTest.value.delivered === true && bannerTest.value.channel === 'banner' && bannerVisible && bannerVisible.cardVisible === true)
      record('默认提醒方式=流光时，试一下真的走流光窗口', bannerRouteOk, JSON.stringify(bannerTest && bannerTest.ok ? bannerTest.value : bannerTest) + ' / ' + JSON.stringify(bannerVisible))
      await window.aurora.app.smokeBanner('dismiss')

      expectOk('settings.update(notifications.channel=off)', await window.aurora.settings.update({ notifications: { channel: 'off' } }))
      const offTest = await window.aurora.notifications.test()
      record('默认提醒方式=不打扰时，试一下不投递', Boolean(offTest) && offTest.ok === true && offTest.value.delivered === false && offTest.value.channel === 'off', offTest && offTest.ok ? JSON.stringify(offTest.value) : (offTest ? offTest.message : '无结果'))

      expectOk('settings.update(notifications 还原)', await window.aurora.settings.update({ notifications: { channel: 'system' } }))
      const restored = await readChannel()
      record('默认提醒方式已还原为系统通知', restored === 'system', String(restored))
    }

    // 2.4 提醒细节（v38，docs/07 §4）：提示音 / 音量 / 朗读 / 卡片大小 / 停留时长。
    //     size 用**原生窗口宽度**证：2026-11-01 起宽度按显示器比例取，写死像素没有意义，
    //     改成「同一台机器上紧凑档 < 宽大档」的分档对比（两档都在合法区间内）。
    //     其余用配置回读 + 非法值拒绝证；sound / speak 的总闸语义由 banner.test.ts 覆盖。
    {
      const details = await window.aurora.settings.get()
      const initial = details && details.ok ? details.value.notifications : undefined
      record(
        '提醒细节默认值（提示音开 / 音量 60 / 朗读开 / 标准卡 / 6 秒）',
        Boolean(initial) && initial.sound === true && initial.volume === 60 && initial.speak === true && initial.size === 'standard' && initial.durationMs === 6000,
        JSON.stringify(initial),
      )

      const invalidVolume = await window.aurora.settings.update({ notifications: { volume: 200 } })
      record('非法音量（200）被拒绝', Boolean(invalidVolume) && invalidVolume.ok === false, invalidVolume ? (invalidVolume.ok ? '意外成功' : invalidVolume.message) : '无结果')

      const readBannerDiag = async () => {
        const result = await window.aurora.app.getSmokeDiagnostics()
        return result && result.ok ? result.value.banner : undefined
      }
      /** 发一条测试提醒并读回卡片窗原生宽度（-1 = 没读到） */
      const measureCardWidth = async () => {
        const test = await window.aurora.notifications.test()
        const diag = await waitFor(
          readBannerDiag,
          (value) => Boolean(value && value.cardVisible === true && typeof value.cardWidth === 'number'),
          4000,
        )
        await window.aurora.app.smokeBanner('dismiss')
        if (!test || test.ok !== true) return -1
        return diag && typeof diag.cardWidth === 'number' ? diag.cardWidth : -1
      }

      expectOk('settings.update(notifications 细节 紧凑档)', await window.aurora.settings.update({
        notifications: { channel: 'banner', sound: false, speak: false, volume: 20, size: 'compact', durationMs: 4000 },
      }))
      const compactWidth = await measureCardWidth()

      expectOk('settings.update(notifications 细节 宽大档)', await window.aurora.settings.update({
        notifications: { channel: 'banner', sound: false, speak: false, volume: 20, size: 'large', durationMs: 4000 },
      }))
      const largeWidth = await measureCardWidth()

      // v40 三档差异拉开：紧凑卡宽 400–560 + 两侧各 12px 外边距（无边框窗口可能多出几个像素，±6 容差）；
      // 宽大档 800–1400 + 24，只做上限 + 「明显比紧凑宽」的相对判据 —— 小屏上会被 displayWidth - 40 压住。
      record(
        '弹窗大小分档真的生效（紧凑 < 宽大，且都在合法区间）',
        compactWidth >= 418 && compactWidth <= 590 && largeWidth <= 1430 && largeWidth >= compactWidth + 120,
        'compact=' + String(compactWidth) + ' large=' + String(largeWidth),
      )

      expectOk('settings.update(notifications 细节还原)', await window.aurora.settings.update({
        notifications: { channel: 'system', sound: true, speak: true, volume: 60, size: 'standard', durationMs: 6000 },
      }))
      const restoredDetails = await window.aurora.settings.get()
      const back = restoredDetails && restoredDetails.ok ? restoredDetails.value.notifications : undefined
      record(
        '提醒细节已还原（提示音开 / 音量 60 / 标准卡 / 6 秒）',
        Boolean(back) && back.sound === true && back.volume === 60 && back.size === 'standard' && back.durationMs === 6000 && back.channel === 'system',
        JSON.stringify(back),
      )
    }

    // 2.4.1 自定义提示音（v42，docs/07 §2.2.3 R4）：readSound 只读设置里那条路径 ——
    //       未配置回 null；不支持的格式 / 缺失文件如实拒绝（渲染层据此回落 / 报错）。
    //       合法文件的读取正路由 notification-sound.test.ts 用真实临时文件覆盖。
    {
      const unset = await window.aurora.notifications.readSound()
      record(
        '自定义提示音未配置回 null（走默认合成音）',
        Boolean(unset) && unset.ok === true && unset.value === null,
        JSON.stringify(unset),
      )

      expectOk('settings.update(customSoundPath 不支持的格式)', await window.aurora.settings.update({
        notifications: { customSoundPath: 'C:/aurora-smoke-not-exist/ring.txt' },
      }))
      const badExt = await window.aurora.notifications.readSound()
      record(
        '不支持的音频格式被拒绝（扩展名白名单）',
        Boolean(badExt) && badExt.ok === false && badExt.message.includes('不支持的音频格式'),
        JSON.stringify(badExt),
      )

      expectOk('settings.update(customSoundPath 缺失的 wav)', await window.aurora.settings.update({
        notifications: { customSoundPath: 'C:/aurora-smoke-not-exist/ring.wav' },
      }))
      const missing = await window.aurora.notifications.readSound()
      record(
        '缺失的提示音文件被拒绝（提示重新选择）',
        Boolean(missing) && missing.ok === false && missing.message.includes('不存在或已被移动'),
        JSON.stringify(missing),
      )

      expectOk('settings.update(customSoundPath 还原为空)', await window.aurora.settings.update({
        notifications: { customSoundPath: '' },
      }))
      const restoredSound = await window.aurora.notifications.readSound()
      record(
        '自定义提示音已还原（重新回 null）',
        Boolean(restoredSound) && restoredSound.ok === true && restoredSound.value === null,
        JSON.stringify(restoredSound),
      )
    }

    // 2.5 智慧提醒（v40，docs/07 §4）：免打扰期抑制入队 → 窗口结束结算出汇总卡片。
    //     自测环境没有可用模型，总结走纯文本回落 —— 恰好覆盖回落分支（不丢提醒）。
    //     通道切到流光，用原生卡片窗可见性证明「摘要真的弹出来了」。
    {
      const initialSmart = await window.aurora.settings.get()
      const smartBefore = initialSmart && initialSmart.ok ? initialSmart.value.notifications : undefined
      record(
        '智慧提醒默认值（全关，行为与上一版本一致）',
        Boolean(smartBefore) && smartBefore.smartEnabled === false && smartBefore.smartWindow === null && smartBefore.smartDuringClass === false && smartBefore.smartSummarize === true && smartBefore.smartDelayMinutes === 0,
        JSON.stringify(smartBefore),
      )

      const readSmartDiag = async () => {
        const result = await window.aurora.app.getSmokeDiagnostics()
        return result && result.ok ? result.value.smartReminder : undefined
      }
      const readCardDiag = async () => {
        const result = await window.aurora.app.getSmokeDiagnostics()
        return result && result.ok ? result.value.banner : undefined
      }

      const now = new Date()
      const armedDate = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
      expectOk('settings.update(智慧提醒开启 + 全天免打扰窗口 + 流光通道)', await window.aurora.settings.update({
        notifications: {
          channel: 'banner', sound: false, speak: false, volume: 20, size: 'standard', durationMs: 6000,
          smartEnabled: true,
          smartWindow: { start: '00:00', end: '23:59', daily: true, armedDate },
          smartDuringClass: false,
          smartSummarize: true,
          smartDelayMinutes: 0,
        },
      }))
      // 主进程订阅了 settings.onChange 并立即评估：抑制状态应当在下一拍就点亮
      const activeDiag = await waitFor(readSmartDiag, (value) => Boolean(value && value.active === true), 4000)
      record('免打扰期生效（诊断 active）', Boolean(activeDiag && activeDiag.active === true), JSON.stringify(activeDiag))

      // 测试提醒（唯一免被去重挡的入口）应当被抑制：入队、不弹卡
      await window.aurora.notifications.test()
      const queuedDiag = await waitFor(readSmartDiag, (value) => Boolean(value && value.queueLength >= 1), 4000)
      record('免打扰期内的提醒被抑制入队（队列 ≥ 1）', Boolean(queuedDiag && queuedDiag.queueLength >= 1), JSON.stringify(queuedDiag))
      const stillHidden = await readCardDiag()
      record('抑制期间卡片不弹（cardVisible = false）', Boolean(stillHidden && stillHidden.cardVisible === false), JSON.stringify(stillHidden))

      // 清空窗口 = 免打扰期结束：立即评估走边沿结算 → 纯文本回落 → 摘要卡片弹出
      expectOk('settings.update(清空免打扰时段)', await window.aurora.settings.update({
        notifications: {
          channel: 'banner', sound: false, speak: false, volume: 20, size: 'standard', durationMs: 6000,
          smartEnabled: true, smartWindow: null, smartDuringClass: false, smartSummarize: true, smartDelayMinutes: 0,
        },
      }))
      const settled = await waitFor(
        async () => {
          const [diag, card] = [await readSmartDiag(), await readCardDiag()]
          return diag && diag.digestFired === true && diag.queueLength === 0 && card && card.cardVisible === true ? diag : undefined
        },
        Boolean,
        6000,
      )
      record('免打扰期结束结算出汇总卡片（队列清空 + 卡片可见）', Boolean(settled), JSON.stringify(settled))
      await window.aurora.app.smokeBanner('dismiss')

      // v44 延迟投递：期结束后延迟 10 分钟再结算 —— 到期时刻按「结束时刻 + 当前 delay」live 重算，
      // 因此不用真等 10 分钟：先证明「不投」，再把 delay 改 0 秒级触发结算。
      // 观测元不用 digestFired（前半段已结算过，恒 true），用 queueLength + pendingSettleAt + 卡片可见性。
      expectOk('settings.update(智慧提醒开启 + 全天窗口 + 延迟 10 分钟)', await window.aurora.settings.update({
        notifications: {
          channel: 'banner', sound: false, speak: false, volume: 20, size: 'standard', durationMs: 6000,
          smartEnabled: true,
          smartWindow: { start: '00:00', end: '23:59', daily: true, armedDate },
          smartDuringClass: false,
          smartSummarize: true,
          smartDelayMinutes: 10,
        },
      }))
      await waitFor(readSmartDiag, (value) => Boolean(value && value.active === true), 4000)
      await window.aurora.notifications.test()
      await waitFor(readSmartDiag, (value) => Boolean(value && value.queueLength >= 1), 4000)
      expectOk('settings.update(清空免打扰时段，延迟保持 10 分钟)', await window.aurora.settings.update({
        notifications: {
          channel: 'banner', sound: false, speak: false, volume: 20, size: 'standard', durationMs: 6000,
          smartEnabled: true, smartWindow: null, smartDuringClass: false, smartSummarize: true, smartDelayMinutes: 10,
        },
      }))
      const delayed = await waitFor(
        async () => {
          const [diag, card] = [await readSmartDiag(), await readCardDiag()]
          return diag && typeof diag.pendingSettleAt === 'string' && diag.queueLength >= 1 && card && card.cardVisible === false ? diag : undefined
        },
        Boolean,
        6000,
      )
      record('延迟生效：期结束未立即结算（队列仍在 + 待投时刻已排）', Boolean(delayed), JSON.stringify(delayed))
      // 流光卡片有 3s 去重合并：与上半段那次结算隔开 >3s，不然第二条摘要会被合并不弹卡
      await wait(3200)
      expectOk('settings.update(延迟改 0)', await window.aurora.settings.update({
        notifications: {
          channel: 'banner', sound: false, speak: false, volume: 20, size: 'standard', durationMs: 6000,
          smartEnabled: true, smartWindow: null, smartDuringClass: false, smartSummarize: true, smartDelayMinutes: 0,
        },
      }))
      const delaySettled = await waitFor(
        async () => {
          const [diag, card] = [await readSmartDiag(), await readCardDiag()]
          return diag && diag.queueLength === 0 && card && card.cardVisible === true ? diag : undefined
        },
        Boolean,
        6000,
      )
      record('延迟改 0 立即结算（队列清空 + 卡片可见）', Boolean(delaySettled), JSON.stringify(delaySettled))
      await window.aurora.app.smokeBanner('dismiss')

      expectOk('settings.update(智慧提醒还原)', await window.aurora.settings.update({
        notifications: { channel: 'system', sound: true, speak: true, volume: 60, size: 'standard', durationMs: 6000, smartEnabled: false, smartWindow: null, smartDuringClass: false, smartSummarize: true, smartDelayMinutes: 0 },
      }))
      const smartRestored = await window.aurora.settings.get()
      const smartBack = smartRestored && smartRestored.ok ? smartRestored.value.notifications : undefined
      record(
        '智慧提醒已还原（总开关关 / 窗口空）',
        Boolean(smartBack) && smartBack.smartEnabled === false && smartBack.smartWindow === null,
        JSON.stringify(smartBack),
      )
    }

    // 3. 模型配置由主进程在启动自测前写入（指向本地桩 LLM），这里只做读写/脱敏断言：
    //    若在此处再写一次 baseUrl，会把桩服务地址覆盖成真实服务，导致对话断言失败。
    const update = expectOk('settings.update(llm)', await window.aurora.settings.update({
      llm: {
        active: 'smoke',
        providers: {
          smoke: { type: 'openai-compat', baseUrl: 'https://api.deepseek.com', apiKeyEnc: '', model: 'deepseek-chat', modelParams: { 'deepseek-chat': { reasoningEffort: 'auto', contextWindow: 0, vision: false } } },
        },
      },
    }))
    if (update) record('settings.update 生效', update.llm.active === 'smoke', update.llm.active)
    assertNoSecretLeak('settings.update 回包不含密文', update ?? {})

    const secrets = expectOk('settings.setSecrets', await window.aurora.settings.setSecrets({
      'llm.providers.smoke.apiKey': 'sk-smoke-plaintext-marker',
    }))
    if (secrets) record('setSecrets 已加密落盘', secrets.persisted === true, JSON.stringify(secrets.paths))

    // 写入凭据后应产生一次 settings:changed 广播，推送路径同样不得含密文/明文
    await wait(120)
    record('settings:changed 已推送', changedPayloads.length > 0, 'times=' + changedPayloads.length)
    for (const payload of changedPayloads) assertNoSecretLeak('settings:changed 广播已脱敏', payload)
    offChanged()

    record('hasSecret 可查询', expectOk('settings.hasSecret', await window.aurora.settings.hasSecret('llm.providers.smoke.apiKey')) === true, '')
    record('app.getInfo.needsOnboarding 变为 false', expectOk('app.getInfo#2', await window.aurora.app.getInfo())?.needsOnboarding === false, '')

    // 3.1 全新 provider 路径（设置页「AI 模型」的实际流程）：先更新配置再写凭据，
    //     且第一次更新只带 apiKeyEnc: ''（渲染层永远拿不到密文）。
    //     这条断言覆盖"改模型名 / 新增 provider 会不会把凭据弄丢"。
    const freshProviderId = 'fresh-' + Date.now()
    const freshSave = expectOk('settings.update(全新 provider)', await window.aurora.settings.update({
      llm: {
        active: freshProviderId,
        providers: {
          [freshProviderId]: { type: 'openai-compat', baseUrl: STUB_BASE, apiKeyEnc: '', model: 'fresh-model', modelParams: { 'fresh-model': { reasoningEffort: 'auto', contextWindow: 0, vision: false } } },
        },
      },
    }))
    record(
      '全新 provider 可保存（apiKeyEnc 为空也能过校验）',
      freshSave?.llm?.providers?.[freshProviderId]?.model === 'fresh-model',
      freshSave?.llm?.providers?.[freshProviderId]?.model ?? 'save 失败',
    )
    expectOk('settings.setSecrets(全新 provider)', await window.aurora.settings.setSecrets({
      ['llm.providers.' + freshProviderId + '.apiKey']: 'sk-fresh-marker',
    }))
    record(
      '全新 provider 凭据可读回',
      expectOk('settings.hasSecret#fresh', await window.aurora.settings.hasSecret('llm.providers.' + freshProviderId + '.apiKey')) === true,
      '',
    )
    // 关键回归：改模型名（patch 不含 apiKeyEnc）不得清掉已存凭据
    const rename = expectOk('settings.update(改模型名)', await window.aurora.settings.update({
      llm: {
        active: freshProviderId,
        providers: {
          [freshProviderId]: { type: 'openai-compat', baseUrl: STUB_BASE, model: 'renamed-model', modelParams: { 'renamed-model': { reasoningEffort: 'auto', contextWindow: 0, vision: false } } },
        },
      },
    }))
    record(
      '改模型名后凭据仍在',
      rename?.llm?.providers?.[freshProviderId]?.model === 'renamed-model' &&
        expectOk('settings.hasSecret#rename', await window.aurora.settings.hasSecret('llm.providers.' + freshProviderId + '.apiKey')) === true,
      'model=' + (rename?.llm?.providers?.[freshProviderId]?.model ?? '?'),
    )
    // 关键回归（本轮修）：真实设置页 saveProvider 会把 settings:get 回传的**全量 providers**
    // （每个都带 apiKeyEnc: ''）原样写回去。空串必须被理解为「本次不改凭据」——
    // 主进程 applyPatch 已按这个语义处理（空串不覆盖已存密文）。这里显式带空串回传并断言凭据仍在。
    // 注意：本段在 String.raw 模板字符串里，注释不能出现反引号。
    const emptyCipher = expectOk('settings.update(带空 apiKeyEnc 回传)', await window.aurora.settings.update({
      llm: {
        active: freshProviderId,
        providers: {
          [freshProviderId]: { type: 'openai-compat', baseUrl: STUB_BASE, apiKeyEnc: '', model: 'renamed-model', modelParams: { 'renamed-model': { reasoningEffort: 'auto', contextWindow: 0, vision: false } } },
        },
      },
    }))
    record(
      '带空 apiKeyEnc 回传后凭据仍在',
      emptyCipher?.llm?.providers?.[freshProviderId]?.model === 'renamed-model' &&
        expectOk('settings.hasSecret#emptyCipher', await window.aurora.settings.hasSecret('llm.providers.' + freshProviderId + '.apiKey')) === true,
      'model=' + (emptyCipher?.llm?.providers?.[freshProviderId]?.model ?? '?'),
    )

    // 3.1.3 MCP 凭据保真的同一条真实路径（本轮修）：设置页保存服务器列表时回传的是
    //     settings:get 脱敏过的对象（每个 server 的 envEnc 都是空对象）。空 envEnc 必须被
    //     理解为「本次不改凭据」—— 否则一次「停用 / 删除别的服务器」就会清空全部 MCP 密文。
    //     夹具用 http + enabled:false：hub 对 disabled 服务器不建连，不会真的起进程。
    const mcpServerName = 'smoke-mcp-' + Date.now()
    const mcpSaved = expectOk('settings.update(mcp 新增)', await window.aurora.settings.update({
      mcp: {
        servers: [{
          name: mcpServerName,
          transport: 'http',
          url: 'http://127.0.0.1:9/mcp',
          envEnc: { TOKEN: '' },
          headersEnc: {},
          enabled: false,
        }],
      },
    }))
    record(
      'MCP 服务器可保存（envEnc 占位也能过校验）',
      mcpSaved?.mcp?.servers?.[0]?.name === mcpServerName,
      String(mcpSaved?.mcp?.servers?.[0]?.name ?? 'save 失败'),
    )
    const mcpSecret = expectOk('settings.setSecrets(mcp)', await window.aurora.settings.setSecrets({
      ['mcp.servers.' + mcpServerName + '.env.TOKEN']: 'sk-mcp-plaintext-marker',
    }))
    record(
      'MCP env 已加密落盘',
      mcpSecret?.persisted === true &&
        expectOk('settings.hasSecret#mcp', await window.aurora.settings.hasSecret('mcp.servers.' + mcpServerName + '.env.TOKEN')) === true,
      JSON.stringify(mcpSecret?.paths ?? []),
    )
    // 关键回归：把**脱敏后**的服务器列表原样写回（「停用 / 启用」「删除其它服务器」都走这条）
    const redactedServers = (expectOk('settings.get#mcp', await window.aurora.settings.get())?.mcp?.servers) ?? []
    const resaved = expectOk('settings.update(mcp 原样回传)', await window.aurora.settings.update({ mcp: { servers: redactedServers } }))
    const resavedServer = resaved?.mcp?.servers?.[0] ?? null
    record(
      '带空 envEnc 回传后 MCP 凭据仍在',
      Boolean(resavedServer?.envSet?.indexOf('TOKEN') >= 0) &&
        expectOk('settings.hasSecret#mcpResave', await window.aurora.settings.hasSecret('mcp.servers.' + mcpServerName + '.env.TOKEN')) === true,
      resavedServer ? 'envSet=' + JSON.stringify(resavedServer.envSet) : 'save 失败',
    )
    assertNoSecretLeak('MCP 回包不含密文', resaved ?? {})

    // 3.1.4 删除语义（本轮修）：llm.providers 是 record，「缺项」表达不了删除。
    //     回传一份少了 fresh 的 providers（不带 removedProviders）不得误删它 ——
    //     fresh 的密文还要留到脚本结束后由主进程读盘断言（见 index.ts）。
    const withoutFresh = { ...(emptyCipher?.llm?.providers ?? {}) }
    delete withoutFresh[freshProviderId]
    const notDeleted = expectOk('settings.update(缺项回传)', await window.aurora.settings.update({
      llm: { active: 'smoke', providers: withoutFresh },
    }))
    record(
      '缺项回传不会误删 provider（删除必须显式声明）',
      notDeleted?.llm?.providers?.[freshProviderId] !== undefined &&
        expectOk('settings.hasSecret#notDeleted', await window.aurora.settings.hasSecret('llm.providers.' + freshProviderId + '.apiKey')) === true,
      Object.keys(notDeleted?.llm?.providers ?? {}).join(',') || 'providers 为空',
    )

    // 3.1.5 真删除：显式声明 removedProviders 之后，provider 与它的凭据都必须消失
    //     （旧行为是「provider 还在、密文被 clearSecret 清掉」，本轮修掉）。
    const removeProviderId = 'remove-' + Date.now()
    expectOk('settings.update(建待删 provider)', await window.aurora.settings.update({
      llm: {
        active: 'smoke',
        providers: {
          ...(notDeleted?.llm?.providers ?? {}),
          [removeProviderId]: { type: 'openai-compat', baseUrl: STUB_BASE, apiKeyEnc: '', model: 'remove-me', modelParams: { 'remove-me': { reasoningEffort: 'auto', contextWindow: 0, vision: false } } },
        },
      },
    }))
    expectOk('settings.setSecrets(待删 provider)', await window.aurora.settings.setSecrets({
      ['llm.providers.' + removeProviderId + '.apiKey']: 'sk-remove-marker',
    }))
    const removalPatch = { ...(notDeleted?.llm?.providers ?? {}) }
    delete removalPatch[removeProviderId]
    const removed = expectOk('settings.update(删除 provider)', await window.aurora.settings.update({
      llm: { active: 'smoke', providers: removalPatch, removedProviders: [removeProviderId] },
    }))
    record(
      '删除 provider 真正生效',
      removed?.llm?.providers?.[removeProviderId] === undefined,
      Object.keys(removed?.llm?.providers ?? {}).join(',') || 'providers 为空',
    )
    record(
      '删除 provider 会一并清掉凭据',
      expectOk('settings.hasSecret#removed', await window.aurora.settings.hasSecret('llm.providers.' + removeProviderId + '.apiKey')) === false,
      '',
    )

    // 3.2 凭据保真（可观测性说明）：渲染层看到的 apiKeyEnc 按设计永远是空串
    //     （docs/08 §1.1 脱敏），因此这里只能断言"凭据是否已设置"标记；
    //     密文真实性由下面的 hasSecret 断言覆盖 —— 它走主进程侧 getSecret → decrypt。
    //     注意：本字符串是注入的纯 JS，不能出现 TS 语法（如 as / 非空断言）。
    const smokeAfterWrites = expectOk('settings.get#cipher', await window.aurora.settings.get())
    const smokeProviderSeen = smokeAfterWrites && smokeAfterWrites.llm && smokeAfterWrites.llm.providers
      ? smokeAfterWrites.llm.providers['smoke']
      : null
    record(
      'smoke provider 凭据标记为已设置',
      Boolean(smokeProviderSeen && smokeProviderSeen.apiKeySet),
      JSON.stringify(smokeProviderSeen ?? {}).slice(0, 80),
    )
    record(
      'smoke provider 凭据可查询',
      expectOk('settings.hasSecret#smoke', await window.aurora.settings.hasSecret('llm.providers.smoke.apiKey')) === true,
      '',
    )

    // 3.2 把模型配置指回本地桩服务：对话链路（工具循环）需要一个可断言的响应源。
    //     不要带 apiKeyEnc 字段：显式传空串会把刚写入的密文覆盖掉（凭据解耦于业务字段）。
    const repoint = expectOk('settings.update(llm#stub)', await window.aurora.settings.update({
      llm: {
        active: 'smoke',
        providers: {
          smoke: { type: 'openai-compat', baseUrl: STUB_BASE, model: STUB_MODEL, modelParams: { [STUB_MODEL]: { reasoningEffort: 'auto', contextWindow: 0, vision: false } } },
        },
      },
    }))
    record('模型配置指向本地桩服务', repoint?.llm?.providers?.smoke?.baseUrl === STUB_BASE, repoint?.llm?.providers?.smoke?.baseUrl ?? '')

    // 3.9 Computer Use（v39，docs/06 §28）：默认关闭、开启 + 视觉后能建立授权、停止幂等。
    //     2026-10-31 起授权与「开始操作」分离：start 只建立授权，浮层要等第一次工具调用才出现。
    //     这里只验授权（不启动 PowerShell、不移动鼠标、不建浮层）。
    {
      const before = expectOk('settings.get（Computer Use 前置）', await window.aurora.settings.get())
      const statusBefore = await window.aurora.computerUse.status()
      record(
        'Computer Use 默认关闭',
        statusBefore && statusBefore.ok === true && statusBefore.value.enabled === false && statusBefore.value.active === false,
        statusBefore && statusBefore.ok ? JSON.stringify(statusBefore.value) : statusBefore ? statusBefore.message : '无结果',
      )
      record(
        'Computer Use 默认后端为 powershell（v49）',
        before?.computerUse?.backend === 'powershell',
        String(before?.computerUse?.backend ?? 'missing'),
      )
      const rejected = await window.aurora.computerUse.start({ sessionId: 'main' })
      record(
        'Computer Use 未开启时 start 被拒绝',
        rejected && rejected.ok === false,
        rejected && rejected.ok ? '意外成功' : rejected ? rejected.message : '无结果',
      )
      const provider = before?.llm?.providers?.[before.llm.active]
      const model = provider?.model ?? STUB_MODEL
      const visionOn = await window.aurora.settings.update({
        computerUse: { ...(before?.computerUse ?? {}), enabled: true },
        llm: {
          ...before.llm,
          providers: {
            ...before.llm.providers,
            [before.llm.active]: {
              ...provider,
              modelParams: {
                ...(provider?.modelParams ?? {}),
                [model]: {
                  ...(provider?.modelParams?.[model] ?? { reasoningEffort: 'auto', contextWindow: 0 }),
                  vision: true,
                },
              },
            },
          },
        },
      })
      record(
        'Computer Use 可开启且当前模型视觉已打开',
        visionOn && visionOn.ok === true && visionOn.value.computerUse.enabled === true,
        visionOn && visionOn.ok ? '' : visionOn ? visionOn.message : '无结果',
      )
      const started = await window.aurora.computerUse.start({ sessionId: 'main' })
      record(
        'Computer Use 授权后会话建立、操作前不显示浮层',
        started && started.ok === true && started.value.active === true && started.value.overlay.visible === false,
        started && started.ok ? JSON.stringify(started.value.overlay) : started ? started.message : '无结果',
      )
      const stopped = await window.aurora.computerUse.stop({ sessionId: 'main', reason: 'user' })
      record(
        'Computer Use 停止后会话与浮层收起',
        stopped && stopped.ok === true && stopped.value.active === false && stopped.value.overlay.visible === false,
        stopped && stopped.ok ? JSON.stringify(stopped.value.overlay) : stopped ? stopped.message : '无结果',
      )
      // 还原：后续断言仍按 vision=false / Computer Use 关闭的出厂口径跑
      await window.aurora.settings.update({
        computerUse: { ...(before?.computerUse ?? {}), enabled: false },
        llm: before?.llm,
      })
    }

    // 4. 模式与引导
    const modes = expectOk('mode.list', await window.aurora.mode.list())
    record('mode.list 返回两个模式', Array.isArray(modes) && modes.length === 2, modes ? modes.map((m) => m.id).join(',') : '')
    // 自测前置已配好感知文件夹与科目，因此 classroom 初始即为就绪
    record('classroom 初始就绪（已配置感知文件夹 + 科目）', modes?.find((m) => m.id === 'classroom')?.ready === true, JSON.stringify(modes?.find((m) => m.id === 'classroom')?.readinessHint ?? null))
    record('当前模式为 classroom', modes?.find((m) => m.active)?.id === 'classroom', modes?.find((m) => m.active)?.id ?? '')

    // 注意：这里**不再**切到 work 再切回来。切换 pattern 会触发
    // onDeactivate/onActivate 与监听器重建，而模式引导的前两步本来就会重写
    // 感知文件夹与科目列表（见下方 answers），两者叠加会让 10.x 的分类断言
    // 依赖"引导猜中的路径"，而不是本轮隔离的临时目录。模式切换本身已由
    // manager.test.ts 完整覆盖。

    const session = expectOk('mode.guideStart', await window.aurora.mode.guideStart('classroom'))
    record('引导第一步为 watch-dir', session?.step?.stepId === 'watch-dir', session?.step?.stepId ?? '')
    const badAnswer = expectOk('mode.guideAnswer(空)', await window.aurora.mode.guideAnswer('classroom', '   '))
    record('空答案被拒绝且不推进', typeof badAnswer?.error === 'string' && badAnswer.session.nextIndex === 0, badAnswer?.error ?? '')

    // 引导答案里的感知文件夹必须是**本轮临时目录**（WATCH_DIR），
    // 否则会把配置改到真实目录：既破坏 userData 隔离，也让并发的两次自测互相干扰。
    const answers = [WATCH_DIR, '数学,物理', '默认', '是']
    let last = null
    for (const answer of answers) {
      last = expectOk('mode.guideAnswer(' + answer + ')', await window.aurora.mode.guideAnswer('classroom', answer))
    }
    record('引导走完四步', last?.session?.completed === true, 'nextIndex=' + (last?.session?.nextIndex ?? '?'))
    record('引导写入感知文件夹（仍是隔离目录）', last?.settings?.modes?.classroom?.watchDir === WATCH_DIR, String(last?.settings?.modes?.classroom?.watchDir))
    record('引导写入科目列表', last?.settings?.modes?.classroom?.subjects?.length === 2, String(last?.settings?.modes?.classroom?.subjects?.length))

    const readyList = expectOk('mode.list#3', await window.aurora.mode.list())
    record('classroom 变为就绪', readyList?.find((m) => m.id === 'classroom')?.ready === true, '')
    expectOk('mode.resetGuide', await window.aurora.mode.resetGuide('classroom'))

    // 5. Skill 清单（内置技能会随版本新增，断言名单存在而非硬编码总数）
    const skills = expectOk('skills.list', await window.aurora.skills.list())
    const skillNames = Array.isArray(skills) ? skills.map((s) => s.name) : []
    const requiredSkills = ['file-classify', 'system-status', 'timetable']
    record(
      'skills.list 含全部基础内置技能',
      requiredSkills.every((name) => skillNames.includes(name)),
      skillNames.join(','),
    )

    // 5.1 插件（docs/14）：安装示例 → 工具 / Skill / 命令 → 停用 → 重新启用 → 卸载。
    //     真实走 utilityProcess + RPC + 工具装配，覆盖单测到不了的装配时序。
    if (PLUGIN_DIR !== '') {
      const PLUGIN_ID = 'com.example.hello'
      const installed = expectOk(
        'plugins.install',
        await window.aurora.plugins.install({ kind: 'file', path: PLUGIN_DIR }),
      )
      record('安装返回插件摘要', installed?.id === PLUGIN_ID && installed?.status !== 'error', installed?.status ?? '')

      const readPlugins = async () => {
        const result = await window.aurora.plugins.list()
        return result && result.ok ? result.value : []
      }
      const listAfterInstall = await waitFor(
        readPlugins,
        (list) => list.some((plugin) => plugin.id === PLUGIN_ID && plugin.status === 'ready'),
        15000,
      )
      const hello = Array.isArray(listAfterInstall)
        ? listAfterInstall.find((plugin) => plugin.id === PLUGIN_ID)
        : undefined
      record('插件进程进入 ready', hello?.status === 'ready', hello?.status ?? 'missing')
      record(
        '清单工具进入摘要且默认需确认',
        hello?.tools.some(
          (tool) =>
            tool.fullName === 'plugin.com.example.hello.echo' && tool.sensitivity === 'confirm',
        ) === true,
        JSON.stringify(hello?.tools ?? []),
      )
      record(
        '插件面板、主题与命令进入摘要',
        hello?.panels.some((panel) => panel.id === 'board' && panel.kind === 'schema') === true &&
          hello?.panels.some(
            (panel) => panel.id === 'info' && panel.kind === 'page' && panel.entry === 'ui/page.html',
          ) === true &&
          hello?.themes.some((theme) => theme.id === 'sand') === true,
        JSON.stringify({
          panels: hello?.panels ?? [],
          themes: hello?.themes.map((theme) => theme.id) ?? [],
        }),
      )

      // 声明式面板数据（主进程读 schema 文件 + 调用 invokePanel）
      const panelData = await window.aurora.plugins.panelData({
        pluginId: PLUGIN_ID,
        panelId: 'board',
        method: 'refresh',
      })
      record(
        '声明式面板返回可渲染 schema',
        panelData?.ok === true &&
          Array.isArray(panelData.value?.schema?.nodes) &&
          panelData.value.schema.nodes.length > 0,
        JSON.stringify(panelData).slice(0, 300),
      )

      // 本机用量统计（docs/14 §4.1）：插件经「usage」权限读取 ctx.usage.summary。
      // 走 action 命令而不是面板：声明式面板的 panelData 只回 schema / toast，不回 data。
      const usageCommand = await window.aurora.plugins.runCommand({
        pluginId: PLUGIN_ID,
        name: 'hello-usage',
      })
      const usageSummary =
        usageCommand?.ok === true ? String(usageCommand.value?.summary ?? '') : ''
      record(
        '插件可读取本机用量统计（Token / 生图 / 语音）',
        usageCommand?.ok === true &&
          /最近 7 天：Token \d+（缓存命中 \d+）/.test(usageSummary) &&
          /生图 \d+ 次/.test(usageSummary) &&
          /语音 \d+ 次/.test(usageSummary),
        JSON.stringify(usageCommand).slice(0, 300),
      )

      // 插件主题：改设置后渲染层应把白名单令牌写到 documentElement 上（P3，docs/14 §3.4）
      const themeApplied = await (async () => {
        const settings = await window.aurora.settings.get()
        if (settings?.ok !== true) return 'settings unavailable'
        const updated = await window.aurora.settings.update({
          plugins: {
            ...settings.value.plugins,
            activeTheme: { pluginId: PLUGIN_ID, themeId: 'sand' },
          },
        })
        if (updated?.ok !== true) return 'update failed: ' + JSON.stringify(updated)
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const value = getComputedStyle(document.documentElement)
            .getPropertyValue('--bg-base')
            .trim()
          if (value.toLowerCase() === '#141210') {
            await window.aurora.settings.update({
              plugins: {
                ...settings.value.plugins,
                activeTheme: { pluginId: '', themeId: '' },
              },
            })
            return 'ok'
          }
          await wait(100)
        }
        return 'token not applied'
      })()
      record('插件主题令牌应用到文档', themeApplied === 'ok', themeApplied)

      // 插件事件 → 自动化 → 插件动作（docs/14 §3.5）：先建定义，稍后 /hello-count 触发。
      const pluginAutomation = await window.aurora.automation.save({
        id: '',
        name: '插件联动（自测）',
        enabled: true,
        mode: 'normal',
        trigger: {
          kind: 'plugin-event',
          params: { pluginId: PLUGIN_ID, event: 'count-changed' },
        },
        actions: [
          {
            kind: 'plugin-action',
            params: { pluginId: PLUGIN_ID, action: 'add-count', params: '{}' },
          },
        ],
        createdAt: '',
        updatedAt: '',
      })
      record(
        '插件事件自动化定义可保存',
        pluginAutomation.ok === true,
        JSON.stringify(pluginAutomation),
      )
      const pluginAutomationId = pluginAutomation.ok ? pluginAutomation.value.id : ''

      const pluginSkills = await waitFor(
        async () => {
          const result = await window.aurora.skills.list()
          return result && result.ok ? result.value : []
        },
        (list) => list.some((skill) => skill.name === 'hello-aurora' && skill.source === 'plugin'),
        5000,
      )
      record(
        '插件 Skill 出现在清单',
        Array.isArray(pluginSkills) &&
          pluginSkills.some((skill) => skill.name === 'hello-aurora' && skill.source === 'plugin'),
        JSON.stringify(
          (Array.isArray(pluginSkills) ? pluginSkills : []).map((skill) => skill.name + ':' + skill.source),
        ),
      )

      const promptCommand = await window.aurora.plugins.runCommand({
        pluginId: PLUGIN_ID,
        name: 'hello',
        args: '你好',
      })
      record(
        'prompt 命令返回提示词',
        promptCommand?.ok === true && typeof promptCommand.value?.prompt === 'string' && promptCommand.value.prompt.includes('你好'),
        JSON.stringify(promptCommand),
      )

      const countCommand = await window.aurora.plugins.runCommand({
        pluginId: PLUGIN_ID,
        name: 'hello-count',
      })
      record(
        'action 命令执行并写入插件存储',
        countCommand?.ok === true && String(countCommand.value?.summary ?? '').includes('1'),
        JSON.stringify(countCommand),
      )

      // 小组件（docs/14 §5.3 / §5.4）：声明、摘要与桌面 widget 数据链路
      record(
        '插件小组件进入摘要（桌面 + 提示条）',
        hello?.widgets.some(
          (widget) => widget.id === 'duty-week' && widget.slot === 'desktop' && widget.kind === 'schema',
        ) === true &&
          hello?.widgets.some(
            (widget) => widget.id === 'todo-strip' && widget.slot === 'edge-bar' && widget.kind === 'schema',
          ) === true,
        JSON.stringify((hello?.widgets ?? []).map((widget) => widget.id + ':' + widget.slot)),
      )
      const widgetData = await window.aurora.plugins.widgetData({
        pluginId: PLUGIN_ID,
        widgetId: 'duty-week',
        method: 'refresh',
      })
      record(
        '桌面小组件返回可渲染 schema',
        widgetData?.ok === true &&
          Array.isArray(widgetData.value?.schema?.nodes) &&
          widgetData.value.schema.nodes.length > 0,
        JSON.stringify(widgetData).slice(0, 300),
      )
      const widgetLayout = await window.aurora.plugins.widgetLayout()
      record(
        '桌面小组件布局写入默认位置且默认可见',
        widgetLayout?.ok === true &&
          widgetLayout.value.widgets[PLUGIN_ID + '/duty-week']?.visible === true &&
          (widgetLayout.value.widgets[PLUGIN_ID + '/duty-week']?.width ?? 0) >= 120,
        JSON.stringify(widgetLayout).slice(0, 300),
      )

      // 层级仍应用用户覆盖；旧材质字段保留摘要，但运行态固定为 none
      const dutyWidget = hello?.widgets.find((widget) => widget.id === 'duty-week')
      const readWidgetDiagnostics = async () => {
        const result = await window.aurora.app.getSmokeDiagnostics()
        const list = result?.ok ? (result.value.widgetWindows ?? []) : []
        return list.find(
          (item) => item.pluginId === PLUGIN_ID && item.widgetId === 'duty-week',
        )
      }
      const diagMaterial = await readWidgetDiagnostics()
      record(
        '旧 Acrylic 清单仍显示摘要但桌面材质始终关闭',
        dutyWidget?.windowLevel === 'floating' &&
          dutyWidget?.windowMaterial === 'acrylic' &&
          diagMaterial?.materialActive === false,
        JSON.stringify({ dutyWidget, diagMaterial }),
      )
      const setNormal = await window.aurora.plugins.setWidgetWindowLevel({
        pluginId: PLUGIN_ID,
        widgetId: 'duty-week',
        windowLevel: 'normal',
      })
      await wait(350)
      const layoutNormal = await window.aurora.plugins.widgetLayout()
      const diagNormal = await readWidgetDiagnostics()
      record(
        '桌面小组件层级覆盖写入布局并即时取消置顶',
        setNormal?.ok === true &&
          layoutNormal?.ok === true &&
          layoutNormal.value.widgets[PLUGIN_ID + '/duty-week']?.windowLevelOverride === 'normal' &&
          diagNormal?.effectiveWindowLevel === 'normal' &&
          diagNormal?.alwaysOnTop === false,
        JSON.stringify({ setNormal, layoutNormal, diagNormal }).slice(0, 400),
      )
      const setDesktop = await window.aurora.plugins.setWidgetWindowLevel({
        pluginId: PLUGIN_ID,
        widgetId: 'duty-week',
        windowLevel: 'desktop',
      })
      await wait(700)
      const diagDesktop = await readWidgetDiagnostics()
      record(
        '桌面小组件 desktop 层级保持非置顶',
        setDesktop?.ok === true &&
          diagDesktop?.effectiveWindowLevel === 'desktop' &&
          diagDesktop?.alwaysOnTop === false,
        JSON.stringify({ setDesktop, diagDesktop }).slice(0, 400),
      )
      const resetLevel = await window.aurora.plugins.setWidgetWindowLevel({
        pluginId: PLUGIN_ID,
        widgetId: 'duty-week',
        windowLevel: 'auto',
      })
      await wait(350)
      const diagReset = await readWidgetDiagnostics()
      const layoutReset = await window.aurora.plugins.widgetLayout()
      record(
        '桌面小组件层级清除覆盖后恢复清单置顶',
        resetLevel?.ok === true &&
          layoutReset?.ok === true &&
          layoutReset.value.widgets[PLUGIN_ID + '/duty-week']?.windowLevelOverride === undefined &&
          diagReset?.effectiveWindowLevel === 'floating' &&
          diagReset?.alwaysOnTop === true,
        JSON.stringify({ resetLevel, layoutReset, diagReset }).slice(0, 400),
      )
      // 不可激活 + 固定（2026-10-30）：点击小组件不得把 Aurora 切成前台应用；
      // 固定只锁用户拖动 / 缩放，状态写布局文件的 locked。
      record(
        '桌面小组件窗口不可激活（点击不抢前台）',
        diagReset?.focusable === false,
        JSON.stringify(diagReset).slice(0, 300),
      )
      const lockWidget = await window.aurora.plugins.setWidgetLocked({
        pluginId: PLUGIN_ID,
        widgetId: 'duty-week',
        locked: true,
      })
      await wait(350)
      const layoutLocked = await window.aurora.plugins.widgetLayout()
      const diagLocked = await readWidgetDiagnostics()
      record(
        '固定小组件写入布局并关闭拖动 / 缩放',
        lockWidget?.ok === true &&
          layoutLocked?.ok === true &&
          layoutLocked.value.widgets[PLUGIN_ID + '/duty-week']?.locked === true &&
          diagLocked?.resizable === false,
        JSON.stringify({ lockWidget, layoutLocked, diagLocked }).slice(0, 400),
      )
      const unlockWidget = await window.aurora.plugins.setWidgetLocked({
        pluginId: PLUGIN_ID,
        widgetId: 'duty-week',
        locked: false,
      })
      await wait(350)
      const layoutUnlocked = await window.aurora.plugins.widgetLayout()
      const diagUnlocked = await readWidgetDiagnostics()
      record(
        '取消固定后恢复拖动 / 缩放且布局不再带 locked',
        unlockWidget?.ok === true &&
          layoutUnlocked?.ok === true &&
          layoutUnlocked.value.widgets[PLUGIN_ID + '/duty-week']?.locked === undefined &&
          diagUnlocked?.resizable === true,
        JSON.stringify({ unlockWidget, layoutUnlocked, diagUnlocked }).slice(0, 400),
      )

      // 面板事件推送（docs/14 §5.5）：打开声明式面板 → 插件主动推送 → DOM 不点刷新即更新
      const pushFlow = await (async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
        const click = (selector) => {
          const el = document.querySelector(selector)
          if (el === null) return false
          el.click()
          return true
        }
        if (!click('[data-field="chat.ctx-new-tab"]')) return { ok: false, reason: '新建标签按钮缺失' }
        await wait(250)
        if (!click('[data-field="chat.ctx-new-plugin-com.example.hello.board"]')) {
          return { ok: false, reason: '插件面板菜单项缺失' }
        }
        await wait(300)
        const readCount = () => {
          const values = [...document.querySelectorAll('.plugin-panel .kv-value')].map(
            (node) => node.textContent?.trim() ?? '',
          )
          return values[0] ?? ''
        }
        const before = readCount()
        const pushed = await window.aurora.plugins.runCommand({
          pluginId: PLUGIN_ID,
          name: 'hello-push',
        })
        const deadline = Date.now() + 2000
        let after = before
        while (Date.now() < deadline) {
          after = readCount()
          if (after !== '' && after !== before) break
          await wait(100)
        }
        const closeButton = document.querySelector(
          '.ctx-tab.active [data-field^="chat.ctx-tab-close-"]',
        )
        if (closeButton !== null) closeButton.click()
        await wait(150)
        return {
          ok: pushed?.ok === true && before !== '' && after !== before,
          before,
          after,
          detail: JSON.stringify(pushed),
        }
      })()
      record('面板事件推送后 DOM 无需刷新即更新', pushFlow.ok === true, JSON.stringify(pushFlow))

      if (pluginAutomationId !== '') {
        const pluginRuns = await waitFor(
          async () => {
            const result = await window.aurora.automation.history({
              automationId: pluginAutomationId,
              limit: 5,
            })
            return result && result.ok ? result.value : []
          },
          // 事件投递是异步的（runCommand 先回执、自动化随后跑），等终态再断言
          (runs) =>
            Array.isArray(runs) && runs.length > 0 && runs[0].status !== 'running',
          10000,
        )
        const pluginRun = Array.isArray(pluginRuns) ? pluginRuns[0] : undefined
        record(
          '插件事件触发自动化并执行插件动作',
          pluginRun?.status === 'success' &&
            pluginRun.steps?.some(
              (step) => step.kind === 'plugin-action' && step.ok === true,
            ) === true,
          JSON.stringify(pluginRun ?? null),
        )
        record(
          '插件事件自动化记录事件来源且未自激重入',
          pluginRun?.triggerDetail === '插件事件 ' + PLUGIN_ID + '/count-changed' &&
            Array.isArray(pluginRuns) &&
            pluginRuns.length === 1,
          JSON.stringify(pluginRun?.triggerDetail ?? null) +
            ' runs=' +
            (pluginRuns ? pluginRuns.length : '?'),
        )
        const pluginAutomationRemoved = await window.aurora.automation.delete({
          id: pluginAutomationId,
        })
        record(
          '插件事件自动化定义可删除',
          pluginAutomationRemoved.ok === true,
          JSON.stringify(pluginAutomationRemoved),
        )
      }

      const handled = await window.aurora.chat.send({
        sessionId: 'quick',
        text: '/hello-count',
        origin: 'edge-bar',
      })
      record(
        'chat.send 拦截 action 命令',
        handled?.ok === true && handled.value?.handled !== undefined,
        JSON.stringify(handled),
      )

      const disabled = await window.aurora.plugins.setEnabled({ pluginId: PLUGIN_ID, enabled: false })
      record('停用插件后状态为 disabled', disabled?.ok === true && disabled.value?.status === 'disabled', JSON.stringify(disabled))
      const skillsAfterDisable = await waitFor(
        async () => {
          const result = await window.aurora.skills.list()
          return result && result.ok ? result.value : []
        },
        (list) => !list.some((skill) => skill.name === 'hello-aurora'),
        5000,
      )
      record(
        '停用后插件 Skill 消失',
        Array.isArray(skillsAfterDisable) && !skillsAfterDisable.some((skill) => skill.name === 'hello-aurora'),
        JSON.stringify((Array.isArray(skillsAfterDisable) ? skillsAfterDisable : []).map((skill) => skill.name)),
      )
      const disabledCommand = await window.aurora.plugins.runCommand({ pluginId: PLUGIN_ID, name: 'hello-count' })
      record('停用后命令被拒绝', disabledCommand?.ok === false, JSON.stringify(disabledCommand))

      const enabled = await window.aurora.plugins.setEnabled({ pluginId: PLUGIN_ID, enabled: true })
      record('重新启用成功', enabled?.ok === true && enabled.value?.enabled === true, JSON.stringify(enabled))
      const readyAgain = await waitFor(
        readPlugins,
        (list) => list.some((plugin) => plugin.id === PLUGIN_ID && plugin.status === 'ready'),
        15000,
      )
      record(
        '重新启用后回到 ready',
        Array.isArray(readyAgain) && readyAgain.some((plugin) => plugin.id === PLUGIN_ID && plugin.status === 'ready'),
        JSON.stringify(readyAgain),
      )

      // 插件配置窗口（docs/07 §2.2.2）：设置列表的「配置」按钮走同一条 IPC。
      const configWindow = await window.aurora.plugins.openWindow({ pluginId: PLUGIN_ID })
      record(
        '打开插件配置窗口',
        configWindow?.ok === true && configWindow.value?.visible['plugin-config'] === true,
        JSON.stringify(configWindow),
      )
      await window.aurora.window.hide('plugin-config')

      const removed = await window.aurora.plugins.uninstall({ pluginId: PLUGIN_ID, deleteData: true })
      record('卸载插件成功', removed?.ok === true && removed.value === true, JSON.stringify(removed))
      const afterUninstall = await readPlugins()
      record(
        '卸载后插件从列表消失',
        Array.isArray(afterUninstall) && !afterUninstall.some((plugin) => plugin.id === PLUGIN_ID),
        JSON.stringify(afterUninstall),
      )
    }

    // 6. 系统感知
    const summary = expectOk('perception.summary', await window.aurora.perception.summary())
    record('感知含时间与星期', typeof summary?.localTime === 'string' && typeof summary?.weekday === 'string', JSON.stringify(summary?.unknown ?? []))

    // 7. LLM 连接测试（真实网络；失败也必须返回结构化错误而不是抛异常）
    const badTest = await window.aurora.llm.testConnection({ baseUrl: 'https://127.0.0.1:9/v1', apiKey: 'sk-x', model: 'm' })
    record('llm.testConnection 返回结构化结果', badTest && typeof badTest.ok === 'boolean', badTest?.ok ? badTest.message : badTest?.message ?? 'undefined')

    // 8. 窗口状态机（交互窗唯一主对话窗口、提示条两态）
    const win = window.aurora.window
    expectOk('window.show(edge-bar)', await win.show('edge-bar'))
    // 8.1 提示条两态展开（docs/07 §2.2）：只改窗口宽度，**不应改变可见性**
    const barExpanded = expectOk('window.setEdgeBarExpanded(true)', await win.setEdgeBarExpanded(true))
    record('提示条展开后仍可见', barExpanded?.visible['edge-bar'] === true, JSON.stringify(barExpanded))
    const barCollapsed = expectOk('window.setEdgeBarExpanded(false)', await win.setEdgeBarExpanded(false))
    record('提示条收起后仍可见', barCollapsed?.visible['edge-bar'] === true, JSON.stringify(barCollapsed))
    expectOk('window.showChat', await win.showChat())
    const withChat = expectOk('window.getState#2', await win.getState())
    // 交互窗是唯一主对话窗口：show 后可见且 primary=chat，hide 后不可见且 primary 归空。
    // 同时回归 show() 的真实显隐同步（窗口必须真的从桌面上消失）。
    record('window.showChat 后 chat 可见且 primary=chat', withChat?.visible['chat'] === true && withChat?.primary === 'chat', JSON.stringify(withChat))
    expectOk('window.hide(chat)', await win.hide('chat'))
    const hidden = expectOk('window.getState#3', await win.getState())
    record('window.hide(chat) 后 chat 不可见、primary 归空且提示条仍在', hidden?.visible['chat'] !== true && hidden?.primary === null && hidden?.visible['edge-bar'] === true, JSON.stringify(hidden))
    // 对话事件断言必须保证 chat 页面处于可见状态：隐藏 Electron 页面会触发后台节流，
    // 渲染层里等待事件的 50ms 循环会被大幅拉长，最终得到“主进程已跑完、事件数组仍为空”
    // 的假 FAIL。显隐语义已由上面两条断言覆盖，这里恢复可见只为后续真实 IPC 链路。
    expectOk('window.showChat#事件链路', await win.showChat())
    await wait(500)

    // 9. 真实对话链路（chat:send → 工具循环 → chat:event 流式 → chat:history）
    //    quick 会话由主进程在自测前清空，因此这里的条数断言是确定的。
    const events = []
    const off = window.aurora.chat.onEvent((event) => events.push(event))
    const activity = expectOk('activity', await window.aurora.awareness.activity())
    record('本地活动默认关闭', activity?.enabled === false && activity?.entries.length === 0, '')
    const idleDismiss = expectOk('dismissHint', await window.aurora.awareness.dismissHint())
    record('轻声建议关闭通道可用（空闲时返回 false）', idleDismiss === false, String(idleDismiss))
    const idleInteractive = expectOk('setHintInteractive', await window.aurora.awareness.setHintInteractive(true))
    record('无浮层时交互切换保持穿透', idleInteractive === false, String(idleInteractive))
    record('默认每 5 次切换判断，后台历史与截图关闭',activity?.switchThreshold===5&&!activity.allowHistory&&!activity.allowScreenshot,'')
    const backgroundOrganize=await window.aurora.awareness.organizeBackground()
    record('一键整理拒绝未配置后台模型或未授权来源',!backgroundOrganize.ok&&backgroundOrganize.message.includes('请先'),'')
    const configured=expectOk('configureActivity',await window.aurora.awareness.configureActivity({switchThreshold:3}))
    record('智慧感知切换次数可调整',configured?.switchThreshold===3,'')
    const agentLibrary=expectOk('enableAgentMemory',await window.aurora.awareness.agentMemory({enabled:true}))
    record('定时整理默认为后台 30 分钟、前台 15 天',activity?.indexMinutes===30&&agentLibrary?.organizeDays===15,'')
    const indexed=expectOk('indexInterval',await window.aurora.awareness.configureActivity({indexMinutes:45}))
    const changedDays=expectOk('agentInterval',await window.aurora.awareness.agentMemory({organizeDays:7}))
    record('前后台整理间隔可分别设置',indexed?.indexMinutes===45&&changedDays?.organizeDays===7,'')
    expectOk('saveMemory', await window.aurora.awareness.saveMemory({enabled:true,markdown:'## AURORA_MANUAL_MEMORY_TEST'}))
    const sent = expectOk('chat.send', await window.aurora.chat.send({ sessionId: 'quick', text: '/system-status 我电脑现在什么状态', origin: 'edge-bar' }))
    if (sent) {
      for (let i = 0; i < 200 && !events.some((e) => e.type === 'done' || e.type === 'error'); i += 1) await wait(50)
    }
    const text = events.filter((e) => e.type === 'text').map((e) => e.delta).join('')
    const toolEvents = events.filter((e) => e.type === 'tool')
    const toolStates = events.filter((e) => e.type === 'tool').map((e) => e.call.state).join('>')
    record('chat 流式文本非空', text.length > 0, text.slice(0, 60))
    record('模型回复来自桩服务', text.includes('AURORA_STUB_OK'), text.slice(0, 60))
    record('chat 事件以 done 结束', events.some((e) => e.type === 'done'), events.map((e) => e.type).join('>'))
    record('无 error 事件', !events.some((e) => e.type === 'error'), events.find((e) => e.type === 'error')?.message ?? '')
    record('触发了工具调用（use_skill）', toolEvents.some((e) => e.call.name === 'use_skill'), toolEvents.map((e) => e.call.name).join(','))
    record('工具卡片状态 running→success', toolStates.includes('running') && toolStates.includes('success'), toolStates)
    record('工具卡片带 messageId', toolEvents.every((e) => typeof e.messageId === 'string' && e.messageId.length > 0), '')

    off()

    const history = expectOk('chat.history', await window.aurora.chat.history({ sessionId: 'quick' }))
    record('chat.history 含 user + 两轮助手（3 条）', Array.isArray(history) && history.length === 3, 'len=' + (history ? history.length : '?'))
    record('chat.history 保留工具卡片状态', history?.[1]?.toolCalls?.[0]?.state === 'success', JSON.stringify(history?.[1]?.toolCalls ?? []))

    // 9.1 正文流式（2026-09，docs/06 §16.2）：桩服务把最后一段回复拆成**两条** content 分片，
    //     因此「逐条增量下发」在事件层面必须是 ≥2 条 text 事件 —— 旧的「攒完整段发一次」
    //     在这里只会看到 1 条，是最直接的回归判据。
    const textEvents = events.filter((e) => e.type === 'text')
    record(
      '正文按增量逐条下发（不是等整段说完才发一次）',
      textEvents.length >= 2,
      'textEvents=' + textEvents.length + ' deltas=' + JSON.stringify(textEvents.map((e) => e.delta)),
    )
    // 流式身份：每条增量带的 messageId 必须是**同一轮那一条**，且就是落盘后的助手消息 id ——
    // 这是「边流边渲染的那条消息与磁盘上的是同一条」的依据（id 预领，见 06 §16.2）。
    const textIds = [...new Set(textEvents.map((e) => e.messageId))]
    const storedAssistant = (history ?? []).filter((item) => item.role === 'assistant')
    record(
      '正文增量同轮同 id，且该 id 就是落盘的助手消息 id',
      textIds.length === 1 &&
        typeof textIds[0] === 'string' &&
        textIds[0].length > 0 &&
        storedAssistant.some((item) => item.id === textIds[0]),
      'textIds=' + JSON.stringify(textIds) + ' stored=' + JSON.stringify(storedAssistant.map((i) => i.id)),
    )
    // token 用量：桩服务的结束片带 usage → 必须转成 usage 事件（输入 token = 本轮上下文占用）
    const usageEvents = events.filter((e) => e.type === 'usage')
    record(
      'usage 事件下发（promptTokens 为本轮上下文占用）',
      usageEvents.length >= 1 && usageEvents.every((e) => e.usage.promptTokens > 0 && Number.isInteger(e.round)),
      JSON.stringify(usageEvents.map((e) => ({ round: e.round, usage: e.usage }))),
    )

    // 9.1 第二轮对话：证明上下文可续接（tool 结果留在会话里）
    const secondEvents = []
    const off2 = window.aurora.chat.onEvent((event) => secondEvents.push(event))
    let organized=false
    for(let i=0;i<60&&!organized;i+=1){
      const snapshot=await window.aurora.awareness.agentMemory()
      organized=snapshot.ok&&snapshot.value.entries.some(row=>row.text==='偏好简明回答'&&!row.projectId)
      if(!organized)await wait(50)
    }
    record('任务完成后整理全局记忆',organized,'')
    expectOk('disableMemory', await window.aurora.awareness.saveMemory({enabled:false,markdown:'## AURORA_MANUAL_MEMORY_TEST'}))
    const sent2 = expectOk('chat.send#2', await window.aurora.chat.send({ sessionId: 'quick', text: '再说一句', origin: 'edge-bar' }))
    if (sent2) {
      for (let i = 0; i < 200 && !secondEvents.some((e) => e.type === 'done' || e.type === 'error'); i += 1) await wait(50)
    }
    const sorted=expectOk('agentOrganize',await window.aurora.awareness.agentMemory({organizeNow:true}))
    const firstMemory=sorted?.entries[0]
    record('立即整理使用模型摘要与检索词',sorted?.organizedAt>0&&firstMemory?.text==='回答保持简短'&&firstMemory?.keywords?.includes('精炼'),'')
    if(firstMemory){
      const edited=expectOk('editAgentMemory',await window.aurora.awareness.agentMemory({editId:firstMemory.id,text:'使用简洁中文'}))
      const removed=expectOk('deleteAgentMemory',await window.aurora.awareness.agentMemory({deleteId:firstMemory.id}))
      record('管理前台记忆可编辑和删除',edited?.entries[0]?.text==='使用简洁中文'&&!removed?.entries.some(item=>item.id===firstMemory.id),'')
    }
    expectOk('disableAgentMemory',await window.aurora.awareness.agentMemory({enabled:false}))
    off2()
    const history2 = expectOk('chat.history#2', await window.aurora.chat.history({ sessionId: 'quick' }))
    record('续接后历史累积到 5 条', Array.isArray(history2) && history2.length === 5, 'len=' + (history2 ? history2.length : '?'))
    record('第二轮无 error', !secondEvents.some((e) => e.type === 'error'), secondEvents.find((e) => e.type === 'error')?.message ?? '')

    // 9.4 子代理链路（docs/06 §19 / §16.1）：父对话派 task → 子代理跑两轮 → 报告回传。
    //     桩服务按标记分流（见 smoke-llm.ts 的 SUBAGENT_TASK_MARKER / SUBAGENT_REPORT_MARKER），
    //     会话 id 单开一个，免得动到上面按条数断言的 quick 会话。
    const subevents = []
    const offSub = window.aurora.chat.onEvent((event) => subevents.push(event))
    const sentSub = expectOk(
      'chat.send(子代理)',
      await window.aurora.chat.send({
        sessionId: 'smoke-subagent',
        text: 'STUB_TASK_MARKER 派个子代理看看',
        origin: 'edge-bar',
      }),
    )
    if (sentSub) {
      for (
        let i = 0;
        i < 400 && !subevents.some((e) => e.type === 'done' || e.type === 'error');
        i += 1
      ) {
        await wait(50)
      }
    }
    offSub()
    const subProgress = subevents.filter((e) => e.type === 'subagent')
    const subTool = subevents.filter((e) => e.type === 'tool' && e.call.name === 'task')
    const seqs = subevents.map((e) => e.seq)
    record(
      '子代理进度事件到达（至少终态；同帧开始+终态会被事件缓冲合并）',
      subProgress.length >= 1 &&
        subProgress[subProgress.length - 1]?.subagent?.status !== undefined,
      'count=' + subProgress.length,
    )
    record(
      '子代理事件早于 task 工具终态卡片',
      subProgress.length > 0 &&
        subTool.some((e) => e.call.state === 'success') &&
        subevents.indexOf(subProgress[0]) <
          subevents.indexOf(subTool.find((e) => e.call.state === 'success')),
      '',
    )
    record(
      '子代理终态带报告与工具步骤',
      (() => {
        const last = subProgress[subProgress.length - 1]
        const snapshot = last?.subagent
        return (
          snapshot?.status === 'success' &&
          (snapshot.report ?? '').includes('STUB_SUB_OK') &&
          snapshot.steps.some((step) => step.kind === 'tool' && step.name === 'list_dir')
        )
      })(),
      JSON.stringify(subProgress[subProgress.length - 1]?.subagent ?? {}).slice(0, 160),
    )
    record(
      'task 工具卡快照随历史持久化（subagent.report）',
      await (async () => {
        const subHistory = expectOk(
          'chat.history(子代理)',
          await window.aurora.chat.history({ sessionId: 'smoke-subagent' }),
        )
        const call = (subHistory ?? [])
          .flatMap((item) => item.toolCalls ?? [])
          .find((item) => item.name === 'task')
        return (call?.subagent?.report ?? '').includes('STUB_SUB_OK')
      })(),
      '',
    )
    record(
      '事件序号单调递增（渲染层排序依据，docs/06 §16.1）',
      seqs.length > 3 && seqs.every((value, index) => index === 0 || value > seqs[index - 1]),
      'n=' + seqs.length,
    )
    // round 只挂在「内容类」事件上：queued / done / user-message 没有轮次概念
    const roundEvents = subevents.filter((e) =>
      ['text', 'tool', 'reasoning', 'subagent', 'usage'].includes(e.type),
    )
    record(
      '内容类事件都带轮次 round，工具事件都带 messageId',
      roundEvents.length > 0 &&
        roundEvents.every((e) => Number.isInteger(e.round) && e.round >= 0) &&
        subTool.every((e) => typeof e.messageId === 'string' && e.messageId.length > 0),
      'n=' + roundEvents.length,
    )

    // 9.4b 多子代理并发（docs/06 §19.5）：父对话一轮发两个 task，两个子代理真的重叠运行。
    //      桩服务给多子代理首轮加了 180ms 延迟（见 smoke-llm.ts），所以「两个 running 都早于
    //      任一终态」是并行实现的硬证据；串行实现会是 A 完成之后 B 才开始。
    const multiEvents = []
    const offMulti = window.aurora.chat.onEvent((event) => multiEvents.push(event))
    const sentMulti = expectOk(
      'chat.send(多子代理)',
      await window.aurora.chat.send({
        sessionId: 'smoke-subagent-multi',
        text: 'STUB_MULTI_TASK_MARKER 派两个子代理',
        origin: 'edge-bar',
      }),
    )
    if (sentMulti) {
      for (
        let i = 0;
        i < 400 && !multiEvents.some((e) => e.type === 'done' || e.type === 'error');
        i += 1
      ) {
        await wait(50)
      }
    }
    offMulti()
    const multiProgress = multiEvents.filter((e) => e.type === 'subagent' && e.subagent)
    const multiTool = multiEvents.filter((e) => e.type === 'tool' && e.call.name === 'task')
    const multiRuns = new Map()
    multiProgress.forEach((event, index) => {
      const key = event.subagent.callId || event.subagent.taskId
      const run = multiRuns.get(key) ?? { first: index, last: index, snapshots: [] }
      run.last = index
      run.snapshots.push(event.subagent)
      multiRuns.set(key, run)
    })
    const runEntries = [...multiRuns.values()]
    const reportOf = (entry) => entry.snapshots.at(-1)?.report ?? ''
    record(
      '多子代理：两个 task 都执行并各自回传终态报告',
      runEntries.length === 2 &&
        runEntries.every((entry) => entry.snapshots.at(-1)?.status === 'success') &&
        runEntries.some((entry) => reportOf(entry).includes('STUB_SUB_A_OK')) &&
        runEntries.some((entry) => reportOf(entry).includes('STUB_SUB_B_OK')),
      'runs=' +
        runEntries.length +
        ' reports=' +
        runEntries.map((entry) => reportOf(entry).slice(0, 20)).join(' | '),
    )
    record(
      '多子代理：两个 running 都在任一终态之前（真并发，不是顺序跑）',
      runEntries.length === 2 &&
        runEntries[0].first < runEntries[1].last &&
        runEntries[1].first < runEntries[0].last,
      'windows=' + runEntries.map((entry) => entry.first + '..' + entry.last).join(' | '),
    )
    record(
      '多子代理：两张 task 工具卡都成功，历史里各带自己的报告',
      multiTool.filter((e) => e.call.state === 'success').length === 2 &&
        (await (async () => {
          const multiHistory = expectOk(
            'chat.history(多子代理)',
            await window.aurora.chat.history({ sessionId: 'smoke-subagent-multi' }),
          )
          const calls = (multiHistory ?? [])
            .flatMap((item) => item.toolCalls ?? [])
            .filter((item) => item.name === 'task')
          const reports = calls.map((call) => call.subagent?.report ?? '').join('\n')
          return (
            calls.length === 2 &&
            reports.includes('STUB_SUB_A_OK') &&
            reports.includes('STUB_SUB_B_OK')
          )
        })()),
      'taskCards=' + multiTool.length,
    )

    // 9.4c 具名子代理 + 侧栏面板（v46，docs/06 §19.6 / docs/07 §2.3）：
    //      父对话派一次带「agent: searcher」的 task → 快照必须带 agentId / agentName /
    //      access / model；随后从**对话里的标识徽章**打开右栏单例面板，断言实时对话可见。
    const agentEvents = []
    const offAgent = window.aurora.chat.onEvent((event) => agentEvents.push(event))
    const sentAgent = expectOk(
      'chat.send(具名子代理)',
      await window.aurora.chat.send({
        sessionId: 'smoke-subagent-agent',
        text: 'STUB_AGENT_TASK_MARKER 派一个具名子代理',
        origin: 'edge-bar',
      }),
    )
    if (sentAgent) {
      for (
        let i = 0;
        i < 400 && !agentEvents.some((e) => e.type === 'done' || e.type === 'error');
        i += 1
      ) {
        await wait(50)
      }
    }
    offAgent()
    const agentSnapshots = agentEvents
      .filter((e) => e.type === 'subagent' && e.subagent)
      .map((e) => e.subagent)
    const agentFinal = agentSnapshots[agentSnapshots.length - 1]
    record(
      '具名子代理：快照带 agentId / agentName / access / 实际模型',
      agentFinal?.agentId === 'searcher' &&
        agentFinal?.agentName === 'Searcher' &&
        agentFinal?.access === 'read' &&
        (agentFinal?.model?.model ?? '') !== '',
      JSON.stringify({
        agentId: agentFinal?.agentId,
        access: agentFinal?.access,
        model: agentFinal?.model,
      }),
    )
    record(
      '具名子代理：报告照常回传（人设叠加不影响子循环）',
      (agentFinal?.report ?? '').includes('STUB_SUB_OK'),
      'report=' + (agentFinal?.report ?? '').slice(0, 24),
    )
    // 说明：右栏面板的 DOM 链路由截图探针「chat-subagent-panel」覆盖（种子里有两条具名运行，
    // 能同时验证"单例标签 + 换焦点"）；这里刻意不碰 DOM —— 本轮 send 用的是独立会话，
    // 渲染层当前视图不一定是它，点徽章会落空（错误的判据比少一条更糟）。

    // 9.4d Aurora 起草子代理（v0.8.1，docs/06 §19.6）：设置页「新建子代理」的同一条 IPC →
    //      主进程起草服务 → 桩模型。两条断言成对：① 草稿形状可用；② **不写配置** ——
    //      草稿必须由用户确认后才保存，服务自己落盘就等于 AI 自建了子代理。
    const draftBefore = await window.aurora.settings.get()
    const draftResult = await window.aurora.subagents.draft({
      description: '做一个只读的代码审查员，检查改动风险',
    })
    const draft = draftResult && draftResult.ok ? draftResult.value : null
    record(
      'Aurora 起草子代理：返回可用的名称 / 用途 / 指令 / 档位',
      Boolean(draft) &&
        draft.name === '冒烟审查员' &&
        draft.description.length > 5 &&
        draft.instructions.length > 10 &&
        draft.access === 'read',
      JSON.stringify(draft),
    )
    const draftAfter = await window.aurora.settings.get()
    const subagentsBefore =
      draftBefore && draftBefore.ok ? JSON.stringify(draftBefore.value.agent.subagents) : ''
    const subagentsAfter =
      draftAfter && draftAfter.ok ? JSON.stringify(draftAfter.value.agent.subagents) : ''
    record(
      'Aurora 起草不写配置（草稿须用户确认后才保存）',
      subagentsAfter !== '' && subagentsBefore === subagentsAfter,
      'subagents=' + subagentsAfter.slice(0, 60),
    )

    // 9.5 免确认命令模式（docs/06 §11.7，v12）：命中列表 → 直接执行、不弹卡片；未命中 → 仍然弹卡片。
    //     两条断言必须成对：只断言「没收到卡片」证明不了什么 —— 整条链路没走（工具压根没被调用、
    //     或走了 enabled() 为假的那条更宽的放行路径）同样收不到卡片，负对照才是这条断言的本体。
    //     提问里标记之后那一行就是命令（见 smoke-llm.ts 的 RUN_COMMAND_MARKER）；
    //     桩服务收到工具结果后把它的 **stdout 段**回显进收尾文本，命令是否真的执行因此可断言。
    const ALLOW_SESSION = 'smoke-allow'
    const DENY_SESSION = 'smoke-allow-deny'
    // 带一个绝对路径片段：confirm 档恢复旧 auto 语义后，「未命中」必须靠绝对路径
    // 强制回到确认卡；相对路径在项目根内会被机器放行，负对照会失效。
    const ALLOW_COMMAND = 'echo AURORA_ALLOW_OK C:\\Windows'
    // 桩服务只回显 stdout 段（不带命令行头部），所以它出现在收尾文本里 === 命令真的跑出产物
    const ALLOW_OUTPUT_MARKER = 'AURORA_ALLOW_OK'
    const ALLOW_PROMPT = RUN_COMMAND_MARKER + '\n' + ALLOW_COMMAND

    /**
     * 本节必须跑在 **confirm 档**上（2026-09-29 起出厂默认是 auto，见 docs/06 §11.2）。
     *
     * 两条断言是成对的：命中 → 不弹卡；未命中 → 弹卡。confirm 档现在也按旧 auto
     * 语义做「根内免确认」，所以负对照命令必须带绝对路径，确保它确实回到确认卡。
     * 收尾再还原成出厂默认。
     * ⚠️ 这段注释里不要写反引号：整个注入脚本是一个 template literal，写反引号会提前终止字符串。
     */
    const setPermissionMode = async (mode, legacy) => {
      const current = await window.aurora.settings.get()
      if (current === null || !current.ok) return null
      return window.aurora.settings.update({
        agent: { ...current.value.agent, permissionMode: mode },
        advanced: { ...current.value.advanced, confirmSensitiveTools: legacy },
      })
    }
    const confirmSaved = await setPermissionMode('confirm', true)
    record(
      '免确认模式前置：权限档已切到 confirm（负对照需要"未命中会弹卡"的档位）',
      Boolean(confirmSaved && confirmSaved.ok && confirmSaved.value.agent.permissionMode === 'confirm'),
      JSON.stringify(confirmSaved && confirmSaved.ok ? confirmSaved.value.agent.permissionMode : confirmSaved),
    )
    await wait(120)

    /**
     * 写 agent.tools.terminal.allowPatterns。
     * ⚠️ settings:update 对 agent 分组是**整棵子树覆盖**，patch 必须带完整的 agent.tools 树，
     * 否则 files / search / open 会被静默写丢（后面几条门控断言会跟着一起假 FAIL）。
     */
    const writeAllowPatterns = async (patterns) => {
      const current = await window.aurora.settings.get()
      const tools = current && current.ok ? current.value.agent.tools : null
      if (tools === null) return null
      return window.aurora.settings.update({
        agent: { tools: { ...tools, terminal: { ...tools.terminal, allowPatterns: patterns } } },
      })
    }

    // 订阅确认卡片：贯穿两条断言共用一个收集器（命中那条要求它**始终为空**）
    const confirmRequests = []
    const offConfirm = window.aurora.proactive.onSensitiveTool((request) =>
      confirmRequests.push(request),
    )

    // 1) 命中免确认：echo AURORA_ALLOW* 命中 echo AURORA_ALLOW_OK
    const allowSaved = await writeAllowPatterns(['echo AURORA_ALLOW*'])
    record(
      '免确认模式已保存（settings:update 对终端子树生效）',
      Boolean(
        allowSaved &&
          allowSaved.ok &&
          allowSaved.value.agent.tools.terminal.allowPatterns.length === 1,
      ),
      JSON.stringify(
        allowSaved && allowSaved.ok ? allowSaved.value.agent.tools.terminal.allowPatterns : allowSaved,
      ),
    )
    await wait(120)

    const allowEvents = []
    // 按会话过滤：chat:event 是**全窗口广播**，只收本轮会话的事件才不会被别处的流串味
    const offAllow = window.aurora.chat.onEvent((event) => {
      if (event.sessionId === ALLOW_SESSION) allowEvents.push(event)
    })
    const sentAllow = expectOk(
      'chat.send(免确认命中)',
      await window.aurora.chat.send({
        sessionId: ALLOW_SESSION,
        text: ALLOW_PROMPT,
        origin: 'edge-bar',
      }),
    )
    if (sentAllow) {
      for (
        let i = 0;
        i < 400 && !allowEvents.some((e) => e.type === 'done' || e.type === 'error');
        i += 1
      ) {
        await wait(50)
      }
    }
    offAllow()
    const allowText = allowEvents
      .filter((e) => e.type === 'text')
      .map((e) => e.delta)
      .join('')
    const allowRuns = allowEvents.filter((e) => e.type === 'tool' && e.call.name === 'run_command')
    record(
      '命中免确认模式：run_command 卡片 success 且命令与提问一致（命令真的执行了）',
      allowRuns.some((e) => e.call.state === 'success') &&
        allowRuns.every((e) => (e.call.input || {}).command === ALLOW_COMMAND),
      'states=' +
        allowRuns.map((e) => e.call.state).join('>') +
        ' cmds=' +
        JSON.stringify(allowRuns.map((e) => (e.call.input || {}).command)),
    )
    record(
      '命中免确认模式：工具结果带回了命令输出 AURORA_ALLOW_OK',
      allowText.indexOf(ALLOW_OUTPUT_MARKER) >= 0,
      'text=' + allowText.slice(0, 160),
    )
    record(
      '命中免确认模式不弹卡片（整轮无 proactive:sensitiveTool 事件）',
      confirmRequests.length === 0,
      'confirm=' + JSON.stringify(confirmRequests.map((item) => item.toolName)),
    )

    // 2) 负对照：清空列表后**另开一个会话**发同样的提问 —— 必须弹卡片。
    //    另开会话是必须的：桩 LLM 按「这一轮之前有没有带回工具结果」判断第几轮，
    //    复用上一轮会话（历史里已有工具结果）会直接跳到收尾片，工具根本不会被调用。
    const denySaved = await writeAllowPatterns([])
    record(
      '负对照前置：免确认模式已清空为 []',
      Boolean(
        denySaved &&
          denySaved.ok &&
          denySaved.value.agent.tools.terminal.allowPatterns.length === 0,
      ),
      JSON.stringify(
        denySaved && denySaved.ok ? denySaved.value.agent.tools.terminal.allowPatterns : denySaved,
      ),
    )
    await wait(120)

    const denyEvents = []
    const offDeny = window.aurora.chat.onEvent((event) => {
      if (event.sessionId === DENY_SESSION) denyEvents.push(event)
    })
    const sentDeny = expectOk(
      'chat.send(负对照·未命中)',
      await window.aurora.chat.send({
        sessionId: DENY_SESSION,
        text: ALLOW_PROMPT,
        origin: 'edge-bar',
      }),
    )
    const denyConfirm = sentDeny
      ? await waitFor(
          async () => confirmRequests[0],
          (value) => value !== undefined,
          20000,
        )
      : undefined
    record(
      '负对照未命中仍然弹卡片（收到 proactive:sensitiveTool）',
      Boolean(denyConfirm && denyConfirm.toolName === 'run_command'),
      JSON.stringify(denyConfirm || null),
    )
    // 收到就**立即**结掉：确认超时是 60s（main/proactive.ts 的 DEFAULT_CONFIRM_TIMEOUT_MS），
    // 挂着不结会让请求挂到后续断言上，并让整轮自测多等一分钟。
    if (denyConfirm !== undefined) {
      const resolved = await window.aurora.proactive.resolveSensitiveTool(denyConfirm.confirmId, false)
      record(
        '负对照：确认卡片已结掉（拒绝执行，不挂到 60s 超时）',
        Boolean(resolved && resolved.ok && resolved.value === true),
        JSON.stringify(resolved || null),
      )
    }
    if (sentDeny) {
      for (
        let i = 0;
        i < 400 && !denyEvents.some((e) => e.type === 'done' || e.type === 'error');
        i += 1
      ) {
        await wait(50)
      }
    }
    offDeny()
    const denyText = denyEvents
      .filter((e) => e.type === 'text')
      .map((e) => e.delta)
      .join('')
    record(
      '负对照：命令没有被执行（工具结果里没有命令输出）',
      denyText.indexOf(ALLOW_OUTPUT_MARKER) < 0,
      'text=' + denyText.slice(0, 160),
    )

    // 3) 复原：列表清回空数组并断言，收尾不留残留（此刻它已由负对照写成 []，这一条是收口检查）
    const allowRestored = await writeAllowPatterns([])
    record(
      '免确认模式已复原为空数组（本次断言不留残留配置）',
      Boolean(
        allowRestored &&
          allowRestored.ok &&
          allowRestored.value.agent.tools.terminal.allowPatterns.length === 0,
      ),
      '',
    )
    // 档位也还原成**出厂默认**（auto + 老开关 false）：后面的门控断言读的是默认闸门现场
    const modeRestored = await setPermissionMode('auto', false)
    record(
      '权限档已还原为出厂默认（auto + confirmSensitiveTools=false）',
      Boolean(
        modeRestored &&
          modeRestored.ok &&
          modeRestored.value.agent.permissionMode === 'auto' &&
          modeRestored.value.advanced.confirmSensitiveTools === false,
      ),
      JSON.stringify(
        modeRestored && modeRestored.ok
          ? {
              mode: modeRestored.value.agent.permissionMode,
              legacy: modeRestored.value.advanced.confirmSensitiveTools,
            }
          : modeRestored,
      ),
    )
    offConfirm()

    // 9.2 MCP 状态接口（即使没有配置服务器也必须返回结构化结果而不是抛错）
    const mcpStatus = expectOk('mcp.status', await window.aurora.mcp.status())
    record('mcp.status 返回数组', Array.isArray(mcpStatus), 'len=' + (mcpStatus ? mcpStatus.length : '?'))
    // 9.3 更新状态接口（docs/09）：开发态必须是 disabled 且不抛错；
    //     安装版里的真实检查由 scripts/verify-update.mjs + 打包产物校验覆盖。
    const updateState = expectOk('update.getState', await window.aurora.update.getState())
    record(
      'update.getState 开发态为 disabled',
      updateState?.status === 'disabled' && updateState?.enabled === false,
      JSON.stringify({ status: updateState?.status, enabled: updateState?.enabled, version: updateState?.currentVersion }),
    )
    const updateCheck = expectOk('update.check(开发态)', await window.aurora.update.check())
    record('update.check 开发态安全降级（不联网）', updateCheck?.status === 'disabled', String(updateCheck?.status))
    // 更新说明窗口回执（07 §2.2.4）：开发态没有可用更新，必须如实拒且不抛错 / 不误记
    const updateAck = expectOk(
      'update.ackNotice(开发态)',
      await window.aurora.update.ackNotice({ version: '0.0.0' }),
    )
    record('update.ackNotice 开发态如实拒绝', updateAck === false, String(updateAck))
    record(
      'update.getState 含自动更新开关（默认开启）',
      updateState?.autoCheckEnabled === true,
      String(updateState?.autoCheckEnabled),
    )
    const autoCheckOff = expectOk(
      'update.setAutoCheck(false)',
      await window.aurora.update.setAutoCheck(false),
    )
    record(
      'update.setAutoCheck 可持久化关闭（开发态只改偏好）',
      autoCheckOff?.autoCheckEnabled === false && autoCheckOff?.status === 'disabled',
      JSON.stringify({ autoCheckEnabled: autoCheckOff?.autoCheckEnabled, status: autoCheckOff?.status }),
    )
    const autoCheckOn = expectOk(
      'update.setAutoCheck(true)',
      await window.aurora.update.setAutoCheck(true),
    )
    record(
      'update.setAutoCheck 可恢复开启',
      autoCheckOn?.autoCheckEnabled === true,
      String(autoCheckOn?.autoCheckEnabled),
    )

    // 10. 设置页窗口可打开（验证多窗口入口）
    expectOk('window.show(settings)', await win.show('settings'))
    const withSettings = expectOk('window.getState#4', await win.getState())
    record('设置窗可见', withSettings?.visible['settings'] === true, JSON.stringify(withSettings))

    // ───────────────────── 分类管线（P4，docs/05 §3） ─────────────────────
    // 主进程已把感知文件夹指向自测临时目录，并向其中放好待分类文件。
    // 这里只经 IPC 观察结果，不直接触碰文件系统（渲染层本来也没有那个能力）。

    // 10.1 分类事件的推送通道（先订阅，再实时投放文件）
    const clsEvents = []
    const offCls = window.aurora.classification.onEvent((event) => clsEvents.push(event))

    const ledger = expectOk('classification.history', await window.aurora.classification.history())
    record('分类流水可读（数组）', Array.isArray(ledger), 'len=' + (ledger ? ledger.length : '?'))

    const stateEvents = expectOk('classification.state', await window.aurora.classification.state())
    record('分类状态可水合（数组）', Array.isArray(stateEvents), 'len=' + (stateEvents ? stateEvents.length : '?'))

    // 实时投放文件（渲染层无文件系统能力，经自测专用通道写入感知文件夹），
    // 这样验证的是真实的 chokidar add → 分类链路，而非启动时扫描。
    const dropped = expectOk(
      'app.smokeDropFile(数学作业)',
      await window.aurora.app.smokeDropFile({
        fileName: '数学作业.txt',
        content: '一元二次方程练习题\n求根公式',
      }),
    )
    record('待分类文件已投放到感知文件夹', typeof dropped === 'string' && dropped.length > 0, String(dropped))

    const seeded = await waitForClassification(
      (list) => list.some((item) => item.fileName.indexOf('数学作业') === 0 && item.movedTo),
      20000,
    )
    const classified = seeded.find((item) => item.fileName.indexOf('数学作业') === 0)
    record('新文件被自动分类（30s 内）', Boolean(classified), classified ? classified.subject : '未在超时内完成')
    record('判定为数学（文件名命中的科目）', classified?.subject === '数学', String(classified?.subject))
    record('文件已被移动（movedTo 指向科目目录）', Boolean(classified?.movedTo && classified.movedTo.indexOf('数学') >= 0), String(classified?.movedTo))
    record('走了规则判定（未消耗模型调用）', classified?.source === 'rule', String(classified?.source))
    record('分类事件已推送到渲染层', clsEvents.length > 0, 'events=' + clsEvents.length)
    record('事件状态最终为 done', clsEvents.some((event) => event.state === 'done'), clsEvents.map((event) => event.state).join('>'))

    // 10.2 低置信度 → 落「待分类」
    // 判定条件用 **source === 'fallback'**：待分类目录名不会出现在 reason 里
    // （reason 是"模型依据 + 低于阈值说明"），按目录名等会必然等到超时。
    // 同时带上 movedTo：history.append（记录判定结果）发生在真正搬文件**之前**，
    // 只等 source === 'fallback' 会读到移动前的快照，
    // 于是"已移入待分类目录"这条断言会随机拿到 movedTo=undefined。
    // 等终态才能既验证"落到了待分类"，又不会误报。
    const fallbackAttempt = await dropAndWait(
      '低置信扫描件.txt',
      '内容无法辨认',
      (list) =>
        list.some(
          (item) =>
            item.fileName.indexOf('低置信') === 0 && item.source === 'fallback' && item.movedTo,
        ),
      25000,
    )
    const fallback = fallbackAttempt.list
    const fallbackRecord = fallback.find(
      (item) =>
        item.fileName.indexOf('低置信') === 0 && item.source === 'fallback' && item.movedTo,
    )
    record('低置信文件已处理', Boolean(fallbackRecord), fallbackRecord ? fallbackRecord.reason : '未在超时内完成')
    record(
      '低置信落入「待分类」兜底',
      fallbackRecord?.source === 'fallback',
      String(fallbackRecord?.source) + ' attempts=' + fallbackAttempt.attempts,
    )
    // 兜底必须真的**落盘到待分类目录**（只断言 source 无法证明文件搬对了地方）
    record(
      '兜底文件已移入「待分类」目录',
      Boolean(fallbackRecord?.movedTo && fallbackRecord.movedTo.indexOf('待分类') >= 0),
      String(fallbackRecord?.movedTo),
    )
    record(
      '兜底记录未猜科目',
      fallbackRecord?.subject === '' && fallbackRecord?.confidence === 0.1,
      JSON.stringify({ subject: fallbackRecord?.subject, confidence: fallbackRecord?.confidence }),
    )

    // 10.3 用户修正 → 沉淀规则 → 同类文件跳过模型
    const correctedList = expectOk(
      'classification.correct',
      await window.aurora.classification.correct({
        recordId: fallbackRecord ? fallbackRecord.id : 'missing',
        subject: '物理',
      }),
    )
    const corrected = (correctedList || []).find(
      (item) => item.id === (fallbackRecord ? fallbackRecord.id : ''),
    )
    record(
      '修正后标记 corrected 且科目更新',
      corrected?.corrected === true && corrected?.subject === '物理',
      JSON.stringify({ subject: corrected?.subject, corrected: corrected?.corrected }),
    )

    // 同名文件再次出现（同一次运行内的第二份）：应命中「已学习」规则
    const rerunAttempt = await dropAndWait(
      '低置信扫描件.txt',
      '内容仍然无法辨认',
      (list) => list.filter((item) => item.fileName.indexOf('低置信') === 0).length >= 2,
      25000,
    )
    const rerun = rerunAttempt.list
    const rerunRecords = rerun.filter((item) => item.fileName.indexOf('低置信') === 0)
    record(
      '同名文件再次出现并被重新分类',
      rerunRecords.length >= 2,
      'count=' + rerunRecords.length + ' attempts=' + rerunAttempt.attempts +
        ' records=' + JSON.stringify(rerunRecords.map((item) => ({
          id: item.id,
          state: item.reason,
          movedTo: item.movedTo ? 'yes' : 'no',
          modifiedAt: item.modifiedAt ? 'yes' : 'no',
        }))),
    )
    // 刻意按**属性**找而不是取 rerunRecords[0]：修正动作与在途任务可能交错，
    // 列表里还会出现一条 skipped（"处理期间已被移动"）的审计记录，
    // 按位置取会取到它，从而把"规则已生效"误判为失败。
    const ruledRecord = rerunRecords.find(
      (item) => item.source === 'rule' && item.subject === '物理',
    )
    record(
      '规则已学习：第二次走 rule 而非 llm',
      Boolean(ruledRecord),
      JSON.stringify({
        source: ruledRecord ? ruledRecord.source : null,
        subject: ruledRecord ? ruledRecord.subject : null,
        all: rerunRecords.map((item) => item.source + ':' + (item.subject || '-')).join(','),
      }),
    )
    offCls()

    // ───────────────────── 系统感知（P5，docs/06 §8） ─────────────────────

    const perception2 = expectOk('perception.summary#2', await window.aurora.perception.summary())
    record(
      '感知含前台窗口（或明确列为未采集）',
      Boolean(perception2?.foreground) ||
        (perception2?.unknown || []).indexOf('前台窗口') >= 0,
      JSON.stringify(perception2?.foreground ?? perception2?.unknown ?? null),
    )
    record('感知含显示器信息', Boolean(perception2?.display), JSON.stringify(perception2?.display ?? null))
    record('感知含课程表（数组）', Array.isArray(perception2?.lessons), 'lessons=' + (perception2?.lessons ? perception2.lessons.length : '?'))

    // ───────────────────── 课前提醒（P5，docs/05 §3.4） ─────────────────────
    // 自测下主进程把「打开科目文件夹」换成记录回执（不真的弹资源管理器），
    // 因此这里断言真的触发过，且目标目录指向该科目。
    const preClass = await waitForPreClass(50000)
    record('课前提醒已触发', Boolean(preClass), JSON.stringify(preClass))
    record(
      '课前提醒指向正确科目与目录',
      Boolean(preClass && preClass.subject === '数学' && preClass.targetDir.indexOf('数学') >= 0),
      JSON.stringify(preClass),
    )

    // ───────────────────── 自动化（docs/13） ─────────────────────
    // 课前提醒已由「内置自动化」承接（docs/13 §6）：上面那条断言仍成立，但落点不同 ——
    // 这里进一步断言「它真的落进了自动化运行历史」（run 状态 success、automationId 是内置 id），
    // 也就是「触发 → 引擎 → 历史」这条新链路真的跑通，而不只是通知弹出过。
    const autoRuns = await waitFor(
      async () => {
        const result = await window.aurora.automation.history({ mode: 'normal', limit: 20 })
        return result && result.ok ? result.value : []
      },
      (runs) => Array.isArray(runs) && runs.some((run) => run.automationId.indexOf('builtin.') === 0),
      15000,
    )
    const builtinRun = Array.isArray(autoRuns)
      ? autoRuns.find((run) => run.automationId.indexOf('builtin.') === 0)
      : undefined
    record(
      '内置课前提醒落进自动化历史（触发 → 引擎 → 历史 链路）',
      Boolean(builtinRun && builtinRun.mode === 'normal' && builtinRun.status === 'success'),
      JSON.stringify(builtinRun ?? null),
    )

    // 手动触发一次自建自动化（Agent Mode）：断言运行记录 + 专属会话（sessionId 以 auto- 开头）。
    // 模型未配置时 agent.send 会立刻报错 —— 那也算「链路跑通」，只是终态为 failed；
    // 因此这里只钉「有记录、有会话 id、终态不再是 running」，不假装它一定成功。
    const created = await window.aurora.automation.save({
      id: '',
      name: '自测自动化',
      enabled: true,
      mode: 'agent',
      trigger: { kind: 'daily', params: { at: '23:59', weekdays: [] } },
      prompt: '自测：这是一条自动化触发的任务指令。',
      createdAt: '',
      updatedAt: '',
    })
    record('自动化学会创建自建自动化（agent 模式）', created.ok === true, JSON.stringify(created))
    const createdId = created.ok ? created.value.id : ''
    if (createdId !== '') {
      const triggered = await window.aurora.automation.run({ id: createdId })
      record('手动触发自动化返回 runId', triggered.ok === true, JSON.stringify(triggered))
      const agentRun = await waitFor(
        async () => {
          const result = await window.aurora.automation.history({ automationId: createdId, limit: 5 })
          return result && result.ok ? result.value : []
        },
        (runs) =>
          Array.isArray(runs) && runs.length > 0 && runs[0].status !== 'running',
        20000,
      )
      const first = Array.isArray(agentRun) ? agentRun[0] : undefined
      record(
        'Agent 模式运行落历史并拿到专属会话 id（auto- 前缀）',
        Boolean(
          first &&
            first.mode === 'agent' &&
            typeof first.sessionId === 'string' &&
            first.sessionId.indexOf('auto-') === 0,
        ),
        JSON.stringify(first ?? null),
      )
      record(
        'Agent 运行收尾（status 不再是 running，带用时）',
        Boolean(first && first.status !== 'running' && typeof first.durationMs === 'number'),
        JSON.stringify(first ?? null),
      )
      // 该会话确实落了盘（自动化历史里的对话回放依赖它）
      const history = await window.aurora.chat.history({
        sessionId: first && first.sessionId ? first.sessionId : '',
        limit: 10,
      })
      record(
        '自动化会话可回放（chat:history 读到任务指令）',
        history.ok === true && Array.isArray(history.value) && history.value.length > 0,
        JSON.stringify(history.ok ? history.value.length : history),
      )
      // 收尾：删掉自测创建的定义，避免污染后续断言与用户数据
      const removed = await window.aurora.automation.delete({ id: createdId })
      record('自测自建自动化可删除', removed.ok === true, JSON.stringify(removed))
    }

    // 组件目录（catalog）：渲染层编辑器与 AI 工具都靠它。
    // 断言**必需的 kind 在不在**，而不是把长度写死：长度口径每次扩类都要跟着改一次
    //（2026-09-30 新增「打开网址 / 打开应用」两个操作组件时就是这样假红了一整轮），
    // 而"某个 kind 悄悄消失"才是真缺陷 —— 名单 + 下界同时盯住这两件事。
    const catalog = await window.aurora.automation.catalog()
    const REQUIRED_CONDITIONS = [
      'daily',
      'interval',
      'pre-class',
      'class-start',
      'pre-end',
      'class-end',
      'next-lesson',
      'plugin-event',
    ]
    const REQUIRED_ACTIONS = [
      'system-notify',
      'classisland-remind',
      'open-folder',
      'plugin-action',
    ]
    const conditionKinds =
      catalog.ok === true ? catalog.value.conditions.map((item) => item.kind) : []
    const actionKinds = catalog.ok === true ? catalog.value.actions.map((item) => item.kind) : []
    record(
      '组件目录含全部必需触发器与操作组件（新增 kind 不假红，缺失即失败）',
      catalog.ok === true &&
        REQUIRED_CONDITIONS.every((kind) => conditionKinds.includes(kind)) &&
        REQUIRED_ACTIONS.every((kind) => actionKinds.includes(kind)),
      JSON.stringify({ conditions: conditionKinds, actions: actionKinds }),
    )

    // ───────────────────── 敏感工具确认通道（P5，docs/06 §5） ─────────────────────
    // 渲染层只断言订阅面可用（真实确认往返由单测覆盖，
    // 这里若真的触发一次会阻塞 60s 等超时，不适合自测）
    let sensitiveSubscribed = false
    try {
      const offSensitive = window.aurora.proactive.onSensitiveTool(() => undefined)
      sensitiveSubscribed = typeof offSensitive === 'function'
      offSensitive()
    } catch (error) {
      sensitiveSubscribed = false
    }
    record('敏感工具确认订阅面可用', sensitiveSubscribed, String(sensitiveSubscribed))

    // ─────────────── 全局快捷键注册状态（docs/07 §5） ───────────────
    // 只断言通道可用并回传了结构化状态：Alt+Space 是否真的注册成功取决于
    // 运行自测的机器有没有被系统/其他程序占用，"注册失败"也是合法结果。
    const hotkey = expectOk('hotkey.status', await window.aurora.hotkey.status())
    record(
      '快捷键状态可查询（含是否已注册）',
      typeof hotkey === 'object' && hotkey !== null && typeof hotkey.registered === 'boolean',
      JSON.stringify(hotkey),
    )

    // ─────────────── Skill 扫描状态与重扫（docs/06 §6） ───────────────
    const skillsStatus = expectOk('skills.status', await window.aurora.skills.status())
    record(
      'Skill 状态含生效的用户目录',
      Boolean(skillsStatus && skillsStatus.userDir),
      JSON.stringify(skillsStatus && { userDir: skillsStatus.userDir, total: skillsStatus.total }),
    )
    const rescanned = expectOk('skills.rescan', await window.aurora.skills.rescan())
    record(
      'Skill 重扫返回扫描结果',
      Boolean(rescanned && typeof rescanned.total === 'number' && rescanned.scannedAt),
      JSON.stringify(rescanned && { total: rescanned.total, failed: rescanned.failed }),
    )

    // ─────────────── 会话列表与新会话（docs/06 §4） ───────────────
    const sessions = expectOk('chat.sessions', await window.aurora.chat.sessions())
    record(
      '会话列表可读且含 quick 会话',
      Array.isArray(sessions) && sessions.some((item) => item.id === 'quick'),
      JSON.stringify(Array.isArray(sessions) ? sessions.map((item) => item.id) : null),
    )
    const newSessionId = expectOk('chat.newSession', await window.aurora.chat.newSession())
    record(
      '可新建会话并返回新 id',
      typeof newSessionId === 'string' && newSessionId.length > 0 && newSessionId !== 'quick',
      String(newSessionId),
    )
    if (typeof newSessionId === 'string') {
      let offTitle = () => {}
      const titleEvent = new Promise((resolve) => {
        const timer = setTimeout(() => {
          offTitle()
          resolve(null)
        }, 8_000)
        offTitle = window.aurora.chat.onSessionTitleChanged((event) => {
          if (event.sessionId !== newSessionId) return
          clearTimeout(timer)
          offTitle()
          resolve(event)
        })
      })
      let offDone = () => {}
      const doneEvent = new Promise((resolve) => {
        const timer = setTimeout(() => {
          offDone()
          resolve(false)
        }, 15_000)
        offDone = window.aurora.chat.onEvent((event) => {
          if (event.type !== 'done' || event.sessionId !== newSessionId) return
          clearTimeout(timer)
          offDone()
          resolve(true)
        })
      })
      const titleSend = expectOk(
        'chat.send(自动标题)',
        await window.aurora.chat.send({
          sessionId: newSessionId,
          text: '请帮我整理高数错题',
          origin: 'chat',
        }),
      )
      const generated = await titleEvent
      const settled = await doneEvent
      const titleSessions = expectOk(
        'chat.sessions(自动标题)',
        await window.aurora.chat.sessions(),
      )
      const persistedTitle =
        Array.isArray(titleSessions) &&
        titleSessions.find((item) => item.id === newSessionId)?.title
      record(
        '首条用户需求异步生成并推送会话标题',
        titleSend !== null &&
          settled === true &&
          generated !== null &&
          generated.title === '整理冒烟会话' &&
          persistedTitle === '整理冒烟会话',
        JSON.stringify({ generated, persistedTitle }),
      )
    }

    // ─────────── 归档 / 取消归档往返（docs/06 §4） ───────────
    // 状态写在会话文件自身的 meta 里，而不是配置或 sidecar 索引：因此
    // 「归档 → 重新拉列表」必须能读到标记。这条同时钉住 store 的落盘（await 后才返回）
    // 与 summaries 的透出；取消归档必须可逆（否则归档等于单向删除）。
    const archiveResult = expectOk(
      'chat.archiveSession(归档)',
      await window.aurora.chat.archiveSession({ sessionId: newSessionId, archived: true }),
    )
    const afterArchive = expectOk('chat.sessions(归档后)', await window.aurora.chat.sessions())
    const foundArchived =
      Array.isArray(afterArchive) &&
      afterArchive.find((item) => item.id === newSessionId) !== undefined &&
      afterArchive.find((item) => item.id === newSessionId).archived === true
    record(
      '会话可归档且列表里带 archived 标记',
      archiveResult !== null && archiveResult.archived === true && foundArchived === true,
      JSON.stringify({ archiveResult, foundArchived }),
    )

    const unarchiveResult = expectOk(
      'chat.archiveSession(取消归档)',
      await window.aurora.chat.archiveSession({ sessionId: newSessionId, archived: false }),
    )
    const afterUnarchive = expectOk('chat.sessions(取消归档后)', await window.aurora.chat.sessions())
    const foundUnarchived =
      Array.isArray(afterUnarchive) &&
      afterUnarchive.find((item) => item.id === newSessionId) !== undefined &&
      afterUnarchive.find((item) => item.id === newSessionId).archived !== true
    record(
      '取消归档可逆（列表里不再带归档标记）',
      unarchiveResult !== null && unarchiveResult.archived === false && foundUnarchived === true,
      JSON.stringify({ unarchiveResult, foundUnarchived }),
    )

    // ─────────── 手动压缩上下文 /compact（2026-10-03，docs/06 §4） ───────────
    // 这条覆盖 IPC 通道 + 服务装配链路的**运行时**部分（内核侧的落盘 / 组装裁剪 /
    // 摘要注入 / 拒绝路径已有 agentHost.test.ts 的用例）。用 quick 会话：前面已发过
    // 两轮，有可压缩的内容；summarizer 走桩 LLM（离线可跑）。
    // 之后的 smoke 段不再依赖 quick 的历史，因此压缩带来的裁剪不影响后续断言。
    const compactResult = expectOk(
      'chat.compact',
      await window.aurora.chat.compact('quick'),
    )
    record(
      'chat.compact 压缩有内容的会话并回执条数与字数',
      compactResult !== null && compactResult.summaryChars > 0 && compactResult.coveredMessages >= 1,
      JSON.stringify(compactResult),
    )
    // 空会话必须**如实拒绝**：假装成功会让界面报「已压缩」而实际什么都没发生
    const compactEmpty = await window.aurora.chat.compact('smoke-compact-empty')
    record(
      'chat.compact 对空会话如实拒绝',
      compactEmpty !== null &&
        compactEmpty.ok === false &&
        String(compactEmpty.message || '').indexOf('没有可压缩') !== -1,
      JSON.stringify(compactEmpty),
    )

    // ─────────────── ClassIsland 桥接（docs/05 §3.4 v2） ───────────────
    // 自测前置（seedSmokeClassroom）会把课表来源切到 classisland 并写一份夹具 JSON，
    // 因此这里断言的是**真实读取链路**：写文件 → provider 解析 → 今日课程。
    const bridgeTest = await window.aurora.classisland.test()
    record(
      'ClassIsland 测试连接：读取夹具 JSON 成功',
      bridgeTest.ok === true && bridgeTest.value.ok === true,
      JSON.stringify(bridgeTest.ok ? { lessons: bridgeTest.value.lessons.length, error: bridgeTest.value.error } : bridgeTest),
    )
    const bridgeLessons = bridgeTest.ok ? bridgeTest.value.lessons : []
    record(
      'ClassIsland 今日课程含夹具里的数学课',
      bridgeLessons.some((lesson) => lesson.subject === '数学'),
      JSON.stringify(bridgeLessons.map((lesson) => lesson.startTime + ' ' + lesson.subject)) +
        '｜本地 ' +
        new Date().toLocaleString('zh-CN') +
        ' weekday=' +
        new Date().getDay() +
        '（夹具按今天 / 明天各写一份同一节课：本接口只返回「今日」课程，而课前提醒同时看今天与明天；' +
        '若这条在跨零点时失败，先看这里的时间与夹具的 weekday）',
    )

    const bridgeStatus = expectOk('classisland.status', await window.aurora.classisland.status())
    record(
      'ClassIsland 状态显示已启用且同步成功',
      Boolean(bridgeStatus && bridgeStatus.enabled && bridgeStatus.ok),
      JSON.stringify(bridgeStatus),
    )

    // status 快照 v3（docs/05 §3.4）：夹具里种了 onClass + 当前 / 下节课与三个时间字段，
    // 这里断言它真的透到了 IPC（契约字段，不再是运行时透传）。
    const snapshot = bridgeStatus?.status
    record(
      'ClassIsland 状态透出 v3 快照（含当前的起止时间）',
      snapshot?.version === 3 &&
        snapshot.onClass === true &&
        snapshot.currentSubject === '数学' &&
        typeof snapshot.currentStartTime === 'string' &&
        typeof snapshot.currentEndTime === 'string' &&
        typeof snapshot.nextEndTime === 'string',
      JSON.stringify(snapshot),
    )
    record(
      'classisland:test 也带上同一份快照',
      bridgeTest.ok === true && bridgeTest.value.status?.version === 3,
      JSON.stringify(bridgeTest.ok ? bridgeTest.value.status : bridgeTest),
    )

    // 感知摘要里的课堂状态（v3）：桥接快照 → provider 缓存 → PerceptionSummary.classStatus。
    // 这一条把「装配真的接通了」钉住：只测解析器证明不了 perception 拿到了它。
    const perceptionSummary = expectOk(
      'perception.summary',
      await window.aurora.perception.summary(),
    )
    const classStatus = perceptionSummary?.classStatus
    record(
      '感知摘要包含课堂状态快照（与桥接夹具一致）',
      classStatus?.version === 3 &&
        classStatus.onClass === true &&
        classStatus.currentSubject === '数学',
      JSON.stringify(classStatus),
    )

    // 提醒通道（v3）：夹具没有真实的 ClassIsland 在监听命令，
    // 因此这里只断言「未配置 / 不可达时也是结构化失败而不是抛错」——
    // 真实的端到端弹出验证在真机上做（见桥接插件 README 的「已验证程度」）。
    const notifyAttempt = await window.aurora.classisland.notify({
      title: 'Aurora 自测',
      body: '自测提醒通道（预期：结构化失败，因为自测没有 ClassIsland 消费命令）',
      channel: 'custom',
    })
    record(
      'classisland:notify 通道可用且回结构化结果（不抛错）',
      notifyAttempt.ok === true &&
        typeof notifyAttempt.value.ok === 'boolean' &&
        typeof notifyAttempt.value.elapsedMs === 'number',
      JSON.stringify(notifyAttempt.ok ? notifyAttempt.value : notifyAttempt),
    )

    // ─────────────── 日志目录通道（原死通道） ───────────────
    // 只断言通道存在且返回结构化结果：真的打开资源管理器在无头环境没有意义。
    const openLogs = await window.aurora.app.openLogs()
    record(
      'openLogs 通道已接通（不再挂起）',
      typeof openLogs === 'object' && openLogs !== null && typeof openLogs.ok === 'boolean',
      JSON.stringify(openLogs && { ok: openLogs.ok }),
    )

    // ─────────── 计划模式 /plan（docs/06 §29） ───────────
    // 端到端：进入计划模式 → 桩模型调用 submit_plan → 写 md + meta → 列表 / 正文可读
    // → 批准 → 执行轮启动并收尾 → 文件索引变 approved。
    const planSessionId = 'main'
    const planEvents = []
    const offPlanEvents = window.aurora.chat.onEvent((event) => {
      if (event.sessionId === planSessionId) planEvents.push(event)
    })
    const enteredPlan = expectOk(
      'chat.setSessionPlanMode(true)',
      await window.aurora.chat.setSessionPlanMode({ sessionId: planSessionId, active: true }),
    )
    record('计划模式：进入成功', enteredPlan !== null && enteredPlan.active === true, JSON.stringify(enteredPlan))
    const planSend = expectOk(
      'chat.send(/plan 夹具)',
      await window.aurora.chat.send({
        sessionId: planSessionId,
        text: PLAN_MARKER + ' 给登录加一个失败重试',
        origin: 'chat',
      }),
    )
    if (planSend !== null) {
      await waitFor(
        async () => planEvents.some((event) => event.type === 'done' && event.requestId === planSend.requestId),
        (done) => done === true,
        30000,
      )
    }
    const planDone = planSend !== null && planEvents.some(
      (event) => event.type === 'done' && event.requestId === planSend.requestId,
    )
    record('计划模式：提交轮收尾（含 submit_plan 工具轮）', planDone === true, 'done=' + String(planDone))
    record(
      '计划模式：桩服务确实提交过计划',
      planEvents.some(
        (event) =>
          event.type === 'tool' && event.call && event.call.name === 'submit_plan' && event.call.state === 'success',
      ),
      planEvents.filter((event) => event.type === 'tool').map((event) => event.call.name).join(','),
    )
    const planStatus = expectOk(
      'chat.planStatus',
      await window.aurora.chat.planStatus({ sessionId: planSessionId }),
    )
    const planRecord = planStatus === null || planStatus.record === undefined ? null : planStatus.record
    record(
      '计划模式：状态为 active + pending',
      planStatus !== null && planStatus.active === true && planRecord !== null && planRecord.status === 'pending',
      JSON.stringify(planStatus),
    )
    const planFiles = expectOk('plans.list', await window.aurora.plans.list({ sessionId: planSessionId }))
    const planFile =
      planRecord === null || !Array.isArray(planFiles)
        ? undefined
        : planFiles.find((item) => item.id === planRecord.id)
    record(
      '计划文件：已写入并进入侧栏列表（标题来自 # 标题）',
      planFile !== undefined && planFile.title === PLAN_TITLE && planFile.status === 'pending',
      JSON.stringify(planFiles),
    )
    const planContent =
      planRecord === null
        ? null
        : expectOk(
            'plans.read',
            await window.aurora.plans.read({ sessionId: planSessionId, planId: planRecord.id }),
          )
    record(
      '计划文件：plans.read 返回 Markdown 正文',
      planContent !== null &&
        typeof planContent.markdown === 'string' &&
        planContent.markdown.indexOf(PLAN_TITLE) !== -1,
      String(planContent && planContent.markdown ? planContent.markdown.slice(0, 40) : ''),
    )
    const approved =
      planRecord === null
        ? null
        : expectOk(
            'chat.approvePlan',
            await window.aurora.chat.approvePlan({ sessionId: planSessionId, planId: planRecord.id }),
          )
    record(
      '计划模式：批准后状态 approved 且返回执行 requestId',
      approved !== null &&
        approved.plan.active === false &&
        approved.plan.record.status === 'approved' &&
        typeof approved.requestId === 'string',
      JSON.stringify(approved && { active: approved.plan.active, status: approved.plan.record.status }),
    )
    if (approved !== null) {
      await waitFor(
        async () => planEvents.some((event) => event.type === 'done' && event.requestId === approved.requestId),
        (done) => done === true,
        30000,
      )
    }
    record(
      '计划模式：执行轮已启动并收尾（桩回执行标记）',
      approved !== null &&
        planEvents.some(
          (event) =>
            event.type === 'text' &&
            event.requestId === approved.requestId &&
            String(event.delta || '').indexOf(PLAN_EXECUTED_MARKER) !== -1,
        ),
      'requestId=' + String(approved && approved.requestId),
    )
    const planFilesAfter = expectOk(
      'plans.list(批准后)',
      await window.aurora.plans.list({ sessionId: planSessionId }),
    )
    const planFileAfter =
      planRecord === null || !Array.isArray(planFilesAfter)
        ? undefined
        : planFilesAfter.find((item) => item.id === planRecord.id)
    record(
      '计划文件：批准后索引状态同步为 approved',
      planFileAfter !== undefined && planFileAfter.status === 'approved',
      JSON.stringify(planFileAfter),
    )
    // 再进入 / 退出一次，覆盖「退出后 active=false、记录标 exited」的 IPC 路径
    expectOk(
      'chat.setSessionPlanMode(true)#2',
      await window.aurora.chat.setSessionPlanMode({ sessionId: planSessionId, active: true }),
    )
    const exitedPlan = expectOk(
      'chat.setSessionPlanMode(false)',
      await window.aurora.chat.setSessionPlanMode({ sessionId: planSessionId, active: false }),
    )
    record(
      '计划模式：退出后 active=false（计划正文保留）',
      exitedPlan !== null && exitedPlan.active === false,
      JSON.stringify(exitedPlan),
    )
    offPlanEvents()

    // 11. 清理自测写入的配置
    //     （"密文确实落库且可解密"由 hasSecret#smoke / update(llm#stub) 两条断言覆盖：
    //      它们走的是主进程侧 getSecret → decrypt，渲染层只见布尔值。）
    expectOk('settings.clearSecret', await window.aurora.settings.clearSecret('llm.providers.smoke.apiKey'))

    return { results }
  } catch (error) {
    return { fatal: String(error && error.stack ? error.stack : error), results }
  }
})()
`
}
