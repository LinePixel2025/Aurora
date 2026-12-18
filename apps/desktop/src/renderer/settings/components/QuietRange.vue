<script setup lang="ts">
import PreferenceRow from './PreferenceRow.vue'
import TimeDial from '../../shared/components/TimeDial.vue'

type Range = { start: string; end: string }
const props = defineProps<{
  field: 'general.edgeBar.quietHours' | 'advanced.quietHours'
  label: string
  hint: string
  value?: Range | null
}>()
const emit = defineEmits<{ change: [value: Range | null] }>()

function update(key: keyof Range, time: string | null) {
  emit('change', time ? { start: '22:30', end: '07:00', ...props.value, [key]: time } : null)
}
</script>

<template>
  <PreferenceRow as="div" :label="label" :hint="hint">
    <span class="endpoint" :data-field="field + '.start'">
      <TimeDial
        :model-value="value?.start ?? ''"
        placeholder="22:30"
        clearable
        :aria-label="label + '开始'"
        @update:model-value="update('start', $event)"
      />
    </span>
    <span aria-hidden="true">至</span>
    <span class="endpoint" :data-field="field + '.end'">
      <TimeDial
        :model-value="value?.end ?? ''"
        placeholder="07:00"
        clearable
        :aria-label="label + '结束'"
        @update:model-value="update('end', $event)"
      />
    </span>
  </PreferenceRow>
</template>

<style scoped>
.endpoint {
  flex: 1;
  min-width: 0;
  max-width: 150px;
}
</style>
