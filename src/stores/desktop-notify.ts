/**
 * 桌面壳里的系统通知。
 *
 * # 为什么需要这个模块
 *
 * 浏览器形态用 Web Push（`src/stores/push.ts`）：Service Worker + PushManager，
 * 背后的推送服务是浏览器的（Chrome→FCM、Safari→APNs）。**WebView 没有这个身份**
 * ——WKWebView 与 WebView2 都不实现 `PushManager`。所以装成桌面应用后，设置面板
 * 会如实报"当前浏览器不支持 Web Push（缺少 PushManager）"。
 *
 * 这不是 bug，是平台边界。要让消息弹出来，只能由壳调系统通知中心：
 * `src-tauri/src/notify.rs` 暴露一个 `notify` 命令，本模块是它的前端入口。
 *
 * # 什么时候弹
 *
 * 只在**用户看不到这条消息**时弹：
 * - 窗口没有焦点（在看别��应用），或
 * - 窗口有焦点但不在那个频道（在看别的频道）。
 *
 * 已经盯着那个频道时再弹系统通知是纯噪音——这一点与 Web Push 的取舍不同：
 * Web Push 只在"页面根本没开"时才送达，这里要覆盖"开着但没在看"。
 */

import { reactive } from 'vue'

const STORAGE_KEY = 'echoteam.desktopNotify'

/** 两条通知之间的最小间隔：防止刷屏式消息把通知中心塞满。 */
const MIN_INTERVAL_MS = 3000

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

/** 当前是否跑在桌面壳里（系统通知只在壳里有意义）。 */
export function isShell(): boolean {
  return tauriInternals() !== null
}

interface NotifyState {
  /** 用户是否在设置里打开了桌面通知 */
  enabled: boolean
  /** 最近一次发送失败的原因（设置面板展示） */
  error: string
  /** 本次会话已成功发过几条（设置面板用来"测试"时给反馈） */
  sent: number
}

function readEnabled(): boolean {
  if (typeof window === 'undefined') return false
  try {
    // 默认开启：装桌面版的人多半就是想要"有消息能看见"。
    // 关掉的意愿由用户主动表达，这里不擅自替他决定"默认静音"。
    return window.localStorage.getItem(STORAGE_KEY) !== 'off'
  } catch {
    return true
  }
}

export const notifyState = reactive<NotifyState>({
  enabled: readEnabled(),
  error: '',
  sent: 0,
})

/** 开关持久化：换机器/重启后保持用户的选择。 */
export function setEnabled(enabled: boolean): void {
  notifyState.enabled = enabled
  notifyState.error = ''
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off')
  } catch {
    // 存不下就只保留内存态：下次启动回到默认，可接受
  }
}

// ─────────────────────────── 焦点跟踪 ───────────────────────────

/**
 * 窗口是否有焦点。
 *
 * 用三条信号合并判断，任意一条说"没在看"就算没在看：
 * - `document.hasFocus()`：最直接的判据（WKWebView 与 WebView2 都实现）；
 * - `document.visibilityState`：窗口被最小化 / 切到别的标签；
 * - `blur` 事件：兜住 hasFocus() 在某些 WebView 上返回陈旧值的情况。
 *
 * 为什么要三个：桌面壳里没有 `window` 焦点事件的统一语义——WebView2 在窗口
 * 失焦时不一定触发 visibilitychange，WKWebView 又不一定更新 hasFocus()。
 * 三条取"或"，宁可在边界上多弹一次，也不要该弹的时候不弹。
 */
let focused = true

function refreshFocus(): void {
  if (typeof document === 'undefined') return
  const visible = document.visibilityState !== 'hidden'
  focused = document.hasFocus() && visible
}

if (typeof window !== 'undefined') {
  refreshFocus()
  window.addEventListener('focus', refreshFocus)
  window.addEventListener('blur', () => {
    focused = false
  })
  document.addEventListener('visibilitychange', refreshFocus)
}

/** 当前窗口是否"用户正在看"。 */
export function windowFocused(): boolean {
  return focused
}

// ─────────────────────────── 发送 ───────────────────────────

let lastSentAt = 0
/** 上一批被压制的通知数：恢复发送时合并成一条"还有 N 条新消息"。 */
let suppressed = 0

/**
 * 发一条系统通知。
 *
 * `inCurrentChannel` 为 true 表示这条消息就在用户正看着的频道里——
 * 那种情况下不弹（除非窗口本身没有焦点）。
 */
export async function notifyMessage(input: {
  channelTitle: string
  senderName: string
  body: string
  /** 消息是否属于用户当前正在看的频道 */
  inCurrentChannel: boolean
}): Promise<void> {
  if (!isShell() || !notifyState.enabled) return

  // 正在看着这个频道 → 不打扰
  if (input.inCurrentChannel && windowFocused()) return

  const now = Date.now()
  if (now - lastSentAt < MIN_INTERVAL_MS) {
    // 密集消息合并：不逐条弹，等下一个窗口期汇总成一条
    suppressed += 1
    return
  }

  const body = input.body.trim()
  const suffix = suppressed > 0 ? `（另有 ${suppressed} 条新消息）` : ''
  suppressed = 0
  lastSentAt = now

  await send(
    `${input.senderName} · ${input.channelTitle}`,
    body.length > 120 ? `${body.slice(0, 120)}…${suffix}` : `${body}${suffix}`,
  )
}

/** 直接发一条（设置面板的"测试通知"与上面共用一条出口）。 */
export async function send(title: string, body: string): Promise<boolean> {
  const internals = tauriInternals()
  if (internals === null) {
    notifyState.error = '当前不是桌面客户端，系统通知不可用'
    return false
  }
  try {
    await internals.invoke('notify', { title, body })
    notifyState.error = ''
    notifyState.sent += 1
    return true
  } catch (cause) {
    // 壳里的命令失败会带着 Rust 侧的错误字符串回来，原样展示
    notifyState.error = cause instanceof Error ? cause.message : String(cause)
    return false
  }
}

/** 设置面板用：发一条测试通知。 */
export async function sendTest(): Promise<boolean> {
  return send('EchoTeam 通知测试', '看到这条说明系统通知是通的。')
}
