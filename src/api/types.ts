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
export interface Member {
  id: string
  username: string
  display_name: string
  kind: MemberKind
  presence: Presence
  avatar?: string | null
  title?: string | null
  created_at: number
  agent?: AgentProfile | null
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
  name: string
  topic: string
  kind: ChannelKind
  member_ids: string[]
  pinned: boolean
  archived: boolean
  created_at: number
  /** 最近一条消息的时间（Unix 毫秒），侧栏排序/相对时间用 */
  last_message_at: number
  /** 频道内消息序号水位 */
  last_seq: number
}

export type MessageState = 'streaming' | 'final' | 'cancelled' | 'failed'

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
export type Block = TextBlock | ReasoningBlock | ToolBlock | NoticeBlock | AttachmentBlock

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
export interface ApiError {
  code: string
  message: string
}

export interface AgentStatus {
  member: Member
  online: boolean
  active_tasks: number
}

export interface HealthResponse {
  ok: boolean
  clients: number
  agents: number
  tasks: number
  protocol_version: number
}

// ─────────────────────────── 人类客户端 WS：上行帧 ───────────────────────────

export type ClientFrame =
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
  | { type: 'typing'; channel_id: string }
  | { type: 'read'; channel_id: string; seq: number }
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

function isMessageState(value: unknown): value is MessageState {
  return (
    value === 'streaming' || value === 'final' || value === 'cancelled' || value === 'failed'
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
    (value.agent === undefined || value.agent === null || isAgentProfile(value.agent))
  )
}

export function isChannel(value: unknown): value is Channel {
  if (!isRecord(value)) return false
  return (
    isString(value.id) &&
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
    case 'error':
      return isString(value.code) && isString(value.message)
    case 'pong':
      return true
    default:
      return false
  }
}
