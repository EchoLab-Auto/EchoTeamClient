---
prodoc: true
id: call
title: "通话：ringing → active → ended"
---

# 通话：ringing → active → ended

> **定位**：语音 / 视频通话的状态机在 `src/stores/call.ts`；`CallOverlay.vue` 只是展示 + 按钮，`CallBar.vue` 把两者接起来（`<CallBar />` 常驻 `AppShell`，所以「还没打开任何频道」也能收到来电）。
> 状态源：`callState.current`（`CallView.state`：`ringing | active | ended`）、`callState.connecting`、`callState.error`、`micMuted`、`cameraOff`、`elapsedSeconds`。

## 状态

| 界面 | 条件 | 表现 |
|---|---|---|
| 无通话 | `callState.current === null` | 无浮层；顶栏「语音」「视频」按钮可见（仅此时才渲染，避免「点了没反应」） |
| 响铃 · 主叫 | `state === 'ringing'` 且我不是发起人之外 | 「等待对方接听…」+ 取消 |
| 响铃 · 被叫 | `state === 'ringing'` 且 `initiator_id !== me` | 「来电邀请你加入通话」+ 接听 / 拒绝 |
| 通话中 | `state === 'active'` | 「通话中」+ 计时；视频走远端全屏 + 本地画中画，语音走头像呼吸动画；静音 / 摄像头开关 |
| 已结束 | `state === 'ended'` | 「通话已结束」+ 最终时长；6s 后 `clearCall()`（`ENDED_LINGER_MS`） |

## 流转

```prodoc-flow
graph LR
  NONE[无通话] -->|点语音/视频 · 拿到媒体 · call_start| WAIT[等待 call_state]
  WAIT -->|call_state ringing 带 call_id| RING[ringing]
  WAIT -->|8s 超时或失败| NONE
  RING -->|被叫 点接听 · call_accept| ACT[active]
  RING -->|call_end| NONE
  ACT -->|call_end| END[ended]
  END -->|6s 后 clearCall| NONE
```

| 动作 | 做什么 | 备注 |
|---|---|---|
| `startCall(channelId, kind)` | `ensureLocalMedia` → 发 `call_start` → 起 8s 兜底计时（`START_TIMEOUT_MS`） | 先要权限再响铃；超时没等到 `call_state` 就自己收摊（麦克风不能一直亮着） |
| `acceptCall()` | 发 `call_accept` → `ensureLocalMedia` → 建 PeerConnection → 用缓存 offer 应答 | 响铃阶段**不**碰麦克风；`connecting` 标 loading |
| `hangup()` | 发 `call_end` → `clearCall()` | 被叫拒绝时把 `call.id` 记进 `ignoredCallIds`，服务端再广播 ringing 也不弹 |
| `call_state` 帧 | 走 `applyCallState()` | `ended` → 释放媒体、显 ended、6s 后清；`active` → 起计时；主叫在拿到 `call_id` 后才 `createOffer` |

## 边界与冲突

- **同一时间只处理一通**：`callState.current !== null` 且 `id` 不同 → `error = '其他频道有新的通话，结束当前通话后再试'`，不抢占。
- 已经在通话时再点「语音 / 视频」：按钮不渲染（`callState.current === null` 才显示）；直接调 `startCall` 会得 `error = '已经有一通进行中的通话'`。
- 失败原因在 `callState.error`，`CallBar` 把它放在浮层之上（`z-index` 取 toast 层）的 `NeumorphismAlert` 里，可手动关闭。
- **媒体是 P2P 的**，服务端只转信令；只配了 STUN。跨 NAT 打洞失败会明确提示需要 TURN，而不是假装「正在连接」。
