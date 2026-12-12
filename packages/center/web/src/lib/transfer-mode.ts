/**
 * Center 文件互传的模式选择（docs/12 §1）：localStorage 记住上次选择，默认「Center 中转」。
 *
 * 选定后 transferFile 只走该模式，失败直接报原因，不再自动回落 —— 这是本轮的核心口径。
 */
import { ref } from 'vue'
import type { CenterFileTransferMode } from '@aurora/shared'

const STORAGE_KEY = 'aurora-center-transfer-mode'

function load(): CenterFileTransferMode {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)
    return value === 'lan' || value === 'relay' ? value : 'relay'
  } catch {
    // 隐私模式 / 禁用 localStorage：用默认值，不阻断页面
    return 'relay'
  }
}

export const transferMode = ref<CenterFileTransferMode>(load())

export function setTransferMode(mode: CenterFileTransferMode): void {
  transferMode.value = mode
  try {
    window.localStorage.setItem(STORAGE_KEY, mode)
  } catch {
    // 同上：记住偏好不是关键路径
  }
}

export const TRANSFER_MODE_LABELS: Record<CenterFileTransferMode, string> = {
  relay: 'Aurora Center 中转',
  lan: '局域网直传',
}
