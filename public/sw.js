/*
 * EchoTeam 的 Service Worker（M4 Web Push）。
 *
 * 为什么必须有它：Web Push 的推送消息只会送到 Service Worker 的 `push` 事件——
 * 页面没开着的时候没人接管这个事件，通知就永远不会出现。浏览器还强制要求
 * 订阅时传 `userVisibleOnly: true`，即"收到推送就必须让用户看见"。
 *
 * 这个文件放在 `public/` 下：Vite 会原样拷贝到站点根（`/sw.js`），不做打包。
 * 原因是 SW 的运行环境没有 window/document，不能引用任何前端模块；保持零依赖
 * 才能保证它随时可被浏览器直接执行。
 *
 * 服务端发来的载荷（见 crates/echoteam-server/src/push.rs 的 `PushPayload`）：
 *   { "title": "张三 · 产品设计", "body": "消息预览…", "url": "/c/chn_xxx", "tag": "chn_xxx" }
 */

const DEFAULT_TITLE = 'EchoTeam'
const DEFAULT_BODY = '你有一条新消息'

self.addEventListener('install', event => {
  // 新 worker 立即进入 waiting，配合 activate 里的 claim() 尽快接管页面
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', event => {
  // 不等用户关掉所有旧标签页：新的推送逻辑应当马上生效
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', event => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    // 载荷不是 JSON（或没有载荷）：退回兜底文案，绝不因为解析失败丢掉整条通知
    payload = {}
  }

  const title = typeof payload.title === 'string' && payload.title !== '' ? payload.title : DEFAULT_TITLE
  const body = typeof payload.body === 'string' && payload.body !== '' ? payload.body : DEFAULT_BODY

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      // tag 相同的通知会互相替换：同一频道的新消息不该在系统通知栏堆成一列
      tag: typeof payload.tag === 'string' && payload.tag !== '' ? payload.tag : undefined,
      data: {
        url: typeof payload.url === 'string' && payload.url !== '' ? payload.url : '/',
      },
      renotify: false,
    })
  )
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const data = event.notification.data || {}
  const rawUrl = typeof data.url === 'string' && data.url !== '' ? data.url : '/'
  // 相对路径 → 绝对 URL（openWindow 只接受绝对地址）
  let target
  try {
    target = new URL(rawUrl, self.location.origin).href
  } catch {
    target = self.location.origin + '/'
  }

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      // 已经有 EchoTeam 的窗口：聚焦并跳转，而不是再开一个（用户会丢当前输入状态）
      for (const client of clientList) {
        if (!('focus' in client)) continue
        try {
          await client.focus()
          if ('navigate' in client && client.url !== target) await client.navigate(target)
          return
        } catch {
          // 单个窗口聚焦/跳转失败（比如已被关闭）就继续找下一个
        }
      }
      await self.clients.openWindow(target)
    })()
  )
})
