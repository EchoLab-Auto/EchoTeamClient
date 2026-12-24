---
prodoc: true
id: app-lifecycle
title: "启动与登录：会话状态机"
link: ["connection | 实时连接"]
---

# 启动与登录：会话状态机

> **定位**：`App.vue` 只认一个开关——`session.status`。它决定屏幕上出现的是登录页、恢复会话的转圈、还是整个 `AppShell`。
> 状态源：`src/stores/session.ts` 的 `session`（`reactive`）；根组件 `src/App.vue`。

## 四个状态

| `session.status` | 界面 | 含义 |
|---|---|---|
| `anonymous` | `LoginView` | 没有有效令牌 |
| `restoring` | `App.vue` 全屏「正在恢复会话…」 | 有令牌，正在拉 `bootstrap` |
| `authenticating` | `LoginView`（按钮 loading） | 登录请求在飞（仅 `session.login()` 走） |
| `authenticated` | `AppShell` | 已进入主界面 |

> `App.vue` 的映射只有三支：`restoring` → 转圈；`authenticated` → `AppShell`；其余（`anonymous` / `authenticating`）→ `LoginView`。

## 状态流转

```prodoc-flow
graph LR
  BOOT(启动) -->|没有 token| ANON[anonymous · 登录页]
  BOOT -->|有 token| REST[restoring · 正在恢复会话…]
  REST -->|bootstrap 成功| AUTH[authenticated · AppShell]
  REST -->|bootstrap 失败 → logout| ANON
  ANON -->|登录成功 · 只有一个身份| REST
  ANON -->|登录成功 · 多个工作区| PICK[选择工作区 choosing]
  PICK -->|选定身份 · switch 后 restore| REST
  PICK -->|返回| ANON
  AUTH -->|HTTP 401 / 点退出登录| ANON
```

| 从 | 触发 | 到 | 代码 |
|---|---|---|---|
| 启动 | 无 token | `anonymous` | `session.ts` 的初始值 |
| 启动 | 有 token | `restoring` | 同上 |
| `restoring` | `bootstrap` 成功 | `authenticated` | `restore()` |
| `restoring` | `bootstrap` 失败 | `anonymous` | `restore()` 的 catch → `logout()` |
| `anonymous` | 登录成功且 `workspaces.length === 1` | `restoring` | `LoginView.submit()` → `enterWorkspace()` → `restore()` |
| `anonymous` | 登录成功且多个工作区 | `choosing`（登录页内） | `LoginView.submit()` 的 `choosing = true` |
| `choosing` | 选中一个身份 | `restoring` | `switchWorkspace()` → `restore()` |
| `choosing` | 返回 | `anonymous` | `backToForm()`（清掉刚拿到的令牌） |
| `authenticated` | 任意 HTTP 401 | `anonymous` | `http.onUnauthorized → logout()` |
| `authenticated` | 点「退出登录」 | `anonymous` | `ChannelSidebar` / `MobileShell` → `logout()` |

> `authenticating` 只在 `session.login()` 里被设置；登录页**不走**它——多工作区要先选身份，所以 `LoginView.submit()` 直接调 HTTP 登录，成功后再调 `restore()` 进 `restoring`。所以实际路径里 `anonymous → restoring` 是直接跳过去的。

## 登录页内部的子状态（`LoginView.vue`）

| 子状态 | 变量 | 触发 | 界面 |
|---|---|---|---|
| 提交中 | `submitting` | 点登录 | 按钮 loading；失败写 `error` |
| 多工作区选择 | `choosing` | 登录成功且 `workspaces.length > 1` | 身份列表；选中的一行由 `enteringId` 标 loading |
| 服务器地址面板 | `showServer` | 点地址入口 / 登录报 `network` 错时自动展开 | 地址输入 + 「测试连接」 |
| 探活中 | `probing` → `probeResult` | 点「测试连接」 | `GET {base}/api/health`，显示耗时或原因 |

- `applyServer()` 写 localStorage 后 **`window.location.reload()`**：`apiBase()` 首次请求后就缓存了，热改会让一半请求打旧地址。
- 登录失败若 `errorCode(cause) === 'network'`（不是匹配文案），自动摊开服务器地址面板。

## 进入主界面后立刻发生的事（`AppShell` onMounted）

1. `realtime.onFrame` / `realtime.onState` 注册，`realtime.connect(token)`（详见 [connection.md](./connection.md)）
2. `listAgents()` 取初始活跃任务数（失败静默）
3. `loadPending()` 补拉待审批（无权限 403 静默）
4. `document.addEventListener('scroll', handleAnyScroll, true)`——滚动是「标已读」的触发源

## 登出会清掉什么

`session.logout()`：清 `session` 字段、`resetChannels()`、`resetMessages()`。
`AppShell` 卸载时（`onBeforeUnmount`）再补：`resetUnread()`、`resetApprovals()`、`realtime.disconnect()`。

> 因为 `AppShell` 只在 `authenticated` 时挂载，**退出登录 / 换工作区 = `AppShell` 卸载**，上面这一组清理天然跟着走。
