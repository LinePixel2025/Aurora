<script setup lang="ts">
/**
 * 会话批量操作条（2026-12，docs/07 §2.3 / docs/08 §7）：左栏与设置「会话管理」共用。
 *
 * 纯展示 + 上报意图（emit），选择态 / 执行 / 结果回执由两处容器负责。
 * 只展示与当前选中集合有关的动作：全是未归档 → 「归档」；全是已归档 → 「取消归档」；
 * 混合选中 → 两个都出现（各自只处理对应子集）。删除始终两步确认。
 * `anchorPrefix` 只用于探针锚点（`chat.batch-*` / `sessions.batch-*`）。
 */
import AppButton from './AppButton.vue'

const props = withDefaults(
  defineProps<{
    /** 探针锚点前缀：`chat` 或 `sessions` */
    anchorPrefix: string
    /** 当前选中的有效会话数 */
    selectedCount: number
    /** 选中项中未归档的数量（决定是否显示「归档」） */
    activeCount: number
    /** 选中项中已归档的数量（决定是否显示「取消归档」） */
    archivedCount: number
    /** 当前列表中可选会话总数（0 时禁用全选） */
    selectableCount?: number
    /** 是否已全选 */
    allSelected?: boolean
    /** 批量操作执行中：禁用所有按钮 */
    busy?: boolean
    /** 删除两步确认的第二步态 */
    confirmingDelete?: boolean
  }>(),
  { selectableCount: 0, allSelected: false, busy: false, confirmingDelete: false },
)

const emit = defineEmits<{
  (event: 'toggleAll'): void
  (event: 'archive'): void
  (event: 'unarchive'): void
  (event: 'delete'): void
  (event: 'cancelDelete'): void
}>()

function anchor(suffix: string): string {
  return `${props.anchorPrefix}.${suffix}`
}
</script>

<template>
  <div
    class="session-batch"
    :data-field="anchor('batch-panel')"
    role="group"
    aria-label="会话批量操作"
  >
    <div class="batch-head">
      <span class="batch-count" :data-field="anchor('batch-count')">
        {{ props.busy ? '处理中…' : `已选 ${props.selectedCount} 项` }}
      </span>
      <AppButton
        size="sm"
        variant="ghost"
        :data-field="anchor('batch-select-all')"
        :disabled="props.busy || props.selectableCount === 0"
        @click="emit('toggleAll')"
      >
        {{ props.allSelected ? '取消全选' : '全选' }}
      </AppButton>
    </div>
    <p v-if="props.confirmingDelete" class="batch-hint" :data-field="anchor('batch-confirm')">
      将删除 {{ props.selectedCount }} 个会话，<strong>不可恢复</strong>
    </p>
    <div class="batch-actions">
      <template v-if="props.confirmingDelete">
        <AppButton
          size="sm"
          variant="danger"
          :data-field="anchor('batch-delete')"
          :disabled="props.busy"
          @click="emit('delete')"
        >
          确认删除
        </AppButton>
        <AppButton
          size="sm"
          variant="ghost"
          :data-field="anchor('batch-cancel-delete')"
          :disabled="props.busy"
          @click="emit('cancelDelete')"
        >
          取消
        </AppButton>
      </template>
      <template v-else>
        <AppButton
          v-if="props.activeCount > 0"
          size="sm"
          variant="secondary"
          :data-field="anchor('batch-archive')"
          :disabled="props.busy"
          @click="emit('archive')"
        >
          归档
        </AppButton>
        <AppButton
          v-if="props.archivedCount > 0"
          size="sm"
          variant="secondary"
          :data-field="anchor('batch-unarchive')"
          :disabled="props.busy"
          @click="emit('unarchive')"
        >
          取消归档
        </AppButton>
        <AppButton
          size="sm"
          variant="danger"
          :data-field="anchor('batch-delete')"
          :disabled="props.busy || props.selectedCount === 0"
          @click="emit('delete')"
        >
          删除
        </AppButton>
      </template>
    </div>
  </div>
</template>

<style scoped>
.session-batch {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--fill-1);
}

.batch-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  min-width: 0;
}

.batch-count {
  min-width: 0;
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  color: var(--text-secondary);
  font-variant-numeric: var(--num-tabular);
}

.batch-hint {
  margin: 0;
  font-size: var(--text-xs);
  line-height: var(--leading-normal);
  color: var(--text-secondary);
}

.batch-hint strong {
  color: var(--danger-text);
  font-weight: var(--weight-medium);
}

.batch-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
}
</style>
