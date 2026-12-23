<script setup lang="ts">
import { computed } from 'vue'
import type { CenterProjectOption } from '@aurora/shared'
import { Check, FolderOpen, Plus } from '@aurora/shared/browser'
import ComposerMenu from './ComposerMenu.vue'

const props = defineProps<{
  open: boolean
  currentId: string
  projects: CenterProjectOption[]
  disabled: boolean
  loading?: boolean
  left?: number
}>()

const emit = defineEmits<{
  select: [projectId: string]
  addProject: []
  close: []
}>()

const known = computed(() => props.projects.some((item) => item.id === props.currentId))

function pick(projectId: string): void {
  if (props.disabled) return
  emit('select', projectId)
}
</script>

<template>
  <ComposerMenu
    :open="open"
    :left="left"
    menu-field="chat.project-menu"
    label="会话项目"
    @close="emit('close')"
  >
    <p class="menu-section-title">会话绑定项目</p>
    <button
      type="button"
      role="menuitemradio"
      class="menu-item"
      :aria-checked="currentId === ''"
      :disabled="disabled"
      data-field="chat.project-none"
      @click="pick('')"
    >
      <span class="menu-item-main">
        <span class="menu-item-label">不绑定项目</span>
        <span class="menu-item-sub">使用客户端默认工作目录</span>
      </span>
      <Check v-if="currentId === ''" class="menu-check" :size="13" aria-hidden="true" />
    </button>

    <div class="project-menu-list">
      <button
        v-for="project in projects"
        :key="project.id"
        type="button"
        role="menuitemradio"
        class="menu-item"
        :aria-checked="currentId === project.id"
        :disabled="disabled"
        :data-project-id="project.id"
        data-field="chat.project-option"
        @click="pick(project.id)"
      >
        <FolderOpen class="menu-item-icon" :size="14" :stroke-width="1.7" aria-hidden="true" />
        <span class="menu-item-main">
          <span class="menu-item-label">{{ project.name }}</span>
          <span v-if="project.root" class="menu-item-sub" :title="project.root">
            {{ project.root }}
          </span>
        </span>
        <Check v-if="currentId === project.id" class="menu-check" :size="13" aria-hidden="true" />
      </button>
    </div>

    <p v-if="currentId !== '' && !known" class="menu-note">
      当前绑定的项目已被移除，请重新选择项目。
    </p>
    <p v-else-if="loading && projects.length === 0" class="menu-empty">正在读取客户端项目…</p>

    <div class="project-menu-footer">
      <button
        type="button"
        class="project-add-btn"
        :disabled="disabled"
        data-action="chat.project-add"
        @click="emit('addProject')"
      >
        <Plus :size="13" :stroke-width="1.9" aria-hidden="true" />
        新建 / 选择项目文件夹…
      </button>
    </div>
  </ComposerMenu>
</template>

<style scoped>
.project-menu-list {
  max-height: 230px;
  overflow-y: auto;
}

.project-menu-footer {
  margin-top: var(--space-1);
  padding-top: var(--space-1);
  border-top: 1px solid var(--ed-rule);
}

.project-add-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: var(--control-h-sm);
  padding: 0 var(--space-2);
  border: none;
  border-radius: 2px;
  background: transparent;
  color: var(--accent-text);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}

.project-add-btn:hover:not(:disabled) {
  background: var(--fill-2);
}

.project-add-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
</style>
