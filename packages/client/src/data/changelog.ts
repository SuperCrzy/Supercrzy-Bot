/**
 * SUPERCRZY BOT 版本更新日志（双语）
 * 新版本发布时在数组头部追加条目（zh + en 文案）
 */

export interface ChangelogEntry {
  version: string
  date: string
  title: string
  titleEn: string
  features: string[]
  featuresEn: string[]
  fixes: string[]
  fixesEn: string[]
}

/**
/**
 * 当前版本 —— 构建时由 `vite.config.mjs` 的 `define` 注入，来源是
 * `packages/client/package.json`（`scripts/version.mjs` 负责把它与其余 workspace 同步）。
 *
 * 🔴 2026-10-26 删除了原 `ENGINE_VERSION = '0.4.0'`。
 * 它和 package.json 各存一份版本号，注释里写着「必须与三个 package.json 保持一致」，
 * 但**没有任何机制检查它** —— 于是它停在 0.4.0，而应用已经走到 1.2.3。
 * 结果是「设置 → 关于」同时显示「应用 v1.2.3 / 引擎 v0.4.0」，看起来像装了半成品。
 *
 * 为什么直接删而不是让它跟随：用户视角只有一个版本。两套版本号只要不能自动校验，
 * 迟早再次漂移；而这个标签本身在 2026-10-12 就因「和真实版本并排出现时口径打架」改过一次名
 * —— 当时选择改标签，而不是删掉多余那套。这次删掉。
 *
 * 打包后的二进制版本仍走 `window.supercrzyDesktop.app.getInfo()`（主进程 app.getVersion()，
 * 读 Info.plist）；它与这里同源，因为 desktop/package.json 也在 version.mjs 的同步范围内。
 *
 * 兜底 `'0.0.0'`：单测（vitest）不经过 vite 的 define，运行时要能拿到一个字符串而不是 ReferenceError。
 */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0'

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: '1.4.0',
    date: '2026-12-07',
    title: '文档能读了，长消息不再截断',
    titleEn: 'Documents get read, long messages stop truncating',
    features: [
      '上传 PDF、Word、Excel 后 AI 能读到正文，不再只看到文件名；读不了的文件会明确告诉你，不再假装读过',
      '输入超过 3000 字会自动转成文件，模型读全文而不是截断的预览；回复下方会显示它实际读了哪些部分，并说明「读过」不等于「理解」',
      '右侧 AI 浏览器可以读取整页正文，长页面支持分段续读；页面在续读期间变了会要求从头读，不会把两个版本拼在一起',
      '你在输入框里选的技能会真正生效，停用的技能不再出现在候选里',
      '编辑或重发消息时附件会保留，编辑时新加的附件也会合并',
    ],
    featuresEn: [
      'Uploaded PDF, Word and Excel files are now actually read instead of contributing only their file name; a file that cannot be parsed says so instead of pretending',
      'Input over 3,000 characters becomes a file, and the model reads the whole thing rather than a truncated preview; the reply shows which parts were read and states that reading is not understanding',
      'The AI browser can read a whole page, with segmented continuation that refuses to stitch together two versions of a changed page',
      'The skill you pick in the composer is the skill that runs, and disabled skills no longer appear as candidates',
      'Editing or resending a message keeps its attachments, and attachments added while editing are merged',
    ],
    fixes: [
      '会话备份不会再用空数据覆盖云端：本地数据异常时拒绝上传，并说明哪些会话没有备份',
      '远程任务在连接中断或结束事件缺失时显示「中断」，不再谎报成功',
      '编辑较早的消息或重新生成较早的回复时，会先提示将删除多少条后续对话并要求确认',
    ],
    fixesEn: [
      'Session backup no longer overwrites the cloud copy with empty data: a broken local session is refused and the affected conversations are listed',
      'Remote tasks show "interrupted" when the connection drops or the finish event is missing, instead of claiming success',
      'Editing or regenerating an earlier message warns how many later messages will be removed and asks for confirmation',
    ],
  },
  {
    version: '1.3.8',
    date: '2026-11-24',
    title: '目标可见，过程可读',
    titleEn: 'Goals you can see, process you can read',
    features: [
      '长任务回复改成可读的记录：旁白留在原位，每段工具调用收成一行摘要，最终答案固定为「总起 + 数字 + 边界说明」三段',
      '输入 /goal 可直接设置持续目标；描述一个大项目时，助手也会在输入框上方提出目标卡（暂停态，等你确认才执行）',
      '写入后被读回核实的目标可以继续推进，最多自动续跑三轮；网络、终端、设备操作后仍会暂停',
    ],
    featuresEn: [
      'Finished replies read as a record: narration stays in place, each tool batch folds into one summary row, and the answer is a lead-in plus numbers plus a boundary line',
      'Type /goal to set a persistent goal; describe a large project and the assistant may propose one above the input box, paused until you confirm',
      'A goal may continue after writes that were read back, up to three turns; network, shell and device actions still pause it',
    ],
    fixes: [
      '已安装技能列表不再因超出长度预算而丢条目；重名技能会打开其中一个',
    ],
    fixesEn: [
      'The installed-skill index no longer drops entries when it exceeds its length budget; duplicate names open one skill',
    ],
  },
  {
    version: '1.3.7',
    date: '2026-11-24',
    title: '不再被随机踢下线',
    titleEn: 'No longer signed out at random',
    features: [
      '明确要求用某个技能时，助手会先读取该技能的说明再动手',
    ],
    featuresEn: [
      'Naming a skill now makes the assistant read it before acting',
    ],
    fixes: [
      '刷新令牌撞车不再导致退出登录：明明登录了却点什么都没反应的问题已修复',
      '写文件改为全有或全无，中途失败不会留下半截文件、原内容也不再丢失',
      '目标栏输出不再重复显示两遍',
      '中断的任务不再把所有步骤标为完成',
      '日期解析拒绝 2月30日、13月这类不存在的日期',
      '切换账号后不会再沿用上一个账号执行目标',
    ],
    fixesEn: [
      'A refresh race no longer signs you out — the "signed in but nothing responds" case is fixed',
      'File writes are all-or-nothing: a failure no longer leaves a partial file or loses the original',
      'The goal bar no longer prints its output twice',
      'An interrupted run no longer marks every step complete',
      'Impossible dates like Feb 30 are rejected instead of silently rolled forward',
      "A goal picked up after switching accounts no longer runs as the previous account",
    ],
  },
  {
    version: '1.3.6',
    date: '2026-11-24',
    title: '安全加固与持续目标',
    titleEn: 'Security hardening and persistent goals',
    features: [
      '会话可以持有长期目标，输入框上方显示目标状态与累计运行时间，支持暂停与恢复',
      '目标默认暂停，中断后恢复前会问你有没有检查过进度，不会自动重跑',
    ],
    featuresEn: [
      'A session can hold a long-running goal, shown above the input with its status and accumulated time',
      'Goals start paused; resuming after an interruption asks whether you have reviewed it rather than re-running',
    ],
    fixes: [
      '诊断包不再包含日志正文和自由文本设置，只导出配置状态、计数与日志元数据',
      '上传的 HTML/SVG 不再作为同源可执行内容返回，防止脚本在应用源上运行',
      '回滚不再覆盖任务结束后你自己的修改，不一致的文件会跳过并提示',
      'AI 浏览器不再吃掉点在其上的鼠标事件，点设置不再没反应',
      '搜索结果按日期排序；带时间过滤的搜索不再返回空',
      '计划不再因运行结束就把所有步骤标为完成；工具失败不再显示为成功',
      '会话只有服务端确认存在才显示；上传与识别结果回到发起它的会话',
    ],
    fixesEn: [
      'The diagnostic bundle no longer contains log contents or free-text settings',
      'Uploaded HTML and SVG are no longer served as same-origin executable content',
      'Rollback no longer overwrites your changes made after the task, skipping files that differ',
      'The AI browser no longer swallows clicks aimed at the app',
      'Search results are ordered by date, and time-filtered searches no longer come back empty',
      'A plan no longer marks every step complete just because the run ended; a failed tool is no longer shown as done',
      'A session appears only once the server has it; uploads stay with the session that started them',
    ],
  },
  {
    version: '1.3.5',
    date: '2026-11-23',
    title: '网页抓取与回答保存的稳定性',
    titleEn: 'More reliable fetching and saving',
    features: [
      '搜索与新闻在受限网络下可用：中继让海外搜索端点从中国大陆连接可达，查询约一秒返回',
      'AI 改过的文件可以逐文件看 diff，也可以只回滚其中一个',
      '人格文件（SOUL/USER/IDENTITY）记住你的习惯，不用每次重新交代',
      '日志页可导出诊断包，报障时直接附上',
      '制品中心集中查看所有会话里生成过的文件',
    ],
    featuresEn: [
      'Search and news work from a mainland China connection: a relay keeps the overseas endpoint reachable, and queries return in about a second',
      'See a per-file diff of what the assistant changed, and roll back a single file',
      'Personality files (SOUL/USER/IDENTITY) remember your conventions across conversations',
      'Export a diagnostic bundle from the Logs page when reporting a problem',
      'An artifact centre listing every file the assistant has produced',
    ],
    fixes: [
      '压缩传输的网页正确解码，中文站点不再是乱码',
      '不再把样式表模板当正文返回，文章内容完整',
      '握手阶段被断开的站点现在能打开',
      '长回答收尾时不会存到下一条消息上',
      '已删除的消息不会再回来',
      '流式中途出错时保留已收到的内容，并显示真实原因',
      '停止可靠生效，落在你停的那条回复上',
      '中文输入法选词时回车不再误发送消息',
      '草稿与排队消息跟随各自的会话',
    ],
    fixesEn: [
      'Compressed pages decode correctly, so Chinese sites no longer show as garbled text',
      'Stylesheet templates are no longer returned as the article body',
      'Sites that dropped the connection during the handshake now load',
      'A long answer is saved against its own message, not the next one',
      'Deleted messages no longer come back',
      'A partial answer survives an error mid-stream, with the real reason shown',
      'Stop interrupts reliably and lands on the reply you stopped',
      'Chinese input no longer sends a half-typed message on Enter',
      'Drafts and queued messages stay with their own conversation',
    ],
  },
  {
    version: '1.3.4',
    date: '2026-11-20',
    title: '横栏变矮，左侧多了菜单栏',
    titleEn: 'Shorter top bar with an app menu',
    features: [
      '顶栏降到 36px，左侧新增文件 / 视图 / 帮助菜单：可新建对话、显示隐藏侧边栏和右栏、缩放界面、全屏、检查更新、打开日志和数据目录',
    ],
    featuresEn: [
      'The top bar is 36px now, with File / View / Help on the left: new chat, show or hide the sidebar and right panel, zoom, full screen, check for updates, and open the log and data folders',
    ],
    fixes: [
      'Windows 上会话标题压在 LOGO 上',
      'Windows 深色模式下最小化、最大化、关闭按钮看不见',
      '搜索会为挂掉的实例空等一整个超时',
      'macOS 构建被镜像限流卡住',
      '发版脚本误报文件 404',
    ],
    fixesEn: [
      'Windows: the session title sat on top of the logo',
      'Windows: minimize, maximize and close were invisible in dark mode',
      'Search waited out the full timeout on a backend that was down',
      'The macOS build was blocked by a mirror rate limit',
      'The release script reported files as missing when they were fine',
    ],
  },
  {
    version: '1.3.3',
    date: '2026-11-19',
    title: '搜索恢复可用，Windows 白屏根治',
    titleEn: 'Search works again; Windows blank window fixed',
    features: [
      '搜索改为双自建后端：中文查询走大陆实例，英文与技术查询走海外实例，故障自动切换，不产生按次费用',
    ],
    featuresEn: [
      'Search now runs on two self-hosted backends: Chinese queries go to the mainland instance, English and technical queries go overseas, with automatic failover and no per-search fees',
    ],
    fixes: [
      '搜索几乎每次都没有结果——配置读取的 bug 让五个引擎里的四个被误判为未配置',
      'Windows 安装后白屏——改为在真实监听地址等待后端，迁移失败不再崩溃，并显示具体原因',
      '桌面端后端启动即崩溃——移除被剪掉却仍被引用的 342MB 依赖',
      'AI 浏览器在日常操作中被误判为死循环',
      '发消息时上一段朗读不会停止，导致两个声音重叠',
      '上下文用量弹窗被顶部横栏裁掉，看不到内容',
      'Windows 顶部横栏：标题压在侧边栏上、LOGO 上方留白',
      '产品名在多个写法之间漂移，现统一为 SUPERCRZY',
    ],
    fixesEn: [
      'Search returned nothing on almost every query — a config bug made four of five engines look unconfigured',
      'Windows blank window after install — now waits on the real listening address, survives a failed migration, and shows the reason',
      'Desktop backend crashed on boot — removed a pruned 342 MB dependency that was still imported',
      'The AI browser was flagged as a loop during ordinary use',
      'Sending a message left the previous reply reading, so two voices overlapped',
      'The context-usage popover was clipped by the top bar and never visible',
      'Windows top bar: the title sat over the sidebar and left a gap above the logo',
      'The product name drifted between spellings; it is now SUPERCRZY everywhere',
    ],
  },
  {
    version: '1.3.2',
    date: '2026-11-18',
    title: '账号、多设备与远程任务',
    titleEn: 'Accounts, multi-device and remote tasks',
    features: [
      '账号体系与端到端加密同步：邮箱验证码登录，会话加密备份，口令永不离开设备',
      '多设备远程任务：选择在线的电脑，从手机或其他设备提交任务并查看状态',
      '移动端界面改版：空间停靠栏、内嵌站点页与沉浸式设置',
      'Android 应用：内置运行时、内置 AI 浏览器、应用内自更新',
    ],
    featuresEn: [
      'Accounts with end-to-end encrypted sync: email code sign-in, encrypted session backup, passphrase never leaves your device',
      'Remote tasks: pick an online computer and submit work from your phone or another device',
      'Mobile interface refresh: space dock, embedded site pages, immersive settings',
      'Android app: on-device runtime, built-in AI browser, in-app self-update',
    ],
    fixes: [
      '安全加固：默认只监听回环、终端单次票据、路径解析符号链接、密钥只显示掩码',
      '中国大陆语音合成改走 IPv4 直连',
      '账号服务不可达不再被当作登出；登出不会被旧状态拉回',
      '面板与下拉菜单布局修复',
    ],
    fixesEn: [
      'Security hardening: loopback-only by default, single-use terminal tickets, symlink-resolved paths, masked secrets only',
      'Text-to-speech now connects over IPv4 in mainland China',
      'An unreachable account service no longer forces a sign-out; stale state cannot undo a logout',
      'Panel and dropdown layout fixes',
    ],
  },
  {
    version: '1.3.1',
    date: '2026-10-29',
    title: 'Windows 登录修复，窗口细节顺手理顺',
    titleEn: 'Windows sign-in fixed, window details tidied',
    features: [
      // no new features
    ],
    featuresEn: [
      // no new features
    ],
    fixes: [
      'Windows 端登录已修好：登录链接此前被系统命令行截断，登录页因此拒绝授权；现在完整送达。',
      '放大右侧面板不再盖住标题栏：还原按钮、Esc、切换标签都能退出放大状态。',
      'Windows 登录页的中文/English 切换不再被最小化、最大化、关闭按钮挡住。',
    ],
    fixesEn: [
      'Windows sign-in works again: the login link the app opened was cut short by the command shell, so the sign-in page rejected it. The full link now arrives intact.',
      'Maximising the right panel no longer covers the title bar: restore with the tab-strip button, Escape, or by switching tabs.',
      'On Windows, the Chinese/English switch on the sign-in screen is no longer hidden behind the window control buttons.',
    ],
  },
  {
    version: '1.3.0',
    date: '2026-10-28',
    title: '先登录，再使用',
    titleEn: 'Sign in first',
    features: [
      '打开即登录：浏览器收六位验证码，登录后三十天内免登录，退出在设置里。',
      '截图取字不再需要额外安装：macOS 用系统 Vision，Windows 用系统 OCR，取不到时自动改用视觉模型。',
      '本地会话加密保存，窗口一直开着也会自己接上登录状态，不用重启。',
    ],
    featuresEn: [
      'Sign in on first launch: a six-digit code from your browser session keeps the app open for thirty days. Sign out any time from Settings.',
      'Screen text extraction works out of the box: system Vision on macOS, system OCR on Windows, and a vision model when neither finds text.',
      'The saved session is encrypted on disk and refreshes itself, so a window left open picks up the new state without a restart.',
    ],
    fixes: [
      // no fixes
    ],
    fixesEn: [
      // no fixes
    ],
  },
  {
    version: '1.2.4',
    date: '2026-10-26',
    title: 'Windows 平台支持与稳定性提升',
    titleEn: 'Windows platform support and stability improvements',
    features: [
      'Windows 版本全新适配：屏幕操控、文件读写、终端会话与 MCP 扩展服务在 Windows 上全面可用',
      'Windows 采用沉浸式顶部栏：窗口控制按钮整合至应用顶栏右侧，界面更简洁、内容区更完整',
      '「关于」页面统一版本标识，仅展示当前应用版本',
    ],
    featuresEn: [
      'Full Windows compatibility: screen control, file access, terminal sessions and MCP extension servers all work on Windows',
      'Immersive title bar on Windows: window controls are integrated into the app header, giving a cleaner interface and more content space',
      'The About panel now shows a single, unified version number',
    ],
    fixes: [
      '修复 Windows 下文件读写、存在性检查、删除与代码检查因路径校验异常而无法执行的问题',
      '修复 Windows 下屏幕操控与扩展服务无法启动的问题',
      '修复 Windows 下终端会话无法执行命令的问题',
      '修复 Windows 下完全访问权限未能覆盖用户文档与工作目录的问题',
      '修复 Windows 下敏感配置目录未被正确保护的问题',
      '优化长期记忆写入逻辑：语义相近的条目自动归并，并提供内容保留与长度上限保护',
      '修复多步骤计划无法推进的问题：创建计划后可直接更新各步骤状态',
      '修复部分图像与视频处理工具未能遵循当前权限设置的问题',
    ],
    fixesEn: [
      'Fixed file operations (read, write, existence check, delete, lint) failing on Windows due to a path validation defect',
      'Fixed screen control and extension servers failing to start on Windows',
      'Fixed terminal sessions being unable to execute commands on Windows',
      'Fixed full access permission not covering user documents and working directories on Windows',
      'Fixed sensitive configuration directories not being properly protected on Windows',
      'Improved long-term memory: semantically similar entries are merged automatically, with content retention and length limits',
      'Fixed multi-step plans that could not advance; steps can now be updated after the plan is created',
      'Fixed some image and video tools not respecting the current permission level',
    ],
  },
  {
    version: '1.2.3',
    date: '2026-10-26',
    title: '即时通讯集成修复与语音体验优化',
    titleEn: 'Messaging integrations and speech experience improvements',
    features: [
      '新增 Windows 系统语音兜底能力，并按系统版本优先选用高质量音色',
      '「关于」页面版本标识完成统一',
    ],
    featuresEn: [
      'Added system speech fallback on Windows, preferring higher-quality voices by OS generation',
      'Unified the version identifier in the About panel',
    ],
    fixes: [
      '修复 Telegram、Discord、Slack、钉钉、飞书、企业微信六个渠道无法返回回复的问题',
      '修复中文内容被英文音色朗读、日文被误判为中文的问题',
      '优化中国及周边地区语音服务的中继可用性',
      '修复系统语音兜底时输出不完整的问题',
      '修复重复启动时因端口占用导致启动失败的问题',
      '更新包改为增量下载，显著减少升级所需流量',
    ],
    fixesEn: [
      'Fixed replies not being delivered in Telegram, Discord, Slack, DingTalk, Feishu and WeCom',
      'Fixed Chinese text being read by an English voice, and Japanese being classified as Chinese',
      'Improved speech relay availability for users in China and nearby regions',
      'Fixed incomplete audio when falling back to system speech',
      'Fixed startup failures caused by port conflicts on a second launch',
      'Updates now download incrementally, substantially reducing upgrade traffic',
    ],
  },
  {
    version: '1.2.2',
    date: '2026-10-23',
    title: '语音朗读连贯性与稳定性修复',
    titleEn: 'Speech playback continuity and stability fixes',
    features: [
      '朗读分段策略优化：按未播放音频时长调度，避免等待与断流',
      '朗读中断时新增明确提示与「续读」入口，可从断点继续播放',
    ],
    featuresEn: [
      'Improved speech segmentation: scheduling by unplayed audio duration avoids stalls and stalls',
      'Added a clear interruption notice and a resume action when playback is cut off',
    ],
    fixes: [
      '修复朗读读到一半停止的问题，涵盖切句、分段传输、重试与暂停超时四个方面',
      '修复朗读中断后界面无任何提示的问题',
    ],
    fixesEn: [
      'Fixed playback stopping mid-sentence across sentence splitting, chunk delivery, retries and pause timeouts',
      'Fixed the interface showing no notice when playback was interrupted',
    ],
  },
  {
    version: '1.2.1',
    date: '2026-10-22',
    title: '版本号统一与用量统计修正',
    titleEn: 'Unified versioning and accurate usage statistics',
    features: [
      '版本号统一为单一来源，设置、关于与更新检查显示的版本保持一致',
      '用量统计口径修正，数据更准确',
    ],
    featuresEn: [
      'Version now derives from a single source, consistent across settings, About and update checks',
      'Corrected usage statistics for accurate reporting',
    ],
    fixes: [],
    fixesEn: [],
  },
  {
    version: '0.4.0',
    date: '2026-10-16',
    title: '全界面双语 + 中英通用音色 + 桌面端稳定性',
    titleEn: 'Full bilingual UI + multilingual voice + desktop stability',
    features: [
      '英文界面补齐：定时任务、例程、协作平台、侧栏会话、文件树、工具调用卡等页面此前在英文模式下仍显示中文，现已全部接入 i18n',
      '朗读音色新增「中英通用」档：默认改为 Ava（Edge TTS 多语言音色），中英混排都自然；同时保留纯中文音色（晓晓 / 晓伊 / 云希 / 云扬 / 晓北）',
      '音色列表清理：移除上游已失效的 en-US-AriaNeural',
      '设置 → 关于新增「检查更新」按钮：此前只有启动后自动检查一次，启动时网络不通就再也没机会检查',
      '自动更新源恢复可用（updates.supercrzy.com 持续发布新版本）',
    ],
    featuresEn: [
      'English coverage completed: Scheduled tasks, Routines, Collaboration Hub, sidebar sessions, file tree and tool-call cards previously still showed Chinese in English mode — all now wired to i18n',
      'New "multilingual" voice tier: default is now Ava (Edge TTS multilingual), natural for both Chinese and English; the Chinese-only voices (Xiaoxiao / Xiaoyi / Yunxi / Yunyang / Xiaobei) remain available',
      'Voice list cleanup: removed the now-retired upstream voice en-US-AriaNeural',
      'Settings > About gained a "Check for updates" button: previously the only check ran once at startup, so a bad network at launch meant no chance to check again',
      'The auto-update feed is live again (updates.supercrzy.com keeps receiving releases)',
    ],
    fixes: [
      '修复点关闭按钮后屏幕残留黑色方块：主窗口隐藏到托盘时未同步隐藏 AI 浏览器的原生视图（WebContentsView）',
      '修复没有新版本时顶部常驻显示 Update failed / net::ERR_CONNECTION_CLOSED：启动时的后台自动检查失败现改为静默，不再把技术错误抛给用户',
      '修复协作平台整块翻译不生效（i18n 的 collab 段在英文侧被错误嵌套进 aiBrowser 段）',
      '更新失败提示改为友好文案，原始错误只保留在设置面板的更新日志里',
    ],
    fixesEn: [
      'Fixed a black rectangle left on screen after clicking close: hiding the main window to the tray did not hide the AI browser native view (WebContentsView)',
      'Fixed "Update failed / net::ERR_CONNECTION_CLOSED" permanently shown when already up to date: the background check at startup now fails silently instead of surfacing a technical error',
      'Fixed the Collaboration Hub translation never applying (the collab block was wrongly nested inside aiBrowser on the English side)',
      'Update-failure messages are now user-friendly; raw errors stay in the settings update log',
    ],
  },
  {
    version: '0.3.0',
    date: '2026-08-13',
    title: '多平台网关 + 角色化 Agent',
    titleEn: 'Multi-platform Gateway + Role-based Agents',
    features: [
      '接入 8 个消息渠道：微信 / QQ / 企业微信 / 钉钉 / 飞书 / Telegram / Discord / Slack，全部支持长连接免公网回调',
      '角色化 Agent：任务按类型自动分发到设计 / 开发 / 数据分析 / 文案专家，各角色独立系统提示与记忆',
      '任务结果主动推送：定时任务完成后推送到指定渠道（含全部渠道选项）',
      '渠道感知输出：同一回复按平台能力自适应格式化（Markdown / 纯文本）',
      '网关功能区完善：凭据脱敏、错误原因持久化、状态轮询、开发中渠道诚实标注',
      '聊天区改为气泡布局：用户消息右侧品牌色气泡、AI 消息左侧浅色气泡',
      '统一品牌视觉：官方 LOGO 全站应用（欢迎区 / 消息头像），浅色纯白、深色纯黑主题背景',
      '版本更新：更新日志弹窗 + 一键更新（提交改动 → 拉取 → 装依赖 → 构建）',
    ],
    featuresEn: [
      '8 messaging channels: WeChat / QQ / WeCom / DingTalk / Feishu / Telegram / Discord / Slack, all via long-connection without public webhooks',
      'Role-based agents: tasks auto-routed to design / dev / data / copywriting experts, each with dedicated system prompt and memory',
      'Proactive result push: scheduled task results delivered to chosen channels (including "all channels")',
      'Channel-aware output: replies auto-formatted per platform capability (Markdown / plain text)',
      'Gateway improvements: credential masking, error persistence, status polling, honest "in development" labels',
      'Chat UI switched to bubble layout: user messages as brand-colored bubbles on the right, AI on the left',
      'Unified branding: official logo across the app, pure-white / pure-black theme backgrounds',
      'Version updates: changelog modal + one-click update (commit → pull → install → build)',
    ],
    fixes: [
      '修复 vite 开发代理缓冲 SSE 导致流式输出一次性到达的问题',
      '修复历史对话 Markdown 表格不渲染（双重 JSON 序列化兼容）',
      '修复 Agent 收尾空转（推理模型纯思考轮误判为空回复）',
    ],
    fixesEn: [
      'Fixed vite dev proxy buffering SSE, causing streamed output to arrive all at once',
      'Fixed history chat Markdown tables not rendering (double JSON serialization compatibility)',
      'Fixed agent tail-spinning (reasoning-only rounds misread as empty replies)',
    ],
  },
  {
    version: '0.2.0',
    date: '2026-08-12',
    title: '开源准备 + 安全加固',
    titleEn: 'Open-source Prep + Security Hardening',
    features: [
      '全仓库敏感信息清除，git 历史重写，开源审计通过',
      '引入技能系统：技能库管理、GitHub 技能安装、触发词自动匹配',
      'Agent 经验复盘（Playbook）：同类任务自动注入历史经验',
      '幽灵模式：工作区文件变化自动监控',
    ],
    featuresEn: [
      'Cleared sensitive info repo-wide, rewrote git history, open-source audit passed',
      'Skills system: skill library, GitHub skill install, keyword auto-matching',
      'Agent playbook: auto-injects lessons from similar past tasks',
      'Ghost mode: automatic workspace file-change monitoring',
    ],
    fixes: [
      'shell_exec 危险命令黑名单（删根 / sudo / fork 炸弹 / 下载即执行）',
      '文件预览路径穿越防护、CORS 白名单、可选 API Token 鉴权',
      'xlsx 安全漏洞修复（升级 exceljs）',
    ],
    fixesEn: [
      'shell_exec dangerous command blacklist (rm -rf /, sudo, fork bombs, download-and-execute)',
      'File preview path traversal protection, CORS allowlist, optional API token auth',
      'xlsx vulnerability fix (upgraded to exceljs)',
    ],
  },
  {
    version: '0.1.0',
    date: '2026-05',
    title: '初始版本',
    titleEn: 'Initial Release',
    features: [
      'SUPERCRZY BOT 核心对话能力（Web / 微信 / QQ 三通道统一大脑）',
      'Agent 循环：8+ 工具（文件 / Shell / 网页 / 记忆 / 技能）',
      '会话历史、记忆管理、模型多提供商配置',
      '任务系统、自动化定时任务、用量统计',
    ],
    featuresEn: [
      'SUPERCRZY BOT core chat (unified brain across Web / WeChat / QQ)',
      'Agent loop with 8+ tools (files / shell / web / memory / skills)',
      'Chat history, memory management, multi-provider model config',
      'Tasks, scheduled automations, usage stats',
    ],
    fixes: [],
    fixesEn: [],
  },
]
