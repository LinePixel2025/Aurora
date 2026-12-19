<script setup lang="ts">
/**
 * 未登录官网首页。
 *
 * 下载信息只读公开 `/api/updates/current`（含可选更新说明）；没有发布记录或 Center 暂时
 * 不可用时保持页面完整并显示不可下载，不回退 GitHub；页面本身不依赖登录态或客户端连接。
 */
import { computed, onMounted, ref } from 'vue'
import { motion } from 'motion-v'
import type { CenterReleaseInfo } from '@aurora/shared'
import {
  ArrowRight,
  Bot,
  FileDown,
  MonitorSmartphone,
  renderMarkdown,
} from '@aurora/shared/browser'
import { api } from '../lib/api'
import { centerUrl } from '../lib/public-url'
import { navigate } from '../router'

const release = ref<CenterReleaseInfo | null>(null)
const releaseLoaded = ref(false)

onMounted(async () => {
  try {
    release.value = (await api.currentRelease()).current
  } catch {
    release.value = null
  } finally {
    releaseLoaded.value = true
  }
})

const installer = computed(() => release.value?.files.find((file) => file.kind === 'installer'))
const downloadHref = computed(() =>
  installer.value === undefined
    ? undefined
    : centerUrl(`/api/updates/${encodeURIComponent(installer.value.name)}`),
)
const notesHtml = computed(() => renderMarkdown(release.value?.releaseNotes ?? ''))
const versionLabel = computed(() =>
  release.value === null ? '尚未发布' : `v${release.value.version}`,
)
const sizeLabel = computed(() => {
  const size = installer.value?.size
  if (size === undefined) return '暂无安装包'
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
})

const downloadState = computed(() => {
  if (!releaseLoaded.value) return '正在读取当前版本…'
  if (release.value === null) return 'Center 尚无可用发布，请稍后再试'
  if (installer.value === undefined) return '当前发布记录缺少安装包'
  return `Aurora v${release.value.version} · ${sizeLabel.value}`
})

/** hash 路由下页面内锚点不能占用 `#/` 命名空间，目录链接统一走滚动 */
const coverSections = [
  { id: 'capabilities', no: '01', label: '能力全景' },
  { id: 'security', no: '02', label: '安全边界' },
  { id: 'download', no: '03', label: '下载桌面端' },
]

function scrollTo(id: string): void {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}
</script>

<template>
  <div class="landing" data-panel="landing">
    <section class="hero">
      <div class="hero-copy">
        <p class="cover-meta">
          <span class="cover-meta-no ed-folio">Vol. 01</span>
          <span class="cover-meta-rule" aria-hidden="true" />
          <span>Windows 系统级 Agent</span>
        </p>

        <h1>让 <em class="hero-key">Windows</em><br /><span>自己完成工作。</span></h1>

        <p class="hero-lede">
          Aurora 常驻在桌面右侧，理解屏幕上的上下文，连接文件、终端与自动化。
          需要时出现，不需要时不打扰。
        </p>

        <div class="hero-actions">
          <a class="hero-primary" :href="downloadHref" data-action="landing.download">
            <FileDown :size="17" :stroke-width="1.9" aria-hidden="true" />
            下载 Aurora
          </a>
          <button
            type="button"
            class="hero-secondary"
            data-action="landing.enter-console"
            @click="navigate('login')"
          >
            进入控制台
            <ArrowRight :size="16" :stroke-width="1.8" aria-hidden="true" />
          </button>
        </div>

        <p class="hero-download-meta">
          <span>{{ downloadState }}</span>
          <span>Windows 10 / 11</span>
          <span>未签名正式版</span>
        </p>

        <nav class="hero-contents" aria-label="本页目录">
          <p class="hero-contents-label ed-eyebrow">本期目录</p>
          <ul class="hero-contents-list">
            <li v-for="item in coverSections" :key="item.id">
              <button type="button" class="contents-link" @click="scrollTo(item.id)">
                <span class="contents-no ed-folio">{{ item.no }}</span>
                <span class="contents-label">{{ item.label }}</span>
                <ArrowRight :size="13" :stroke-width="1.8" aria-hidden="true" />
              </button>
            </li>
          </ul>
        </nav>
      </div>

      <div class="hero-stage" aria-label="Aurora Center 控制台预览">
        <div class="stage-topline">
          <span><i /> AURORA CONTROL PLANE</span>
          <span>WINDOWS / ONLINE</span>
        </div>
        <div class="stage-frame">
          <img src="/aurora-console-preview.png" alt="Aurora Center 控制台设备、会话与控制面板" />
        </div>
        <p class="stage-caption ed-eyebrow">Plate I · 控制台实况</p>
        <div class="stage-note">
          <Bot :size="15" :stroke-width="1.7" aria-hidden="true" />
          <span>远程会话、文件回传与自动化状态在同一工作台内完成。</span>
        </div>
      </div>
    </section>

    <motion.section
      id="capabilities"
      class="capabilities"
      :initial="{ opacity: 1, y: 18 }"
      :while-in-view="{ opacity: 1, y: 0 }"
      :in-view-options="{ once: true, amount: 0.15 }"
      :transition="{ duration: 0.5, ease: [0.16, 0.84, 0.3, 1] }"
    >
      <header class="section-head">
        <p class="ed-eyebrow ed-index" data-index="01">
          能力全景<span class="eyebrow-en">Beyond a chat window</span>
        </p>
        <h2>不是另一个聊天框，<br />是 Windows 的执行层。</h2>
        <p class="section-lede">
          Aurora 把模型、工具和系统状态接在同一套会话里。它能看到正在处理的文件，
          也能在获得授权后执行真实操作。
        </p>
      </header>

      <div class="cap-index">
        <article class="cap-row">
          <span class="cap-no ed-folio">01</span>
          <div class="cap-body">
            <h3>无感常驻</h3>
            <p>右侧提示条轻量运行，收起时只留一条状态边；需要输入时再展开，不打断当前工作。</p>
          </div>
          <span class="cap-code">EDGE</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">02</span>
          <div class="cap-body">
            <h3>文件自感知</h3>
            <p>监听指定目录，提取图片与常用文档内容，生成可检索的本地知识与后续建议。</p>
          </div>
          <span class="cap-code">CONTEXT</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">03</span>
          <div class="cap-body">
            <h3>真实电脑操控</h3>
            <p>在权限边界内读写文件、检索项目、运行命令。敏感动作先问，再执行。</p>
          </div>
          <span class="cap-code">ACTION</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">04</span>
          <div class="cap-body">
            <h3>远程会话</h3>
            <p>在浏览器里查看并接管桌面端正在运行的会话。</p>
          </div>
          <span class="cap-code">SESSION</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">05</span>
          <div class="cap-body">
            <h3>文件回传</h3>
            <p>会话里上传文件，也能把客户端产物发回浏览器下载。</p>
          </div>
          <span class="cap-code">TRANSFER</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">06</span>
          <div class="cap-body">
            <h3>自动化</h3>
            <p>按时间或事件触发动作，课前提醒等流程可内置。</p>
          </div>
          <span class="cap-code">AUTO</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">07</span>
          <div class="cap-body">
            <h3>计划模式</h3>
            <p>先给出计划再动工，批准之后才开始写入与执行。</p>
          </div>
          <span class="cap-code">PLAN</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">08</span>
          <div class="cap-body">
            <h3>子代理</h3>
            <p>具名子代理分头处理子任务，读写与执行档位各自受限。</p>
          </div>
          <span class="cap-code">AGENT</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">09</span>
          <div class="cap-body">
            <h3>内置浏览器</h3>
            <p>Agent 自己开浏览器查资料，页面与结果留在会话里。</p>
          </div>
          <span class="cap-code">BROWSER</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">10</span>
          <div class="cap-body">
            <h3>插件扩展</h3>
            <p>工具、面板、主题与小组件都由插件清单声明。</p>
          </div>
          <span class="cap-code">PLUGIN</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">11</span>
          <div class="cap-body">
            <h3>桌面小组件</h3>
            <p>把插件数据钉在桌面，点它不抢当前窗口的焦点。</p>
          </div>
          <span class="cap-code">WIDGET</span>
        </article>

        <article class="cap-row">
          <span class="cap-no ed-folio">12</span>
          <div class="cap-body">
            <h3>语音</h3>
            <p>语音朗读与麦克风输入，按已配置的服务启用。</p>
          </div>
          <span class="cap-code">VOICE</span>
        </article>
      </div>
    </motion.section>

    <motion.section
      id="security"
      class="security-band"
      :initial="{ opacity: 1, y: 18 }"
      :while-in-view="{ opacity: 1, y: 0 }"
      :in-view-options="{ once: true, amount: 0.15 }"
      :transition="{ duration: 0.5, ease: [0.16, 0.84, 0.3, 1] }"
    >
      <div class="security-copy">
        <p class="ed-eyebrow ed-index" data-index="02">
          安全边界<span class="eyebrow-en">Control stays local</span>
        </p>
        <h2>远程可见，边界仍在本机。</h2>
        <p class="section-lede">
          Center 只转发远程会话与白名单配置。凭据由本机安全存储加密；项目根、权限档位与
          敏感工具确认链仍由客户端自己裁决。
        </p>
        <button type="button" class="security-login" @click="navigate('login')">
          <MonitorSmartphone :size="16" :stroke-width="1.8" aria-hidden="true" />
          登录管理你的设备
        </button>
      </div>

      <div class="security-points">
        <article class="point">
          <span class="point-no ed-folio">01</span>
          <h3>白名单配置</h3>
          <p>远端不能替客户端改全局权限档。</p>
        </article>
        <article class="point">
          <span class="point-no ed-folio">02</span>
          <h3>会话级覆盖</h3>
          <p>模型、项目与权限只作用于指定远程会话。</p>
        </article>
        <article class="point">
          <span class="point-no ed-folio">03</span>
          <h3>文件可控</h3>
          <p>暂存文件 24 小时自动删除。</p>
        </article>
      </div>
    </motion.section>

    <motion.section
      id="download"
      class="download-band"
      :initial="{ opacity: 1, y: 18 }"
      :while-in-view="{ opacity: 1, y: 0 }"
      :in-view-options="{ once: true, amount: 0.15 }"
      :transition="{ duration: 0.5, ease: [0.16, 0.84, 0.3, 1] }"
    >
      <div class="download-copy">
        <p class="ed-eyebrow ed-index" data-index="03">
          下载<span class="eyebrow-en">Ready for Windows</span>
        </p>
        <h2>把工作交给 Aurora。</h2>
        <p class="section-lede">
          下载桌面端后，用 Center 账号连接设备，即可在浏览器查看和控制远程会话。
        </p>
        <div v-if="notesHtml !== ''" class="download-notes" data-field="landing.release-notes">
          <p class="ticket-kicker ed-eyebrow">当前版本更新</p>
          <!-- 安全说明：renderMarkdown 已先转义再套白名单结构（html:false），禁止裸原文 -->
          <!-- eslint-disable-next-line vue/no-v-html -->
          <div class="md download-notes-body" v-html="notesHtml"></div>
        </div>
      </div>

      <div class="download-ticket">
        <p class="ticket-kicker ed-eyebrow">当前发布</p>
        <dl class="ticket-rows">
          <div>
            <dt>版本</dt>
            <dd class="download-version">{{ versionLabel }}</dd>
          </div>
          <div>
            <dt>平台</dt>
            <dd>Windows 10 / 11 · x64</dd>
          </div>
          <div>
            <dt>文件</dt>
            <dd>{{ sizeLabel }}</dd>
          </div>
        </dl>
        <a
          v-if="downloadHref !== undefined"
          :href="downloadHref"
          class="download-button"
          data-action="landing.download-footer"
        >
          <FileDown :size="18" :stroke-width="1.9" aria-hidden="true" />
          下载 Windows 安装包
        </a>
        <span v-else class="download-button download-button--disabled" aria-disabled="true">
          <FileDown :size="18" :stroke-width="1.9" aria-hidden="true" />
          暂无可用安装包
        </span>
        <small>{{ downloadState }}</small>
      </div>
    </motion.section>

    <footer class="landing-footer">
      <span>Aurora Center</span>
      <span>把 Windows 接入 AI 生态。</span>
      <span>HarmonyOS Sans Fonts © 2021 Huawei Device Co., Ltd.</span>
    </footer>
  </div>
</template>

<style scoped>
.landing {
  --landing-pad: var(--ed-gutter);
  overflow: hidden;
}

.hero {
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(360px, 0.92fr);
  gap: clamp(40px, 6vw, 96px);
  align-items: center;
  min-height: min(760px, calc(100vh - 64px));
  padding: clamp(56px, 8vw, 108px) var(--landing-pad) clamp(56px, 8vw, 96px);
  border-bottom: 1px solid var(--ed-rule-strong);
  background: var(--center-hero-bg);
}

.hero-copy {
  position: relative;
  z-index: 1;
  max-width: 640px;
}

.cover-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 0;
  color: var(--text-muted);
  font-size: 11px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.cover-meta-no {
  color: var(--center-signal);
  font-size: 12px;
  letter-spacing: 0.1em;
  text-transform: none;
}

.cover-meta-rule {
  width: 28px;
  height: 1px;
  background: var(--ed-rule-strong);
}

.hero h1 {
  margin: 22px 0 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(44px, 6vw, 84px);
  font-weight: 500;
  line-height: 1.02;
  letter-spacing: -0.03em;
}

.hero h1 span {
  white-space: nowrap;
}

.hero-key {
  color: var(--center-signal);
  font-style: italic;
  font-weight: 500;
}

.hero-lede {
  max-width: 34em;
  margin: 24px 0 0;
  color: var(--text-secondary);
  font-size: clamp(15px, 1.3vw, 17px);
  line-height: 1.85;
}

.hero-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 32px;
}

.hero-primary,
.hero-secondary,
.security-login,
.download-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  min-height: 46px;
  padding: 0 20px;
  border-radius: 2px;
  font: inherit;
  font-size: var(--text-sm);
  text-decoration: none;
  cursor: pointer;
  transition:
    transform var(--dur-press) var(--ease-standard),
    background var(--transition-fast),
    border-color var(--transition-fast),
    color var(--transition-fast);
}

.hero-primary,
.download-button {
  border: 1px solid transparent;
  background: var(--center-signal);
  color: var(--center-signal-ink);
  font-weight: 600;
  letter-spacing: 0.02em;
}

.hero-primary:hover,
.download-button:hover {
  background: var(--center-signal-hover);
  transform: translateY(-2px);
}

.hero-secondary {
  border: 1px solid var(--ed-rule-strong);
  background: transparent;
  color: var(--text-primary);
}

.hero-secondary:hover {
  border-color: var(--text-secondary);
  background: var(--fill-1);
  transform: translateY(-2px);
}

.hero-download-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin: 18px 0 0;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
}

.hero-download-meta span + span::before {
  content: '·';
  margin-right: 16px;
  color: var(--ed-rule-strong);
}

.hero-contents {
  margin-top: clamp(30px, 4vw, 46px);
  padding-top: 12px;
  border-top: 1px solid var(--ed-rule-strong);
}

.hero-contents-label {
  margin: 0 0 4px;
}

.hero-contents-list {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin: 0;
  padding: 0;
  list-style: none;
}

.contents-link {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 9px 12px 9px 0;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
  transition: color var(--transition-fast);
}

.hero-contents-list li + li .contents-link {
  padding-left: 12px;
  border-left: 1px solid var(--ed-rule);
}

.contents-no {
  color: var(--center-signal);
  font-size: 12px;
}

.contents-link svg {
  margin-left: auto;
  color: var(--center-signal);
  opacity: 0;
  transform: translateX(-4px);
  transition:
    opacity var(--transition-fast),
    transform var(--dur-press) var(--ease-standard);
}

.contents-link:hover {
  color: var(--text-primary);
}

.contents-link:hover svg,
.contents-link:focus-visible svg {
  opacity: 1;
  transform: none;
}

.hero-stage {
  position: relative;
  z-index: 1;
  min-width: 0;
  padding: 6px 0 6px clamp(24px, 3vw, 44px);
  border-left: 1px solid var(--ed-rule);
}

.stage-topline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  height: 26px;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.12em;
}

.stage-topline span:first-child {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.stage-topline i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-ok);
}

.stage-frame {
  overflow: hidden;
  border: 1px solid var(--ed-rule-strong);
  border-radius: 2px;
  background: var(--center-frame);
}

.stage-frame img {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 10;
  object-fit: cover;
  object-position: top center;
}

.stage-caption {
  margin: 10px 0 0;
  font-size: 10px;
  letter-spacing: 0.18em;
}

.stage-note {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--ed-rule);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.6;
}

.stage-note svg {
  flex: 0 0 auto;
  margin-top: 1px;
  color: var(--center-signal);
}

.capabilities,
.security-band,
.download-band {
  padding: clamp(64px, 8vw, 116px) var(--landing-pad);
}

.capabilities,
.security-band {
  border-bottom: 1px solid var(--ed-rule-strong);
}

.section-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 460px);
  gap: 16px 60px;
  align-items: end;
}

.section-head .ed-eyebrow {
  grid-column: 1 / -1;
  margin: 0;
}

.eyebrow-en {
  margin-left: 12px;
  color: var(--text-muted);
  font-family: var(--font-display);
  font-size: 10.5px;
  font-style: italic;
  font-weight: 500;
  letter-spacing: 0.16em;
  text-transform: none;
}

.section-head h2,
.security-copy h2,
.download-copy h2 {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(32px, 4.2vw, 56px);
  font-weight: 500;
  line-height: 1.08;
  letter-spacing: -0.02em;
}

.section-lede {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-base);
  line-height: 1.85;
}

.cap-index {
  margin-top: clamp(40px, 5vw, 64px);
  border-top: 1px solid var(--ed-rule-strong);
}

.cap-row {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr) 120px;
  gap: 8px 24px;
  align-items: start;
  padding: clamp(22px, 2.6vw, 34px) 0;
  border-bottom: 1px solid var(--ed-rule);
  transition: background var(--transition-fast);
}

.cap-row:hover {
  background: var(--center-card);
}

.cap-no {
  padding-top: 6px;
  color: var(--center-signal);
  font-size: 14px;
  letter-spacing: 0.08em;
}

.cap-body h3 {
  margin: 0 0 8px;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: clamp(22px, 2.4vw, 30px);
  font-weight: 600;
  letter-spacing: -0.01em;
}

.cap-body p {
  max-width: 62ch;
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.8;
}

.cap-code {
  justify-self: end;
  padding-top: 8px;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.2em;
}

.security-band {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(320px, 0.95fr);
  gap: clamp(40px, 6vw, 96px);
  background: var(--center-band);
}

.security-copy .ed-eyebrow,
.download-copy .ed-eyebrow {
  margin: 0;
}

.security-copy h2 {
  margin-top: 18px;
}

.security-copy .section-lede {
  max-width: 640px;
  margin-top: 20px;
}

.security-login {
  margin-top: 28px;
  border: 1px solid var(--ed-rule-strong);
  background: transparent;
  color: var(--text-primary);
}

.security-login:hover {
  border-color: var(--text-secondary);
  background: var(--fill-1);
}

.security-points {
  display: grid;
  align-content: start;
  padding-left: clamp(20px, 3vw, 40px);
  border-left: 1px solid var(--ed-rule);
}

.point {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr);
  gap: 4px 14px;
  align-content: center;
  padding: 20px 0;
  border-bottom: 1px solid var(--ed-rule);
}

.point:first-child {
  border-top: 1px solid var(--ed-rule);
}

.point-no {
  grid-row: 1 / 3;
  color: var(--center-signal);
  font-size: 13px;
  letter-spacing: 0.08em;
}

.point h3 {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: var(--text-lg);
  font-weight: 600;
}

.point p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.7;
}

.download-band {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(300px, 380px);
  gap: clamp(32px, 5vw, 72px);
  align-items: center;
}

.download-copy h2 {
  margin-top: 18px;
}

/* 当前版本更新说明：Markdown 内容，限制高度避免压过下载主操作 */
.download-notes {
  max-width: 620px;
  margin-top: 28px;
  padding-top: 20px;
  border-top: 1px solid var(--ed-rule);
}

.download-notes-body {
  max-height: 260px;
  overflow-y: auto;
  margin-top: 10px;
  padding-right: 6px;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.75;
}

.download-button--disabled {
  opacity: 0.45;
  pointer-events: none;
}

.download-copy .section-lede {
  max-width: 620px;
  margin-top: 20px;
}

.download-ticket {
  display: grid;
  gap: 14px;
  padding: clamp(20px, 2.4vw, 28px);
  border: 1px solid var(--ed-rule-strong);
  background: var(--center-download-bg);
}

.ticket-kicker {
  margin: 0;
}

.ticket-rows {
  display: grid;
  margin: 0;
}

.ticket-rows > div {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px dotted var(--ed-rule);
  font-size: 12px;
}

.ticket-rows dt {
  color: var(--text-muted);
  font-size: 11px;
  letter-spacing: 0.08em;
}

.ticket-rows dd {
  margin: 0;
  color: var(--text-primary);
}

.download-version {
  font-family: var(--font-display);
  font-size: 15px;
}

.download-button {
  min-height: 50px;
}

.download-ticket small {
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.6;
}

.landing-footer {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  align-items: center;
  min-height: 66px;
  padding: 16px var(--landing-pad);
  color: var(--text-muted);
  font-size: 11px;
  letter-spacing: 0.04em;
}

.landing-footer span:first-child {
  color: var(--text-secondary);
  font-family: var(--font-display);
  font-size: 13px;
  letter-spacing: 0.02em;
}

.landing-footer span:last-child {
  margin-left: auto;
}

@media (max-width: 1080px) {
  .hero {
    grid-template-columns: minmax(0, 1fr);
    min-height: auto;
  }

  .hero-stage {
    max-width: 860px;
    padding: 22px 0 0;
    border-left: 0;
    border-top: 1px solid var(--ed-rule);
  }

  .section-head,
  .security-band,
  .download-band {
    grid-template-columns: minmax(0, 1fr);
  }

  .security-points {
    padding: 18px 0 0;
    border-left: 0;
  }
}

@media (max-width: 720px) {
  .landing {
    --landing-pad: 18px;
  }

  .hero {
    gap: 34px;
    padding-top: 46px;
    padding-bottom: 52px;
  }

  .hero h1 {
    font-size: clamp(40px, 12vw, 56px);
  }

  .hero-actions,
  .hero-primary,
  .hero-secondary {
    width: 100%;
  }

  .hero-download-meta span + span::before {
    display: none;
  }

  .hero-contents-list {
    grid-template-columns: minmax(0, 1fr);
  }

  .hero-contents-list li + li .contents-link {
    padding-left: 0;
    border-left: 0;
    border-top: 1px solid var(--ed-rule);
  }

  .contents-link svg {
    opacity: 1;
    transform: none;
  }

  .cap-row {
    grid-template-columns: 40px minmax(0, 1fr);
    gap: 6px 16px;
  }

  .cap-code {
    display: none;
  }

  .download-ticket {
    padding: 18px;
  }

  .landing-footer span:last-child {
    width: 100%;
    margin-left: 0;
  }
}
</style>
