/// <reference types="vite/client" />

import type { AuroraApi } from '@aurora/shared'

declare global {
  interface Window {
    /** preload 通过 contextBridge 暴露的白名单 API（docs/02 §6） */
    aurora: AuroraApi
    /** 隐藏窗口回收探针（主进程只读调用；仅 chat 窗口暴露，不传输草稿内容）。 */
    __auroraReclaimState?: {
      snapshot(): { locationToken: string; busy: boolean }
    }
  }
}

export {}
