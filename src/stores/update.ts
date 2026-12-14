/**
 * 客户端更新：状态机 + 两种落地方式。
 *
 * ## 为什么更新分两种
 *
 * | 形态 | 「更新」实际是什么 | 能做的事 |
 * | --- | --- | --- |
 * | 浏览器标签页（`flavor: 'web'`） | 页面重新加载，拿到服务端托管的新前端产物 | 只能刷新 |
 * | 桌面程序（`flavor: 'desktop'`） | 下载新安装包、校验、替换自己、重启 | 真自动 |
 *
 * 浏览器里的网页**物理上无法替换自己**：它没有写文件系统的权限，也没有替换
 * 正在运行的可执行文件的能力。所以网页形态的"更新"就是刷新——这不是妥协，
 * 而是这个形态的全部可能。用户看到的差别是：网页点一下闪一下就好，桌面程序
 * 点一下会退出再自动起来。
 *
 * ## 为什么状态机是 store 而不是组件里的 ref
 *
 * 更新会在「连接建立 → 收到推送 → 用户点确认 → 下载 → 安装 → 重启」之间跨
 * 好几个组件生命周期，而且重连后服务端会**再推一次**同一份更新。状态放在
 * 组件里，一次重连就会把"正在下载"重置成"有可用更新"。
 *
 * ## 为什么不信任 URL、只信任 sha256
 *
 * 服务端给的 `url` + `sha256` 一起构成一次发行。下载后必须自己算一遍哈希：
 * TLS 保护传输链路，保护不了「服务器上的文件被人换掉」和「下了一半」。
 * 校验放在 Rust 侧（下载和写盘都在那儿），前端只传期望值。
 */

import { reactive } from 'vue'
import { apiBase } from '../api/base'
import { getToken } from '../api/http'
import { checkUpdate as apiCheckUpdate } from '../api/http'
import type { UpdateRelease } from '../api/types'

/** 构建期注入（见 vite.config.ts）。 */
export const appVersion = __APP_VERSION__
export const appBuild = __APP_BUILD__

/** `desktop` = 装过、能替换自己；`web` = 浏览器标签页，只能刷新。 */
export type Flavor = 'desktop' | 'web'

/**
 * 这个壳跑在 Android 上吗。
 *
 * 单独一个判据而不是并进 `Flavor`：Android 也是 `desktop` 形态（Tauri 壳、
 * 有 Rust 侧、能自己下载校验），它与桌面的差别只落在**最后一步**——桌面替换
 * 自己的磁盘映像并重启，Android 只能把 APK 递给系统安装器，然后停在"等用户
 * 点安装"的状态。把这句话写进 Flavor 会污染所有 `flavor()` 的调用点。
 *
 * 判断依据是 UA：WebView 在 Android 上必然带 `Android`。不用 Tauri 的
 * `platform` 值，是因为那需要异步 invoke 一次，而这个判断在渲染路径上。
 */
export const isAndroid: boolean =
  typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)

export type UpdatePhase =
  | 'idle'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'error'

/**
 * 一次「点更新」的结果留痕。
 *
 * 为什么单独存一份而不是只看 `error`：**error 会被 receive() 抹掉**。
 * WS 每次重连 → announceClient → 服务端重推 update_available → receive()，
 * 而 receive() 原来会把 `error` 清成 null、`phase` 重置成 available。
 * 于是用户刚看到的错误文本几百毫秒后就没了，诊断面板上什么都看不到——
 * 用户报告的"诊断似乎没用"就是这条。
 *
 * 这份记录不参与状态机，只给诊断面板看。
 */
export interface UpdateAttempt {
  /** Date.now() */
  at: number
  ok: boolean
  /** 成功时是一句结果描述；失败时是错误原文。 */
  message: string
  /** 当时的 phase，便于对照。 */
  phase: UpdatePhase
}

export interface UpdateState {
  phase: UpdatePhase
  /** 服务端说该升到哪个版本；`null` = 当前没有可用更新。 */
  release: UpdateRelease | null
  /** 进度 0..1；`null` 表示不可知（还没拿到第一帧 / 浏览器形态没有下载）。 */
  progress: number | null
  /** 已下载字节（桌面壳自更新下载时从上往下涨；0 = 还没开始）。 */
  downloaded: number
  /** 安装包总字节（服务端 Content-Length；0 = 未知，此时不显示百分比）。 */
  total: number
  error: string | null
  /** 用户点了「以后再说」的版本号；同一个版本不再打扰，直到重连。 */
  dismissedVersion: string | null
  /**
   * 一次性提示（Android 专用）。
   *
   * 桌面端装完就退出进程，不需要它；Android 装完进程还活着，得告诉用户
   * "安装界面开过了、取消的话可以再点一次"。
   */
  notice: string | null
  /** 最近一次「点更新」的结果（见 UpdateAttempt 的说明）。 */
  lastAttempt: UpdateAttempt | null
}

export const update = reactive<UpdateState>({
  phase: 'idle',
  release: null,
  progress: null,
  downloaded: 0,
  total: 0,
  error: null,
  dismissedVersion: null,
  notice: null,
  lastAttempt: null,
})

// ─────────────────────────── 身份探测 ───────────────────────────

/**
 * Tauri v2 把内部 API 挂在 `window.__TAURI_INTERNALS__` 上。
 *
 * 为什么直接用它而不是装 `@tauri-apps/api`：本仓库的桌面壳刻意保持"零运行时
 * 依赖"（见 src-tauri/src/lib.rs 的说明），多装一个包就多一条版本要跟随的
 * 依赖。`invoke` 的形状在 v2 内是稳定的——官方 JS 包本身也只是在它外面薄薄
 * 包一层。真要换成官方包时，改这一个文件里的 `invoke` 就行。
 */
interface TauriInternals {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>
}

function tauriInternals(): TauriInternals | null {
  if (typeof window === 'undefined') return null
  const raw = (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  if (typeof raw !== 'object' || raw === null) return null
  const invoke = (raw as { invoke?: unknown }).invoke
  if (typeof invoke !== 'function') return null
  return raw as TauriInternals
}

/** 当前是否跑在桌面壳里（而不是浏览器标签页）。 */
export function isDesktop(): boolean {
  return tauriInternals() !== null
}

export function flavor(): Flavor {
  return isDesktop() ? 'desktop' : 'web'
}

/**
 * 猜平台。浏览器只能从 UA 里读，猜错也无所谓——浏览器形态按 `web` 上报，
 * 服务端匹配的是 `platform=web` 的条目，具体是 Windows 还是 macOS 不影响
 * 「刷新页面」这个动作。
 */
function guessPlatform(): string {
  if (typeof navigator === 'undefined') return 'web'
  const ua = navigator.userAgent
  if (/Windows/i.test(ua)) return 'windows'
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macos'
  if (/Android/i.test(ua)) return 'android'
  if (/Linux/i.test(ua)) return 'linux'
  return 'web'
}

function guessArch(): string {
  if (typeof navigator === 'undefined') return 'any'
  // 苹果芯片的 Safari/Chrome 会带 `arm64`；其余一律按 x86_64 报。
  // 桌面形态下这个值随后会被 Rust 侧的真值覆盖（见 refreshIdentity）。
  return /arm64|aarch64/i.test(navigator.userAgent) ? 'aarch64' : 'x86_64'
}

let cachedIdentity: { version: string; platform: string; arch: string } | null = null

/**
 * 我要上报给服务端的身份。
 *
 * 桌面形态**必须问一次 Rust**：`tauri.conf.json` 里的版本才是安装包的版本，
 * 而 `__APP_VERSION__` 是前端产物构建时的版本。两者应当相同（发布流程要求
 * 同步），但「该不该更新」这件事必须比的是安装包版本——比错了会出现
 * 「明明更新过了，启动还是提示有新版」这种死循环。
 */
export async function identity(): Promise<{
  version: string
  platform: string
  arch: string
}> {
  if (cachedIdentity !== null) return cachedIdentity
  const fallback = {
    version: appVersion,
    platform: flavor() === 'web' ? 'web' : guessPlatform(),
    arch: guessArch(),
  }
  const internals = tauriInternals()
  if (internals === null) {
    cachedIdentity = fallback
    return cachedIdentity
  }
  try {
    const info = (await internals.invoke('update_identity')) as
      | { version?: unknown; platform?: unknown; arch?: unknown }
      | null
    const version = typeof info?.version === 'string' && info.version !== '' ? info.version : null
    const platform = typeof info?.platform === 'string' && info.platform !== '' ? info.platform : null
    const arch = typeof info?.arch === 'string' && info.arch !== '' ? info.arch : null
    cachedIdentity = {
      version: version ?? fallback.version,
      platform: platform ?? fallback.platform,
      arch: arch ?? fallback.arch,
    }
  } catch {
    // 壳里没有这个 command（旧版壳）：退回构建期版本，功能降级但不崩
    cachedIdentity = fallback
  }
  return cachedIdentity
}

// ─────────────────────────── 手动检查 ───────────────────────────

export interface CheckOutcome {
  /** 是否有可用更新（有则界面切到 `available`，提示条会自己冒出来） */
  available: boolean
  /** 说明文案：给设置面板显示"已是最新版本 0.2.1"这类反馈 */
  message: string
}

/**
 * 主动查一次（设置面板的「检查更新」按钮）。
 *
 * 与 WS 推送的区别：推送是**服务端知道有新版本时主动告诉我们**，可能在连上
 * 的那一秒就发生，用户压根没看到过"有没有更新"这件事。这个函数是给用户
 * 一个能自己按的按钮——否则装到最新版的人会觉得"根本没有更新功能"。
 *
 * 已经在下载/安装中时不打扰（那是正在进行的事，再查一次只会打乱状态）。
 */
export async function checkNow(): Promise<CheckOutcome> {
  if (update.phase === 'downloading' || update.phase === 'installing') {
    return { available: true, message: '正在更新中…' }
  }
  update.error = null
  try {
    const me = await identity()
    const release = await apiCheckUpdate(me)
    if (release === null) {
      update.release = null
      update.phase = 'idle'
      return { available: false, message: `已是最新版本 ${me.version}` }
    }
    // 手动检查时无视「以后再说」：用户主动来问了，就该告诉他
    update.dismissedVersion = null
    receive(release)
    return {
      available: true,
      message: `发现新版本 ${release.version}（当前 ${me.version}）`,
    }
  } catch (cause) {
    update.error = cause instanceof Error ? cause.message : String(cause)
    return { available: false, message: `检查失败：${update.error}` }
  }
}

// ─────────────────────────── 收到推送 ───────────────────────────

/**
 * 服务端推来一份发行。
 *
 * 已经在下载 / 安装中时不覆盖状态：重连会再推一次同一份，把"下载到 80%"
 * 打回"有可用更新"是纯粹的倒退。
 */
export function receive(release: UpdateRelease): void {
  if (update.phase === 'downloading' || update.phase === 'installing') return
  if (release.version === update.dismissedVersion) return
  update.release = release

  /*
   * 已经处于 error：只更新发行信息，**不动 phase / error**。
   *
   * WS 每次重连，服务端都会重推 update_available（notify_conn 在收到
   * client_hello 后调用）——原来的实现会在这里把 error 清成 null、phase
   * 重置成 available，用户刚看到的失败原因就此消失，诊断里也看不到。
   *
   * 停在 error 不会把人困住：横幅上仍有「重试」，`apply()` 会重新走一遍。
   */
  if (update.phase === 'error') return

  update.error = null
  update.progress = null
  update.downloaded = 0
  update.total = 0
  update.notice = null
  update.phase = 'available'
}

/** 用户点了「以后再说」。只对这个版本生效，下次服务端推别的版本还会提示。 */
export function dismiss(): void {
  update.dismissedVersion = update.release?.version ?? null
  update.release = null
  update.phase = 'idle'
  update.progress = null
  update.downloaded = 0
  update.total = 0
  update.notice = null
}

// ─────────────────────────── 执行更新 ───────────────────────────

/**
 * 点「更新」之后发生的事。返回 `true` 表示已经接管（页面即将刷新或进程即将
 * 退出），返回 `false` 表示失败了、界面要显示错误。
 */
export async function apply(): Promise<boolean> {
  const release = update.release
  if (release === null) return false
  update.error = null

  let ok: boolean
  if (flavor() === 'web') {
    ok = reloadShell(release.version)
  } else {
    ok = await installDesktop(release)
  }

  /*
   * 留痕：这次「点更新」是成是败、错误原文是什么。
   *
   * 只在内存里存着（不落盘）：它的价值是"用户点完紧接着去看诊断"这一步
   * 能对上号；重启之后就作废了——那是另一轮尝试，旧结果没有参考意义。
   */
  update.lastAttempt = {
    at: Date.now(),
    ok,
    message: ok
      ? isAndroid
        ? '已拉起系统安装器'
        : flavor() === 'web'
          ? '已刷新页面'
          : '已开始安装'
      : (update.error ?? '未知原因'),
    phase: update.phase,
  }
  return ok
}

/**
 * 网页形态：重新加载，拿新的前端产物。
 *
 * 为什么 URL 上加时间戳而不是裸 `reload()`：服务端已经给 `index.html` 声明了
 * `no-cache`，但用户和服务器之间可能还有一层不听话的代理/企业缓存。换一个
 * query 就等于换一个缓存键，那条路必然打回源站。清理时不影响路由——SPA 的
 * `_v` 参数没人读，下一次导航就自然消失。
 */
function reloadShell(version: string): boolean {
  update.phase = 'installing'
  update.progress = null
  try {
    const url = new URL(window.location.href)
    url.searchParams.set('_v', version)
    window.location.replace(url.toString())
    return true
  } catch (e) {
    update.phase = 'error'
    update.error = `刷新失败：${errorText(e)}`
    return false
  }
}

/**
 * 桌面 / Android 形态：交给 Rust 下载、校验，然后按平台安装。
 *
 * 两者的区别只在 Rust 侧的最后一步（见 updater.rs 顶部表格）：
 * - 桌面：替换自己的磁盘映像 → 进程退出 → 新版起来（这个函数拿不到返回值）
 * - Android：把 APK 递给系统安装器 → **本函数正常返回**，进程还活着
 *
 * 所以 Android 上 `phase` 停在 `installing` 是对的：安装器正盖在上面，用户
 * 点完「安装」才会真的结束。界面文案必须跟着变（见 UpdateBanner），否则会
 * 承诺"程序会自动重启"，而 Android 永远不会——它只会把旧进程杀掉。
 */
let progressTimer: number | null = null

/** 停掉进度轮询（成功、失败、退出都要调——不然定时器会一直空转）。 */
function stopProgressPoll(): void {
  if (progressTimer !== null) {
    window.clearTimeout(progressTimer)
    progressTimer = null
  }
}

/**
 * 每 200ms 向壳要一次下载进度。
 *
 * 为什么是轮询而不是事件：壳里 `install_update` 是「一次调用直到结束才返回」
 * 的命令；事件要订阅 `plugin:event`，而本项目刻意不引 `@tauri-apps/api`。
 * 一个只读命令的 API 面比事件系统小得多，也不需要任何 capability 权限项。
 *
 * 旧壳没有 `update_progress` 命令：invoke 会 reject，这里静默忽略——进度条
 * 缺省不显示，行为与加功能前一致（不能因为拿不到进度就让更新失败）。
 */
function startProgressPoll(internals: TauriInternals): void {
  stopProgressPoll()
  const tick = async (): Promise<void> => {
    if (update.phase !== 'downloading') return
    try {
      const snapshot = (await internals.invoke('update_progress')) as
        | { downloaded?: unknown; total?: unknown }
        | null
      const downloaded = typeof snapshot?.downloaded === 'number' ? snapshot.downloaded : 0
      const total = typeof snapshot?.total === 'number' ? snapshot.total : 0
      if (update.phase !== 'downloading') return
      update.downloaded = downloaded
      // total 以服务端 Content-Length 为准；拿不到时退回清单里登记的 size
      if (total > 0) update.total = total
      if (update.total > 0) {
        update.progress = Math.max(0, Math.min(1, downloaded / update.total))
      }
    } catch {
      // 旧壳 / 命令不可用：保持 progress 为 null，界面显示"正在下载…"
    }
    if (update.phase === 'downloading') {
      progressTimer = window.setTimeout(() => void tick(), 200)
    }
  }
  void tick()
}

async function installDesktop(release: UpdateRelease): Promise<boolean> {
  const internals = tauriInternals()
  if (internals === null) {
    update.phase = 'error'
    update.error = '这个客户端没有安装更新组件，请手动下载新版。'
    return false
  }
  if (release.url === '') {
    update.phase = 'error'
    update.error = '服务端没有为这个平台提供安装包。'
    return false
  }
  update.phase = 'downloading'
  update.progress = null
  update.downloaded = 0
  // 先用清单里登记的 size 兜底：Content-Length 拿到之前也能算百分比
  update.total = release.size > 0 ? release.size : 0
  startProgressPoll(internals)
  try {
    // 下载地址在服务端是鉴权的：把令牌和期望的校验值一起交给壳。
    // 壳负责下载 → 算 sha256 → 校验 → 替换 → 退出；前端拿不到结果（进程
    // 会先退出），所以这里只处理"还没开始就失败"的情况。
    await internals.invoke('install_update', {
      url: absoluteReleaseUrl(release.url),
      sha256: release.sha256,
      kind: release.kind,
      version: release.version,
      token: readToken(),
    })

    /*
     * Android 与桌面的**关键分歧**，这里必须分开：
     *
     * - 桌面：invoke 返回时几乎一定意味着"安装器已接管、进程即将退出"，
     *   所以停在 `installing`（不给按钮，防止重复点击）。
     * - Android：invoke 返回只是"系统安装器界面弹出来了"，进程原地还活着。
     *   如果还按桌面那样停在 `installing`，用户一旦在安装界面点「取消」再退回
     *   应用，横幅会永远卡在"请在弹出的安装界面点「安装」"且**没有任何按钮**
     *   ——只能杀掉进程重来。这正是"apk 没成功更新"最容易被误判的形态。
     *
     * 所以 Android 回到 `available`，用 notice 说明情况，按钮仍在（可以再点）。
     */
    if (isAndroid) {
      update.phase = 'available'
      update.notice = '安装界面已打开。装完后重新启动应用即可生效；若被系统拦下，按提示开启「安装未知应用」后重试。'
      return true
    }

    update.phase = 'installing'
    return true
  } catch (e) {
    update.phase = 'error'
    update.error = `更新失败：${errorText(e)}`
    update.notice = null
    return false
  } finally {
    stopProgressPoll()
  }
}

/**
 * 把服务端给的相对路径拼成绝对地址。
 *
 * 桌面壳里的页面来自 `tauri://localhost`，相对路径会解析到壳自己身上——请求
 * 打得出去才有鬼。基点为空时（同源托管）用 `window.location.origin`。
 */
function absoluteReleaseUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url
  const base = apiBase()
  const origin = base !== '' ? base : window.location.origin
  const suffix = url.startsWith('/') ? url : `/${url}`
  return `${origin}${suffix}`
}

/** 令牌：下载安装包同样需要鉴权（它和 `/api` 是同一套 Bearer）。 */
function readToken(): string {
  try {
    return getToken() ?? ''
  } catch {
    return ''
  }
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === 'string') return e
  return '未知错误'
}

/** 退出登录时清干净：换账号后不该还挂着上一个人的更新提示。 */
export function reset(): void {
  update.phase = 'idle'
  update.release = null
  update.progress = null
  update.downloaded = 0
  update.total = 0
  update.error = null
  update.dismissedVersion = null
  // 换账号了，上一个身份的更新尝试记录不该跟过来
  update.lastAttempt = null
}
