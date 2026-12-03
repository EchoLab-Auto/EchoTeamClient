/**
 * 工具审批（M2）：Agent 请求的"这一步要不要继续"由人拍板。
 *
 * 为什么要有独立的 store 而不是塞进 messages：
 * 审批的生命周期与消息解耦——`approval_requested` 先到、消息后到是常态，
 * 审批被决定后消息本身可能只是原地更新工具块。把它挂消息上会出现
 * "消息还没渲染出来就收不到卡片"的问题。
 *
 * 数据来源有两条，必须能收敛到同一份：
 * 1. WS 帧 `approval_requested` / `approval_decided`（增量、实时）；
 * 2. HTTP `listApprovals('pending')`（进工作区时的补拉，覆盖"我不在线
 *    的那段时间里产生的审批"）。
 * 两者都用 `upsert` 落库，天然幂等。
 */

import { reactive } from 'vue'
import type { ApprovalView } from '../api/types'
import { decideApproval, listApprovals } from '../api/http'

interface ApprovalStateShape {
  byId: Record<string, ApprovalView>
  /** 到达顺序（新→旧）：渲染顺序稳定，不依赖对象键的枚举顺序 */
  order: string[]
  /** 正在补拉 pending 列表（UI 可显示骨架/占位） */
  loading: boolean
}

export const approvalState = reactive<ApprovalStateShape>({
  byId: {},
  order: [],
  loading: false,
})

/** 正在提交决定的审批 id：给 ApprovalCard 的 `busy` 用，防重复点击。 */
const deciding = reactive<Record<string, boolean>>({})

/** `approval_requested` / `approval_decided` / HTTP 补拉共用。 */
export function upsert(approval: ApprovalView): void {
  if (approvalState.byId[approval.id] === undefined) {
    approvalState.byId[approval.id] = approval
    // 新的放最前面：审批是"待办"，越新越靠上符合收件箱直觉
    approvalState.order.unshift(approval.id)
    return
  }
  approvalState.byId[approval.id] = approval
}

export function get(id: string): ApprovalView | null {
  return approvalState.byId[id] ?? null
}

/** 某频道里还没被决定的审批（按请求时间升序：先请求的先处理）。 */
export function pendingOf(channelId: string): ApprovalView[] {
  const result: ApprovalView[] = []
  for (const id of approvalState.order) {
    const approval = approvalState.byId[id]
    if (approval !== undefined && approval.status === 'pending' && approval.channel_id === channelId) {
      result.push(approval)
    }
  }
  return result.sort((a, b) => a.requested_at - b.requested_at)
}

export function isDeciding(id: string): boolean {
  return deciding[id] === true
}

/**
 * 进工作区时补拉 pending。
 *
 * 服务端要求管理员权限（`Capability::ManageChannels`），普通成员会拿到 403：
 * 这不是错误，而是"你没有待办"，所以静默吞掉——真让普通成员看到一条
 * "无权查看审批"的报错横幅才是噪音。
 */
export async function loadPending(): Promise<void> {
  approvalState.loading = true
  try {
    const list = await listApprovals('pending')
    for (const approval of list) upsert(approval)
  } catch {
    // 见上方注释：无权限 / 网络抖动都不该打断主界面
  } finally {
    approvalState.loading = false
  }
}

/**
 * 提交决定。错误原样抛给调用方（由 UI 用 Toast 展示服务端 message），
 * 这里不吞：决定失败必须让用户知道，否则他会以为工具已经继续执行了。
 */
export async function decide(id: string, approved: boolean, note?: string): Promise<void> {
  if (deciding[id] === true) return
  deciding[id] = true
  try {
    const view = await decideApproval(id, approved, note)
    // 服务端也会广播 approval_decided，这里先落一份让按钮立刻进入终态
    upsert(view)
  } finally {
    delete deciding[id]
  }
}

/** 退出登录 / 换工作区时清空。 */
export function resetApprovals(): void {
  approvalState.byId = {}
  approvalState.order = []
  approvalState.loading = false
  for (const key of Object.keys(deciding)) delete deciding[key]
}
