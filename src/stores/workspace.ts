/**
 * 工作区列表与切换（M3）。
 *
 * 多工作区对前端意味着"同一个用户名在不同工作区里是不同的人"：横幅、频道列表、
 * 成员表、消息缓存全部属于某一个工作区。服务端给的 `WorkspaceMembership` 就是
 * 这个对应关系（workspace + member_id + role）。
 *
 * ─────────────────────────── 为什么切换要整页刷新 ───────────────────────────
 *
 * `switchTo()` 拿到新 token 后直接 `location.reload()`，这不是偷懒：
 * 1. 换工作区 = 换一整套数据（频道/成员/消息/未读/审批/Agent），任何一处漏重置
 *    都会把 A 工作区的消息渲染到 B 工作区的界面上——这是最容易被用户截图的那种
 *    bug；
 * 2. 热替换要求每个 store 都实现并测试 `reset()`，还要处理"正在流式生成的消息
 *    / 正在进行的通话 / 正在上传的附件"这些跨工作区的悬挂状态，复杂度远高于
 *    刷新一次（本地服务几百毫秒）；
 * 3. 刷新后走的是和首次登录完全相同的恢复路径（session.restore → bootstrap），
 *    等于**零新增状态机**：只有一条路径，就不会有两条路径不一致的问题。
 *
 * 代价是丢失页面上的瞬时状态（输入框草稿、滚动位置）。在"换一个世界"的操作里
 * 这是可接受的取舍；如果将来要做"双工作区并排"，那时才需要真正的多实例 store。
 */

import { reactive } from 'vue'
import * as http from '../api/http'
import type { Workspace, WorkspaceMembership } from '../api/types'
import { session } from './session'

interface WorkspaceState {
  /** 我可见的全部身份（含当前这个） */
  list: WorkspaceMembership[]
  /** 当前生效的身份；未加载或加载失败时是 undefined */
  current: WorkspaceMembership | undefined
  loading: boolean
  /** 原样展示服务端 message（权限不足 / 网络错误都在这里） */
  error: string | null
}

export const workspaceState = reactive<WorkspaceState>({
  list: [],
  current: undefined,
  loading: false,
  error: null,
})

/** 同一个请求只发一次：抽屉反复开合时不应该把 /api/workspaces 打成刷屏。 */
let inflight: Promise<void> | null = null

function pickCurrent(list: WorkspaceMembership[]): WorkspaceMembership | undefined {
  // 优先按 session 里的工作区 id 对齐（服务端权威），退回按成员 id 对齐
  const workspaceId = session.workspace?.id
  if (workspaceId !== undefined) {
    const byWorkspace = list.find(item => item.workspace.id === workspaceId)
    if (byWorkspace !== undefined) return byWorkspace
  }
  const meId = session.me?.id
  if (meId === undefined) return undefined
  return list.find(item => item.member_id === meId)
}

/**
 * 拉取工作区列表。
 *
 * 失败时**保留旧列表**、只写 `error`：一次网络抖动不该让用户正在看的切换列表
 * 突然清空（那会让人以为自己的其他工作区消失了）。
 */
export async function load(): Promise<void> {
  if (inflight !== null) return inflight
  workspaceState.loading = true
  inflight = (async () => {
    try {
      const list = await http.listWorkspaces()
      workspaceState.list = list
      workspaceState.current = pickCurrent(list)
      workspaceState.error = null
    } catch (cause) {
      workspaceState.error = http.errorMessage(cause)
    } finally {
      workspaceState.loading = false
      inflight = null
    }
  })()
  return inflight
}

/**
 * 新建工作区。成功后重新拉列表（新工作区会作为一个新身份出现在 list 里）。
 *
 * 注意：创建 ≠ 切换。服务端建完不会自动签发新令牌（见 `POST /api/workspaces`），
 * 想要进去得再调 `switchTo()`；UI 上把这两步分开，是为了让"只想建一个"的用户
 * 不被强制踢到新工作区。
 */
export async function create(name: string): Promise<Workspace> {
  const trimmed = name.trim()
  if (trimmed === '') throw new Error('工作区名称不能为空')
  if (Array.from(trimmed).length > 64) throw new Error('工作区名称最多 64 个字符')
  const workspace = await http.createWorkspace(trimmed)
  await load()
  return workspace
}

/**
 * 切换到另一个工作区：换 token 后整页刷新（取舍见文件头注释）。
 *
 * 已经是当前工作区时是空操作——否则点一下当前项就会无意义地刷新一次。
 */
export async function switchTo(workspaceId: string): Promise<void> {
  if (workspaceId === '') throw new Error('缺少工作区 id')
  if (workspaceState.current?.workspace.id === workspaceId) return
  const result = await http.switchWorkspace(workspaceId)
  http.setToken(result.token)
  if (typeof window === 'undefined') return
  window.location.reload()
}

/**
 * 当前身份是否是工作区所有者。
 *
 * 只用于"UI 上更保守地显示入口"（比如 Webhook 表单的提示文案）；真正的权限
 * 校验始终在服务端（`permissions.rs` 的 Capability），客户端不复制一份权限矩阵，
 * 否则两边迟早会不一致。
 */
export function canManage(): boolean {
  return workspaceState.current?.role === 'owner'
}
