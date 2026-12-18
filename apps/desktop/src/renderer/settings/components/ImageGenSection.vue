<script setup lang="ts">
import PreferenceSwitch from './PreferenceSwitch.vue'
/**
 * 生图模型区组（docs/08 §1、Betav2 规格 §9）：provider **目录行列表 + 一次只开一张编辑卡**。
 *
 * 与 `LlmPage.vue` / `TtsSection.vue` 的 provider CRUD 完全同一套写法（那两处是模板）：
 * 页头摘要（启用状态 · 当前默认 provider）→ 常显区（总开关 / 默认 provider，**不门控**——
 * 总开关跟着自己藏起来就再也开不回来）→ 工具行（+ 添加生图模型）→ 行列表 → 空状态；
 * 危险操作走**就地二次确认**，凭据是 write-only 输入，页面永不回显明文。
 *
 * 写回语义（踩过的坑，别退化）：
 * - `settings:update` 只有**顶层浅合并**，`providers` 里已有的条目原样回传再覆盖当前一个；
 * - `apiKeyEnc: ''` 留在 patch 里是**安全的**：主进程对「已有 provider + 空密文」按
 *   「本次不改凭据」处理（新建时 Schema 要求该字段存在，所以必须带）；
 * - 明文 `apiKey` 只走 `settings:setSecrets`（`stt.providers.<id>.apiKey` 同款路径），
 *   且必须**先** update 落条目再写凭据 —— 主进程给「配置里不存在的路径」写密文会直接抛错；
 * - 删除必须显式声明 `removedProviders: [id]`（record 缺项 ≠ 删除）。
 */
import { computed, ref, watch } from 'vue'
import { ChevronRight } from '@aurora/shared/browser'
import {
  CENTER_OFFICIAL_PROVIDER_IDS,
  IMAGEGEN_PRESETS,
  IMAGEGEN_SIZES,
  isCenterOfficialProviderId,
  type ImageGenProviderConfig,
  type SettingsPatch,
} from '@aurora/shared/browser'
import PreferenceButton from './PreferenceButton.vue'
import AppToast from '../../shared/components/AppToast.vue'
import PreferenceRow from './PreferenceRow.vue'
import CenterOfficialProviderRow from './CenterOfficialProviderRow.vue'
import ProviderAddDialog, { type ProviderAddPayload } from './ProviderAddDialog.vue'
import { useCenterOfficialCatalog } from '../../shared/composables/useCenterOfficialCatalog.js'
import {
  officialModelDetails,
  resolveEffectiveOfficialModel,
} from '../composables/centerOfficialModel.js'
import { useSettingsStore } from '../../shared/stores.js'

interface ProviderDraft extends ImageGenProviderConfig {
  id: string
  /** 页面草稿里的明文 Key；`apiKeySet` 为 true 时留空表示「本次不改凭据」 */
  apiKey: string
  apiKeySet: boolean
}

/** 页面两态：目录列表 / 编辑（最多一张卡，由单值 `editingId` 决定是哪一张） */
type PageMode = 'list' | 'edit'

const settingsStore = useSettingsStore()
const { catalog } = useCenterOfficialCatalog()

const message = ref<string | null>(null)
const error = ref<string | null>(null)
/** 添加弹窗开关 / 在途状态（v47 起添加流程从页内表单改为独立弹窗） */
const showAdd = ref(false)
const adding = ref(false)

const mode = ref<PageMode>('list')
const editingId = ref<string | null>(null)
/** 删除的二次确认：待确认的 provider id（单值，同一时刻只确认一个） */
const pendingRemoveId = ref<string | null>(null)

/** 区组折叠状态（默认展开：字段与探针锚点常在 DOM 里） */
const open = ref(true)

const imagegen = computed(() => settingsStore.settings?.imagegen ?? null)
const activeId = computed(() => imagegen.value?.active ?? '')
const enabled = computed(() => imagegen.value?.enabled ?? false)
const officialProviderId = CENTER_OFFICIAL_PROVIDER_IDS.imagegen
const officialSelection = computed(
  () => settingsStore.settings?.center.officialModels.imagegen ?? { enabled: false, model: '' },
)
const officialProvider = computed(
  () => settingsStore.settings?.imagegen.providers[officialProviderId] ?? null,
)
const officialEnabled = computed(() => officialSelection.value.enabled)
const officialService = computed(() => catalog.value?.services.imagegen)
/** 官方行是否展示：v47 起不仅看 enabled，目录 / 镜像 Provider 可用时也展示（选中即写 enabled=true）。 */
const officialVisible = computed(
  () =>
    officialEnabled.value || officialProvider.value !== null || officialService.value !== undefined,
)
const effectiveOfficial = computed(() =>
  resolveEffectiveOfficialModel(
    officialService.value,
    officialSelection.value.model,
    officialProvider.value?.model ?? '',
  ),
)
const officialModel = computed(() => effectiveOfficial.value.model)
const officialAvailable = computed(
  () =>
    officialService.value !== undefined &&
    officialProvider.value !== null &&
    officialProvider.value.baseUrl.trim() !== '' &&
    officialModel.value !== '',
)
const officialDetails = computed(() =>
  officialModelDetails(
    'imagegen',
    officialModel.value,
    effectiveOfficial.value.entry,
    officialProvider.value ?? undefined,
  ),
)

/** 官方行选模：写 `center.officialModels.imagegen.model`，入口已并入本页（docs/08 §8）。 */
async function onOfficialModelChange(model: string): Promise<void> {
  const settings = settingsStore.settings
  if (settings === null) return
  const patch: SettingsPatch = {
    center: {
      officialModels: { ...settings.center.officialModels, imagegen: { enabled: true, model } },
    },
  }
  const ok = await settingsStore.update(patch)
  error.value = ok ? null : (settingsStore.error ?? '保存失败')
}
const selectableProviders = computed<
  Array<{ id: string; model: string; official: boolean; available: boolean }>
>(() => [
  ...(officialVisible.value
    ? [
        {
          id: officialProviderId,
          model: officialModel.value,
          official: true,
          available: officialAvailable.value,
        },
      ]
    : []),
  ...drafts.value.map((draft) => ({
    id: draft.id,
    model: draft.model,
    official: false,
    available: true,
  })),
])
const hasProviders = computed(() => selectableProviders.value.length > 0)
/** 添加弹窗的重名校验集合：已保存 provider + 官方保留 id */
const existingProviderIds = computed(() => {
  const settings = settingsStore.settings
  const ids = settings === null ? [] : Object.keys(settings.imagegen.providers)
  return Array.from(new Set([...ids, ...Object.values(CENTER_OFFICIAL_PROVIDER_IDS)]))
})

function isEditing(id: string): boolean {
  return mode.value === 'edit' && editingId.value === id
}

/**
 * settings 的镜像；`syncDrafts` 只重写它，**不动**编辑卡正在改的那份对象引用。
 * 添加流程已改为弹窗（提交即落盘），因此不再维护「未落盘的新建草稿」。
 */
const savedDrafts = ref<ProviderDraft[]>([])

/** 列表 = 已保存的 provider 镜像 */
const drafts = computed<ProviderDraft[]>(() => savedDrafts.value)

function syncDrafts(): void {
  const settings = settingsStore.settings
  if (!settings) return
  const previous = savedDrafts.value
  const editing = editingId.value
  savedDrafts.value = Object.entries(settings.imagegen.providers)
    .filter(([id]) => !isCenterOfficialProviderId(id))
    .map(([id, provider]) => {
      // 兑现上面那条注释：编辑卡正在改的那一份**按 id 复用旧对象引用** ——
      // 广播到达（或任何即时保存动作触发的 `settings:changed`）都不回退卡内内容、不关编辑器。
      // 其余行每次重建，别处改过的值照常反映到列表。
      const reused = editing === id ? previous.find((draft) => draft.id === id) : undefined
      if (reused !== undefined) return reused
      return {
        id,
        ...provider,
        apiKey: '',
        apiKeySet: Boolean((provider as unknown as { apiKeySet?: boolean }).apiKeySet),
      }
    })
  // provider 被别处删掉（如 `set_setting`）时，编辑卡 / 确认条不能指着一个不存在的行。
  // 未落盘的新建草稿不在 settings 里，所以先把它排除在判断之外。
  if (editing !== null && !hasSaved(editing)) closeEditor()
  if (
    pendingRemoveId.value !== null &&
    !drafts.value.some((draft) => draft.id === pendingRemoveId.value)
  ) {
    pendingRemoveId.value = null
  }
}

/** 该 id 是否已经在配置里（与「未落盘草稿」相对） */
function hasSaved(id: string): boolean {
  return savedDrafts.value.some((draft) => draft.id === id)
}

watch(
  () => settingsStore.settings,
  () => syncDrafts(),
  { immediate: true },
)

function openEditor(id: string): void {
  mode.value = 'edit'
  editingId.value = id
  pendingRemoveId.value = null
  error.value = null
}

function closeEditor(): void {
  mode.value = 'list'
  editingId.value = null
  pendingRemoveId.value = null
}

/** 添加入口：打开独立弹窗（v47），页内不再展开添加表单 */
function openAdd(): void {
  mode.value = 'list'
  editingId.value = null
  pendingRemoveId.value = null
  message.value = null
  error.value = null
  showAdd.value = true
}

function closeAdd(): void {
  if (adding.value) return
  showAdd.value = false
  error.value = null
}

/** 弹窗提交：构造新建草稿并复用 `saveProvider`；成功后关闭弹窗并打开编辑卡 */
async function addProvider(payload: ProviderAddPayload): Promise<void> {
  const draft: ProviderDraft = {
    id: payload.id,
    type: 'openai-compat',
    baseUrl: payload.baseUrl,
    apiKeyEnc: '',
    model: payload.model,
    size: payload.size as ImageGenProviderConfig['size'],
    apiKey: payload.apiKey,
    apiKeySet: false,
  }
  adding.value = true
  error.value = null
  const ok = await saveProvider(draft)
  adding.value = false
  if (!ok) {
    // 配置已落盘但凭据写入失败：关掉弹窗并打开编辑卡，避免同名 id 把用户卡在重复校验里。
    if (settingsStore.settings?.imagegen.providers[draft.id] !== undefined) {
      showAdd.value = false
      openEditor(draft.id)
    }
    return
  }
  showAdd.value = false
  message.value = `已添加 ${draft.id}`
  openEditor(draft.id)
}

/**
 * 保存一个生图 provider。写回语义与 `TtsSection.saveProvider` 逐条一致（见文件头注释）。
 */
async function saveProvider(draft: ProviderDraft): Promise<boolean> {
  const settings = settingsStore.settings
  if (!settings) return false
  // 必填项当场校验：指出是谁的哪个字段，而不是保存后由 Schema 兜底
  if (draft.baseUrl.trim() === '') {
    error.value = `请填写 ${draft.id} 的 baseURL`
    return false
  }
  if (draft.model.trim() === '') {
    error.value = `请填写 ${draft.id} 的模型名`
    return false
  }
  const ok = await settingsStore.update({
    imagegen: {
      // 没有任何 provider 被设为默认时，第一个保存的自动成为默认。
      active: settings.imagegen.active === '' ? draft.id : settings.imagegen.active,
      providers: {
        ...settings.imagegen.providers,
        [draft.id]: {
          type: 'openai-compat',
          baseUrl: draft.baseUrl.trim(),
          apiKeyEnc: '',
          model: draft.model.trim(),
          size: draft.size,
        },
      },
    },
  })
  if (!ok) {
    error.value = settingsStore.error
    return false
  }
  if (draft.apiKey.trim() !== '') {
    const result = await window.aurora.settings.setSecrets({
      [`imagegen.providers.${draft.id}.apiKey`]: draft.apiKey.trim(),
    })
    if (!result.ok) {
      error.value = result.message
      return false
    }
    draft.apiKey = ''
    draft.apiKeySet = true
    if (!result.value.persisted) {
      error.value = '安全存储不可用：API Key 只保留在本次运行的内存中'
    }
  }
  // 落盘成功：新建草稿升级成普通行
  // 落盘成功后由 settings:changed 广播驱动 `syncDrafts` 重建列表。
  syncDrafts()
  return true
}

/** 「应用」：只提交这一张卡；成功后回到列表态 */
async function applyDraft(draft: ProviderDraft): Promise<void> {
  message.value = null
  error.value = null
  if (!(await saveProvider(draft))) return
  message.value = `已保存 ${draft.id}`
  closeEditor()
}

/** 删除入口：先亮出确认条，不直接生效 */
function requestRemove(id: string): void {
  pendingRemoveId.value = pendingRemoveId.value === id ? null : id
  message.value = null
  error.value = null
}

/**
 * 删除一个 provider：record 缺项 ≠ 删除，必须显式声明 `removedProviders: [id]`；
 * 凭据清理由主进程在删除成功之后一并做，这里不再单独 `clearSecret`。
 */
async function removeProvider(id: string): Promise<void> {
  const settings = settingsStore.settings
  if (!settings) return
  const next = { ...settings.imagegen.providers }
  delete next[id]
  const ok = await settingsStore.update({
    imagegen: {
      active: settings.imagegen.active === id ? '' : settings.imagegen.active,
      providers: next,
      removedProviders: [id],
    },
  })
  if (!ok) {
    error.value = settingsStore.error
    return
  }
  pendingRemoveId.value = null
  if (editingId.value === id) closeEditor()
  syncDrafts()
  message.value = `已删除 ${id}`
}

/**
 * 常显区的保存：`enabled` 是 `imagegen` 的顶层字段，而 `settings:update` 只做**顶层浅合并**
 * （`imagegen` 整对象被替换），所以每次都要显式带上 `active` 与**完整**的 `providers` ——
 * 漏掉 provider 表等于把已配置的模型一次性清空。`removedProviders` 是删除指令，这里不写。
 */
async function saveEnabled(next: boolean): Promise<void> {
  const settings = settingsStore.settings
  if (!settings) return
  const ok = await settingsStore.update({
    imagegen: {
      enabled: next,
      active: settings.imagegen.active,
      providers: settings.imagegen.providers,
    },
  })
  if (!ok) error.value = settingsStore.error
  else {
    message.value = '已保存'
    error.value = null
  }
}

/** 页头下拉切换默认模型：只改 `active`，provider 表原样回传 */
async function setActive(id: string): Promise<void> {
  const settings = settingsStore.settings
  if (!settings) return
  const ok = await settingsStore.update({
    imagegen: { active: id, providers: settings.imagegen.providers },
  })
  if (!ok) error.value = settingsStore.error
  else message.value = `默认生图模型已切换为 ${id}`
}
</script>

<template>
  <section class="group section-card">
    <button class="group-head" type="button" :aria-expanded="open" @click="open = !open">
      <ChevronRight
        class="chevron"
        :class="{ open }"
        :size="14"
        :stroke-width="1.8"
        aria-hidden="true"
      />
      <span class="section-title">生图模型</span>
      <span class="group-summary tiny muted grow">
        {{ enabled ? '已启用' : '已停用' }} ·
        {{ hasProviders ? `${selectableProviders.length} 个模型` : '未配置' }}
      </span>
    </button>

    <Transition name="collapse">
      <div v-if="open" class="group-body">
        <p class="section-desc">
          让 Agent 用 <code class="mono">generate_image</code>
          生成图片（花 API 费用），每次执行前会弹确认卡；凭据加密保存在本机。
        </p>

        <AppToast v-if="message" tone="ok">{{ message }}</AppToast>
        <AppToast v-if="error && !showAdd" tone="error">{{ error }}</AppToast>

        <!-- 常显区：两项都不门控（总开关就在其中，跟着它藏起来就再也开不回来） -->
        <PreferenceRow
          data-field="imagegen.enabled"
          label="启用图像生成"
          hint="关闭后 generate_image 不再注册，已保存的模型保留"
        >
          <PreferenceSwitch
            :checked="enabled"
            @change="saveEnabled(($event.target as HTMLInputElement).checked)"
          />
        </PreferenceRow>

        <PreferenceRow
          data-field="imagegen.active"
          label="默认生图模型"
          hint="生成时默认使用它；留空表示尚未配置"
        >
          <select
            class="input"
            :value="activeId"
            :disabled="!hasProviders"
            @change="setActive(($event.target as HTMLSelectElement).value)"
          >
            <option value="">（未配置）</option>
            <option
              v-for="provider in selectableProviders"
              :key="provider.id"
              :value="provider.id"
              :disabled="provider.official && !provider.available && provider.id !== activeId"
            >
              {{
                provider.official
                  ? `${provider.id} · ${provider.model || 'Center 官方'}`
                  : provider.id
              }}{{ provider.official && !provider.available ? '（Center 暂不可用）' : '' }}
            </option>
          </select>
        </PreferenceRow>
        <!-- 空状态：没有模型时不摆一排空行，直接给主入口（锚点保留，capture 探针依赖它）。
             这里刻意只留**一句**文案 —— 相邻两句近义提示会让人在两句话之间找重点。 -->
        <p v-if="!hasProviders" class="empty-inline" data-empty="imagegen.providers">
          还没有生图模型：添加一个并在上方选为默认后，Agent 才能生成图片。
        </p>

        <!-- 空态自带主按钮（与 LlmPage 空态同款）：此时工具行不渲染，不会重复出现同名按钮 -->
        <div v-if="!hasProviders" class="row wrap toolbar">
          <PreferenceButton variant="primary" data-action="add-imagegen-provider" @click="openAdd">
            + 添加生图模型
          </PreferenceButton>
        </div>

        <!-- 工具行：新增入口（列表非空时它才需要） -->
        <div v-if="hasProviders" class="row wrap toolbar">
          <PreferenceButton size="sm" data-action="add-imagegen-provider" @click="openAdd">
            + 添加生图模型
          </PreferenceButton>
          <span class="grow" />
          <span class="tiny muted">{{ selectableProviders.length }} 个生图模型</span>
        </div>

        <!-- provider 目录行列表：容器上标 `imagegen.providers`，每行标 `imagegen.providers.<id>` -->
        <div v-if="hasProviders" class="provider-list" data-field="imagegen.providers">
          <CenterOfficialProviderRow
            v-if="officialVisible"
            capability="imagegen"
            :provider-id="officialProviderId"
            :model="officialModel"
            :active="activeId === officialProviderId"
            :available="officialAvailable"
            :details="officialDetails"
            :service="officialService"
            :selection-model="officialSelection.model"
            @select-model="onOfficialModelChange"
          />
          <article
            v-for="draft in drafts"
            :key="draft.id"
            class="provider-row"
            :class="{ accent: activeId === draft.id, editing: isEditing(draft.id) }"
            :data-field="`imagegen.providers.${draft.id}`"
          >
            <header class="provider-head">
              <strong class="mono">{{ draft.id }}</strong>
              <span v-if="draft.apiKeySet" class="badge ok">凭据已保存</span>
              <span v-else class="badge warn">缺少凭据</span>
              <span class="grow" />
              <PreferenceButton
                size="sm"
                variant="ghost"
                data-action="edit-imagegen-provider"
                @click="openEditor(draft.id)"
              >
                编辑
              </PreferenceButton>
              <PreferenceButton
                size="sm"
                :variant="pendingRemoveId === draft.id ? 'danger' : 'ghost'"
                data-action="remove-imagegen-provider"
                @click="requestRemove(draft.id)"
              >
                删除
              </PreferenceButton>
            </header>

            <!-- 危险操作二次确认：确认条就地出现，点「确认删除」才真的删 -->
            <div v-if="pendingRemoveId === draft.id" class="confirm-bar">
              <span class="tiny confirm-text">
                删除生图模型「{{ draft.id }}」？{{
                  draft.apiKeySet ? '它的 API Key 密文会一并清除。' : '它还没有保存凭据。'
                }}
              </span>
              <PreferenceButton
                size="sm"
                variant="danger"
                data-action="confirm-remove-imagegen-provider"
                @click="removeProvider(draft.id)"
              >
                确认删除
              </PreferenceButton>
              <PreferenceButton
                size="sm"
                variant="ghost"
                data-action="cancel-remove-imagegen-provider"
                @click="pendingRemoveId = null"
              >
                取消
              </PreferenceButton>
            </div>

            <!-- 编辑卡：一次只渲染一张（editingId 是单值） -->
            <template v-if="isEditing(draft.id) && pendingRemoveId !== draft.id">
              <PreferenceRow
                :data-field="`imagegen.providers.${draft.id}.baseUrl`"
                label="接口地址"
                required
                hint="OpenAI 兼容端点，例如 https://api.openai.com/v1"
              >
                <input v-model="draft.baseUrl" class="input" type="text" spellcheck="false" />
              </PreferenceRow>

              <PreferenceRow
                :data-field="`imagegen.providers.${draft.id}.apiKey`"
                label="API Key"
                :hint="
                  draft.apiKeySet
                    ? '已保存（留空表示不修改）'
                    : '必填；密钥加密保存在本机，保存后不再显示'
                "
              >
                <input
                  v-model="draft.apiKey"
                  class="input"
                  type="password"
                  spellcheck="false"
                  placeholder="sk-..."
                />
              </PreferenceRow>

              <PreferenceRow
                :data-field="`imagegen.providers.${draft.id}.model`"
                label="模型名"
                required
                hint="例：dall-e-3"
              >
                <input v-model="draft.model" class="input" type="text" spellcheck="false" />
              </PreferenceRow>

              <PreferenceRow
                :data-field="`imagegen.providers.${draft.id}.size`"
                label="生成尺寸"
                hint="请求体的 size 参数；auto 表示由服务端决定"
              >
                <select v-model="draft.size" class="input">
                  <option v-for="size in IMAGEGEN_SIZES" :key="size" :value="size">
                    {{ size }}
                  </option>
                </select>
              </PreferenceRow>

              <!-- 卡片底部：只提交这一张卡 -->
              <footer class="row wrap card-actions">
                <PreferenceButton size="sm" variant="primary" @click="applyDraft(draft)"
                  >应用</PreferenceButton
                >
                <PreferenceButton size="sm" variant="ghost" @click="closeEditor"
                  >取消</PreferenceButton
                >
              </footer>
            </template>
          </article>
        </div>
      </div>
    </Transition>

    <!-- 添加生图模型弹窗（v47）：页内不再展开添加表单 -->
    <ProviderAddDialog
      v-if="showAdd"
      capability="imagegen"
      title="添加生图模型"
      :presets="IMAGEGEN_PRESETS"
      :existing-ids="existingProviderIds"
      :busy="adding"
      :error="error ?? ''"
      @close="closeAdd"
      @submit="addProvider"
    />
  </section>
</template>

<style scoped>
.toolbar {
  align-items: center;
}

.add-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
}

.add-row .input {
  min-width: 200px;
  width: auto;
}

.block-title {
  margin: 0;
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
}

/* provider 行列表容器：只承担 `data-field` 抓手与行间距，本身不画卡片 */
.provider-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.provider-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.provider-head .mono {
  font-size: var(--text-base);
}

/* 目录行：区组内的轻量卡（比 section-card 小一号的半径与内边距，避免卡中卡） */
.provider-row {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--fill-1);
  transition: background var(--transition-fast);
}

.provider-row:hover,
.provider-row.editing {
  background: var(--fill-2);
}

/* 默认行沿用 .accent 描边。 */
.provider-row.accent {
  border-color: var(--aurora-blue);
}

/* 未落盘的新建卡提示：用告警色说明「现在还不是配置的一部分」 */
.pending-note {
  margin: 0;
  color: var(--status-unread);
}

/* 删除的二次确认条 */
.confirm-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--danger-border);
  background: var(--danger-fill);
}

.confirm-text {
  flex: 1;
  min-width: 220px;
}

.card-actions {
  margin-top: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--border-subtle);
}

.wrap {
  flex-wrap: wrap;
}
</style>
