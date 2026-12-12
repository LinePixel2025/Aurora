<script setup lang="ts">
/**
 * 文件互传模式选择（docs/12 §1）：两档互斥，选中即强制；不做「自动」第三档。
 * 文件页用完整尺寸，控制台头部用 compact（不挤掉「发送文件」）。
 */
import type { CenterFileTransferMode } from '@aurora/shared'
import { TRANSFER_MODE_LABELS, setTransferMode, transferMode } from '../lib/transfer-mode'

withDefaults(
  defineProps<{
    /** 探针锚点：文件页 / 控制台各一个 */
    field?: string
    compact?: boolean
  }>(),
  { field: 'files.transfer-mode', compact: false },
)

const options: Array<{ value: CenterFileTransferMode; label: string }> = [
  { value: 'relay', label: TRANSFER_MODE_LABELS.relay },
  { value: 'lan', label: TRANSFER_MODE_LABELS.lan },
]
</script>

<template>
  <div
    class="transfer-mode"
    :class="{ compact }"
    :data-field="field"
    role="group"
    aria-label="文件传输方式"
  >
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      class="transfer-mode-option"
      :class="{ 'is-active': transferMode === option.value }"
      :aria-pressed="transferMode === option.value"
      :data-action="'transfer-mode.' + option.value"
      @click="setTransferMode(option.value)"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<style scoped>
.transfer-mode {
  display: inline-flex;
  border: 1px solid var(--ed-rule-strong);
  background: transparent;
}

.transfer-mode-option {
  min-height: var(--control-h-sm);
  padding: 0 12px;
  border: 0;
  border-right: 1px solid var(--ed-rule);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.transfer-mode-option:last-child {
  border-right: 0;
}

.transfer-mode-option:hover {
  color: var(--text-primary);
}

.transfer-mode-option.is-active {
  background: var(--ed-ink);
  color: var(--ed-paper);
}

.transfer-mode-option:focus-visible {
  outline: 2px solid var(--center-signal);
  outline-offset: 1px;
}

.transfer-mode.compact .transfer-mode-option {
  min-height: 26px;
  padding: 0 8px;
  font-size: 11px;
}
</style>
