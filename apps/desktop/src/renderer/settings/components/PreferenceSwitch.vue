<script setup lang="ts">
const props = withDefaults(defineProps<{ modelValue?: boolean; checked?: boolean }>(), {
  checked: undefined,
})
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  change: [event: Event]
}>()
function toggle(event: Event) {
  emit('update:modelValue', (event.currentTarget as HTMLInputElement).checked)
  emit('change', event)
}
</script>

<template>
  <input
    class="pref-switch"
    type="checkbox"
    role="switch"
    :checked="props.checked ?? props.modelValue"
    @change="toggle"
  />
</template>

<style scoped>
input.pref-switch {
  appearance: none;
  display: inline-grid;
  flex: 0 0 auto;
  place-items: center start;
  width: 38px;
  height: 23px;
  padding: 2px;
  margin: 0;
  border: 0;
  border-radius: 20px;
  background: color-mix(in srgb, var(--text-secondary) 32%, var(--fill-2));
  box-shadow: inset 0 0 0 1px #00000008;
  cursor: pointer;
  transition: background-color 0.18s;
}
.pref-switch::before {
  content: '';
  width: 19px;
  height: 19px;
  border-radius: 20px;
  background: white;
  box-shadow:
    0 1px 3px #0003,
    0 0 1px #0003;
  transition:
    translate 0.2s cubic-bezier(0.25, 1, 0.44, 1),
    width 0.14s;
}
input.pref-switch:checked {
  background: var(--aurora-blue);
}
.pref-switch:checked::before {
  translate: 15px 0;
}
.pref-switch:active:enabled::before {
  width: 22px;
}
.pref-switch:checked:active:enabled::before {
  translate: 12px 0;
}
.pref-switch:focus-visible {
  outline: 2px solid var(--aurora-blue);
  outline-offset: 3px;
}
.pref-switch:disabled {
  cursor: default;
  opacity: 0.42;
}
@media (forced-colors: active) {
  input.pref-switch {
    appearance: auto;
  }
  .pref-switch::before {
    display: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  input.pref-switch,
  .pref-switch::before {
    transition: none;
  }
}
</style>
