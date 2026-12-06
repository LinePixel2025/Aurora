<script setup lang="ts">
/** Center Web 的助手消息图片区：按 imageId 让客户端现场读，服务器只转发。 */
import { onBeforeUnmount, reactive, watch } from 'vue'
import { motion } from 'motion-v'
import type { ChatDisplayImage } from '@aurora/shared'
import { readDisplayImage } from '../../state/commands'

const props = defineProps<{
  images: ChatDisplayImage[]
  clientId: string
  sessionId: string
}>()

interface ImageState {
  dataUrl?: string
  error?: string
  loading: boolean
}

const state = reactive(new Map<string, ImageState>())
let generation = 0

async function load(image: ChatDisplayImage): Promise<void> {
  const existing = state.get(image.id)
  if (existing !== undefined && (existing.loading || existing.dataUrl !== undefined)) return
  state.set(image.id, { loading: true })
  const current = generation
  try {
    const result = await readDisplayImage(props.clientId, props.sessionId, image.id)
    if (current !== generation) return
    state.set(image.id, { loading: false, dataUrl: result.dataUrl })
  } catch (error) {
    if (current !== generation) return
    state.set(image.id, {
      loading: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function reload(): void {
  generation += 1
  for (const image of props.images) void load(image)
}

watch(
  () =>
    `${props.clientId}\u0000${props.sessionId}\u0000${props.images
      .map((image) => image.id)
      .join('\u0000')}`,
  () => reload(),
  { immediate: true },
)

onBeforeUnmount(() => {
  generation += 1
})

/** 入场只给前 8 张错峰，图多时不让末尾等太久 */
function stagger(index: number): number {
  return index < 8 ? index * 0.04 : 0
}
</script>

<template>
  <div v-if="images.length > 0" class="display-images" data-field="chat.display-images">
    <motion.figure
      v-for="(image, index) in images"
      :key="image.id"
      class="display-image"
      :data-image-id="image.id"
      :initial="{ opacity: 1, y: 6 }"
      :animate="{ opacity: 1, y: 0 }"
      :transition="{ duration: 0.3, delay: stagger(index), ease: [0.16, 0.84, 0.3, 1] }"
      :while-hover="{ y: -2 }"
    >
      <img
        v-if="state.get(image.id)?.dataUrl"
        :src="state.get(image.id)!.dataUrl"
        :alt="image.caption || image.name"
        loading="lazy"
      />
      <div
        v-else
        class="display-image-fallback"
        :title="state.get(image.id)?.error || ''"
        :data-error="state.get(image.id)?.error || ''"
      >
        <span>{{ state.get(image.id)?.loading ? '正在加载图片…' : '图片不可用' }}</span>
        <small>{{ image.name }}</small>
      </div>
      <figcaption v-if="image.caption">{{ image.caption }}</figcaption>
    </motion.figure>
  </div>
</template>

<style scoped>
/* 图版 = 刊物插页：细线托裱、图注走衬线斜体；悬停整块微微上浮（版面上"抬起一角"） */
.display-images {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: var(--space-3);
  margin-top: var(--space-4);
  min-width: 0;
}

.display-image {
  margin: 0;
  min-width: 0;
  max-width: 560px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  overflow: hidden;
  background: var(--ed-paper-raised);
  transition:
    border-color var(--transition-fast),
    box-shadow var(--transition-base);
}

.display-image:hover {
  border-color: var(--ed-rule-strong);
  box-shadow: 0 6px 16px -12px color-mix(in srgb, var(--ed-ink) 45%, transparent);
}

.display-image img {
  display: block;
  width: 100%;
  max-height: 420px;
  object-fit: contain;
  background: var(--ed-paper);
}

.display-image-fallback {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  min-height: 120px;
  padding: var(--space-4);
  color: var(--text-muted);
  text-align: center;
}

.display-image-fallback span {
  font-family: var(--font-display);
  font-size: 12.5px;
  font-style: italic;
}

.display-image-fallback small {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.03em;
}

/* 图注：衬线斜体 + 上缘细线，刊物插图的标准注法 */
.display-image figcaption {
  padding: var(--space-2) var(--space-3);
  border-top: 1px solid var(--ed-rule);
  color: var(--text-secondary);
  font-family: var(--font-display);
  font-size: 12.5px;
  font-style: italic;
  line-height: 1.6;
}
</style>
