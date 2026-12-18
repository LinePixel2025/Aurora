<script setup lang="ts">
defineProps<{
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg'
  block?: boolean
}>()
</script>

<template>
  <button
    type="button"
    class="pref-action"
    :data-tone="variant"
    :data-size="size"
    :class="{ wide: block }"
  >
    <slot />
  </button>
</template>

<style scoped>
.pref-action {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 4px 14px;
  border-radius: 9px;
  font-size: 13px;
  line-height: 1.4;
  font-weight: 550;
  white-space: nowrap;
  background: var(--bg-raised);
  color: var(--text-primary);
  box-shadow:
    inset 0 0 0 1px var(--border-subtle),
    0 1px 2px #0001;
  cursor: pointer;
  transition:
    filter 0.15s,
    background-color 0.15s;
}
.wide {
  width: 100%;
}
[data-size='sm'] {
  min-height: 28px;
  padding: 3px 11px;
  font-size: 12px;
  border-radius: 8px;
}
[data-size='lg'] {
  min-height: 38px;
  padding-inline: 19px;
  font-size: 14px;
}
[data-tone='primary'] {
  background: var(--aurora-blue);
  color: white;
  box-shadow: 0 1px 2px #0001;
}
[data-tone='ghost'] {
  color: var(--aurora-blue);
  background: transparent;
  box-shadow: none;
}
[data-tone='danger'] {
  color: var(--status-error);
  background: color-mix(in srgb, currentColor 10%, transparent);
  box-shadow: none;
}
.pref-action:hover:enabled {
  filter: brightness(0.94);
  outline: 1px solid var(--border-subtle);
}
.pref-action:active:enabled {
  filter: brightness(0.85);
}
.pref-action:focus-visible {
  outline: 2px solid var(--aurora-blue);
  outline-offset: 2px;
}
.pref-action:disabled {
  opacity: 0.44;
  cursor: default;
  box-shadow: none;
}
</style>
