import { describe, expect, it } from 'vitest'
import { jobStatusLabel, pendingReasonLabel } from './format.js'

describe('Center 任务文案（阶段 03）', () => {
  it('needs-reconcile 显示为需核对，旧客户端遇到未知原因原样降级不崩溃', () => {
    expect(pendingReasonLabel('needs-reconcile')).toContain('核对')
    expect(pendingReasonLabel('max-rounds')).toBe('已达轮次上限')
    expect(pendingReasonLabel('aborted')).toBe('已被取消')
    expect(pendingReasonLabel('verification')).toBe('验收未通过')
    expect(pendingReasonLabel('future-reason')).toBe('future-reason')
  })

  it('paused 仍是已暂停，不因新暂停原因改变任务状态标签', () => {
    expect(jobStatusLabel('paused')).toBe('已暂停')
  })
})
