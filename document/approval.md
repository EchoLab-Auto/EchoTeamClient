---
prodoc: true
id: approval
title: "工具审批：pending → 决定"
---

# 工具审批：pending → 决定

> **定位**：Agent 调工具前会「停在这里等回答」。审批卡片压在消息流上方，因为它是**阻塞的**——人不拍板，Agent 不会往下走。
> 状态源：`src/stores/approvals.ts` 的 `approvalState`（`byId` + `order` + `loading`）与 `ApprovalView.status`。

## 状态

`ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired'`（协议类型，`src/api/types.ts`）。

| 界面状态 | 条件 | 表现 |
|---|---|---|
| 有待办 | `pendingOf(currentChannel.id).length > 0` | `main` 顶部 `section.shell__approvals`（`max-height: 40vh`，超出滚动），标题「有 N 个工具调用在等待你的决定」 |
| 无待办 | 列表为空 | 整块不渲染 |
| 提交中 | `isDeciding(id)` → `<ApprovalCard busy>` | 两个按钮 disabled，所点那个 loading |
| 已决定 | `status !== 'pending'` | 卡片只读，显示结论与 `note` |

## 流转

```prodoc-flow
graph LR
  PENDING[pending · 等待决定] -->|点「批准」| APPROVED[approved]
  PENDING -->|点「拒绝」+ 备注| REJECTED[rejected]
  PENDING -->|超时| EXPIRED[expired]
```

| 动作 | 代码 |
|---|---|
| 补拉 | `loadPending()` → `listApprovals('pending')` → `upsert`（进工作区时一次；无权限 403 静默） |
| 实时 | WS 帧 `approval_requested` / `approval_decided` → `upsert` |
| 决定 | `decide(id, approved, note?)` → `decideApproval` → `upsert(view)`；失败原样抛给调用方 → toast |
| 清空 | `resetApprovals()`（`AppShell` 卸载时） |

## 细节

- `order` 是到达顺序（新的 `unshift` 到前面）；`pendingOf()` 再按 `requested_at` 升序排（先请求的先处理）。
- `deciding` 是一个按 id 的 reactive 记录，**防重复点击**；`busy` 变回 false 时卡片清掉 `pendingChoice`。
- 「为什么有独立 store 而不是挂在消息上」：审批的生命周期与消息解耦——`approval_requested` 先到、消息后到是常态。
- 只有**当前频道**的待审批会显示（服务端按频道广播）。
