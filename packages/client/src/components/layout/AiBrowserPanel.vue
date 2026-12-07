<!--
  AI 浏览器面板（2026-09-24 从 DetailPanel.vue 抽离成独立组件）。

  抽离前后宿主不变 —— 它仍是 DetailPanel 右栏的一个 tab，只是**不再和文件树/产物/diff 挤在
  同一个 setup 作用域里**。契约只有三个入参（见下），ChatView 那侧一个字都不用改：它唯一与
  浏览器相关的代码是 AUTO_REVEAL_MAP 里 `browser: 'browser'` 这一个 tab key。

  为什么根节点用 v-show 而不是 v-if：状态（截图、日志、地址）住在本组件里，
  v-if 会让"切到产物再切回来"清空这些。v-show 保持与原实现一致 —— 切 tab 时 DOM 留着、
  只把长轮询与原生视图同步停掉（靠 `active` 入参的 watcher，逻辑在 useAiBrowser 里）。
-->
<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { computed } from 'vue'
import { useAiBrowser } from '@/composables/useAiBrowser'

// Internal status values stay as-is (the dot logic compares them); only display is translated.
const { t } = useI18n({ useScope: 'global' })
const STATUS_KEY: Record<string, string> = {
  '待机': 'aiBrowser.idle',
  '原生视图 · 人机共用': 'aiBrowser.nativeShared',
  '导航中': 'aiBrowser.navigating',
  '操作中': 'aiBrowser.working',
  '失败': 'aiBrowser.failed',
  '实时': 'aiBrowser.live',
  '断开': 'aiBrowser.disconnected',
  '刷新中': 'aiBrowser.refreshing',
  '动作失败': 'aiBrowser.actionFailed',
  '已释放': 'aiBrowser.released',
}
const statusText = (s: string) => (STATUS_KEY[s] ? t(STATUS_KEY[s]) : s)

const props = defineProps<{
  /** 当前会话 id：切会话要释放上一个会话的浏览器实例。store 里可能是 null（无会话）。 */
  sessionId?: string | null
  /** 面板可见 **且** 当前停在浏览器 tab */
  active: boolean
  /** 与 DetailPanel 共用的放大态（右栏加宽），由父组件持有 */
  maximized: boolean
}>()

const emit = defineEmits<{
  (e: 'update:maximized', v: boolean): void
}>()

const {
  browserStatus, browserFailHint, browserUrl, browserUrlInput,
  browserScreenshotBase64, browserLoading, browserLog,
  browserTypeText, browserClickText, browserNative, browserNativeReady, browserNativeShowFailed, browserLayout,
  browserCanvasEl, browserDom, browserDomMode, domFocusIndex,
  goToUrl, refreshPage, browserGoBack, clickPage, onCanvasWheel, retryNativeView,
  doType, doKey, doClickText, keyButtons, clickElem, focusElem, isEditable,
} = useAiBrowser({
  sessionId: () => props.sessionId,
  active: () => props.active,
})
const waitingFrame = computed(() => browserStatus.value === '实时' && !!browserUrl.value && !browserNative.value && !(browserDomMode.value ? browserDom.value : browserScreenshotBase64.value))
</script>

<template>
  <!-- `fullscreen` 只在移动端生效（见样式末尾的 @media）：放大 = 画面整页铺满，
       而不是原来"面板加宽到 92%"。桌面端 maximized 的语义保持不变。 -->
  <div v-show="active" class="tab-content browser-tab" :class="{ fullscreen: maximized }" :aria-busy="browserLoading">
    <div class="browser-live">
      <span class="browser-live-dot" :class="{ active: !waitingFrame && (browserStatus === '实时' || browserStatus === '原生视图 · 人机共用'), busy: waitingFrame || browserStatus === '导航中' || browserStatus === '刷新中' || browserStatus === '操作中', error: browserStatus === '失败' || browserStatus === '断开' || browserStatus === '动作失败' }" />
      <span class="browser-live-text">{{ waitingFrame ? t('aiBrowser.waitingFrame') : statusText(browserStatus) }}</span>
    </div>
    <div class="browser-url-row">
      <input
        v-model="browserUrlInput"
        class="browser-url-input"
        :placeholder="t('aiBrowser.phUrl')"
        :aria-label="t('aiBrowser.phUrl')"
        @keyup.enter="goToUrl"
      />
      <button class="browser-ico" @click="goToUrl" :disabled="browserLoading" :title="t('aiBrowser.open')" :aria-label="t('aiBrowser.open')">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
      </button>
      <button class="browser-ico" @click="refreshPage" :disabled="browserLoading" :title="t('aiBrowser.refresh')" :aria-label="t('aiBrowser.refresh')">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
      </button>
      <button class="browser-ico" @click="browserGoBack" :disabled="browserLoading" :title="t('aiBrowser.back')" :aria-label="t('aiBrowser.back')">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
      </button>
      <button class="browser-maxbtn" @click="emit('update:maximized', !maximized)" :title="maximized ? t('aiBrowser.restorePanel') : t('aiBrowser.maximize')" :aria-label="maximized ? t('aiBrowser.restorePanel') : t('aiBrowser.maximize')">
        <svg v-if="!maximized" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
        <!-- Restore glyph when maximised: same "inward arrows" language as the preview tab button. -->
        <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>
      </button>
    </div>
    <div class="browser-view">
      <div class="browser-chrome-bar">
        <span class="bc-dot" style="background:#ef4444" /><span class="bc-dot" style="background:#f59e0b" /><span class="bc-dot" style="background:#22c55e" />
        <span class="bc-url">{{ browserUrl || 'about:blank' }}</span>
      </div>
      <div class="browser-canvas" :class="{ native: browserNative, dom: browserDomMode, 'is-mobile': browserLayout === 'mobile' }" ref="browserCanvasEl">
        <!-- 原生视图模式（桌面形态 + 后端 attach）：真正的网页是主进程的一层原生视图
             （WebContentsView），盖在这个 div 的位置上。所以这里**不放 img、不接点击** ——
             人直接在真网页里打字点击，AI 那边天生看得到（同一份 DOM）。
             这个 div 的唯一职责是"把矩形量出来"。 -->
        <div v-if="browserNative" class="browser-native-slot">
          <span v-if="!browserNativeShowFailed" class="browser-placeholder" :class="{ loading: !browserNativeReady }">
            {{ browserNativeReady ? '' : t('aiBrowser.mounting') }}
          </span>
          <button v-else class="bc-btn" @click="retryNativeView">{{ t('nav.retry') }}</button>
        </div>
        <!-- 结构化模式（手机）：没有像素。后端给的是页面正文 + 可点元素，
             这里用 HTML 重画一份简版页面 —— 不占额外屏幕、不受前后台影响、点/填都按元素序号走。 -->
        <div v-else-if="browserDomMode" class="browser-dom">
          <div v-if="!browserDom" class="browser-placeholder" :class="{ loading: browserLoading }">
            {{ browserLoading ? t(browserStatus === '导航中' || browserStatus === '刷新中' ? 'aiBrowser.navigatingHint' : 'aiBrowser.workingHint') : t(waitingFrame ? 'aiBrowser.waitingFrame' : 'aiBrowser.ready') }}
          </div>
          <template v-else>
            <div class="bd-page">
              <template v-for="(b, bi) in (browserDom.blocks || [])" :key="'b' + bi">
                <div v-if="b.k === 'h1' || b.k === 'h2' || b.k === 'h3'" class="bd-h1">{{ b.t }}</div>
                <div v-else-if="b.k === 'h4' || b.k === 'h5'" class="bd-h2">{{ b.t }}</div>
                <pre v-else-if="b.k === 'pre'" class="bd-pre">{{ b.t }}</pre>
                <div v-else-if="b.k === 'li'" class="bd-li">{{ b.t }}</div>
                <div v-else class="bd-p">{{ b.t }}</div>
              </template>
              <div v-if="!(browserDom.blocks || []).length" class="bd-p muted">
                {{ (browserDom.text || '').slice(0, 2000) }}
              </div>
            </div>
            <div class="bd-sep">
              <span>{{ t('aiBrowser.domActions', { n: browserDom.elements.length }) }}</span>
            </div>
            <div class="bd-acts">
              <button
                v-for="e in browserDom.elements"
                :key="e.i"
                class="bd-el"
                :class="{ on: domFocusIndex === e.i, field: isEditable(e) }"
                :disabled="e.disabled || browserLoading"
                @click="focusElem(e.i)"
              >
                <span class="bd-tag">{{ e.tag }}</span>
                <span class="bd-txt">{{ e.text || t('aiBrowser.domNoLabel') }}</span>
                <span v-if="isEditable(e)" class="bd-fill">{{ t('aiBrowser.domFill') }}</span>
              </button>
              <div v-if="!browserDom.elements.length" class="bd-p muted">{{ t('aiBrowser.domNoActions') }}</div>
            </div>
          </template>
        </div>
        <template v-else>
          <div v-if="browserScreenshotBase64" class="browser-shot-wrap">
            <img
              :src="'data:image/jpeg;base64,' + browserScreenshotBase64"
              class="browser-shot clickable"
              @click="clickPage"
              @wheel.prevent="onCanvasWheel"
              :alt="t('aiBrowser.altView')"
            />
            <div class="browser-hit-hint" v-if="browserScreenshotBase64">{{ t('aiBrowser.hitHint') }}</div>
          </div>
          <span v-else class="browser-placeholder" :class="{ loading: browserLoading }">
            {{ browserLoading ? t(browserStatus === '导航中' || browserStatus === '刷新中' ? 'aiBrowser.navigatingHint' : 'aiBrowser.workingHint') : t(waitingFrame ? 'aiBrowser.waitingFrame' : 'aiBrowser.ready') }}
          </span>
        </template>
        <p class="browser-fail" v-if="browserFailHint">{{ browserFailHint }}</p>
      </div>
      <!-- 人工操作台（2026-09-23）：后端 6 个动作本就齐备，之前前端只接了 2 个 →
           人在右栏能点、不能打字/滚动/回车，「自己接管一下」根本做不到。
           原生视图模式下这一整块**不需要**：那是真网页，人用真键盘鼠标即可。 -->
      <div class="browser-native-note" v-if="browserNative">
        <template v-if="browserNativeReady">{{ t('aiBrowser.liveHint') }}</template>
      </div>
      <!-- 结构化模式的填字台：没有"回车提交"这种东西可依赖（DOM 模式下不做按键注入），
           所以只留一个"填入选中的那一栏"，顺序就是先点输入框、再填。 -->
      <div class="browser-cmd" v-else-if="browserDomMode">
        <div class="bc-row">
          <input
            v-model="browserTypeText"
            class="bc-input"
            :placeholder="t('aiBrowser.domPhType')"
            @keyup.enter="doType(false)"
          />
          <button class="bc-btn primary" @click="doType(false)" :disabled="browserLoading">{{ t('aiBrowser.domFillBtn') }}</button>
        </div>
        <div class="bc-hint">{{ t('aiBrowser.domHint') }}</div>
      </div>
      <div class="browser-cmd" v-else>
        <div class="bc-row">
          <input
            v-model="browserTypeText"
            class="bc-input"
            :placeholder="t('aiBrowser.phType')"
            @keyup.enter="doType(true)"
          />
          <button class="bc-btn primary" @click="doType(true)" :disabled="browserLoading" :title="t('aiBrowser.typeEnterTitle')">{{ t('aiBrowser.typeEnter') }}</button>
          <button class="bc-btn" @click="doType(false)" :disabled="browserLoading" :title="t('aiBrowser.typeOnlyTitle')">{{ t('aiBrowser.typeOnly') }}</button>
        </div>
        <div class="bc-row">
          <button
            v-for="k in keyButtons"
            :key="k.key"
            class="bc-btn key"
            :disabled="browserLoading"
            :title="t(k.titleKey)"
            @click="doKey(k.key)"
          >{{ k.key === 'Enter' ? t('aiBrowser.keyEnter') : k.label }}</button>
        </div>
        <div class="bc-row">
          <input
            v-model="browserClickText"
            class="bc-input"
            :placeholder="t('aiBrowser.phClick')"
            @keyup.enter="doClickText"
          />
          <button class="bc-btn" @click="doClickText" :disabled="browserLoading" :title="t('aiBrowser.clickTextTitle')">{{ t('aiBrowser.clickText') }}</button>
        </div>
      </div>
    </div>
    <div class="browser-console">
      <div v-for="(l, i) in browserLog" :key="i" class="browser-log-line">&gt; {{ l }}</div>
      <div v-if="browserLog.length === 0" class="browser-log-line muted">{{ t('aiBrowser.noLog') }}</div>
    </div>
  </div>
</template>

<style scoped>
/* ---- AI 浏览器 Tab（Playwright 实接）---- */
.browser-live { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--text-muted); }
.browser-live-dot { width: 6px; height: 6px; border-radius: 50%; background: #cbd5e1; }
.browser-live-dot.active { background: #22c55e; }
.browser-live-dot.busy { background: #22c55e; animation: bdot 1s infinite; }
.browser-live-dot.error { background: #ef4444; }
@keyframes bdot { 0%,100%{opacity:1} 50%{opacity:.35} }
.browser-url-row { display: flex; gap: 4px; align-items: center; }
.browser-url-input { flex: 1 1 auto; min-width: 0; border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 6px 9px; font-size: 12.5px; background: var(--bg-tertiary); color: var(--text-primary); caret-color: var(--text-primary); }
.browser-url-input::placeholder { color: var(--text-tertiary); }
.browser-go, .browser-refresh { border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--bg-primary); font-size: 11px; padding: 3px 8px; cursor: pointer; color: var(--text-secondary); }
.browser-ico { border: none; background: transparent; cursor: pointer; color: var(--text-secondary); width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center; border-radius: var(--radius-sm); flex-shrink: 0; }
.browser-ico:hover { color: var(--text-primary); background: var(--bg-hover); }
.browser-ico:disabled { opacity: .45; cursor: not-allowed; }
.browser-maxbtn { border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--bg-primary); cursor: pointer; color: var(--text-secondary); display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; margin-left: 2px; flex-shrink: 0; }
.browser-maxbtn:hover { border-color: var(--border-hover); color: var(--text-primary); }
.browser-view { border: 1px solid var(--border-color); border-radius: var(--radius-sm); overflow: hidden; }
.browser-chrome-bar { display: flex; align-items: center; gap: 4px; padding: 4px 8px; background: #0f172a; }
.bc-dot { width: 7px; height: 7px; border-radius: 50%; }
.bc-url { margin-left: auto; font-size: 10px; color: #64748b; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.browser-canvas { min-height: 140px; display: flex; align-items: center; justify-content: center; background: var(--bg-tertiary); }
/* 原生视图模式：没有 <img> 撑着，得给个高度来源，否则视图只有 min-height 一条缝。
   aspect-ratio 让它随面板宽度自己长高（只影响观感；对不对齐由量出来的矩形决定，见 syncNativeBounds）。 */
.browser-canvas.native { width: 100%; aspect-ratio: 16 / 10; min-height: 240px; }
/* A phone page gets a phone-sized frame. Left at panel width it does not reflow —
   it stretches its 390px layout to whatever the panel is, which reads as a
   zoomed screenshot. Centred and capped so it looks like a handset preview. */
.browser-canvas.is-mobile {
  width: 390px;
  max-width: 100%;
  margin: 0 auto;
  border-radius: 10px;
  overflow: hidden;
  box-shadow: 0 2px 16px rgba(0, 0, 0, 0.18);
}
.browser-canvas.is-mobile.native { aspect-ratio: 390 / 844; min-height: 0; }
.browser-canvas.is-mobile .browser-shot-wrap { overflow-x: hidden; }
.browser-native-slot { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; }
.browser-native-note {
  font-size: 11px; line-height: 1.6; color: var(--text-tertiary);
  padding: 6px 8px; border-left: 2px solid var(--border-color);
}
.browser-shot-wrap { width: 100%; overflow-x: auto; }
.browser-shot { display: block; width: 100%; height: auto; }
.browser-shot.clickable { cursor: crosshair; }
.browser-hit-hint { font-size: 10px; color: var(--text-tertiary); text-align: center; padding: 2px 0; }
.browser-fail { font-size: 12px; color: var(--error); text-align: center; padding: 6px 10px; line-height: 1.5; }
.browser-placeholder { font-size: 11px; color: var(--text-muted); padding: 10px; text-align: center; line-height: 1.5; }
.browser-placeholder.loading { color: var(--text-secondary); }

/* ---- 结构化模式（手机）：DOM 快照重画成一份简版页面 ----
   这里刻意不用背景图/截图占位：手机侧栏的价值是"看得懂 + 点得准"，不是复刻像素。 */
.browser-canvas.dom { display: block; align-items: stretch; justify-content: flex-start; overflow-y: auto; }
.browser-dom { width: 100%; padding: 8px 10px 12px; display: flex; flex-direction: column; gap: 6px; }
.bd-page { display: flex; flex-direction: column; gap: 5px; }
.bd-h1 { font-size: 14px; font-weight: 600; color: var(--text-primary); line-height: 1.4; margin-top: 4px; }
.bd-h2 { font-size: 12.5px; font-weight: 600; color: var(--text-primary); line-height: 1.45; }
.bd-p { font-size: 12px; line-height: 1.62; color: var(--text-secondary); overflow-wrap: anywhere; }
.bd-p.muted { color: var(--text-tertiary); }
.bd-li { font-size: 12px; line-height: 1.6; color: var(--text-secondary); padding-left: 12px; position: relative; }
.bd-li::before { content: '·'; position: absolute; left: 3px; color: var(--text-tertiary); }
.bd-pre { font-family: var(--font-mono, monospace); font-size: 11px; line-height: 1.5; color: var(--text-secondary); background: var(--bg-tertiary); border-radius: var(--radius-sm); padding: 6px 8px; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
.bd-sep { display: flex; align-items: center; gap: 8px; margin: 6px 0 2px; color: var(--text-tertiary); font-size: 10.5px; }
.bd-sep::after { content: ''; flex: 1 1 auto; height: 1px; background: var(--border-color); }
.bd-acts { display: flex; flex-direction: column; gap: 4px; }
.bd-el { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; border: 1px solid var(--border-color); background: var(--bg-primary); border-radius: var(--radius-sm); padding: 5px 8px; cursor: pointer; color: var(--text-primary); font-size: 12px; line-height: 1.4; }
.bd-el:hover { border-color: var(--border-hover); background: var(--bg-hover); }
.bd-el:disabled { opacity: .5; cursor: default; }
.bd-el.on { border-color: var(--accent); }
.bd-el.field { background: var(--bg-tertiary); }
.bd-tag { flex: 0 0 auto; font-family: var(--font-mono, monospace); font-size: 9.5px; text-transform: uppercase; letter-spacing: .04em; color: var(--text-tertiary); border: 1px solid var(--border-color); border-radius: 3px; padding: 1px 4px; }
.bd-txt { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bd-fill { flex: 0 0 auto; font-size: 10px; color: var(--accent); }
.bc-hint { font-size: 10.5px; color: var(--text-tertiary); line-height: 1.5; }
.browser-console { background: #0f172a; border-radius: var(--radius-sm); padding: 6px 8px; font-family: var(--font-mono, monospace); font-size: 10px; color: #6ee7a0; max-height: 90px; overflow-y: auto; }
.browser-log-line { margin: 2px 0; }
.browser-log-line.muted { color: #64748b; }

/* AI 浏览器人工操作台（2026-09-23）：打字 / 按键 / 按文字点击。
   滚动不在这里 —— 滚轮直接作用在画面上（@wheel），少一层认知负担。 */
.browser-cmd { display: flex; flex-direction: column; gap: 4px; padding: 6px 0 2px; }
.bc-row { display: flex; gap: 4px; align-items: center; }
.bc-input { flex: 1 1 auto; min-width: 0; border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 5px 8px; font-size: 12px; background: var(--bg-tertiary); color: var(--text-primary); caret-color: var(--text-primary); }
.bc-input::placeholder { color: var(--text-tertiary); }
.bc-btn { flex-shrink: 0; border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--bg-primary); color: var(--text-secondary); font-size: 11px; padding: 4px 8px; cursor: pointer; white-space: nowrap; }
.bc-btn:hover { border-color: var(--border-hover); color: var(--text-primary); background: var(--bg-hover); }

/* 🔴 2026-10-20 手机端「AI 浏览器画面是扁的」根治。
 *
 * 事实（真机实测，不是推断）：手机端 attach 到的系统 Chrome 视口是 **516×697（竖版）**，
 * 截图 1200×1621 同样竖版 —— 也就是说**后端给的帧本来就是竖的**。
 * 扁的原因全在前端高度链断裂：
 *   ① 根节点 `.tab-content` 没有 flex:1（高度由内容决定）；
 *   ② `.browser-canvas` 只有 `min-height:140px`，没有高度来源；
 *   ③ 无帧时只剩那 140px，就是一条扁缝；有帧时 `img{width:100%;height:auto}`
 *      虽然比例正确，但会把整块内容顶出面板，用户只看到被裁掉的一截。
 *
 * 修法：让画面区吃满「面板剩余高度」，图片用 contain 等比完整显示 ——
 * 竖版页面填满高度、横版页面上下留白，**画幅始终跟随被浏览页面自己的比例**，
 * 既不会把竖版页面压扁，也不会把横版页面拉长。桌面端保持原样。 */
@media (max-width: 768px) {
  .tab-content.browser-tab {
    flex: 1 1 auto;
    min-height: 0;
  }
  .browser-view {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .browser-canvas {
    flex: 1 1 auto;
    min-height: 0;
  }
  .browser-shot-wrap {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .browser-shot {
    width: auto;
    height: auto;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  /* 操作日志在手机上让位给画面：90px 太高，砍到 64px */
  .browser-console { max-height: 64px; }

  /* ===== 放大 = 画面占满（2026-10-20 老板口述修正）=====
     手机端「放大」不走桌面的「面板加宽到 92%」（面板本来就全屏了）。
     ⚠️ 一版曾做成 `position:fixed; inset:0` 整页覆盖 —— 那是错的：
     tab 栏被盖住 ⇒ 切不到产物/文件，用户也被困在浏览器 tab 里出不来。
     正确做法：**留在面板内**，只把状态行/操作台/日志收起来，画面吃满 tab 栏以下的高度。
     顶栏与 tab 栏始终可见可点，放大按钮就地还原。 */
  .tab-content.browser-tab.fullscreen .browser-live,
  .tab-content.browser-tab.fullscreen .browser-cmd,
  .tab-content.browser-tab.fullscreen .browser-console,
  .tab-content.browser-tab.fullscreen .browser-native-note,
  .tab-content.browser-tab.fullscreen .browser-hit-hint {
    display: none;
  }
  /* 放大时把地址栏拉宽：图标按钮不再把长 URL 挤成 65% */
  .tab-content.browser-tab.fullscreen .browser-url-input {
    flex: 1 1 auto;
    width: auto;
    max-width: none;
  }
}
.bc-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.bc-btn.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); color: #fff; }
.bc-btn.key { min-width: 34px; text-align: center; font-family: var(--font-mono, monospace); }
</style>
