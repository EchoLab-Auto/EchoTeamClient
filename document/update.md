---
prodoc: true
id: update
title: "客户端更新：idle → available → downloading → installing"
---

# 客户端更新：idle → available → downloading → installing

> **定位**：服务端推「有新版本」→ 用户点「立即更新」→ 下载、校验、安装。状态在 `src/stores/update.ts` 的 `update.phase`；`UpdateBanner.vue` 只在 `phase !== 'idle'` 时渲染（挂在 `AppShell` 的全局层，手机主页也看得见）。
> 「该不该更新」是服务端算的，客户端只负责执行。

## 五个阶段

`UpdatePhase = 'idle' | 'available' | 'downloading' | 'installing' | 'error'`

| phase | 横幅 | 按钮 |
|---|---|---|
| `idle` | 不渲染 | — |
| `available` | 有新版本 + 版本号 / 说明 | 立即更新 / 以后再说 |
| `downloading` | 进度条（`progress` / `downloaded` / `total`）+「处理中…」 | 无（防重复点） |
| `installing` | 「请在弹出的安装界面点安装」 | 无 |
| `error` | 失败原因（`update.error`） | 重试 / 以后再说 |

## 流转

```prodoc-flow
graph LR
  IDLE[idle] -->|receive 新版本| AVAIL[available]
  AVAIL -->|点「立即更新」apply| DOWN[downloading]
  DOWN -->|下载 + 校验完成| INST[installing]
  DOWN -->|失败| ERR[error]
  INST -->|失败| ERR
  ERR -->|点「重试」apply| DOWN
  ERR -->|手动检查 checkNow 查到新版| AVAIL
  AVAIL -->|点「以后再说」dismiss| IDLE
```

| 触发 | 规则 |
|---|---|
| `receive(release)`（WS `update_available`） | 正在 `downloading` / `installing` → 直接忽略；`version === dismissedVersion` → 忽略；`phase === 'error'` → **只更新 release，不动 phase / error**（重连会重推，不能把失败原因抹掉）；否则置 `available` |
| `dismiss()` | 记 `dismissedVersion = release.version`，清 release，回 `idle`（下次服务端推别的版本还会提示） |
| `apply()` | web 形态：`reloadShell()` 改 `_v` query 后 `location.replace` → `installing`；桌面 / Android：`installDesktop()` → `downloading` → 200ms 一次轮询进度 → `installing` |
| Android 的例外 | `install_update` 返回只代表「系统安装器弹出来了」，所以回 `available` + `notice`（按钮还在，可以再点），不是 `installing` |
| `checkNow()` | 手动检查：查到新版会先把 `error` 回 `idle` 再 `receive()`；没有新版 → `idle` |

## 其它字段

- `progress: number | null`（`null` = 不可知，界面显示「正在下载…」）、`downloaded` / `total`。
- `lastAttempt`：最近一次「点更新」的结果留痕（`at` / `ok` / `message` / `phase`），只给诊断面板看，不参与状态机。
- `notice`：Android 的一次性提示（安装界面已打开）。

## 手动入口

设置抽屉「关于」页 → `checkNow()` / `UpdateDiagnostics`（`running` / `copied` / `retrying` 三个局部状态）。
