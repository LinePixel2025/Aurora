<script setup lang="ts">
/**
 * 更新说明的共享展示（docs/07 §2.2.4、docs/09 §5）。
 *
 * 说明文本只来自 Aurora Center 发布记录；先经 `renderMarkdown`（html:false）
 * 转义再套白名单结构，禁止裸 v-html。无说明时仅在有 Center 链接时给出入口。
 */
import { computed } from 'vue'
import { renderMarkdown } from '@aurora/shared/browser'

const props = defineProps<{
  notes?: string
  releaseUrl?: string
  emptyText?: string
}>()

const html = computed(() => renderMarkdown(props.notes ?? ''))
</script>

<template>
  <div class="update-release-notes" data-field="update.notes-body">
    <!-- eslint-disable-next-line vue/no-v-html -- renderMarkdown 输出（html:false） -->
    <div v-if="html !== ''" class="md update-release-notes-md" v-html="html"></div>
    <div v-else class="update-release-notes-empty">
      <p>{{ emptyText ?? '本次更新未提供更新说明。' }}</p>
      <a
        v-if="releaseUrl !== undefined && releaseUrl !== ''"
        :href="releaseUrl"
        target="_blank"
        rel="noopener noreferrer nofollow"
      >
        在 Aurora Center 查看
      </a>
    </div>
  </div>
</template>

<style scoped>
.update-release-notes {
  display: flex;
  flex-direction: column;
  min-height: 100%;
}

.update-release-notes-md {
  padding: 6px 20px 14px;
}

.update-release-notes-empty {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 140px;
  padding: 24px;
  color: var(--text-secondary);
  font-size: 13px;
  text-align: center;
}

.update-release-notes-empty p {
  margin: 0;
}

.update-release-notes-empty a {
  color: var(--accent-text);
  text-decoration: none;
}

.update-release-notes-empty a:hover {
  text-decoration: underline;
}
</style>
