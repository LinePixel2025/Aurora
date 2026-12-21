<script setup lang="ts">
import LiquidGlassLens from './LiquidGlassLens.vue'

defineProps<{ left?: number }>()
</script>

<template>
  <div
    class="composer-flyout glass-panel composer-popup"
    :style="{ left: left === undefined ? undefined : `${left}px` }"
  >
    <LiquidGlassLens />
    <div class="composer-popup-scroll">
      <slot />
    </div>
    <slot name="footer" />
  </div>
</template>

<style scoped>
/* Keep the lens outside the scroller and let the shared flyout height cap the content. */
.composer-popup {
  display: flex;
  flex-direction: column;
  overflow: visible;
  white-space: normal;
}

.composer-popup-scroll {
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  border-radius: inherit;
  padding: var(--popup-padding, var(--space-1));
}

.composer-popup-scroll:not(:last-child) {
  border-bottom-left-radius: 0;
  border-bottom-right-radius: 0;
}

.composer-popup-scroll::-webkit-scrollbar-track {
  margin-block: var(--radius-md);
}
</style>
