/**
 * Web Push 订阅（M4）。
 *
 * 完整链路（缺任何一环都订阅不上）：
 * ```text
 * 1. 服务端配好 VAPID 密钥        → GET /api/push/vapid 拿到 public_key（enabled=false 就别玩）
 * 2. 浏览器授予通知权限           → Notification.requestPermission()
 * 3. 注册 Service Worker          → /sw.js（push 事件必须有 SW 才能接收，页面关了也要能弹）
 * 4. pushManager.subscribe()      → 得到 endpoint + p256dh + auth
 * 5. 上传这三个值                → POST /api/push/subscriptions
 * ```
 *
 * 几个容易踩的点：
 * - **VAPID 公钥必须转成 Uint8Array 再传** `applicationServerKey`：传 base64url 字符串
 *   在 Chrome 里会抛 `InvalidCharacterError`（它按 BufferSource 解释参数）。
 * - **p256dh/auth 要按 base64url 上传**：服务端用 `URL_SAFE_NO_PAD` 解码（见 push.rs）。
 * - **安全上下文**：Service Worker 与 Push 都要求 https 或 localhost；用局域网 http
 *   地址打开时 `navigator.serviceWorker` 直接不存在，`unsupportedReason()` 会说明原因。
 * - 浏览器端的订阅可能与服务端记录不一致（同一浏览器换过账号、清过站点数据），
 *   所以 `loadStatus()` 以**浏览器**为准判断 `subscribed`，并提示重新登记。
 */

import { reactive } from 'vue'
import * as http from '../api/http'
import { base64UrlToBytes, bytesToBase64Url } from '../crypto/e2ee'

/** Service Worker 脚本路径（`public/sw.js`，构建后位于站点根）。 */
const SW_URL = '/sw.js'

interface PushState {
  /** 服务端是否配置了 VAPID */
  enabled: boolean
  /** base64url 的 VAPID 公钥（未压缩 P-256 点） */
  publicKey: string
  /** 当前浏览器是否已持有订阅 */
  subscribed: boolean
  /** 浏览器通知权限 */
  permission: NotificationPermission
  /** 服务端记录的当前成员订阅数 */
  subscriptions: number
  loading: boolean
  busy: boolean
  error: string | null
}

export const pushState = reactive<PushState>({
  enabled: false,
  publicKey: '',
  subscribed: false,
  permission: currentPermission(),
  subscriptions: 0,
  loading: false,
  busy: false,
  error: null,
})

/**
 * 通知权限。
 *
 * 某些环境（老浏览器 / 被策略禁用）没有 `Notification` 构造器，此时按 `denied`
 * 处理——UI 会显示"不支持"，而不是在调用 requestPermission 时抛异常。
 */
function currentPermission(): NotificationPermission {
  if (typeof Notification === 'undefined') return 'denied'
  return Notification.permission
}

/**
 * 不支持的原因（null = 支持）。
 *
 * 分成几条独立的文案而不是一个布尔：用户最常遇到的是"用 http 的局域网 IP 打开"，
 * 只说"浏览器不支持"会让人去换浏览器，换完还是不行。
 */
export function unsupportedReason(): string | null {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return '当前环境没有浏览器对象'
  if (typeof Notification === 'undefined') return '当前浏览器不支持通知 API（Notification）'
  if (!('serviceWorker' in navigator)) {
    return '当前浏览器不支持 Service Worker：请使用 Chrome/Edge/Firefox/Safari 的较新版本'
  }
  if (!('PushManager' in window)) return '当前浏览器不支持 Web Push（缺少 PushManager）'
  if (!window.isSecureContext) {
    return '当前页面不是安全上下文：Service Worker 与推送只允许在 https 或 localhost 下使用（http 的局域网地址不行）'
  }
  return null
}

/**
 * 是否支持推送订阅。
 *
 * 除规格里的 `serviceWorker`/`PushManager` 两个检测外，这里额外要求安全上下文：
 * 在 `http://192.168.x.x` 下 `navigator.serviceWorker` 往往压根不存在，而有的
 * 浏览器会保留 `PushManager` 构造器，只查两个成员会误判成"支持"、点下去再报错。
 */
export function isSupported(): boolean {
  return unsupportedReason() === null
}

function swContainer(): ServiceWorkerContainer | null {
  if (typeof navigator === 'undefined') return null
  if (!('serviceWorker' in navigator)) return null
  return navigator.serviceWorker
}

/** 浏览器里现有的订阅（没有注册/没有订阅都返回 null）。 */
async function currentSubscription(): Promise<PushSubscription | null> {
  const container = swContainer()
  if (container === null) return null
  try {
    const registration = await container.getRegistration()
    if (registration === undefined) return null
    return await registration.pushManager.getSubscription()
  } catch {
    // 查询失败按"没有订阅"处理：下一步 subscribe() 会重新建
    return null
  }
}

async function refreshCount(): Promise<void> {
  try {
    const vapid = await http.getVapid()
    pushState.subscriptions = vapid.subscriptions
  } catch {
    // 计数只是展示信息，拿不到就保持旧值
  }
}

/** 读取服务端 VAPID 配置 + 浏览器现有订阅状态。 */
export async function loadStatus(): Promise<void> {
  pushState.loading = true
  pushState.permission = currentPermission()
  try {
    const vapid = await http.getVapid()
    pushState.enabled = vapid.enabled
    pushState.publicKey = vapid.public_key
    pushState.subscriptions = vapid.subscriptions
    const subscription = await currentSubscription()
    pushState.subscribed = subscription !== null
    // 浏览器有订阅、服务端没有登记（换过账号/清过站点数据）时，页面上的
    // "本机已订阅 / 服务端订阅数 0" 已经能说明问题；这里不再写 error——
    // 那不是失败，只是一个待修复的状态，标红反而让人以为出错了。
    pushState.error = null
  } catch (cause) {
    pushState.error = http.errorMessage(cause)
  } finally {
    pushState.loading = false
  }
}

/**
 * 订阅推送：请求权限 → 注册 SW → pushManager.subscribe → 上传端点。
 *
 * 失败时抛带中文 message 的 Error（UI 直接展示），同时写进 `pushState.error`。
 */
export async function subscribe(): Promise<void> {
  const reason = unsupportedReason()
  if (reason !== null) throw new Error(reason)
  if (!pushState.enabled || pushState.publicKey === '') {
    throw new Error('服务端未启用 Web Push（VAPID 未配置），无法订阅')
  }
  const container = swContainer()
  if (container === null) throw new Error('当前浏览器不支持 Service Worker')

  pushState.busy = true
  pushState.error = null
  try {
    const permission = await Notification.requestPermission()
    pushState.permission = permission
    if (permission !== 'granted') {
      throw new Error('浏览器通知权限未授予：请在地址栏左侧的网站设置里允许通知后重试')
    }

    // scope 用站点根：通知点击要能跳到任意频道路径（/c/{channel_id}）
    const registration = await container.register(SW_URL, { scope: '/' })
    // 等 SW 激活：刚注册的 worker 可能还在 installing，直接 subscribe 会拿到 pending 的怪状态
    await container.ready

    const existing = await registration.pushManager.getSubscription()
    const subscription =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        // 这里必须是字节数组，字符串会被 Chrome 当成非法参数
        applicationServerKey: base64UrlToBytes(pushState.publicKey),
      }))

    const p256dh = subscription.getKey('p256dh')
    const auth = subscription.getKey('auth')
    if (p256dh === null || auth === null) {
      throw new Error('浏览器没有返回推送密钥（p256dh/auth），无法登记订阅')
    }
    await http.subscribePush({
      endpoint: subscription.endpoint,
      p256dh: bytesToBase64Url(new Uint8Array(p256dh)),
      auth: bytesToBase64Url(new Uint8Array(auth)),
    })

    pushState.subscribed = true
    await refreshCount()
  } catch (cause) {
    pushState.error = http.errorMessage(cause)
    throw cause
  } finally {
    pushState.busy = false
  }
}

/**
 * 取消订阅。
 *
 * 顺序很重要：**先删服务端记录，再退浏览器订阅**。反过来的话，服务端删除失败
 * 会留下一条"浏览器已经不再接收、服务端还以为能推"的僵尸订阅。
 */
export async function unsubscribe(): Promise<void> {
  const reason = unsupportedReason()
  if (reason !== null) throw new Error(reason)

  pushState.busy = true
  pushState.error = null
  try {
    const subscription = await currentSubscription()
    if (subscription === null) {
      pushState.subscribed = false
      await refreshCount()
      return
    }
    await http.unsubscribePush(subscription.endpoint)
    await subscription.unsubscribe()
    pushState.subscribed = false
    await refreshCount()
  } catch (cause) {
    pushState.error = http.errorMessage(cause)
    throw cause
  } finally {
    pushState.busy = false
  }
}
