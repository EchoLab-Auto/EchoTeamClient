---
prodoc: true
id: overlay-stack
title: "覆盖层与返回栈"
link: ["message | 消息交互"]
---

# 覆盖层与返回栈

> **定位**：主界面之上还会叠「临时盖住、关掉回原处」的层。它们是布尔开关（或 computed），但**都要挂 `useBackLayer`**——Android 返回手势、浏览器后退键走的是 WebView 的历史栈，不认识 Vue 的 `ref(false)`。
> 状态源：`src/composables/useBackLayer.ts` 的模块级 `stack`；各层的开关在 `AppShell.vue` / `stores/messages.ts` / `stores/orgNav.ts`。

## 一张图：谁打开哪一层

```prodoc-flow
graph LR
  MAIN[主界面] -->|侧栏 设置| SET[设置抽屉]
  MAIN -->|搜索| SEARCH[搜索抽屉]
  MAIN -->|新建频道| NEWCH[新建频道弹窗]
  MAIN -->|消息行的 编辑| EDIT[编辑消息弹窗]
  MAIN -->|消息行的 查看线程| THR[线程抽屉]
  MAIN -->|手机 点会话行| CHAT[聊天页 mobileChatOpen]
  CHAT -->|右上角 成员| MEM[成员抽屉]
  MAIN -->|底栏切到 组织/账号/设置| NONCHAT[底栏非会话页]
  NONCHAT -->|看板里点进去| ORG[组织页面栈]
```

## 机制：一条历史哨兵

```
打开 → stack.push({ id, close }) + history.pushState(...)

```
打开 → stack.push({ id, close }) + history.pushState(...)
返回 → popstate → stack.pop() → top.close()
关闭按钮 → 从 stack 摘掉 → history.back()（对齐历史）
```

- **幂等靠「还在不在栈里」**，不靠布尔标志（watch 回调在微任务里跑，popstate 是同步的，标志会被重置）。
- **`selfBacks` 计数**：程序化关闭时 `history.back()` 会回来一个 popstate，要认出来是自己的回声，否则会连下面那层一起弹掉。
- **只支持关栈顶**：关中间层会 `console.warn` 并 `splice` 掉，历史留一个空档（实际使用里模态不会互相嵌套，所以不会暴露）。
- 每个 `useBackLayer` 拿一个独立 `Symbol`，同一组件反复开合能正确配对。

## 全量：AppShell 里登记的 11 层

| # | 层 | 状态 | 谁打开 | 怎么关 |
|---|---|---|---|---|
| 1 | 设置抽屉（桌面） | `showSettings` | 侧栏「设置」按钮（`@open-settings`） | ✕ / 遮罩 / 返回手势 |
| 2 | 搜索：桌面 = 右栏展开的搜索列 `aside.search-col`（和成员栏同一列、同一条 `grid-template-columns 0.2s ease` 伸缩，无遮罩）；手机 = `NeumorphismDrawer` position="right" 460 | `showSearch` | 工具条 🔍 / 侧栏搜索 / 手机顶栏搜索 → `openSearch()` | ✕ / Esc / 再点 🔍 → `closeSearch()`（同时清 `searchQuery` 与 `searchHits`）／手机抽屉另可点遮罩 / 返回手势 |
| 3 | 新建频道 / 发起私聊弹窗 | `showNewChannel` | 手机首页「＋」、侧栏「＋ 新建」菜单 / 「发起私聊」、手机组织页「＋ / 新建频道」→ `startConversation(kind, teamId?)`。桌面「组织管理」里的新建（`TeamManageModal` 自带一份 `NewChannelModal`，不进这个栈） | v-model 置 false / 返回手势 |
| 3b | 手机频道设置弹窗 | `mobileChannelSettingsOpen` | 手机聊天页顶栏齿轮 → `ChannelSettingsModal`（桌面端挂在 `ChannelSidebar`，不进这个栈） | v-model 置 false / 返回手势 |
| 4 | 编辑消息弹窗 | `messageUi.editingId`（computed `editOpen`） | `MessageRow`「编辑」→ `openEditor(id)` | `closeEditor()` |
| 5 | 线程抽屉 | `messageUi.threadRootId`（computed `threadOpen`） | `MessageRow`「查看线程」→ `openThread(rootId)` | `closeThread()` |
| 6 | 成员抽屉（手机聊天页） | `membersOpen` | 聊天页右上角「成员」 | 点遮罩 `membersOpen = false` / 返回手势 |
| 7 | 聊天页（手机） | `mobileChatOpen` | 点会话行 → `openMobileChannel()` | 返回按钮 `backToChats()` / 返回手势 |
| 8 | 底栏非「会话」页 | `nonChatTabOpen = isMobile && mobileTab !== 'chats'` | 底栏切到 组织 / 账号 / 设置 | 返回 → `mobileTab = 'chats'` |
| 9 | 组织页面栈第 1 层 | `orgStack.length >= 1` | `pushOrg(...)`（看板里点进去） | `slice(0, 0)` |
| 10 | 组织页面栈第 2 层 | `orgStack.length >= 2` | `pushOrg(...)` | `slice(0, 1)` |
| 11 | 组织页面栈第 3 层 | `orgStack.length >= 3` | `pushOrg(...)` | `slice(0, 2)` |

> 挂载顺序无所谓：栈按**实际打开顺序**入栈。

## 三条踩过的坑（写进注释的结论）

1. **底栏三个非会话标签合并成一个层**：若每页各挂一个 `useBackLayer`，从 A 切到 B 时 A 的 `true→false` 触发异步 `history.back()`，B 的 `false→true` 同步 `pushState`，等 popstate 回来栈顶已经是 B——把 B 也关掉，界面落回会话页。合并之后「在非会话页」只有开 / 关两态，切换 tab 不触发 back+push 竞态。
2. **`nonChatTabOpen` 里自带 `isMobile`**：桌面端 `mobileTab` 的残留值不能往历史里压条目（否则 Alt+← 会莫名退一步）。
3. **组织页面栈登记在 AppShell**：`OrgBoard` / `OrgManagePage` 在切底栏时会卸载，而 `useBackLayer` 的条目在模块级栈里——组件一卸载 watcher 就停了，条目没人收。AppShell 从不卸载，所以给它挂。
   另外：页面栈只登记了前三层；栈深超过 3 时，返回手势落在第 3 层那一个条目上（它的 `close` 是 `slice(0, 2)`），可能一次退掉多于一层。

## 不在返回栈里的弹窗

`NeumorphismModal` 家族——成员管理（`MemberManageModal`）、组织管理（`TeamManageModal`）、文档空间（`DocSpaceModal`）、桌面侧栏的频道设置（`ChannelSettingsModal`）、修改密码、新建工作区（`NewWorkspaceModal`）——**没有**登记 `useBackLayer`：靠 Esc / 遮罩 / 按钮关闭，返回手势不会关它们。（手机聊天页的频道设置是挂在 `AppShell` 的另一份实例，已登记。）
（`NewChannelModal`、`EditMessageModal` 虽然也是 modal，但它们在 AppShell 里被 v-model 托管，所以登记了。搜索（`showSearch`）同样登记了——桌面端它虽然只是右栏的一列，仍然是一个可返回手势关掉的层。）

## 关层时顺带做的事

- `closeSearch()` 清空 `searchQuery` / `searchHits` / `searchLoading`。
- 关编辑：`closeEditor()` 只是把 `messageUi.editingId` 置空。
- 关线程：`closeThread()` 把 `threadRootId` 置空（线程面板的回复列表随之清）。
- 切换频道（不是覆盖层）：`watch(currentChannelId)` 会 `clearReplyTo()` + `closeEditor()` + `closeThread()`——三者都不跨频道留存。
