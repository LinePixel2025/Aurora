<script setup lang="ts">
import { useId } from 'vue'
import PreferenceHelp from './PreferenceHelp.vue'
defineProps<{
  unit?: string
  label: string
  hint?: string
  inlineHint?: boolean
  required?: boolean
  as?: 'div' | 'label'
}>()
const id = useId()
</script>

<template>
  <component
    :is="as ?? 'label'"
    class="pref-row"
    :role="as === 'div' ? 'group' : undefined"
    :aria-labelledby="id"
    :aria-describedby="hint && inlineHint ? id + '-detail' : undefined"
  >
    <span class="pref-copy">
      <span class="pref-name">
        <span :id="id">{{ label }}<span v-if="required" class="pref-required"> *</span></span>
        <PreferenceHelp v-if="hint && !inlineHint" :label="label" :text="hint" />
      </span>
      <span v-if="hint && inlineHint" :id="id + '-detail'" class="pref-detail">{{ hint }}</span>
    </span>
    <span class="pref-value" :data-unit="unit"><slot /></span>
  </component>
</template>

<style scoped>
.pref-row {
  display: grid;
  grid-template-columns: minmax(120px, 37%) minmax(0, 1fr);
  align-items: center;
  column-gap: var(--pref-pad);
  row-gap: 7px;
  min-height: var(--pref-height);
  padding: var(--pref-space) 0;
}
.pref-row:has(> .pref-value > :is(.pref-switch, input[type='number']):only-child) {
  grid-template-columns: minmax(0, 1fr) auto;
}
.pref-row:has(.pref-switch:only-child:enabled) {
  cursor: pointer;
}
.pref-row:has(.pref-switch:only-child:disabled) .pref-copy {
  opacity: 0.65;
}
.pref-copy {
  min-width: 0;
  display: grid;
  gap: 3px;
  overflow-wrap: anywhere;
}
.pref-name {
  display: flex;
  align-items: center;
  font-size: 14px;
  line-height: 1.45;
  color: var(--text-primary);
  font-weight: 500;
}
.pref-detail {
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.5;
  text-wrap: pretty;
}
.pref-required {
  color: var(--status-error);
}
.pref-value {
  min-width: 0;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: flex-end;
}
.pref-value:has(> select:only-child) {
  justify-self: end;
  width: min(100%, 300px);
}

.pref-value:has(> input[type='number']:only-child) {
  width: 112px;
}
.pref-value[data-unit]:has(> input[type='number']:only-child) {
  width: 150px;
}
.pref-value[data-unit]::after {
  content: attr(data-unit);
  flex: none;
  width: 30px;
  font-size: 12px;
  color: var(--text-secondary);
  text-align: center;
}
@container preferences (max-width: 440px) {
  .pref-row:not(:has(> .pref-value > :is(.pref-switch, input[type='number']):only-child)) {
    grid-template-columns: minmax(0, 1fr);
  }
  .pref-value:has(> select:only-child) {
    width: 100%;
  }
}
</style>
