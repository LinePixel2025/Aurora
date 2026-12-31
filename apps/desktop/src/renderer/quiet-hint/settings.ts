import { ref } from 'vue'
import { applyAppearance } from '../shared/appearance.js'

/** 柔光粒子光尘开关（`notifications.quietHintParticles`），默认开启。 */
export const quietHintParticles = ref(true)

/** 浮层不启动 Pinia：读一次设置并订阅 settings:changed，实时跟随外观与粒子配置。 */
export function startQuietHintAppearance(): void {
  const apply = (settings: {
    appearance: Parameters<typeof applyAppearance>[0]
    notifications?: { quietHintParticles?: boolean }
  }): void => {
    applyAppearance(settings.appearance)
    quietHintParticles.value = settings.notifications?.quietHintParticles !== false
  }
  void window.aurora.settings
    .get()
    .then((result) => {
      if (result.ok) apply(result.value)
    })
    .catch(() => {
      // 首读失败按默认外观处理，下一次 settings:changed 广播会纠正
    })
  window.aurora.settings.onChanged(apply)
}
