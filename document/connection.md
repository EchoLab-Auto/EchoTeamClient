---
prodoc: true
id: connection
title: "实时连接：WebSocket 状态机"
---

# 实时连接：WebSocket 状态机

> **定位**：全应用只有一条人类客户端 WebSocket（`realtime` 单例，`src/api/ws.ts`）。它决定「实时已连接」徽标、能不能发送、以及重连后要不要重新订阅。
> 状态源：`ConnectionState = { status, attempt, retryInMs }`，`realtime.connectionState`。

## 五个状态

| status | 徽标文案（`ConnectionBadge.vue`） | 含义 |
|---|---|---|
| `idle` | 未连接 | 还没调用过 `connect()` |
| `connecting` | 连接中… | 第一次连（`attempt === 0`） |
| `open` | 实时已连接 | WebSocket 正常，心跳在跑 |
| `reconnecting` | 重连中（第 N 次，Xs 后重试） | 断了，正在指数退避 |
| `closed` | 连接已断开 | 手动 `disconnect()`，不再自动重连 |

## 流转

```prodoc-flow
graph LR
  IDLE[idle] -->|connect token| CONN[connecting]
  CONN -->|onopen| OPEN[open]
  CONN -->|onclose| BACK[reconnecting]
  OPEN -->|onclose 或心跳 70s 无帧| BACK
  BACK -->|onopen| OPEN
  OPEN -->|disconnect| CLOSED[closed]
  BACK -->|disconnect| CLOSED
  CLOSED -->|重新登录后 connect| CONN
```

| 事件 | 动作 |
|---|---|
| `connect(token)` | `token === ''` 直接 return；同 token 且 `OPEN`/`CONNECTING` 直接 return；否则 `attempt = 0` 后 `open()` |
| 开 socket | 状态置 `connecting`（`attempt === 0`）或 `reconnecting`（`attempt > 0`） |
| `onopen` | `attempt = 0`，状态 `open`，启动心跳 |
| `onclose` | `manualClose` → `closed`；否则 `scheduleReconnect()` |
| `scheduleReconnect()` | `delay = min(500 × 2^attempt, 10000)`；`attempt += 1`；置 `reconnecting`（带 `retryInMs`）；计时到再 `open()` |
| 心跳 | 每 25s 发 `ping`；`now - lastFrameAt > 70s` 主动 `close()`（交给 onclose → 重连） |
| `disconnect()` | `manualClose = true`，清定时器，摘掉 socket 回调后 `close()` → `closed` |

> `open()` 在 `attempt > 0` 的时刻也把状态写成 `reconnecting`——所以「退避计时到、又去连一次」期间状态仍是 `reconnecting`，不会回到 `connecting`。

## `open` 之后 AppShell 做什么

`realtime.onState` 回调里，`status === 'open'` 时：

1. `subscribed.clear()`——新连接上服务端的订阅关系已丢失
2. `subscribeKnownChannels()`——全部重订（避免重复订阅导致 history 重复补发）
3. `announceClient()`——自报版本，服务端据此决定要不要推更新

## 连接没开时界面怎么表现

- `realtime.send(...)` 返回 `false` → 调用方各自提示：发送失败横幅「实时连接未建立，这条消息没有发出去」、取消、接听等同类。
- `ComposerBar` 的占位文案：`!connected` → 「正在连接实时通道…」。
- `ConnectionBadge` 的 `title` 给出解释：`reconnecting` 说明「指数退避重连（上限 10s）」。

## 边界

- `disconnect()` 只在 `AppShell` 卸载时调（退出登录 / 换工作区）；重连 **不会** 清空 store，`update` / `call` 等状态跨重连存活。
- 一个标签页只该有一条连接（服务端按连接广播，多连会重复收帧）——所以 `realtime` 是模块级单例，`AppShell` 独占。
