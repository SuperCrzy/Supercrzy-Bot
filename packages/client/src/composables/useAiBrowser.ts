/**
 * AI 浏览器的全部客户端状态与传输层（2026-09-24 从 DetailPanel.vue 抽离）。
 *
 * ## 为什么抽出来
 *
 * 抽离前这段逻辑（原 716–1046，331 行）和 DetailPanel 的"文件树 / 产物 / diff / 预览"混在
 * 同一个 setup 作用域里 —— 于是 DetailPanel 涨到 1403 行、撞上体量闸门（上限 1180）红灯。
 * 两者**零共享状态**，只是碰巧住在一起。AI 浏览器是独立子系统，就该有自己的边界。
 *
 * ## 边界怎么划
 *
 * 本模块**不碰任何 store**：会话 id 与"现在要不要跑"都由调用方以 getter 传进来。
 * 这样它可以在单测里被驱动，也让 ChatView / DetailPanel 谁挂载它都不需要改这里。
 *
 * ## 两条模式（互斥，由后端 `mode` + 桌面桥共同决定）
 *
 * - **截图流**（默认）：后端自己起 headless Chrome，每帧变 base64 JPEG 回来，前端贴 `<img>`。
 *   人在这个 `<img>` 上点/滚，前端把归一化坐标乘**页面视口**再回抛给后端。
 * - **原生视图**：桌面形态 + 后端 `attach`，画面是主进程的一层 `WebContentsView`（真网页本体），
 *   盖在 `.browser-canvas` 的位置上。人用真键盘鼠标操作，AI 那侧天生同步（同一份 DOM）。
 *
 * ## 三个必须记住的坑（都是修过的 bug，别改回去）
 *
 * 1. **坐标不能用 `img.naturalWidth` 换算**：retina 下截图被放大 2 倍，用它算坐标会整体偏一倍。
 *    必须用后端随帧带回的 `viewport`（见 `ai-browser.ts` 的 `BrowserSnapshot.viewport`）。
 * 2. **原生视图的矩形只能"量出来报上去"**：它不在 DOM 里，尺寸完全等于我们交给主进程的矩形。
 *    面板收起/宽度动画中间态会给出 1px 级矩形 → 必须丢掉（`< 24`），否则视图被摆成一条缝。
 * 3. **首次 `show` 才带 `url`**：之后每次 `show` 都带会把页面顶回起始页。
 *    另外 `hide()` 用隐藏而非销毁 —— 视图里可能已导航到某页，销毁等于把 AI 正在看的页丢掉。
 */

import { ref, nextTick, watch, onMounted, onUnmounted } from 'vue'

export interface AiBrowserOptions {
  /** 当前会话 id。无会话时可能为 null / undefined。 */
  sessionId: () => string | null | undefined
  /** 是否"该跑"：面板可见 **且** 当前停在浏览器 tab。只在 true 时点火长轮询与原生视图同步。 */
  active: () => boolean
}

/** DOM 模式（手机）的一个可点元素。序号 `i` 是后端注入的 data-sc-idx，点击按它走。 */
export interface BrowserDomElement {
  i: number
  tag: string
  text: string
  href?: string | null
  rect?: number[]
  disabled?: boolean
  type?: string | null
}

/** DOM 模式下页面的一块内容（标题/段落/列表项…），用来重画简版页面。 */
export interface BrowserDomBlock { k: string; t: string }

export interface BrowserDomView {
  ready?: string
  text: string
  elements: BrowserDomElement[]
  blocks?: BrowserDomBlock[]
}

/**
 * One native browser view exists per window, so a single registered hider is enough.
 *
 * Exists because the view is drawn above the page by the main process: when a
 * full-page route opens, something must hide it, and the router does not know about
 * the composable's closure. Routing through stopNativeSync (not bridge.hide) also
 * keeps nativeShown consistent so the view can come back.
 */
let nativeHider: (() => void) | null = null

export function registerNativeHider(fn: () => void): void {
  nativeHider = fn
}

/** Hide the native browser view, if any is live. Safe to call when none exists. */
export function hideNativeBrowserNow(): void {
  try { nativeHider?.() } catch { /* view already torn down */ }
}

export function useAiBrowser(opts: AiBrowserOptions) {
  const browserStatus = ref('待机')
  const browserFailHint = ref('')
  const browserUrl = ref('')
  const browserUrlInput = ref('')
  const browserScreenshotBase64 = ref('')
  const browserLoading = ref(false)
  const browserLog = ref<string[]>([])
  // In-flight responses belong to the session that started them, even if the
  // user switches away and then returns before the request finishes.
  let sessionGeneration = 0

  /**
   * DOM 模式：手机上没有像素，只有结构。
   *
   * 为什么不是"把截图修好"：手机上被截的是系统 Chrome，聊天时它永远在后台被冻结，
   * 截图只能超时（真机实测后台 8016ms / 0 字节，前台 1966ms / 890KB）；而且手机屏幕
   * 同时放不下"聊天 + 浏览器画面"。所以侧栏在这一模式下**完全不碰像素**：把后端给的
   * 正文与可点元素用 HTML 重画一份简版页面 —— 更快、稳定、还省电。
   */
  const browserDom = ref<BrowserDomView | null>(null)
  const browserDomMode = ref(false)
  /** DOM 模式下"当前选中的元素序号"：先点输入框、再打字，就是这个顺序。 */
  const domFocusIndex = ref(-1)

  // 页面视口的 CSS 尺寸，由后端随每帧带回（见 ai-browser.ts 的 BrowserSnapshot.viewport 注释）。
  // 旧代码硬编码 1000×700 —— 那是 launch 模式写死的 viewport；attach 后视图尺寸随窗口变，
  // 且 retina 下截图会被放大 2 倍，用图片尺寸反推坐标必然点偏。
  const browserViewport = ref({ width: 1000, height: 700 })

  /**
   * Phone page or desktop page, as decided by the backend per navigation.
   * The panel sizes its frame from this: a mobile page squeezed into a wide
   * frame stretches instead of reflowing, which is what made the browser look
   * like it was showing a phone screenshot at desktop width.
   */
  const browserLayout = ref<'desktop' | 'mobile'>('desktop')

  function applyViewport(v?: { width?: number; height?: number } | null) {

  /**
   * Phone page or desktop page, as decided by the backend per navigation.
   * The panel sizes its frame from this: a mobile page squeezed into a wide
   * frame stretches instead of reflowing, which is what made the browser look
   * like it was showing a phone screenshot at desktop width.
   */
    if (v && v.width && v.height) browserViewport.value = { width: v.width, height: v.height }
  }

  /**
   * 一帧的落地入口（唯一）。
   *
   * 旧实现把"取 url / 取截图 / 取 viewport"这三件事在 goToUrl、refresh、doAct、
   * pollLiveFrame 里各抄了一遍 —— 加 DOM 模式时漏掉任何一处，就会出现"点开了但侧栏
   * 还在显示上一页"这类只在某条路径上复现的怪事。集中到一处就不会漏。
   */
  function applyFrame(d: any) {
    if (!d) return
    const previousUrl = browserUrl.value
    const previousElement = browserDom.value?.elements.find((e) => e.i === domFocusIndex.value)
    if (d.url) browserUrl.value = d.url
    if (d.url && d.url !== previousUrl) {
      domFocusIndex.value = -1
      // A URL-only update must never leave the previous page visible or clickable.
      if (!d.screenshot) browserScreenshotBase64.value = ''
      if (!d.dom || !Array.isArray(d.dom.elements)) browserDom.value = null
    }
    if (typeof d.screenshot === 'string' && d.screenshot) browserScreenshotBase64.value = d.screenshot
    if (d.dom && Array.isArray(d.dom.elements)) {
      browserDom.value = d.dom as BrowserDomView
      const selected = browserDom.value.elements.find((e) => e.i === domFocusIndex.value)
      // Indices can be reused after navigation or DOM changes.
      if (domFocusIndex.value >= 0 && (!selected || !previousElement || (d.url && d.url !== previousUrl)
        || selected.tag !== previousElement.tag || selected.type !== previousElement.type
        || selected.text !== previousElement.text || selected.href !== previousElement.href)) {
        domFocusIndex.value = -1
      }
    }
    applyViewport(d.viewport)
    if (d.layout?.kind === 'mobile' || d.layout?.kind === 'desktop') {
      browserLayout.value = d.layout.kind
    }
  }

  // 人工操作用的输入
  const browserTypeText = ref('')
  const browserClickText = ref('')

  // ---- 原生视图模式 ----
  // 触发条件是**两个**同时成立：后端 `mode === 'attach'`（它在接管 Electron 的页面）
  // 且桌面桥存在（纯 Web 形态没有 WebContentsView，必须继续走截图流）。
  //
  // 为什么高度要做成固定比例：原生视图不在 DOM 里，它的尺寸完全等于"我们量出来交给主进程的矩形"。
  // 没有 <img> 撑着时 `.browser-canvas` 会塌成 min-height，视图就只有一条缝 —— 所以给一个
  // aspect-ratio 让它自己长高。注意这条**只影响好不好看，不影响对不对齐**：无论 CSS 怎么算，
  // 原生视图都精确盖在量出来的那个矩形上。
  const browserNative = ref(false)
  const browserNativeReady = ref(false)
  const browserNativeShowFailed = ref(false)
  const browserStartPageUrl = ref('')
  const browserCanvasEl = ref<HTMLElement | null>(null)
  const desktopBridge = () => (window as { supercrzyDesktop?: { browserView?: any } }).supercrzyDesktop?.browserView
  let nativeRaf = 0
  let nativeShown = false
  /**
   * Registered for callers outside this composable (MainLayout hiding the view before
   * a full-page route). Going through stopNativeSync matters: it resets nativeShown,
   * so the next show() actually re-shows. Calling bridge.hide() directly would leave
   * nativeShown true and the view would never come back.
   */
  registerNativeHider(() => stopNativeSync())
  let nativeUrlTimer: ReturnType<typeof setInterval> | null = null
  let lastSentRect = ''

  /** 量矩形 → 上报。原生层不在 DOM 里，位置尺寸只能这么同步。 */
  function syncNativeBounds() {
    const bridge = desktopBridge()
    const el = browserCanvasEl.value
    if (!bridge || !el) return
    const r = el.getBoundingClientRect()
    // 面板收起/宽度动画中间态会给出一像素级矩形 —— 上报它会把视图摆成一条缝，
    // 而且动画结束前每帧都在变、白白刷 IPC。
    //
    // 但不能只是 return：视图是原生层，**会拦截鼠标事件**，停在原地就等于在界面上
    // 糊了一块看不见的挡板 —— 用户点「设置」点不动，因为它吃掉了那次点击。收起时
    // 必须真的把它藏掉。这里直接 hide（不经过 stopNativeSync），因为循环还在跑，
    // nativeShown 要保持可判定的状态由下次 show 处理。
    if (r.width < 24 || r.height < 24) {
      if (nativeShown) {
        try { desktopBridge()?.hide?.()?.catch?.(() => {}) } catch { /* 视图已销毁 */ }
        nativeShown = false
        lastSentRect = ''
      }
      return
    }
    const rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
    const key = `${rect.x},${rect.y},${rect.width},${rect.height}`
    if (key === lastSentRect) return
    lastSentRect = key
    if (!nativeShown) {
      nativeShown = true
      // 首次 show 才带起始页地址：之后每次 show 都带会把页面顶回起始页（见 browser-view-wiring.cjs）
      bridge.show({ bounds: rect, url: browserStartPageUrl.value }).then((st: { attached?: boolean; error?: string }) => {
        browserNativeReady.value = !!st?.attached
        browserNativeShowFailed.value = !st?.attached
        browserStatus.value = st?.attached ? '原生视图 · 人机共用' : '失败'
        if (st?.error) browserFailHint.value = String(st.error)
        else if (st?.attached) browserFailHint.value = ''
      }).catch((e: unknown) => {
        browserNativeReady.value = false
        browserNativeShowFailed.value = true
        browserStatus.value = '失败'
        browserFailHint.value = '原生视图不可用：' + ((e as Error)?.message || String(e))
      })
    } else {
      bridge.bounds(rect)
    }
  }

  function retryNativeView() {
    if (!browserNative.value || !opts.active()) return
    browserNativeShowFailed.value = false
    browserStatus.value = '操作中'
    browserFailHint.value = ''
    nativeShown = false
    lastSentRect = ''
    syncNativeBounds()
  }

  function startNativeSync() {
    if (nativeRaf) return
    const tick = () => { syncNativeBounds(); nativeRaf = requestAnimationFrame(tick) }
    nativeRaf = requestAnimationFrame(tick)
    // 地址栏信息来自原生视图（截图流在原生模式下不跑了，不补这个会一直停在旧地址）
    if (!nativeUrlTimer) {
      nativeUrlTimer = setInterval(() => {
        const bridge = desktopBridge()
        if (!bridge) return
        bridge.state().then((st: { url?: string }) => { if (st?.url) browserUrl.value = st.url }).catch(() => { /* 视图不在 */ })
      }, 1000)
    }
  }

  function stopNativeSync() {
    if (nativeRaf) cancelAnimationFrame(nativeRaf)
    nativeRaf = 0
    if (nativeUrlTimer) { clearInterval(nativeUrlTimer); nativeUrlTimer = null }
    lastSentRect = ''
    const bridge = desktopBridge()
    const wasShown = nativeShown
    nativeShown = false
    browserNativeReady.value = false
    // 只隐藏、不销毁：原生视图里可能已经导航到某页，销毁等于把 AI 正在看的页面丢掉
    if (bridge && wasShown) bridge.hide().catch(() => { /* 窗口在关 */ })
  }

  /** 探测该走哪条路（后端 mode + 有没有桌面桥）。后端没起时静默，保持截图流的原状。 */
  async function detectBrowserMode() {
    try {
      const r = await fetch('/api/collab/browser/sessions')
      if (!r.ok) return
      const d = await r.json() as { mode?: string; startPageUrl?: string }
      // 'dom' = 手机：后端没有 Chromium 可驱动，改由 App 内 WebView 吐结构化快照。
      // 这一条决定侧栏渲不渲 <img>，所以必须在拿到第一帧之前就定下来（否则会先闪一下空画布）。
      const dom = d?.mode === 'dom'
      if (dom !== browserDomMode.value) {
        if (dom) browserLog.value.push('结构化模式（手机：正文 + 可点元素）')
        else browserDom.value = null
      }
      browserDomMode.value = dom
      const on = d?.mode === 'attach' && !!desktopBridge()
      if (on !== browserNative.value) browserLog.value.push(on ? '原生视图模式（与 AI 共用同一个页面）' : '截图模式')
      browserNative.value = on
      if (on) {
        browserStartPageUrl.value = d.startPageUrl || ''
        browserStatus.value = '原生视图 · 人机共用'
        browserScreenshotBase64.value = ''  // 清掉旧截图：否则会在原生视图出现前的缝隙里闪一下
        if (opts.active()) startNativeSync()
      } else {
        stopNativeSync()
      }
    } catch { /* 静默 */ }
  }

  function bkHdr(extra?: Record<string, string>) {
    const e = extra || {}
    try { const sid = opts.sessionId(); if (sid) e['X-Browser-Key'] = sid } catch { /* ignore */ }
    return e
  }

  async function goToUrl() {
    if (browserLoading.value) return
    const url = browserUrlInput.value.trim()
    if (!url) return
    const generation = sessionGeneration
    browserLoading.value = true
    browserStatus.value = '导航中'
    browserLog.value.push('导航 ' + url)
    try {
      const r = await fetch('/api/collab/browser/navigate', {
        method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, bkHdr()), body: JSON.stringify({ url }),
      })
      if (generation !== sessionGeneration) return
      if (r.ok) {
        const d = await r.json()
        if (generation !== sessionGeneration) return
        applyFrame(d.error ? d : { ...d, url: d.url || url })
        if (d.error) {
          // 后端把导航失败的原因带回来了 —— 旧实现是静默吞掉，用户只能看到白屏，
          // 连"是不是网址写错了"都判断不了（2026-09-23 修）。
          browserUrl.value = d.url && d.url !== 'about:blank' ? d.url : url
          browserScreenshotBase64.value = d.screenshot || ''
          browserStatus.value = '失败'
          browserFailHint.value = '打不开这个地址：' + d.error
          browserLog.value.push('失败 ' + d.error)
        } else {
          browserUrl.value = d.url || url
          if (browserUrlInput.value.trim() === url) browserUrlInput.value = d.url || url
          browserStatus.value = '实时'
          browserFailHint.value = ''
        }
      } else { browserStatus.value = '失败'; browserFailHint.value = '后端返回错误 ' + r.status + '，无法打开网页' }
    } catch {
      if (generation !== sessionGeneration) return
      browserStatus.value = '断开'
      browserFailHint.value = '未能连到浏览器服务(后端 3000)。请先启动后端再打开网页'
    }
    browserLoading.value = false
    // 自动滑动到最新
    await nextTick()
  }

  async function refreshPage() {
    if (browserLoading.value) return
    const generation = sessionGeneration
    browserLoading.value = true
    browserStatus.value = '刷新中'
    try {
      const r = await fetch('/api/collab/browser/refresh', { method: 'POST', headers: bkHdr() })
      if (generation !== sessionGeneration) return
      if (r.ok) {
        const d = await r.json()
        if (generation !== sessionGeneration) return
        if (d.error) { browserStatus.value = '失败'; browserFailHint.value = '刷新失败：' + String(d.error).slice(0, 200) }
        else { applyFrame(d); browserStatus.value = '实时'; browserFailHint.value = '' }
      } else { browserStatus.value = '失败'; browserFailHint.value = '刷新失败（' + r.status + '），请重试' }
    } catch { if (generation !== sessionGeneration) return; browserStatus.value = '断开'; browserFailHint.value = '无法连接浏览器服务，请重试' }
    browserLoading.value = false
  }

  async function doAct(body: Record<string, unknown>) {
    if (browserLoading.value) return false
    const generation = sessionGeneration
    browserLoading.value = true
    browserStatus.value = '操作中'
    try {
      const r = await fetch('/api/collab/browser/act', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, bkHdr()), body: JSON.stringify(body) })
      if (generation !== sessionGeneration) return false
      if (r.ok) {
        const d = await r.json()
        if (generation !== sessionGeneration) return false
        if (d?.snapshot) applyFrame(d.snapshot)
        // 返回成败：调用方要据此给用户反馈。
        // 旧实现不返回任何东西 → 调用方只能猜，很容易写出"恒真的失败提示"（那是假信号）。
        if (d?.result?.error || d?.result?.ok === false) {
          browserStatus.value = '动作失败'
          browserFailHint.value = String(d.result.error || '操作未完成，请重试').slice(0, 200)
          browserLoading.value = false
          return false
        }
        browserFailHint.value = ''
        if (browserStatus.value === '操作中' || browserStatus.value === '动作失败' || browserStatus.value === '失败' || browserStatus.value === '断开') {
          browserStatus.value = browserNative.value ? '原生视图 · 人机共用' : '实时'
        }
        browserLoading.value = false
        return true
      }
      browserStatus.value = '失败'
      browserFailHint.value = '操作失败（' + r.status + '），请重试'
      browserLoading.value = false
      return false
    } catch { if (generation !== sessionGeneration) return false; browserStatus.value = '断开'; browserFailHint.value = '无法连接浏览器服务，请重试'; browserLoading.value = false; return false }
  }

  // AI 浏览器 L2：点画面 = 替 AI 浏览器点击（真网页化后同一个人机操作面）
  const browserClickMode = ref<'auto' | 'off'>('auto')

  async function clickPage(e: MouseEvent) {
    if (browserLoading.value) return
    const t = e.target as HTMLElement
    const img = t.closest('img')
    if (!img) return
    const r = img.getBoundingClientRect()
    if (!r.width || !r.height) return
    // 归一化到 0..1，再乘**页面自己的视口尺寸**。
    // 不要用 img.naturalWidth 参与换算：retina 下截图被放大 2 倍（naturalWidth = CSS 宽 × 2），
    // 用它算出来的坐标会整体偏移一倍。旧代码还额外乘了硬编码的 1000，attach 后视图尺寸可变，必然点偏。
    const vp = browserViewport.value
    const x = Math.round(((e.clientX - r.left) / r.width) * vp.width)
    const y = Math.round(((e.clientY - r.top) / r.height) * vp.height)
    const generation = sessionGeneration
    const ok = await doAct({ action: 'click_at', x, y })
    if (generation === sessionGeneration) browserLog.value.push(ok ? `点击 ${x},${y}` : `点击 ${x},${y} 失败`)
  }
  async function browserGoBack() {
    if (browserLoading.value) return
    const generation = sessionGeneration
    const ok = await doAct({ action: 'back' })
    if (generation === sessionGeneration) browserLog.value.push(ok ? '后退' : '后退失败')
  }

  // ---- 人工操作：打字 / 按键 / 滚动 / 按文字点击（2026-09-23 补齐）----
  // 后端这 4 个动作早就实现了（routes/collab.ts 的 /browser/act），前端一直没接 →
  // 人在右栏只能点、不能打字、不能滚动，"自己接管一下"根本做不到。
  async function doType(withEnter: boolean) {
    if (browserLoading.value) return
    const text = browserTypeText.value
    if (!text) return
    const generation = sessionGeneration
    // DOM 模式：没有焦点概念可依赖，目标就是"上一次点中的那个元素"。
    // 顺序也正好是人的自然顺序 —— 先点输入框，再打字。
    if (browserDomMode.value) {
      const idx = domFocusIndex.value
      if (idx < 0) { browserFailHint.value = '先在下面的元素里点一下要填入的那一栏'; return }
      const ok = await doAct({ action: 'type', text, index: idx })
      if (generation !== sessionGeneration) return
      browserLog.value.push(ok ? '已填入文字' : '填入文字失败')
      if (ok && browserTypeText.value === text) browserTypeText.value = ''
      return
    }
    const ok = await doAct({ action: 'type', text })
    if (generation !== sessionGeneration) return
    const ok2 = ok && withEnter ? await doAct({ action: 'key', key: 'Enter' }) : ok
    if (generation !== sessionGeneration) return
    browserLog.value.push(ok && ok2 ? (withEnter ? '已输入文字并回车' : '已输入文字') : '输入或回车失败')
    // Clear once typing succeeds, even if Enter fails: retrying the text would duplicate it.
    if (ok && browserTypeText.value === text) browserTypeText.value = ''
  }
  async function doKey(key: string) {
    if (browserLoading.value) return
    const generation = sessionGeneration
    const ok = await doAct({ action: 'key', key })
    if (generation === sessionGeneration) browserLog.value.push(ok ? `按键 ${key}` : `按键 ${key} 失败`)
  }
  // ---- DOM 模式（手机）：点一个元素 / 选中一个输入框 ----
  /**
   * 点一个元素 = 替人点它（也是"选中"它）。
   *
   * 序号是后端注入的 `data-sc-idx`，跟滚动、重排无关 —— 比坐标稳。
   * 点完顺手刷新一帧：点了链接页面就换了，不刷会把旧页面的元素继续挂在侧栏上。
   */
  async function clickElem(i: number) {
    if (browserLoading.value) return
    const generation = sessionGeneration
    domFocusIndex.value = i
    const el = browserDom.value?.elements.find((e) => e.i === i)
    const ok = await doAct({ action: 'click_idx', index: i })
    if (generation !== sessionGeneration) return
    browserLog.value.push(ok ? `点击「${el?.text || '#' + i}」` : `点击「${el?.text || '#' + i}」失败`)
  }

  /** 只选中不点（给"填入"用）：输入框被 click 一下会清掉它自己的值，这里只标记目标。 */
  function focusElem(i: number) {
    const el = browserDom.value?.elements.find((e) => e.i === i)
    if (el && isEditable(el)) {
      domFocusIndex.value = i
      browserFailHint.value = ''
      browserLog.value.push(`选中「${el.text || '#' + i}」，可以填入`)
      return
    }
    void clickElem(i)
  }

  /**
   * 能不能"填入文字"。只认真的能打字的控件。
   *
   * ⚠️ `input[type=submit|button|checkbox|radio|file]` 看着是 input，但点它是"动作"不是"填字" ——
   * 按可填处理的话，人点了「搜索」却只看到它变蓝、什么也没发生。
   * `<select>` 同理：原生下拉框在侧栏里没画出来，点它才是唯一能做的动作。
   */
  function isEditable(el: BrowserDomElement) {
    if (el.tag === 'textarea' || el.tag === 'contenteditable') return true
    if (el.tag !== 'input') return false
    const t = String(el.type || 'text').toLowerCase()
    return !['submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file', 'color', 'range'].includes(t)
  }

  async function doClickText() {
    if (browserLoading.value) return
    const text = browserClickText.value.trim()
    if (!text) return
    const original = browserClickText.value
    const generation = sessionGeneration
    const ok = await doAct({ action: 'click_text', text })
    if (generation !== sessionGeneration) return
    browserLog.value.push(ok ? `按文字点击「${text}」` : `按文字点击「${text}」失败`)
    if (ok && browserClickText.value === original) browserClickText.value = ''
  }

  // 画面上滚轮 → 页面滚动。节流 220ms：滚一下会连发几十个 wheel 事件，
  // 不节流会把后端打满（每次都要截图回帧）。
  let wheelAt = 0
  async function onCanvasWheel(e: WheelEvent) {
    e.preventDefault()
    const now = Date.now()
    if (now - wheelAt < 220) return
    wheelAt = now
    const dy = Math.max(-1200, Math.min(1200, Math.round(e.deltaY)))
    if (!dy) return
    await doAct({ action: 'scroll', deltaY: dy })
  }

  // labelKey/titleKey 交给组件用 t() 渲染；label 只放语言无关的键位符号
  const keyButtons: Array<{ key: string; label: string; titleKey: string }> = [
    { key: 'Enter', label: '', titleKey: 'aiBrowser.keyEnterTitle' },
    { key: 'Escape', label: 'Esc', titleKey: 'aiBrowser.keyEscTitle' },
    { key: 'Tab', label: 'Tab', titleKey: 'aiBrowser.keyTabTitle' },
    { key: 'ArrowUp', label: '\u2191', titleKey: 'aiBrowser.keyUp' },
    { key: 'ArrowDown', label: '\u2193', titleKey: 'aiBrowser.keyDown' },
    { key: 'ArrowLeft', label: '\u2190', titleKey: 'aiBrowser.keyLeft' },
    { key: 'ArrowRight', label: '\u2192', titleKey: 'aiBrowser.keyRight' },
  ]

  let lastFrameTs = 0
  let liveStop = false
  let livePolling = false
  let pollController: AbortController | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryDelay = 1000
  // 画面实时(2026-09-04 长轮询): 服务端在 /browser/latest?after= 上较帧缓存至有新帧或~12s，
  // 前端只在 AI/人手动作产生新帧时收到 → 立即同步贴画面；无变化不空转(无周期轮询)
  async function pollLiveFrame() {
    if (!opts.active() || liveStop || livePolling) return
    // 原生视图模式下整条截图流都不跑：画面由原生视图给，
    // 再每帧搬一张 base64 JPEG 纯属白烧带宽与 CPU。
    // （这个 return 在 try 之外，所以不会经 finally 再点火 → 不会变成空转自旋）
    if (browserNative.value) return
    livePolling = true
    const sid = opts.sessionId()
    const controller = new AbortController()
    pollController = controller
    let failed = false
    const startedAt = Date.now()
    try {
      const r = await fetch(`/api/collab/browser/latest?after=${lastFrameTs}`, { headers: bkHdr(), signal: controller.signal })
      if (!r.ok) { failed = true; return }
      const f = await r.json()
      if (controller.signal.aborted || sid !== opts.sessionId() || !opts.active()) return
      retryDelay = 1000
      if (f?.ts) {
        const changed = f.ts !== lastFrameTs
        lastFrameTs = f.ts
        // 像素模式看 screenshot，DOM 模式看 dom —— 两者只有一个会非空，判「有新内容」必须都认
        if (changed && (f.screenshot || f.dom)) applyFrame(f)
      } else if (lastFrameTs !== 0) {
        // ts=0 = 服务端该会话已无实例（任务结束自动清理 / 手动关闭）
        // → 清掉冻结的旧图，否则用户看不出浏览器已经被释放了
        lastFrameTs = 0
        browserScreenshotBase64.value = ''
        browserDom.value = null
        domFocusIndex.value = -1
        browserUrl.value = ''
        browserStatus.value = '已释放'
      }
    } catch { failed = !controller.signal.aborted }
    finally {
      if (pollController === controller) pollController = null
      livePolling = false
      if (opts.active() && !liveStop) {
        if (failed) {
          const delay = retryDelay
          retryDelay = Math.min(retryDelay * 2, 15_000)
          retryTimer = setTimeout(() => { retryTimer = null; void pollLiveFrame() }, delay)
        } else {
          // A misconfigured proxy or immediate empty response must not turn a
          // long poll into an unbounded request loop.
          const delay = Math.max(0, 250 - (Date.now() - startedAt))
          if (delay) retryTimer = setTimeout(() => { retryTimer = null; void pollLiveFrame() }, delay)
          else void pollLiveFrame()
        }
      }
    }
  }

  // 点火时机（2026-09-23 修复）：此前只在 onMounted 调一次 pollLiveFrame，
  // 而那一刻 activeTab 还是默认的 deliverables → 守卫直接 return，且无人再点火
  // → 长轮询从来没跑过（实测切到浏览器 tab 后零个 /browser/latest 请求），
  // 表现为"AI 操作时右栏画面不动"。改为在「面板可见 × 当前是浏览器 tab」两个条件变化时点火/停火。
  watch(
    () => opts.active(),
    (on) => {
      if (on) {
        // 先问后端"这台机器走哪条路"（原生视图 / 截图流），再决定点火哪一套
        void detectBrowserMode()
        liveStop = false; lastFrameTs = 0; void pollLiveFrame()
      } else {
        liveStop = true
        pollController?.abort()
        if (retryTimer) clearTimeout(retryTimer)
        retryTimer = null
        // 原生视图是**盖在 App 界面之上**的一层，离开浏览器 tab 必须收起，
        // 否则它会一直挡住下面的界面（而且挡的还是别人 tab 的位置）。
        stopNativeSync()
      }
    },
  )

  // Switching views must not close a browser still used by the previous task.
  // The server cleans it up when that task ends or its idle timeout expires.
  watch(
    () => { try { return opts.sessionId() } catch { return '' } },
    (sid, prev) => {
      if (prev === sid) return
      sessionGeneration++
      pollController?.abort()
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      lastFrameTs = 0; browserScreenshotBase64.value = ''; browserDom.value = null; domFocusIndex.value = -1; browserUrl.value = ''; browserUrlInput.value = ''; browserFailHint.value = ''; browserStatus.value = '待机'; browserLoading.value = false; browserLog.value = []
      if (opts.active() && !livePolling) void pollLiveFrame()
    }, { flush: 'sync' },
  )

  onMounted(() => { lastFrameTs = 0; liveStop = false; void detectBrowserMode(); void pollLiveFrame() })
  onUnmounted(() => { liveStop = true; pollController?.abort(); if (retryTimer) clearTimeout(retryTimer); stopNativeSync() })

  return {
    // 状态
    browserStatus, browserFailHint, browserUrl, browserUrlInput,
    browserScreenshotBase64, browserLoading, browserLog, browserViewport,
    browserTypeText, browserClickText, browserClickMode,
    browserNative, browserNativeReady, browserNativeShowFailed, browserLayout, browserCanvasEl,
    // DOM 模式（手机）
    browserDom, browserDomMode, domFocusIndex,
    // 动作
    goToUrl, refreshPage, browserGoBack, clickPage, onCanvasWheel,
    doType, doKey, doClickText, doAct, detectBrowserMode,
    clickElem, focusElem, isEditable,
    startNativeSync, stopNativeSync, syncNativeBounds, retryNativeView,
    // 常量
    keyButtons,
  }
}
