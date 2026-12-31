import { onUnmounted, ref, type Ref } from 'vue'

export function useBackgroundOrganizer(error: Ref<string | null>, message: Ref<string | null>) {
  const organizing = ref(false)
  const organizeHint = '后台模型将整理已启用来源的全部有效记忆，可能计费'
  let timer: ReturnType<typeof setTimeout> | undefined
  onUnmounted(() => clearTimeout(timer))
  async function organizeBackground() {
    if (organizing.value) return
    organizing.value = true
    error.value = null
    message.value = null
    clearTimeout(timer)
    try {
      const result = await window.aurora.awareness.organizeBackground()
      if (!result.ok) {
        error.value = result.message
        return
      }
      const { notes, groups } = result.value
      const status = notes
        ? '已整理 ' + notes + ' 条记忆，生成 ' + groups + ' 条摘要并更新索引'
        : '已启用的来源暂无有效记忆'
      message.value = status
      timer = setTimeout(() => {
        if (message.value === status) message.value = null
      }, 6000)
    } catch {
      error.value = '无法完成后台记忆整理，请稍后重试'
    } finally {
      organizing.value = false
    }
  }
  return { organizing, organizeHint, organizeBackground }
}
