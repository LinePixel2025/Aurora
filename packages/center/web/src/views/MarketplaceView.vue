<script setup lang="ts">
/**
 * 插件市场（#/marketplace，docs/14 §4）：公开浏览与下载，不要求登录。
 *
 * 安装动作在桌面客户端里完成（设置 → 插件 → 市场）；网页端只负责发现与下载。
 */
import { computed, onMounted, ref } from 'vue'
import { FileDown, Puzzle, Search } from '@aurora/shared/browser'
import { api, type CenterPluginEntry } from '../lib/api'
import { formatTime } from '../lib/format'

const entries = ref<CenterPluginEntry[]>([])
const total = ref(0)
const query = ref('')
const loading = ref(true)
const error = ref('')

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const result = await api.marketplace({ q: query.value.trim(), limit: 50 })
    entries.value = result.entries
    total.value = result.total
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加载失败'
  } finally {
    loading.value = false
  }
}

const heading = computed(() =>
  total.value === 0 ? '插件市场' : `插件市场 · ${total.value} 个插件`,
)

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="market" data-route="marketplace">
    <header class="market-head">
      <div class="market-title">
        <p class="ed-eyebrow market-kicker">Catalogue · 书讯</p>
        <h1>{{ heading }}</h1>
        <p class="market-lede">
          插件为 Aurora 增加 Agent 工具、面板与主题。安装前请确认来源可信：插件以你的用户权限运行。
        </p>
      </div>
      <label class="search">
        <Search :size="14" :stroke-width="1.8" aria-hidden="true" />
        <input
          v-model="query"
          type="search"
          placeholder="搜索名称 / 作者 / 描述"
          @keydown.enter="load"
        />
        <button type="button" @click="load">搜索</button>
      </label>
    </header>

    <p v-if="error" class="market-error">{{ error }}</p>
    <p v-else-if="loading" class="muted">正在读取市场…</p>
    <div v-else-if="entries.length === 0" class="market-empty">
      <Puzzle :size="22" :stroke-width="1.5" aria-hidden="true" />
      <div>
        <p class="empty-title">市场暂无插件。</p>
        <p class="empty-hint">管理员在「插件管理」上传插件包后，条目会出现在这页书架式目录里。</p>
      </div>
    </div>

    <div v-else class="market-grid">
      <article
        v-for="(entry, index) in entries"
        :key="entry.id"
        class="market-card"
        :data-plugin-id="entry.id"
      >
        <div class="card-top">
          <span class="card-no ed-folio">{{ String(index + 1).padStart(2, '0') }}</span>
          <span class="card-version mono">v{{ entry.latestVersion }}</span>
        </div>

        <div class="card-head">
          <img
            v-if="entry.iconUrl"
            class="card-icon"
            :src="entry.iconUrl"
            :alt="`${entry.name} 图标`"
          />
          <span v-else class="card-icon card-icon-fallback">
            <Puzzle :size="18" :stroke-width="1.6" aria-hidden="true" />
          </span>
          <div class="card-title">
            <h2>{{ entry.name }}</h2>
            <span class="card-id mono">{{ entry.id }}</span>
          </div>
        </div>

        <p class="card-summary">{{ entry.summary }}</p>

        <dl class="card-meta">
          <div>
            <dt>作者</dt>
            <dd>{{ entry.author }}</dd>
          </div>
          <div v-if="entry.license">
            <dt>许可</dt>
            <dd>{{ entry.license }}</dd>
          </div>
          <div>
            <dt>更新</dt>
            <dd>{{ formatTime(entry.updatedAt) }}</dd>
          </div>
          <div>
            <dt>下载</dt>
            <dd>{{ entry.downloads }}</dd>
          </div>
        </dl>

        <div class="card-foot">
          <span class="version-list mono">
            {{ entry.versions.map((item) => item.version).join(' · ') }}
          </span>
          <a
            class="download"
            :href="api.pluginDownloadUrl(entry.id)"
            :download="`${entry.id}-${entry.latestVersion}.aurora-plugin`"
          >
            <FileDown :size="14" :stroke-width="1.8" aria-hidden="true" />
            下载安装包
          </a>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.market {
  width: 100%;
  max-width: 1160px;
  margin: 0 auto;
  padding: clamp(28px, 4vw, 56px) var(--ed-gutter) 72px;
}

.market-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 20px 40px;
  align-items: end;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--ed-rule-strong);
}

.market-kicker {
  margin: 0 0 8px;
}

.market-title h1 {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(28px, 3.4vw, 44px);
  font-weight: 500;
  letter-spacing: -0.02em;
  line-height: 1.12;
}

.market-lede {
  max-width: 48em;
  margin: 12px 0 0;
  color: var(--text-secondary);
  font-size: 13.5px;
  line-height: 1.8;
}

.muted {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.search {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 0 6px;
  border-bottom: 1px solid var(--ed-rule-strong);
  transition: border-color var(--transition-fast);
}

.search:focus-within {
  border-color: var(--center-signal);
}

.search svg {
  flex: 0 0 auto;
  color: var(--text-muted);
}

.search input {
  width: 210px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-sm);
}

.search input::placeholder {
  color: var(--text-muted);
}

.search button {
  padding: 2px 0 2px 10px;
  border: 0;
  border-left: 1px solid var(--ed-rule);
  background: transparent;
  color: var(--center-signal);
  font-size: var(--text-xs);
  letter-spacing: 0.06em;
  cursor: pointer;
}

.search button:hover {
  color: var(--text-primary);
}

.market-error {
  margin: 18px 0 0;
  padding-left: 10px;
  border-left: 2px solid var(--danger-text);
  color: var(--danger-text);
  font-size: var(--text-sm);
}

.market > .muted {
  margin-top: 22px;
}

.market-empty {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  margin-top: 22px;
  padding: clamp(20px, 3vw, 28px);
  border: 1px solid var(--ed-rule);
  border-top: 2px solid var(--ed-rule-strong);
  color: var(--text-muted);
}

.empty-title {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: var(--text-lg);
  font-weight: 600;
}

.empty-hint {
  margin: 6px 0 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  line-height: 1.7;
}

.market-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: clamp(20px, 2.6vw, 32px) clamp(24px, 3vw, 40px);
  margin-top: clamp(22px, 3vw, 34px);
}

.market-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 0 18px;
  border-top: 1px solid var(--ed-rule-strong);
  transition:
    border-color var(--transition-fast),
    transform var(--dur-press) var(--ease-standard);
}

.market-card:hover {
  border-top-color: var(--center-signal);
  transform: translateY(-2px);
}

.card-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.card-no {
  color: var(--center-signal);
  font-size: 13px;
  letter-spacing: 0.1em;
}

.card-version {
  color: var(--text-muted);
  font-size: 11px;
  letter-spacing: 0.06em;
}

.card-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.card-icon {
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  border: 1px solid var(--ed-rule);
  border-radius: 2px;
  object-fit: cover;
}

.card-icon-fallback {
  display: grid;
  place-items: center;
  background: var(--fill-1);
  color: var(--text-secondary);
}

.card-title {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}

.card-title h2 {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(20px, 2.2vw, 24px);
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.25;
}

.card-id {
  color: var(--text-muted);
  font-size: 10.5px;
  letter-spacing: 0.04em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card-summary {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.75;
}

.card-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px var(--space-3);
  margin: 0;
  padding: 10px 0;
  border-top: 1px dotted var(--ed-rule);
  border-bottom: 1px dotted var(--ed-rule);
  font-size: var(--text-xs);
}

.card-meta div {
  display: flex;
  gap: 6px;
  min-width: 0;
}

.card-meta dt {
  flex: 0 0 auto;
  color: var(--text-muted);
}

.card-meta dd {
  margin: 0;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.version-list {
  min-width: 0;
  color: var(--text-muted);
  font-size: 10.5px;
  letter-spacing: 0.04em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.download {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  padding: 5px 12px;
  border: 1px solid var(--ed-rule-strong);
  border-radius: 2px;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-xs);
  font-weight: 600;
  letter-spacing: 0.02em;
  text-decoration: none;
  white-space: nowrap;
  transition:
    border-color var(--transition-fast),
    color var(--transition-fast),
    background var(--transition-fast);
}

.download:hover {
  border-color: var(--center-signal);
  background: var(--center-signal);
  color: var(--center-signal-ink);
}

@media (max-width: 860px) {
  .market-head {
    grid-template-columns: minmax(0, 1fr);
  }

  .search {
    width: 100%;
  }

  .search input {
    flex: 1 1 auto;
    width: auto;
    min-width: 0;
  }
}

@media (max-width: 480px) {
  .market-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
