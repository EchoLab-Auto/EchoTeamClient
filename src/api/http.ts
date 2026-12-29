/**
 * HTTP 封装：统一 Bearer、统一错误形状、401 自动清 token。
 *
 * 为什么手写而不引 axios：
 * - 端点全部集中在这一层，`fetch` 足够；依赖越少，构建越稳（本项目不允许新增依赖）；
 * - 服务端所有错误都是 `{code, message}`，UI 要求"原样展示 message"，
 *   所以错误在边界就归一成 `HttpError`，上层只拿 `.message`，不再二次加工。
 */

import type {
  AgentStatusSummary,
  ApiError,
  ApprovalView,
  AuditEntry,
  BootstrapResponse,
  CallView,
  Channel,
  ChannelGrantView,
  ChannelKeysResponse,
  CreateChannelRequest,
  E2eeIdentity,
  GroupView,
  HealthResponse,
  LoginResponse,
  Member,
  Message,
  Role,
  SearchHit,
  TeamDoc,
  TeamDocSummary,
  TeamView,
  UpdateRelease,
  UploadResponse,
  VapidView,
  WebhookView,
  Workspace,
  WorkspaceMembership,
} from './types'
import { isApiError } from './types'
import { resolveUrl } from './base'

const TOKEN_STORAGE_KEY = 'echoteam.token'

const hasWindow = typeof window !== 'undefined'

function readStoredToken(): string | null {
  if (!hasWindow) return null
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY)
  } catch {
    // 隐私模式 / 存储被禁用时不阻塞登录（token 只留在内存里）
    return null
  }
}

let currentToken: string | null = readStoredToken()

/** 内存里的 token 与 localStorage 同步：刷新页面后能直接恢复会话。 */
export function getToken(): string | null {
  return currentToken
}

export function setToken(token: string | null): void {
  currentToken = token
  if (!hasWindow) return
  try {
    if (token === null) window.localStorage.removeItem(TOKEN_STORAGE_KEY)
    else window.localStorage.setItem(TOKEN_STORAGE_KEY, token)
  } catch {
    // 存不下就只保留内存态；下一次刷新需要重新登录，可接受
  }
}

/** 401 后的回调：session store 用它把 UI 切回登录页。 */
type UnauthorizedListener = () => void
const unauthorizedListeners = new Set<UnauthorizedListener>()

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

function notifyUnauthorized(): void {
  setToken(null)
  for (const listener of unauthorizedListeners) listener()
}

/** 统一的 HTTP 错误：`code` 来自服务端，`message` 可直接展示。 */
export class HttpError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    this.status = status
  }
}

/** 任何异常 → 可展示文案。服务端 `{code,message}` 的 message 原样返回。 */
export function errorMessage(error: unknown): string {
  if (error instanceof HttpError) return error.message
  if (error instanceof Error) return error.message
  return '未知错误'
}

export function errorCode(error: unknown): string | null {
  return error instanceof HttpError ? error.code : null
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  query?: Record<string, string | number | boolean | undefined>
  /** false 用于登录这类免鉴权端点 */
  auth?: boolean
  /** 原始 body（附件上传用）；给了它就不再 JSON 序列化 body */
  raw?: BodyInit
  /** 额外的请求头（上传时要带 content-type） */
  headers?: Record<string, string>
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' }
  const token = currentToken
  if (options.auth !== false && token !== null) headers.authorization = `Bearer ${token}`
  // 基点为空（浏览器同源形态）时 resolveUrl 原样返回，行为与改造前一致；
  // 桌面壳 / APK 里基点非空，请求才会打到真正的服务端。
  let url = resolveUrl(path)
  if (options.query !== undefined) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined) params.set(key, String(value))
    }
    const query = params.toString()
    if (query !== '') url += `?${query}`
  }

  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (options.headers !== undefined) Object.assign(headers, options.headers)

  let response: Response
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body:
        options.raw !== undefined
          ? options.raw
          : options.body === undefined
            ? undefined
            : JSON.stringify(options.body),
    })
  } catch (cause) {
    // 网络层失败（断网、代理挂了、系统拦了明文连接）也要变成统一形状，
    // UI 只有一种错误处理路径。
    //
    // **带上目标地址**：WebKit 对跨源失败只会说 "Load failed"，不带地址
    // 的话用户和排查者都不知道刚才打到哪儿去了——而桌面壳里的地址是
    // 打包时写死的，这恰恰是最需要被看见的一项信息。
    throw new HttpError('network', `无法连接服务端：${describeCause(cause)}（目标 ${url}）`, 0)
  }

  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null)
    if (response.status === 401) notifyUnauthorized()
    if (isApiError(payload)) {
      throw new HttpError(payload.code, payload.message, response.status)
    }
    throw new HttpError('http_error', `请求失败（HTTP ${response.status}）`, response.status)
  }

  // 204/空响应也按泛型返回——本项目所有成功响应都带 body
  const payload: unknown = await response.json()
  return payload as T
}

function describeCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return '网络错误'
}

// ─────────────────────────── 端点 ───────────────────────────

export function login(
  username: string,
  password: string,
  workspaceId?: string,
): Promise<LoginResponse> {
  return request<LoginResponse>('/api/auth/login', {
    method: 'POST',
    auth: false,
    body: { username, password, workspace_id: workspaceId },
  })
}

/** 切换工作区：换身份 = 换令牌。 */
export function switchWorkspace(workspaceId: string): Promise<LoginResponse> {
  return request<LoginResponse>('/api/auth/switch', {
    method: 'POST',
    body: { workspace_id: workspaceId },
  })
}

export function bootstrap(): Promise<BootstrapResponse> {
  return request<BootstrapResponse>('/api/bootstrap')
}

export function listAgents(): Promise<AgentStatusSummary[]> {
  return request<AgentStatusSummary[]>('/api/agents')
}

/**
 * 改频道。`team_id` 的三态与团队那边一致：省略 = 不改，`null` = 取消归属。
 */
export function updateChannel(
  channelId: string,
  input: {
    name?: string
    topic?: string
    pinned?: boolean
    archived?: boolean
    /** 只读频道：成员能读不能发。管理员不受约束。 */
    readonly?: boolean
    team_id?: string | null
  },
): Promise<Channel> {
  return request<Channel>(`/api/channels/${encodeURIComponent(channelId)}`, {
    method: 'PATCH',
    body: input,
  })
}

// ─────────────────────────── 频道授权 ───────────────────────────
//
// 与服务端的 `channel_grants` 表一一对应。三种主体（成员/团队/用户组）共用
// 同一组端点：判定逻辑完全一样，拆成三组只会让前端写三个 `if`。

export function listChannelGrants(channelId: string): Promise<ChannelGrantView[]> {
  return request<ChannelGrantView[]>(`/api/channels/${encodeURIComponent(channelId)}/grants`)
}

export function addChannelGrant(
  channelId: string,
  input: { subject: string; subject_id: string; permission: string },
): Promise<ChannelGrantView[]> {
  return request<ChannelGrantView[]>(`/api/channels/${encodeURIComponent(channelId)}/grants`, {
    method: 'POST',
    body: input,
  })
}

export function removeChannelGrant(
  channelId: string,
  input: { subject: string; subject_id: string; permission: string },
): Promise<ChannelGrantView[]> {
  return request<ChannelGrantView[]>(`/api/channels/${encodeURIComponent(channelId)}/grants`, {
    method: 'DELETE',
    body: input,
  })
}

/**
 * 把频道归属团队的成员**一次性**加进来（只加不删）。
 *
 * 不是同步机制：之后两边各自演化。服务端在三种情况下会明确拒绝（公开频道 /
 * 没归属团队 / 加密频道），都会给出人能读的原因。
 */
export function syncChannelTeam(
  channelId: string,
): Promise<{ added: number; member_ids: string[] }> {
  return request<{ added: number; member_ids: string[] }>(
    `/api/channels/${encodeURIComponent(channelId)}/sync-team`,
    { method: 'POST' },
  )
}

export function createChannel(input: CreateChannelRequest): Promise<Channel> {
  return request<Channel>('/api/channels', { method: 'POST', body: input })
}

// ─────────────────────────── 组织文档（文档空间） ───────────────────────────
//
// 文档挂在团队（组织 / 子组织）下：`/api/teams/{id}/docs` 是某个团队的文档空间，
// `/api/docs/{id}` 是单份文档。列表只回摘要（不带正文）；正文单独取。

export function listTeamDocs(teamId: string): Promise<TeamDocSummary[]> {
  return request<TeamDocSummary[]>(`/api/teams/${encodeURIComponent(teamId)}/docs`)
}

export function createTeamDoc(
  teamId: string,
  input: { title: string; body?: string },
): Promise<TeamDoc> {
  return request<TeamDoc>(`/api/teams/${encodeURIComponent(teamId)}/docs`, {
    method: 'POST',
    body: input,
  })
}

export function getTeamDoc(docId: string): Promise<TeamDoc> {
  return request<TeamDoc>(`/api/docs/${encodeURIComponent(docId)}`)
}

export function updateTeamDoc(
  docId: string,
  input: { title?: string; body?: string },
): Promise<TeamDoc> {
  return request<TeamDoc>(`/api/docs/${encodeURIComponent(docId)}`, {
    method: 'PATCH',
    body: input,
  })
}

export function deleteTeamDoc(docId: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/docs/${encodeURIComponent(docId)}`, {
    method: 'DELETE',
  })
}

/**
 * 把成员加进频道（`POST /api/channels/{id}/members`）。
 *
 * 私聊不能加（固定两位）；公开 / 私有频道都可以——公开频道成员是**显式名单**
 * （创建者 / 被邀请 / 发过言的人），所以「加人」在公开频道也有意义。
 * 服务端返回更新后的整条频道（带新的 `member_ids`），调用方直接 upsert。
 */
export function addChannelMembers(channelId: string, memberIds: string[]): Promise<Channel> {
  return request<Channel>(`/api/channels/${encodeURIComponent(channelId)}/members`, {
    method: 'POST',
    body: { member_ids: memberIds },
  })
}

/** 把成员移出频道（自己退 / 管理员移除他人）。返回更新后的频道。 */
export function removeChannelMember(channelId: string, memberId: string): Promise<Channel> {
  return request<Channel>(
    `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(memberId)}`,
    { method: 'DELETE' },
  )
}

export function health(): Promise<HealthResponse> {
  return request<HealthResponse>('/api/health', { auth: false })
}

// ─────────────────────────── M1：搜索 / 编辑 / 撤回 ───────────────────────────

export function searchMessages(query: string, limit = 30, channelId?: string): Promise<SearchHit[]> {
  return request<SearchHit[]>('/api/search', { query: { q: query, limit, channel_id: channelId } })
}

/** 编辑自己的消息（重发全量块）。 */
export function editMessage(messageId: string, blocks: Message['blocks']): Promise<Message> {
  return request<Message>(`/api/messages/${encodeURIComponent(messageId)}`, {
    method: 'PATCH',
    body: { blocks },
  })
}

/** 撤回消息（软删：服务端清空正文、保留 seq）。 */
export function recallMessage(messageId: string): Promise<Message> {
  return request<Message>(`/api/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' })
}

export function listReplies(messageId: string): Promise<Message[]> {
  return request<Message[]>(`/api/messages/${encodeURIComponent(messageId)}/replies`)
}

// ─────────────────────────── M1：成员 / 密码 / 附件 ───────────────────────────

export function changePassword(currentPassword: string, newPassword: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/me/password', {
    method: 'POST',
    body: { current_password: currentPassword, new_password: newPassword },
  })
}

export function inviteMember(input: {
  username: string
  display_name?: string
  role?: Role
  password?: string
}): Promise<{ member: Member; password?: string }> {
  return request<{ member: Member; password?: string }>('/api/members', {
    method: 'POST',
    body: input,
  })
}

export function updateMember(
  memberId: string,
  input: {
    display_name?: string
    title?: string
    avatar?: string
    role?: Role
    disabled?: boolean
  },
): Promise<Member> {
  return request<Member>(`/api/members/${encodeURIComponent(memberId)}`, {
    method: 'PATCH',
    body: input,
  })
}

export function removeMember(memberId: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/members/${encodeURIComponent(memberId)}`, {
    method: 'DELETE',
  })
}

export function transferOwnership(memberId: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/members/${encodeURIComponent(memberId)}/transfer`, {
    method: 'POST',
  })
}

/**
 * 上传附件（裸 body）。
 *
 * 用裸 body 而不是 multipart：服务端只存字节，不需要解析 multipart；
 * 文件名与 MIME 走 query / header，比构造 FormData 更少一层解析。
 */
export function uploadAttachment(
  file: File,
  channelId?: string,
): Promise<UploadResponse> {
  return request<UploadResponse>('/api/attachments', {
    method: 'POST',
    query: { filename: file.name, channel_id: channelId },
    raw: file,
    headers: { 'content-type': file.type || 'application/octet-stream' },
  })
}

export function deleteAttachment(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/attachments/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

/**
 * 主动查一次更新。
 *
 * 服务端在**没有更新**时返回 204（不是 200 + 空对象，也不是 404）——
 * 204 与"端点不存在"在客户端侧必须能区分开，所以这里用 `response.status`
 * 判定，不能走 `request()`（它假设所有成功响应都有 JSON body，204 会解析失败）。
 */
export async function checkUpdate(query: {
  platform: string
  arch: string
  version: string
}): Promise<UpdateRelease | null> {
  const params = new URLSearchParams({
    platform: query.platform,
    arch: query.arch,
    version: query.version,
  })
  const headers: Record<string, string> = { accept: 'application/json' }
  const token = currentToken
  if (token !== null) headers.authorization = `Bearer ${token}`

  let response: Response
  try {
    response = await fetch(resolveUrl(`/api/updates/check?${params.toString()}`), { headers })
  } catch (cause) {
    throw new HttpError('network', `无法连接服务端：${describeCause(cause)}`, 0)
  }

  if (response.status === 204) return null
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null)
    if (response.status === 401) notifyUnauthorized()
    if (isApiError(payload)) {
      throw new HttpError(payload.code, payload.message, response.status)
    }
    throw new HttpError('http_error', `检查更新失败（HTTP ${response.status}）`, response.status)
  }
  const payload: unknown = await response.json()
  return payload as UpdateRelease
}

/**
 * 附件的可访问 URL（下载走 `<img src>` / `<a href>`，靠 query token 鉴权）。
 *
 * 这些 URL 会被直接塞进 `href` / `src`，**不经过 fetch**，所以基点要在这里拼一次：
 * 桌面壳与 APK 里服务端返回的是 `/api/attachments/xxx` 这种相对路径，
 * 不拼基点的话浏览器会去壳自己的 origin 找文件，必然 404。
 */
export function attachmentUrl(url: string): string {
  const resolved = resolveUrl(url)
  const token = currentToken
  if (token === null) return resolved
  return resolved.includes('?')
    ? `${resolved}&token=${encodeURIComponent(token)}`
    : `${resolved}?token=${encodeURIComponent(token)}`
}

// ─────────────────────────── M2：Agent / 审批 ───────────────────────────

export function createAgent(input: {
  username: string
  display_name?: string
  description?: string
  model?: string
  capabilities?: Record<string, boolean>
  tools?: Array<{ name: string; description: string; requires_approval: boolean }>
  subscriptions?: string[]
}): Promise<{ me: Member; token: string }> {
  return request<{ me: Member; token: string }>('/api/agents', { method: 'POST', body: input })
}

export function updateAgent(
  memberId: string,
  input: {
    description?: string
    model?: string
    capabilities?: Record<string, boolean>
    tools?: Array<{ name: string; description: string; requires_approval: boolean }>
    subscriptions?: string[]
  },
): Promise<Member> {
  return request<Member>(`/api/agents/${encodeURIComponent(memberId)}`, {
    method: 'PATCH',
    body: input,
  })
}

export function rotateAgentToken(memberId: string): Promise<{ token: string }> {
  return request<{ token: string }>(`/api/agents/${encodeURIComponent(memberId)}/token`, {
    method: 'POST',
  })
}

// ─────────────────────────── 团队（组织的部门树）───────────────────────────

export function listTeams(): Promise<TeamView[]> {
  return request<TeamView[]>('/api/teams')
}

export function createTeam(input: {
  name: string
  parent_id?: string | null
  description?: string
}): Promise<TeamView> {
  return request<TeamView>('/api/teams', { method: 'POST', body: input })
}

/**
 * 改团队。**区分"不改"与"清空"**：
 *
 * - 字段省略（`undefined`）= 不改；
 * - 字段传 `null` = 清空（`lead_id` 去掉负责人 / `parent_id` 提到顶层）。
 *
 * 服务端用 `Option<Option<T>>` 表达同一件事，两边必须一致——否则"清空负责人"
 * 这个动作在界面上做了却没有效果，而且不报错。
 */
export function updateTeam(
  teamId: string,
  input: {
    name?: string
    description?: string
    /** 头像：省略 = 不改；空字符串 = 清掉；其它 = 设成它（data URL 或图片地址）。 */
    avatar?: string
    lead_id?: string | null
    parent_id?: string | null
  },
): Promise<TeamView> {
  return request<TeamView>(`/api/teams/${encodeURIComponent(teamId)}`, {
    method: 'PATCH',
    body: input,
  })
}

export function deleteTeam(
  teamId: string,
): Promise<{ deleted: number; removed_sub_teams: number }> {
  return request<{ deleted: number; removed_sub_teams: number }>(
    `/api/teams/${encodeURIComponent(teamId)}`,
    { method: 'DELETE' },
  )
}

export function listTeamMembers(teamId: string): Promise<Member[]> {
  return request<Member[]>(`/api/teams/${encodeURIComponent(teamId)}/members`)
}

export function addTeamMember(teamId: string, memberId: string): Promise<Member[]> {
  return request<Member[]>(`/api/teams/${encodeURIComponent(teamId)}/members`, {
    method: 'POST',
    body: { member_id: memberId },
  })
}

export function removeTeamMember(teamId: string, memberId: string): Promise<Member[]> {
  return request<Member[]>(
    `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`,
    { method: 'DELETE' },
  )
}

// ─────────────────────────── 用户组（跨部门的扁平集合）───────────────────────────
//
// 与 `teams` 那组是平行关系而不是特例：用户组没有层级、没有负责人、删除不
// 级联。共用端点会让每个 handler 先判"这是哪种"，而返回形状本来就不同。

export function listGroups(): Promise<GroupView[]> {
  return request<GroupView[]>('/api/groups')
}

export function createGroup(input: {
  name: string
  description?: string
}): Promise<GroupView> {
  return request<GroupView>('/api/groups', { method: 'POST', body: input })
}

export function updateGroup(
  groupId: string,
  input: { name?: string; description?: string },
): Promise<GroupView> {
  return request<GroupView>(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    body: input,
  })
}

export function deleteGroup(groupId: string): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: 'DELETE',
  })
}

export function listGroupMembers(groupId: string): Promise<Member[]> {
  return request<Member[]>(`/api/groups/${encodeURIComponent(groupId)}/members`)
}

export function addGroupMember(groupId: string, memberId: string): Promise<Member[]> {
  return request<Member[]>(`/api/groups/${encodeURIComponent(groupId)}/members`, {
    method: 'POST',
    body: { member_id: memberId },
  })
}

export function removeGroupMember(groupId: string, memberId: string): Promise<Member[]> {
  return request<Member[]>(
    `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`,
    { method: 'DELETE' },
  )
}

export function listApprovals(status?: string): Promise<ApprovalView[]> {
  return request<ApprovalView[]>('/api/approvals', { query: { status } })
}

export function decideApproval(
  approvalId: string,
  approved: boolean,
  note?: string,
): Promise<ApprovalView> {
  return request<ApprovalView>(`/api/approvals/${encodeURIComponent(approvalId)}`, {
    method: 'POST',
    body: { approved, note },
  })
}

// ─────────────────────────── M3：多工作区 / 审计 / Webhook ───────────────────────────

export function listWorkspaces(): Promise<WorkspaceMembership[]> {
  return request<WorkspaceMembership[]>('/api/workspaces')
}

export function createWorkspace(name: string, withDemoAgent = false): Promise<Workspace> {
  return request<Workspace>('/api/workspaces', {
    method: 'POST',
    body: { name, with_demo_agent: withDemoAgent },
  })
}

export function listAudit(options: {
  action?: string
  actorId?: string
  limit?: number
  beforeId?: number
} = {}): Promise<AuditEntry[]> {
  return request<AuditEntry[]>('/api/audit', {
    query: {
      action: options.action,
      actor_id: options.actorId,
      limit: options.limit,
      before_id: options.beforeId,
    },
  })
}

export function listWebhooks(): Promise<WebhookView[]> {
  return request<WebhookView[]>('/api/webhooks')
}

export function createWebhook(url: string, events: string[]): Promise<WebhookView> {
  return request<WebhookView>('/api/webhooks', { method: 'POST', body: { url, events } })
}

export function deleteWebhook(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export function toggleWebhook(id: string, enabled: boolean): Promise<{ ok: boolean; enabled: boolean }> {
  return request<{ ok: boolean; enabled: boolean }>(`/api/webhooks/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { enabled },
  })
}

// ─────────────────────────── M4：E2EE / 推送 / 通话 ───────────────────────────

export function getVapid(): Promise<VapidView> {
  return request<VapidView>('/api/push/vapid')
}

export function subscribePush(input: {
  endpoint: string
  p256dh: string
  auth: string
}): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/push/subscriptions', { method: 'POST', body: input })
}

export function unsubscribePush(endpoint: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/push/subscriptions', {
    method: 'DELETE',
    query: { endpoint },
  })
}

export function listE2eeIdentities(): Promise<E2eeIdentity[]> {
  return request<E2eeIdentity[]>('/api/e2ee/identity')
}

export function putE2eeIdentity(publicKey: string): Promise<E2eeIdentity> {
  return request<E2eeIdentity>('/api/e2ee/identity', {
    method: 'PUT',
    body: { public_key: publicKey },
  })
}

export function getChannelKeys(channelId: string): Promise<ChannelKeysResponse> {
  return request<ChannelKeysResponse>(`/api/e2ee/channels/${encodeURIComponent(channelId)}/keys`)
}

export function putChannelKeys(
  channelId: string,
  keys: Array<{ member_id: string; wrapped_key: string }>,
): Promise<ChannelKeysResponse> {
  return request<ChannelKeysResponse>(`/api/e2ee/channels/${encodeURIComponent(channelId)}/keys`, {
    method: 'PUT',
    body: { keys },
  })
}

/** 通话状态（当前通话由 WS 的 `call_state` 帧驱动，这只是补拉入口）。 */
export type { CallView }

/** 导出错误类型别名，方便组件只 import 一个模块。 */
export type { ApiError }
