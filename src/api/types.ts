/**
 * EchoTeam 线协议的 TypeScript 镜像（对应 EchoTeamServer/docs/protocol.md）。
 *
 * 为什么单独一个文件、并且带运行时守卫：
 * 1. 协议是跨仓库契约，前端所有网络数据都从这里取类型，改协议时只需要对照
 *    这一份文件 + Rust 侧 `protocol.rs`；
 * 2. WS 帧来自网络（`unknown`），必须经过 `isServerFrame` 之类的手写守卫才能
 *    进入领域代码——这样既满足 strict 模式"禁止 any"，也让脏帧在边界被丢掉，
 *    而不是在渲染层炸出一个难以定位的运行时错误。
 *
 * 命名保持服务端 serde 的 snake_case 原样（不做驼峰转换）：一旦转换，排障时
 * 就得在浏览器 Network 面板和代码之间做一次心算翻译。
 */

/** 与服务端 `PROTOCOL_VERSION` 对齐。握手发现不一致时客户端必须明确提示而不是继续跑。 */
export const PROTOCOL_VERSION = 1

// ─────────────────────────── 公共类型 ───────────────────────────

export type MemberKind = 'human' | 'agent'

export type Presence = 'online' | 'away' | 'busy' | 'offline'

export interface AgentCapabilities {
  /** 支持逐字流式增量 */
  streaming: boolean
  /** 支持推理过程块 */
  reasoning: boolean
  /** 支持工具调用块 */
  tool_calls: boolean
  /** 支持多轮对话 */
  multi_turn: boolean
  /** 支持主动发言（无需 @） */
  proactive: boolean
}

export interface AgentTool {
  name: string
  description: string
  requires_approval: boolean
}

/** Agent 专属档案：`Member.kind === 'agent'` 时必然存在。 */
export interface AgentProfile {
  description: string
  model?: string
  capabilities: AgentCapabilities
  /** 主动式 Agent 订阅的频道 id */
  subscriptions: string[]
  tools: AgentTool[]
}

/** 成员——人类与 Agent 共用同一张表，这正是"Agent 一等成员"的落点。 */
/**
 * 工作区内的角色。权限矩阵见服务端 `permissions.rs`：
 * owner 全能；admin 能管成员/频道/webhook/审计/Agent；member 能发消息建频道；
 * guest 只能在自己被邀请的频道里读和发言。
 */
export type Role = 'owner' | 'admin' | 'member' | 'guest'

export interface Member {
  id: string
  /** 所属工作区。跨工作区同一个人是两条记录（独立身份）。 */
  workspace_id: string
  username: string
  display_name: string
  kind: MemberKind
  role: Role
  /** 被停用的账号不能登录、不能发言。 */
  disabled: boolean
  presence: Presence
  avatar?: string | null
  title?: string | null
  created_at: number
  agent?: AgentProfile | null
}

/**
 * 组织内的团队（对齐飞书的「部门」）。
 *
 * 树形：`parent_id` 为 `null` 的是**组织**（最高一级），其它的是**子组织**
 * （可堆叠）。**扁平返回**（服务端就是这样给的），
 * 客户端按 `parent_id` 建索引再渲染——拖拽、折叠、按节点过滤都要那张表。
 */
export interface TeamView {
  id: string
  parent_id: string | null
  name: string
  description: string
  /** 头像（data URL / 图片地址）；`undefined` = 没有，界面用名字首字母。 */
  avatar?: string | null
  /** 同级排序（小的在前）。 */
  position: number
  /** 负责人（已解析成成员档案）；`null` = 没设。 */
  lead?: Member | null
  /** **直接**成员数（不含子团队，与飞书的部门人数口径一致）。 */
  member_count: number
  created_at: number
}

/**
 * 用户组（对齐飞书的「用户组」）：一批成员的**扁平**集合。
 *
 * 与 [`TeamView`] 是两套东西：团队是组织归属的树，用户组是批量授权/通知的
 * 对象，能跨部门。所以这里没有 `parent_id`、没有 `lead`。
 */
export interface GroupView {
  id: string
  name: string
  description: string
  member_count: number
  created_at: number
}

/**
 * 组织文档（文档空间）的列表项：挂在团队（组织 / 子组织）下的一份文档摘要。
 * 列表接口不带正文；正文由 `GET /api/docs/{id}` 单独取（`TeamDoc.body`）。
 */
export interface TeamDocSummary {
  id: string
  team_id: string
  title: string
  created_by: string
  updated_by: string
  created_at: number
  updated_at: number
}

/** 一份完整文档（含 Markdown 正文）。 */
export interface TeamDoc extends TeamDocSummary {
  workspace_id: string
  body: string
}

/** 授权主体：成员 / 团队 / 用户组。 */
export type GrantSubject = 'member' | 'team' | 'group'

/** 频道权限档位（包含关系：manage ⊇ write ⊇ read）。 */
export type ChannelPermission = 'read' | 'write' | 'manage'

/** 一条频道授权（主体已解析成名字）。 */
export interface ChannelGrantView {
  subject: GrantSubject
  subject_id: string
  subject_name: string
  permission: ChannelPermission
  granted_at: number
  /** 主体已不存在（团队/用户组被删、成员被移除）——该撤掉这条。 */
  missing?: boolean
}

export interface Workspace {
  id: string
  name: string
  description: string
  owner_id: string
  created_at: number
}

export type ChannelKind = 'public' | 'private' | 'dm'

export interface Channel {
  id: string
  workspace_id: string
  name: string
  topic: string
  kind: ChannelKind
  /**
   * 加密频道（M4）：服务端只存密文块与密钥信封，**Agent 不能加入**。
   * 客户端要用频道密钥解密 `encrypted` 块后才能显示正文。
   */
  encrypted: boolean
  member_ids: string[]
  pinned: boolean
  archived: boolean
  created_at: number
  /** 最近一条消息的时间（Unix 毫秒），侧栏排序/相对时间用 */
  last_message_at: number
  /** 频道内消息序号水位 */
  last_seq: number
  /**
   * 归属团队（`null` = 没有归属）。
   *
   * 只是**标签**，不改可见性：私有频道仍然是"谁在 `member_ids` 里谁能看"。
   * 理由见服务端 `model::Channel::team_id`。
   */
  team_id?: string | null
  /**
   * 只读频道：成员能读不能发。
   *
   * 与角色无关的频道级开关（公告、发布说明）。**管理员不受它约束**——否则
   * 公告发错一条就再也改不掉，只能删消息重发。
   */
  readonly?: boolean
}

export type MessageState = 'streaming' | 'final' | 'cancelled' | 'failed' | 'deleted'

export type ToolStatus = 'running' | 'succeeded' | 'failed'

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ReasoningBlock {
  type: 'reasoning'
  text: string
}

export interface ToolBlock {
  type: 'tool'
  call_id: string
  name: string
  input: string
  output?: string | null
  status: ToolStatus
  error?: string | null
}

/** 系统提示（"已加入频道""任务被取消"），弱化渲染，不算发言。 */
export interface NoticeBlock {
  type: 'notice'
  text: string
}

export interface AttachmentBlock {
  type: 'attachment'
  name: string
  url: string
  mime: string
  size: number
}

/**
 * 消息内容是 Block 列表而不是一段字符串：Agent 的产出天然异构
 * （正文 / 思考 / 工具调用），塞进字符串就只能靠魔法分隔符再解析回来。
 */
/**
 * 密文块（M4）。内容是客户端用频道密钥 AES-GCM 加密后的字节，
 * 服务端只搬运不解读。
 */
export interface EncryptedBlock {
  type: 'encrypted'
  /** base64(AES-GCM 密文) */
  ciphertext: string
  /** base64(12 字节 IV) */
  nonce: string
  /** 频道密钥版本（轮换时递增） */
  key_version: number
}

export type Block =
  | TextBlock
  | ReasoningBlock
  | ToolBlock
  | NoticeBlock
  | AttachmentBlock
  | EncryptedBlock

export interface AgentRunMeta {
  agent_id: string
  task_id: string
  model?: string
}

export interface MessageMeta {
  agent_run?: AgentRunMeta
  mentions?: string[]
  /** 客户端乐观插入时的临时 id；`ack` 用它把本地气泡换成服务端消息 */
  client_msg_id?: string | null
}

export interface Message {
  id: string
  channel_id: string
  /** 频道内单调递增序号（本地乐观消息为 0，排序时始终排在服务端消息之后） */
  seq: number
  sender_id: string
  blocks: Block[]
  state: MessageState
  created_at: number
  updated_at: number
  reply_to?: string | null
  meta?: MessageMeta
  /** M2：Agent 触发链深度（0 = 人类发言）。服务端限制 ≤ 3。 */
  depth: number
  /** 最后一次编辑时间；`null`/undefined = 从未编辑。 */
  edited_at?: number | null
  /** 撤回时间（软删：正文被清空、state 变 deleted）。 */
  deleted_at?: number | null
}

export interface ServerInfo {
  name: string
  version: string
  protocol_version: number
}

// ─────────────────────────── HTTP DTO ───────────────────────────

export interface LoginRequest {
  username: string
  password: string
  /** 指定进入哪个工作区；缺省 = 该账号的第一个工作区。 */
  workspace_id?: string
}

export interface LoginResponse {
  token: string
  /**
   * 令牌过期时间。
   *
   * 实测服务端按 **Unix 秒** 签发（auth.rs 的 `now_secs()`），与 protocol.md
   * "所有时间戳是 Unix 毫秒"的约定不一致；UI 只判断"是否已过期"，不参与
   * 毫秒级计算，所以这里保留 number 并记录差异，等协议修订再统一。
   */
  expires_at: number
  me: Member
  /** 该用户名可进入的全部身份（含当前这个）。 */
  workspaces?: WorkspaceMembership[]
}

/** 登录响应里返回的一个身份（同一用户名可属于多个工作区）。 */
export interface WorkspaceMembership {
  workspace: Workspace
  member_id: string
  role: Role
}

export interface BootstrapResponse {
  workspace: Workspace
  me: Member
  channels: Channel[]
  members: Member[]
  server: ServerInfo
}

export interface CreateChannelRequest {
  name: string
  topic?: string
  kind?: ChannelKind
  member_ids?: string[]
  /** M4：加密频道（只允许 private/dm；Agent 不能加入）。 */
  encrypted?: boolean
  /**
   * 归属子组织（可选）：建的时候直接带上，服务端校验「存在且同组织」后一并落库。
   * 缺省 / null = 不归属；单聊忽略。见 `http_channels.rs::create_channel`。
   */
  team_id?: string | null
}

export interface PostMessageRequest {
  blocks?: Block[]
  text?: string
  reply_to?: string | null
  client_msg_id?: string
}

export interface MessagesResponse {
  channel_id: string
  /** 升序 */
  messages: Message[]
  has_more: boolean
}

/** HTTP / WS 错误统一形状；UI 要求原样展示 `message`。 */
// ─────────────────────────── M1-M4 新增 DTO ───────────────────────────

/** 未读汇总（服务端在连接/发消息后主动推）。 */
export interface UnreadCount {
  channel_id: string
  count: number
  /** 第一条未读的 seq（0 = 无未读）；点红点跳转时用。 */
  first_seq: number
}

/** 单频道未读详情。 */
export interface ChannelUnread {
  channel_id: string
  count: number
  first_seq: number
  read_seq: number
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired'

/** 一次工具审批请求（M2）。 */
export interface ApprovalView {
  id: string
  channel_id: string
  message_id?: string | null
  agent_id: string
  tool_name: string
  tool_input: string
  /** Agent 侧的工具调用 id：与消息里 ToolBlock.call_id 对应。 */
  call_id: string
  reason?: string | null
  status: ApprovalStatus
  requested_at: number
  decided_at?: number | null
  decided_by?: string | null
  note?: string | null
}

/** 审计日志条目（M3）。 */
export interface AuditEntry {
  id: number
  actor_id?: string | null
  actor_name?: string | null
  action: string
  target_type?: string | null
  target_id?: string | null
  /** 服务端存的是 JSON 文本解析后的任意结构。 */
  detail?: unknown
  created_at: number
}

/** Webhook 订阅（M3）。`secret` 只在创建时返回明文。 */
export interface WebhookView {
  id: string
  url: string
  events: string[]
  enabled: boolean
  created_at: number
  secret: string
}

/** 附件元信息（M1）。 */
export interface AttachmentView {
  id: string
  filename: string
  mime: string
  size: number
  sha256: string
  created_at: number
  message_id?: string
}

export interface UploadResponse {
  attachment: AttachmentView
  /** 可直接放进 `Block.attachment.url` */
  url: string
}

export interface StorageUsage {
  used_bytes: number
  quota_bytes: number
  max_upload_bytes: number
}

/** Web Push 状态（M4）。 */
export interface VapidView {
  enabled: boolean
  /** base64url 未压缩 P-256 公钥，用于 `pushManager.subscribe({ applicationServerKey })` */
  public_key: string
  subject: string
  subscriptions: number
}

/** E2EE 成员的公开身份（M4）。 */
export interface E2eeIdentity {
  member_id: string
  /** base64url 的 ECDH P-256 公钥（65 字节未压缩） */
  public_key: string
  updated_at: number
}

/** 频道密钥信封。 */
export interface KeyEnvelope {
  member_id: string
  wrapped_key: string
  created_at: number
}

export interface ChannelKeysResponse {
  channel_id: string
  keys: KeyEnvelope[]
  /** 还没有信封的成员（需要一名在线成员补发密钥）。 */
  missing_members: string[]
}

export type CallKind = 'audio' | 'video'
export type CallStateKind = 'ringing' | 'active' | 'ended'

/** 通话（M4）。媒体是 P2P，服务端只转发信令。 */
export interface CallView {
  id: string
  channel_id: string
  initiator_id: string
  kind: CallKind
  state: CallStateKind
  started_at: number
  ended_at?: number | null
  participants: string[]
}

/** 搜索结果项（M1）。 */
export interface SearchHit {
  message: Message
  channel: Channel
}

/** Agent 状态（含在线与活跃任务数）。 */
export interface AgentStatusSummary {
  member: Member
  online: boolean
  active_tasks: number
}

export interface ApiError {
  code: string
  message: string
}

export interface HealthResponse {
  ok: boolean
  clients: number
  agents: number
  tasks: number
  protocol_version: number
}

/**
 * 一次客户端发行（与服务端 `protocol::UpdateRelease` 一一对应）。
 *
 * `sha256` 不是可选项：客户端下载完必须自己校验一遍再执行。TLS 只保护传输
 * 链路，保护不了「服务器上的文件被人换掉」和「下了一半」——而这两件事的后果
 * 都是把一个坏掉的程序装进用户机器。
 */
export interface UpdateRelease {
  version: string
  notes: string
  /** 站内相对路径（`/releases/xxx.exe`）或绝对 URL；`web` 形态为空串 */
  url: string
  size: number
  sha256: string
  pub_date: number
  /** `nsis` | `app` | `appimage` | `deb` | `web` */
  kind: string
}

// ─────────────────────────── 人类客户端 WS：上行帧 ───────────────────────────

export type ClientFrame =
  /**
   * 自报身份：连上后发一次。服务端据此判断要不要推更新。
   *
   * 放在 ClientFrame 里而不是塞进 URL 参数：WS 建连时服务端已经发完 Hello，
   * 那时页面还没跑起来；而版本号要等前端产物加载后才拿得到（它是构建期注入
   * 的常量）。所以"连上之后再报一次"是唯一能拿到最新版本的时机。
   */
  | {
      type: 'client_hello'
      version: string
      platform: string
      arch: string
      flavor: 'desktop' | 'web'
    }
  | { type: 'subscribe'; channel_ids: string[] }
  | { type: 'unsubscribe'; channel_ids: string[] }
  | {
      type: 'send'
      channel_id: string
      blocks?: Block[]
      text?: string
      reply_to?: string | null
      client_msg_id?: string
    }
  | { type: 'edit'; message_id: string; blocks: Block[] }
  | { type: 'cancel'; message_id: string }
  | { type: 'recall'; message_id: string }
  | { type: 'load_more'; channel_id: string; before_seq: number; limit?: number }
  | { type: 'typing'; channel_id: string }
  | { type: 'read'; channel_id: string; seq: number }
  | { type: 'call_start'; channel_id: string; kind: CallKind }
  | { type: 'call_accept'; call_id: string }
  | { type: 'call_signal'; call_id: string; payload: unknown }
  | { type: 'call_end'; call_id: string }
  | { type: 'ping' }

// ─────────────────────────── 人类客户端 WS：下行帧 ───────────────────────────

export type ServerFrame =
  | { type: 'hello'; server: ServerInfo; me: Member }
  | { type: 'snapshot'; workspace: Workspace; channels: Channel[]; members: Member[]; me: Member }
  | { type: 'history'; channel_id: string; messages: Message[]; has_more: boolean }
  | { type: 'message_created'; message: Message }
  | { type: 'message_updated'; message: Message }
  | {
      type: 'block_delta'
      channel_id: string
      message_id: string
      block_index: number
      delta: string
    }
  | { type: 'message_state_changed'; channel_id: string; message_id: string; state: MessageState }
  | { type: 'presence_changed'; member_id: string; presence: Presence }
  | { type: 'agent_activity'; member_id: string; active_tasks: number }
  | { type: 'channel_changed'; channel: Channel }
  | { type: 'typing'; channel_id: string; member_id: string }
  | { type: 'ack'; client_msg_id: string; message_id: string }
  | { type: 'member_changed'; member: Member }
  | { type: 'member_removed'; member_id: string }
  | { type: 'approval_requested'; approval: ApprovalView }
  | { type: 'approval_decided'; approval: ApprovalView }
  | { type: 'unread_summary'; counts: UnreadCount[] }
  | { type: 'call_state'; call: CallView }
  | { type: 'call_signal'; call_id: string; from: string; payload: unknown }
  | { type: 'update_available'; release: UpdateRelease }
  | { type: 'error'; code: string; message: string }
  | { type: 'pong' }

// ─────────────────────────── Agent 网关帧（协议镜像，Web 客户端不消费） ───────────────────────────
// 保留在这里是为了让 types.ts 与 protocol.md 一一对应：后续做 Agent 调试台 /
// 管理端时可以复用，避免再抄一遍协议。

export type AgentInbound =
  | {
      type: 'register'
      token: string
      capabilities?: AgentCapabilities | null
      tools?: AgentTool[] | null
    }
  | { type: 'task_accept'; task_id: string }
  | { type: 'begin'; task_id: string; blocks: Block[] }
  | { type: 'delta'; task_id: string; block_index: number; delta: string }
  | { type: 'push_block'; task_id: string; block: Block }
  | { type: 'set_block'; task_id: string; block_index: number; block: Block }
  | { type: 'end'; task_id: string }
  | { type: 'fail'; task_id: string; error: string }
  | { type: 'send_message'; channel_id: string; blocks: Block[]; reply_to?: string | null }
  | { type: 'typing'; channel_id: string }
  | { type: 'pong' }

export type TriggerKind = 'mention' | 'dm' | 'proactive' | 'manual'

export interface Trigger {
  kind: TriggerKind
  message: Message
  mentioned_by?: string
}

export interface AgentTask {
  task_id: string
  channel: Channel
  trigger: Trigger
  history: Message[]
  instruction: string
}

export type AgentOutbound =
  | { type: 'registered'; me: Member; channels: Channel[]; server: ServerInfo }
  | { type: 'task'; task: AgentTask }
  | { type: 'cancel'; task_id: string }
  | { type: 'message'; message: Message }
  | { type: 'error'; code: string; message: string }
  | { type: 'ping' }

// ═══════════════════════════ 运行时守卫 ═══════════════════════════
// 只做"形状够不够用"的校验：能安全进入渲染层的字段必须存在且类型正确。
// 这些函数是 WS / HTTP 边界上唯一的 `unknown` 出口。

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString)
}

function isPresence(value: unknown): value is Presence {
  return value === 'online' || value === 'away' || value === 'busy' || value === 'offline'
}

function isRole(value: unknown): value is Role {
  return value === 'owner' || value === 'admin' || value === 'member' || value === 'guest'
}

function isMessageState(value: unknown): value is MessageState {
  return (
    value === 'streaming' ||
    value === 'final' ||
    value === 'cancelled' ||
    value === 'failed' ||
    value === 'deleted'
  )
}

function isToolStatus(value: unknown): value is ToolStatus {
  return value === 'running' || value === 'succeeded' || value === 'failed'
}

function isChannelKind(value: unknown): value is ChannelKind {
  return value === 'public' || value === 'private' || value === 'dm'
}

function isCapabilities(value: unknown): value is AgentCapabilities {
  if (!isRecord(value)) return false
  return (
    isBoolean(value.streaming) &&
    isBoolean(value.reasoning) &&
    isBoolean(value.tool_calls) &&
    isBoolean(value.multi_turn) &&
    isBoolean(value.proactive)
  )
}

function isAgentTool(value: unknown): value is AgentTool {
  if (!isRecord(value)) return false
  return (
    isString(value.name) &&
    isString(value.description) &&
    isBoolean(value.requires_approval)
  )
}

function isAgentProfile(value: unknown): value is AgentProfile {
  if (!isRecord(value)) return false
  return (
    isString(value.description) &&
    (value.model === undefined || value.model === null || isString(value.model)) &&
    isCapabilities(value.capabilities) &&
    Array.isArray(value.tools) &&
    value.tools.every(isAgentTool) &&
    isStringArray(value.subscriptions)
  )
}

export function isMember(value: unknown): value is Member {
  if (!isRecord(value)) return false
  return (
    isString(value.id) &&
    isString(value.username) &&
    isString(value.display_name) &&
    (value.kind === 'human' || value.kind === 'agent') &&
    isPresence(value.presence) &&
    isNumber(value.created_at) &&
    // role / workspace_id / disabled 是 M3 新增；守卫保持宽松以兼容
    // "服务端还没升级"的场景，缺省由 store 兜底成 member / 空串 / false。
    (value.role === undefined || isRole(value.role)) &&
    (value.workspace_id === undefined || isString(value.workspace_id)) &&
    (value.disabled === undefined || isBoolean(value.disabled)) &&
    (value.agent === undefined || value.agent === null || isAgentProfile(value.agent))
  )
}

export function isChannel(value: unknown): value is Channel {
  if (!isRecord(value)) return false
  return (
    isString(value.id) &&
    (value.encrypted === undefined || isBoolean(value.encrypted)) &&
    (value.workspace_id === undefined || isString(value.workspace_id)) &&
    isString(value.name) &&
    isString(value.topic) &&
    isChannelKind(value.kind) &&
    isStringArray(value.member_ids) &&
    isBoolean(value.pinned) &&
    isBoolean(value.archived) &&
    isNumber(value.created_at) &&
    isNumber(value.last_message_at) &&
    isNumber(value.last_seq)
  )
}

function isWorkspace(value: unknown): value is Workspace {
  if (!isRecord(value)) return false
  return (
    isString(value.id) &&
    isString(value.name) &&
    isString(value.owner_id) &&
    isNumber(value.created_at)
  )
}

export function isUpdateRelease(value: unknown): value is UpdateRelease {
  if (!isRecord(value)) return false
  return (
    isString(value.version) &&
    isString(value.url) &&
    isNumber(value.size) &&
    isString(value.sha256) &&
    isNumber(value.pub_date) &&
    isString(value.kind) &&
    // notes 是纯文本，服务端允许空串
    (value.notes === undefined || isString(value.notes))
  )
}

function isServerInfo(value: unknown): value is ServerInfo {
  if (!isRecord(value)) return false
  return (
    isString(value.name) &&
    isString(value.version) &&
    isNumber(value.protocol_version)
  )
}

export function isBlock(value: unknown): value is Block {
  if (!isRecord(value)) return false
  switch (value.type) {
    case 'text':
    case 'reasoning':
    case 'notice':
      return isString(value.text)
    case 'tool':
      return (
        isString(value.call_id) &&
        isString(value.name) &&
        (value.input === undefined || isString(value.input)) &&
        isToolStatus(value.status) &&
        (value.output === undefined || value.output === null || isString(value.output)) &&
        (value.error === undefined || value.error === null || isString(value.error))
      )
    case 'attachment':
      return (
        isString(value.name) &&
        isString(value.url) &&
        (value.mime === undefined || isString(value.mime)) &&
        (value.size === undefined || isNumber(value.size))
      )
    // M4 密文块：少认识一种块类型会让**整条 history 帧**被脏帧守卫丢掉
    // （守卫是 all-or-nothing），症状是"加密频道一条消息都不显示"。
    case 'encrypted':
      return (
        isString(value.ciphertext) &&
        isString(value.nonce) &&
        isNumber(value.key_version)
      )
    default:
      return false
  }
}

function isMessageMeta(value: unknown): value is MessageMeta {
  if (!isRecord(value)) return false
  return (
    (value.agent_run === undefined ||
      value.agent_run === null ||
      (isRecord(value.agent_run) &&
        isString(value.agent_run.agent_id) &&
        isString(value.agent_run.task_id))) &&
    (value.mentions === undefined || value.mentions === null || isStringArray(value.mentions)) &&
    (value.client_msg_id === undefined ||
      value.client_msg_id === null ||
      isString(value.client_msg_id))
  )
}

export function isMessage(value: unknown): value is Message {
  if (!isRecord(value)) return false
  return (
    isString(value.id) &&
    isString(value.channel_id) &&
    isNumber(value.seq) &&
    isString(value.sender_id) &&
    Array.isArray(value.blocks) &&
    value.blocks.every(isBlock) &&
    isMessageState(value.state) &&
    isNumber(value.created_at) &&
    isNumber(value.updated_at) &&
    (value.depth === undefined || isNumber(value.depth)) &&
    (value.edited_at === undefined || value.edited_at === null || isNumber(value.edited_at)) &&
    (value.deleted_at === undefined || value.deleted_at === null || isNumber(value.deleted_at)) &&
    (value.reply_to === undefined || value.reply_to === null || isString(value.reply_to)) &&
    (value.meta === undefined || isMessageMeta(value.meta))
  )
}

export function isApiError(value: unknown): value is ApiError {
  return isRecord(value) && isString(value.code) && isString(value.message)
}

/**
 * WS 下行帧守卫：按 `type` 分派，保证每个变体的关键字段可用。
 * 只在边界调用一次，领域代码之后就能信任类型。
 */
export function isUnreadCount(value: unknown): value is UnreadCount {
  return isRecord(value) && isString(value.channel_id) && isNumber(value.count) && isNumber(value.first_seq)
}

export function isApprovalView(value: unknown): value is ApprovalView {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.channel_id) &&
    isString(value.agent_id) &&
    isString(value.tool_name) &&
    isString(value.tool_input) &&
    isString(value.call_id) &&
    isString(value.status) &&
    isNumber(value.requested_at)
  )
}

export function isCallView(value: unknown): value is CallView {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.channel_id) &&
    isString(value.initiator_id) &&
    isString(value.kind) &&
    isString(value.state) &&
    isNumber(value.started_at) &&
    Array.isArray(value.participants)
  )
}

export function isServerFrame(value: unknown): value is ServerFrame {
  if (!isRecord(value) || !isString(value.type)) return false
  switch (value.type) {
    case 'hello':
      return isServerInfo(value.server) && isMember(value.me)
    case 'snapshot':
      return (
        isWorkspace(value.workspace) &&
        Array.isArray(value.channels) &&
        value.channels.every(isChannel) &&
        Array.isArray(value.members) &&
        value.members.every(isMember) &&
        isMember(value.me)
      )
    case 'history':
      return (
        isString(value.channel_id) &&
        Array.isArray(value.messages) &&
        value.messages.every(isMessage) &&
        isBoolean(value.has_more)
      )
    case 'message_created':
    case 'message_updated':
      return isMessage(value.message)
    case 'block_delta':
      return (
        isString(value.channel_id) &&
        isString(value.message_id) &&
        isNumber(value.block_index) &&
        isString(value.delta)
      )
    case 'message_state_changed':
      return (
        isString(value.channel_id) && isString(value.message_id) && isMessageState(value.state)
      )
    case 'presence_changed':
      return isString(value.member_id) && isPresence(value.presence)
    case 'agent_activity':
      return isString(value.member_id) && isNumber(value.active_tasks)
    case 'channel_changed':
      return isChannel(value.channel)
    case 'typing':
      return isString(value.channel_id) && isString(value.member_id)
    case 'ack':
      return isString(value.client_msg_id) && isString(value.message_id)
    case 'member_changed':
      return isMember(value.member)
    case 'member_removed':
      return isString(value.member_id)
    case 'approval_requested':
    case 'approval_decided':
      return isApprovalView(value.approval)
    case 'unread_summary':
      return Array.isArray(value.counts) && value.counts.every(isUnreadCount)
    case 'call_state':
      return isCallView(value.call)
    case 'call_signal':
      return isString(value.call_id) && isString(value.from) && 'payload' in value
    case 'update_available':
      return isUpdateRelease(value.release)
    case 'error':
      return isString(value.code) && isString(value.message)
    case 'pong':
      return true
    default:
      return false
  }
}
