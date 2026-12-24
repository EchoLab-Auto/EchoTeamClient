---
prodoc: true
id: index
title: "EchoTeamClient 交互状态机"
link: ["app-lifecycle | 启动与登录", "connection | 实时连接", "navigation | 骨架与导航", "overlay-stack | 覆盖层与返回栈", "message | 消息交互", "approval | 工具审批", "call | 通话", "update | 客户端更新"]
---

# EchoTeamClient 交互状态机

> **定位**：把 `EchoTeamClient` 里「点什么出现什么」整理成可以对照的状态机。读者：改前端交互、排查「点了没反应 / 关了还留着 / 返回退多了」的人。每篇都标出状态存在哪个文件的哪个字段，便于回源码核对。
> 基线：`src/`（Vue 3.5 + `reactive` / `ref` 自建 store，没有 vue-router / pinia）。

## 一句话

界面是**四层叠加**：会话 → 连接 → 导航 → 覆盖层；另外两个与界面并行的小状态机——**通话**和**客户端更新**——各自在自己的 store 里。

## 状态分层

```prodoc-flow
graph TB
  S1[① 会话 session.status|/app-lifecycle.md] --> S2[② 实时连接 connectionState|/connection.md]
  S2 --> S3[③ 导航：在哪一页|/navigation.md]
  S3 --> S4[④ 覆盖层：叠了什么|/overlay-stack.md]
  S4 --> S5[⑤ 消息交互：输入与动作|/message.md]
  S5 --> S6[⑥ 工具审批 approval.status|/approval.md]
  S3 --> C1[通话 callState|/call.md]
  S1 --> U1[客户端更新 update.phase|/update.md]
```

上面每一层都是**平级的状态源**（各自一份 `ref` / `reactive`），没有谁派生谁：

| 层 | 状态字段 | 定义位置 |
|---|---|---|
| ① 会话 | `session.status` | `src/stores/session.ts` |
| ② 实时连接 | `realtime.connectionState.status` | `src/api/ws.ts` |
| ③ 导航 | `isMobile` / `mobileTab` / `mobileChatOpen` / `currentChannelId` | `src/components/AppShell.vue`、`src/stores/channels.ts` |
| ④ 覆盖层 | `showSettings` / `showSearch` / `showNewChannel` / `editingId` / `threadRootId` / `membersOpen` / `orgStack` | `src/components/AppShell.vue`、`src/stores/messages.ts`、`src/stores/orgNav.ts` |
| ⑤ 消息交互 | `input` / `replyTo` / `actionsOpenId` / `delivery` | `src/components/ComposerBar.vue`、`src/stores/messages.ts` |
| ⑥ 审批 | `approvalState.byId[*].status` | `src/stores/approvals.ts` |
| 通话 | `callState.current.state` | `src/stores/call.ts` |
| 更新 | `update.phase` | `src/stores/update.ts` |

## 四条贯穿全站的约定

1. **单一真相在 store**：组件只读 store，不自己复制一份状态。例：消息操作条展开的是 `messageUi.actionsOpenId`（store 里一份），不是每个 `MessageRow` 各自的 `ref`——否则点开 A 再点 B，屏幕上会同时挂两个操作条。
2. **覆盖层 = 布尔开关 + 一条历史哨兵**：每个打开时调一次 `useBackLayer`，往 `history` 压一条；返回手势 `popstate` 弹栈顶并调它的 `close()`。详见 [覆盖层与返回栈](./overlay-stack.md)。
3. **换频道就清上下文**：`watch(currentChannelId)` 里 `clearReplyTo()`、`closeEditor()`、`closeThread()`——回复目标 / 编辑弹窗 / 线程抽屉都不跨频道留存。
4. **连接没开就发不出去**：`realtime.send()` 在非 `open` 时返回 `false`，调用方据此提示（输入区占位「正在连接实时通道…」、发送失败「实时连接未建立，这条消息没有发出去」）。

## 文档清单

| 文档 | 回答什么 |
|---|---|
| [app-lifecycle.md](./app-lifecycle.md) | 启动、登录、多工作区选择、登出各在哪个状态 |
| [connection.md](./connection.md) | WebSocket 五个状态怎么流转、重连退避与心跳 |
| [navigation.md](./navigation.md) | 桌面三栏 vs 手机页面式导航，底栏四个页面与组织管理页面栈 |
| [overlay-stack.md](./overlay-stack.md) | 11 个覆盖层各自谁打开、怎么关，返回手势的逻辑 |
| [message.md](./message.md) | 输入区的 @ 补全 / 回复 / 附件 / 乐观发送，消息行操作与线程、搜索 |
| [approval.md](./approval.md) | 待审批卡片从 pending 到决定的状态 |
| [call.md](./call.md) | 通话：ringing → active → ended，接听/挂断的时序 |
| [update.md](./update.md) | 客户端更新：idle → available → downloading → installing / error |
