/**
 * 会话状态：token、我、工作区、服务端信息、登录态。
 *
 * 为什么登录要顺带拉 bootstrap：
 * 登录响应只给 `{token, expires_at, me}`，而三栏界面一上屏就需要工作区名、
 * 频道列表、成员表。合并在一次 `login()` 里，App.vue 只需要看
 * `session.status` 一个开关，不会出现"已登录但界面空白"的中间态。
 *
 * token 的权威副本在 `api/http.ts`（localStorage + 内存），这里不重复存，
 * 避免两处 token 不一致时难以判断谁对。
 */

import { reactive } from 'vue'
import * as http from '../api/http'
import type { Member, Role, ServerInfo, Workspace } from '../api/types'
import { applySnapshot as applyChannelSnapshot, resetChannels } from './channels'
import { resetMessages } from './messages'
import { resetTeams } from './teams'

export type SessionStatus = 'anonymous' | 'restoring' | 'authenticating' | 'authenticated'

/**
 * 管理角色（owner / admin）：能改工作区、管成员 / 频道 / 子组织 / 审计 / Webhook。
 *
 * 六处各写一遍 `role === 'owner' || role === 'admin'` 时，只要有一处漏了 admin
 * 就是"管理员点不动"的 bug——收成一处。**服务端仍会再校验一次**：这里只用来
 * "别让人点了才被拒"。
 */
export function isAdminRole(role: Role | null | undefined): boolean {
  return role === 'owner' || role === 'admin'
}

interface SessionState {
  status: SessionStatus
  me: Member | null
  workspace: Workspace | null
  server: ServerInfo | null
  expiresAt: number | null
  /** 登录失败原因（原样展示服务端 message） */
  error: string | null
}

export const session = reactive<SessionState>({
  // 有 token 就先进入 restoring：App.vue 显示加载态，避免闪一下登录页
  status: http.getToken() === null ? 'anonymous' : 'restoring',
  me: null,
  workspace: null,
  server: null,
  expiresAt: null,
  error: null,
})

/** 拉取引导数据（工作区 + 频道 + 成员 + server）。登录与刷新恢复共用。 */
async function loadBootstrap(): Promise<void> {
  const data = await http.bootstrap()
  session.me = data.me
  session.workspace = data.workspace
  session.server = data.server
  // 频道/成员进入 channels store；消息由 WS 的 history 帧补
  applyChannelSnapshot(data.channels, data.members)
}

export async function login(username: string, password: string): Promise<void> {
  session.status = 'authenticating'
  session.error = null
  try {
    const result = await http.login(username, password)
    http.setToken(result.token)
    session.me = result.me
    session.expiresAt = result.expires_at
    await loadBootstrap()
    session.status = 'authenticated'
  } catch (error) {
    session.status = 'anonymous'
    session.error = http.errorMessage(error)
    throw error
  }
}

/**
 * 登录成功后进入主界面（登录页用）。
 *
 * 与 `restore()` 的区别：不把 status 中途置成 `restoring`。那个状态在 App.vue
 * 里对应「正在恢复会话」启动屏——登录走那里的话，登录卡片会在退场动画开始前
 * 就被启动屏顶掉。失败时保持与 `restore()` 同样的善后（logout 清掉刚写进
 * localStorage 的令牌），但把原始异常抛出去：登录页要拿它显示真实原因，
 * 而不是 `restore()` 吞掉异常后留下的那句笼统文案。
 */
export async function enter(): Promise<void> {
  session.error = null
  try {
    await loadBootstrap()
    session.status = 'authenticated'
  } catch (error) {
    logout()
    throw error
  }
}

/**
 * 刷新页面后恢复会话。失败（token 过期 / 服务端不可达）就回到登录页，
 * 不保留半登录状态——否则会出现"有界面但没有数据"的僵尸会话。
 */
export async function restore(): Promise<void> {
  if (http.getToken() === null) {
    session.status = 'anonymous'
    return
  }
  session.status = 'restoring'
  session.error = null
  try {
    await loadBootstrap()
    session.status = 'authenticated'
  } catch {
    logout()
  }
}

export function logout(): void {
  http.setToken(null)
  session.status = 'anonymous'
  session.me = null
  session.workspace = null
  session.server = null
  session.expiresAt = null
  session.error = null
  resetChannels()
  resetMessages()
  resetTeams()
}

/** WS `hello`：服务端身份/版本可能和 bootstrap 时不同（例如改了版本号）。 */
export function applyHello(server: ServerInfo, me: Member): void {
  session.server = server
  session.me = me
}

/** WS `snapshot`：连接建立时的全量快照，覆盖 HTTP bootstrap 的版本。 */
export function applySnapshot(workspace: Workspace, me: Member): void {
  session.workspace = workspace
  session.me = me
}

// 401（token 过期/被吊销）统一登出：HTTP 层只负责通知，业务语义在 store 里。
http.onUnauthorized(() => {
  if (session.status !== 'anonymous') logout()
})
