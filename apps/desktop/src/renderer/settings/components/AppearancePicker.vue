<script setup lang="ts">
import PreferenceRow from './PreferenceRow.vue'
const ACCENTS = {
  aurora: '#0a84ff',
  teal: '#14b8a6',
  violet: '#8b5cf6',
  rose: '#f43f5e',
  amber: '#f59e0b',
} as const

const ACCENT_LABELS: Record<keyof typeof ACCENTS, string> = {
  aurora: '品牌蓝',
  teal: '青',
  violet: '紫',
  rose: '玫瑰',
  amber: '琥珀',
}

const THEMES = [
  { key: 'system', label: '跟随系统' },
  { key: 'light', label: '浅色' },
  { key: 'dark', label: '深色' },
] as const

type Theme = (typeof THEMES)[number]['key']
type Accent = keyof typeof ACCENTS
defineProps<{ theme?: Theme; accent?: Accent }>()
defineEmits<{ theme: [theme: Theme]; accent: [accent: Accent] }>()
</script>
<template>
  <div class="looks" data-field="appearance.theme" role="group" aria-label="主题">
    <button
      v-for="mode in THEMES"
      :key="mode.key"
      type="button"
      :aria-pressed="theme === mode.key"
      @click="$emit('theme', mode.key)"
    >
      <span class="desktop" :class="mode.key" aria-hidden="true">
        <span class="sample"><i /><i /><i /></span>
      </span>
      <span class="caption"><span class="choice" />{{ mode.label }}</span>
    </button>
  </div>
  <PreferenceRow data-field="appearance.accent" label="强调色" as="div">
    <span class="color-name">{{ ACCENT_LABELS[accent ?? 'aurora'] }}</span>
    <button
      v-for="(color, key) in ACCENTS"
      :key="key"
      type="button"
      class="swatch"
      :style="{ '--swatch': color }"
      :aria-label="ACCENT_LABELS[key]"
      :title="ACCENT_LABELS[key]"
      :aria-pressed="key === accent"
      @click="$emit('accent', key)"
    />
  </PreferenceRow>
</template>
<style scoped>
.looks {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
  margin: 5px 2px 8px;
}
.looks button {
  display: grid;
  gap: 9px;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 13px;
}
.desktop {
  display: grid;
  place-items: end center;
  overflow: hidden;
  isolation: isolate;
  height: clamp(68px, 10vw, 92px);
  border-radius: 10px;
  background:
    radial-gradient(ellipse at 90% 120%, #ffc6a1 5%, transparent 65%),
    linear-gradient(140deg, #676be7 3%, #c191ff 52%, #ff9da8);
}
.desktop.dark {
  background:
    radial-gradient(ellipse at 0 100%, #395fd5, transparent 67%),
    linear-gradient(145deg, #392885, #172048 58%, #8263da);
}
.desktop.system {
  background: linear-gradient(122deg, #86dcf7, #547cff 50%, #4041b0 50%, #292963);
}
.sample {
  width: 74%;
  height: 82%;
  border-radius: 8px 8px 0 0;
  position: relative;
  background: linear-gradient(90deg, #ecedf7 30%, #fff 30%);
  box-shadow: 0 3px 14px #161b4d40;
}
.dark .sample {
  background: linear-gradient(90deg, #35374e 30%, #232338 30%);
}
.system .sample {
  background: linear-gradient(90deg, #ecedf7 30%, white 30% 50%, #232338 50%);
}
.sample::before,
.sample::after,
.sample i {
  content: '';
  position: absolute;
  left: 6%;
  top: 14%;
  width: 4px;
  height: 4px;
  border-radius: 4px;
  background: #fa685d;
  box-shadow:
    6px 0 #ffbd40,
    12px 0 #38c75d;
}
.sample::after {
  width: 20%;
  left: 5%;
  height: 13%;
  top: 34%;
  background: var(--aurora-blue);
  box-shadow:
    0 12px #85869a36,
    0 24px #85869a36;
}
.sample i {
  width: 52%;
  left: 39%;
  height: 16%;
  background: #9195ad33;
  box-shadow: none;
}
.sample i:nth-child(2) {
  top: 39%;
}
.sample i:nth-child(3) {
  top: 64%;
}
.caption {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
.choice {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1px solid var(--border-strong);
}
[aria-pressed='true'] .choice {
  border: 4px solid var(--aurora-blue);
}
[aria-pressed='true'] .desktop {
  outline: 2px solid var(--aurora-blue);
  outline-offset: 2px;
}
[aria-pressed='true'] .caption {
  color: var(--text-primary);
  font-weight: 600;
}
.looks button:hover .desktop {
  filter: brightness(1.05);
}
.color-name {
  color: var(--text-secondary);
  font-size: 12px;
  margin-right: 5px;
}
.swatch {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--swatch);
  cursor: pointer;
}
.swatch[aria-pressed='true'] {
  outline: 2px solid var(--swatch);
  outline-offset: 2px;
}
.swatch[aria-pressed='true']::after {
  content: '';
  width: 9px;
  height: 5px;
  border-left: 2px solid white;
  border-bottom: 2px solid white;
  transform: translateY(-1px) rotate(-45deg);
}
@container preferences (max-width:480px) {
  .color-name {
    display: none;
  }
}
</style>
