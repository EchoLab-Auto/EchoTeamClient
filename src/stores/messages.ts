/**
 * 按频道缓存消息，并应用 WS 增量。
 *
 * 为什么消息按频道分桶：
 * - `history` / `block_delta` / `message_state_changed` 都带 channel_id，
 *   分桶后应用增量是 O(该频道消息数)，不会随工作区总消息量变慢；
 * - 切换频道不需要重新请求，直接读桶即可。
 *
 * 乐观发送的数据流（协议 §2 "前端渲染约定"）：
 *   addLocalMessage → 本地消息 id = `local:<client_msg_id>`、seq = 0
 *   → message_created（服务端消息的 meta.client_msg_id 与本地相同）→ 原位替换
 *   → ack（兜底：把还没被替换的本地 id 改成服务端 id）
 * 两条路径都做，是因为服务端广播与 ack 的先后顺序不保证。
 */

import { reactive } from 'vue'
import type { Block, Message, MessageState } from '../api/types'

export type DeliveryState = 'sending' | 'failed'

interface MessagesState {
  byChannel: Record<string, Message[]>
  hasMore: Record<string, boolean>
  /** client_msg_id → 投递状态；收到 ack / message_created 后删除 */
  delivery: Record<string, DeliveryState>
  /** 内容版本号：任何变更 +1。吸底滚动用它当 watchSource（无需深监听大数组） */
  revision: number
}

export const messageState = reactive<MessagesState>({
  byChannel: {},
  hasMore: {},
  delivery: {},
  revision: 0,
})

/** 回复目标：ComposerBar 上方的"回复某某"小条从这里取。 */
export interface ReplyTarget {
  /** 被回复的消息 id（发消息时作为 `reply_to`） */
  messageId: string
  /** 展示用的作者名 */
  senderName: string
  /** 引用条里的一行摘要 */
  preview: string
}

interface MessageUiState {
  /** 当前正在回复的消息；null = 不回复 */
  replyTo: ReplyTarget | null
  /** 正在编辑的消息 id；null = 编辑弹窗关闭 */
  editingId: string | null
  /** 正在查看的线程根消息 id；null = 线程面板关闭 */
  threadRootId: string | null
  /** 搜索命中需要短暂高亮的消息 id（AppShell 负责滚动与闪烁） */
  highlightId: string | null
  /** 线程根消息 id → 已知回复数（"查看线程 (N)" 用） */
  replyCount: Record<string, number>
  /**
   * 哪条消息的操作条（复制/回复/线程/编辑/撤回）是展开的；null = 都收起。
   *
   * 为什么放在 store 而不是 MessageRow 的 `<script setup>` 里：那是**每个实例
   * 一份**的局部状态。写在那边的话"全局只允许一条展开"根本不成立——点开 A
   * 再点 B，A 的浮层不会收起（两条消息各有各的 ref）。
   *
   * 手机上这个状态是操作条的唯一入口（没有 hover）；桌面同时支持 hover。
   */
  actionsOpenId: string | null
}

/**
 * 跨组件的消息交互状态（回复 / 编辑 / 线程 / 高亮）。
 *
 * 为什么放在 store 而不是组件事件：MessageRow 由 MessageList 直接渲染、
 * 中间不转发 emit，对话框与输入条又都挂在 AppShell 上——只有一份共享状态
 * 能让"点消息上的按钮 → 别处弹窗/输入条反应"这条链路成立。
 */
export const messageUi = reactive<MessageUiState>({
  replyTo: null,
  editingId: null,
  threadRootId: null,
  highlightId: null,
  replyCount: {},
  actionsOpenId: null,
})

/** 稳定的空数组：避免每次渲染都创建新引用导致子组件无谓更新。 */
const EMPTY_MESSAGES: Message[] = []

export function messagesOf(channelId: string): Message[] {
  return messageState.byChannel[channelId] ?? EMPTY_MESSAGES
}

// ─────────────────────────── 消息交互状态的操作入口 ───────────────────────────

/** 收起消息操作条。切频道、打开弹窗时顺手调一次，避免它挂在屏幕外。 */
export function closeMessageActions(): void {
  messageUi.actionsOpenId = null
}

export function setReplyTo(target: ReplyTarget | null): void {
  messageUi.replyTo = target
}

export function clearReplyTo(): void {
  messageUi.replyTo = null
}

export function openEditor(messageId: string): void {
  messageUi.editingId = messageId
}

export function closeEditor(): void {
  messageUi.editingId = null
}

export function openThread(rootMessageId: string): void {
  messageUi.threadRootId = rootMessageId
}

export function closeThread(): void {
  messageUi.threadRootId = null
}

/** 搜索命中后短暂高亮：给 AppShell 的滚动逻辑用，2.4s 后由 UI 自动清掉。 */
export function flashMessage(messageId: string | null): void {
  messageUi.highlightId = messageId
}

export function replyCountOf(messageId: string): number {
  return messageUi.replyCount[messageId] ?? 0
}

/**
 * 已经统计过的回复（去重键，见 `replyKeyOf`）。
 *
 * 同一条回复会经过多个入口进入 store（history 帧、message_created、重连后
 * 的重复补发、我们自己乐观插入再被服务端回声替换），必须去重，
 * 否则"查看线程 (N)"的 N 会随着每次重连一路涨上去。
 */
const countedReplies = new Set<string>()

/**
 * 去重键优先用 `client_msg_id`：本地乐观消息的 id 是 `local:<cid>`，
 * 服务端回声的 id 是 `msg_xxx`，只有 `client_msg_id` 能证明"这两条是同一条"。
 * 只用 id 的话，自己发的线程回复会被算两次（本地一次、回声一次）。
 */
function replyKeyOf(message: Message): string {
  const clientMsgId = message.meta?.client_msg_id
  if (clientMsgId !== null && clientMsgId !== undefined && clientMsgId !== '') {
    return `cid:${clientMsgId}`
  }
  return `id:${message.id}`
}

function noteReply(message: Message): void {
  const parentId = message.reply_to
  if (parentId === null || parentId === undefined || parentId === '') return
  const key = replyKeyOf(message)
  if (countedReplies.has(key)) return
  countedReplies.add(key)
  messageUi.replyCount[parentId] = (messageUi.replyCount[parentId] ?? 0) + 1
}

/** 本地乐观消息的 id 前缀：seq = 0，永远排在服务端消息之后。 */
const LOCAL_PREFIX = 'local:'

/**
 * 生成一条乐观消息的 `client_msg_id`。
 *
 * 服务端回声（`message_created` 的 `meta.client_msg_id`）与 `ack` 都靠它把
 * 本地气泡对上服务端消息，所以 ComposerBar 与 ThreadPanel 用的是同一套格式：
 * 时间戳保证大体有序，随机后缀避免同一毫秒内两次发送撞车。
 */
export function newClientMsgId(): string {
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function isLocalMessage(message: Message): boolean {
  return message.id.startsWith(LOCAL_PREFIX)
}

function touch(): void {
  messageState.revision += 1
}

function ensureList(channelId: string): Message[] {
  const existing = messageState.byChannel[channelId]
  if (existing !== undefined) return existing
  const list: Message[] = []
  messageState.byChannel[channelId] = list
  return list
}

function findMessage(channelId: string, messageId: string): Message | undefined {
  return messagesOf(channelId).find(message => message.id === messageId)
}

/**
 * 按 seq 插入。本地消息（seq=0）插到"本地段"的最前面，服务端消息插到
 * 第一条 seq 更大的消息之前——历史补发、乱序广播都能得到稳定的升序。
 */
function insertBySeq(list: Message[], message: Message): void {
  let index = list.length
  for (let i = 0; i < list.length; i += 1) {
    const candidate = list[i]
    if (candidate === undefined) continue
    if (isLocalMessage(candidate)) {
      index = i
      break
    }
    if (candidate.seq > message.seq) {
      index = i
      break
    }
  }
  list.splice(index, 0, message)
}

/**
 * 新增或替换一条消息（`message_created` / `message_updated` / `history` 共用）。
 *
 * 替换而不是追加：流式生成期间服务端会多次发 `message_updated`（工具状态、
 * 整体换块），同一条消息在列表里必须始终只有一个节点，否则会出现"重复气泡"。
 */
export function upsertMessage(message: Message): void {
  const list = ensureList(message.channel_id)
  const clientMsgId = message.meta?.client_msg_id ?? null
  const existingIndex = list.findIndex(
    item =>
      item.id === message.id ||
      (clientMsgId !== null && item.meta?.client_msg_id === clientMsgId)
  )

  if (existingIndex >= 0) {
    const existing = list[existingIndex]
    // 历史补发可能比本地已应用的增量更旧（重连时）：保留本地更新的一份。
    // 本地乐观消息必须无条件替换成服务端版本。
    if (
      existing !== undefined &&
      !isLocalMessage(existing) &&
      message.updated_at < existing.updated_at
    ) {
      return
    }
    list.splice(existingIndex, 1, message)
  } else {
    insertBySeq(list, message)
  }

  if (clientMsgId !== null) delete messageState.delivery[clientMsgId]
  // 线程角标依赖"这条消息是不是某条消息的回复"，所有入口都在这里汇合，统一记账
  noteReply(message)
  touch()
}

/**
 * 订阅补发的历史（`history` 帧）。逐条 upsert：重连后重复收到同一段历史时，
 * 已有消息被原位替换，不会产生重复；更早的消息按 seq 自动落到前面。
 */
export function setHistory(channelId: string, messages: Message[], hasMore: boolean): void {
  ensureList(channelId)
  for (const message of messages) upsertMessage(message)
  messageState.hasMore[channelId] = hasMore
  touch()
}

/** `block_delta`：把增量追加到目标块的 text（reasoning/notice 同样处理）。 */
export function applyDelta(
  channelId: string,
  messageId: string,
  blockIndex: number,
  delta: string
): void {
  const message = findMessage(channelId, messageId)
  if (message === undefined) return
  const block = message.blocks[blockIndex]
  if (block === undefined) return
  switch (block.type) {
    case 'text':
    case 'reasoning':
    case 'notice':
      block.text += delta
      break
    default:
      // 工具/附件块没有可追加的文本，协议里也不会对其发 delta
      return
  }
  touch()
}

/** `message_state_changed`：只改状态，不重建消息（保持节点身份与滚动位置）。 */
export function applyState(channelId: string, messageId: string, state: MessageState): void {
  const message = findMessage(channelId, messageId)
  if (message === undefined) return
  message.state = state
  touch()
}

/**
 * `ack`：客户端临时 id → 服务端 id。
 *
 * 正常情况下 `message_created` 已经用 client_msg_id 替换了本地气泡，这里
 * 只是兜底（广播比 ack 慢时，先把 id 换成权威值，避免后续 delta 找不到目标）。
 */
export function applyAck(clientMsgId: string, messageId: string): void {
  for (const list of Object.values(messageState.byChannel)) {
    const message = list.find(item => item.meta?.client_msg_id === clientMsgId)
    if (message !== undefined) {
      message.id = messageId
      delete messageState.delivery[clientMsgId]
      touch()
      return
    }
  }
  // 本地气泡已经不存在（例如频道被切换后重新拉取），只需清掉投递标记
  delete messageState.delivery[clientMsgId]
}

export interface LocalMessageInput {
  channelId: string
  senderId: string
  text: string
  clientMsgId: string
  /**
   * 完整的待发块（正文 + 附件）。
   * 带附件时必须给：附件块没法用 `text` 表达，只拿 text 会渲染出一条没有附件的假气泡。
   */
  blocks?: Block[]
  /** 回复目标：乐观气泡也要带引用关系，否则线程角标要等服务端回声才出现 */
  replyTo?: string | null
}

/** 乐观插入：立即上屏，网络失败时由 `markSendFailed` 打上失败标记。 */
export function addLocalMessage(input: LocalMessageInput): Message {
  const now = Date.now()
  const blocks: Block[] =
    input.blocks !== undefined && input.blocks.length > 0
      ? input.blocks
      : input.text === ''
        ? []
        : [{ type: 'text', text: input.text }]
  const message: Message = {
    id: LOCAL_PREFIX + input.clientMsgId,
    channel_id: input.channelId,
    seq: 0,
    sender_id: input.senderId,
    blocks,
    // 本地消息没有"生成中"的概念：失败由 delivery 单独表达
    state: 'final',
    created_at: now,
    updated_at: now,
    reply_to: input.replyTo ?? null,
    meta: { client_msg_id: input.clientMsgId },
    // 本地气泡不参与 Agent 触发链计算，depth 固定 0
    depth: 0,
  }
  const list = ensureList(input.channelId)
  list.push(message)
  messageState.delivery[input.clientMsgId] = 'sending'
  touch()
  return message
}

export function markSendFailed(clientMsgId: string): void {
  messageState.delivery[clientMsgId] = 'failed'
  touch()
}

export function deliveryOf(message: Message): DeliveryState | undefined {
  const clientMsgId = message.meta?.client_msg_id
  if (clientMsgId === undefined || clientMsgId === null) return undefined
  return messageState.delivery[clientMsgId]
}

/** 当前频道里最后一条仍在流式生成的消息（"停止"按钮的取消目标）。 */
export function lastStreamingMessage(channelId: string): Message | undefined {
  const list = messagesOf(channelId)
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i]
    if (message !== undefined && message.state === 'streaming') return message
  }
  return undefined
}

/**
 * 展示用块：EchoTeam 是「像 QQ 一样的输入 / 输出口」，思考过程（reasoning）与
 * 工具调用（tool）属于 Agent 的内部过程，不进聊天界面。
 *
 * 只在渲染层过滤——数据仍然原样保留（编辑、线程、协议、审计都不受影响）。
 */
export function visibleBlocks(blocks: Block[]): Block[] {
  return blocks.filter(block => block.type !== 'reasoning' && block.type !== 'tool')
}

/** 这条消息在界面上是否还有可显示的内容（被过滤掉的内部过程块不算）。 */
export function hasVisibleContent(blocks: Block[]): boolean {
  return blocks.some(block => block.type !== 'reasoning' && block.type !== 'tool')
}

/** 消息的纯文本（复制按钮 / aria）：只取正文与提示，思考过程、工具、附件不进入正文。 */
export function messagePlainText(message: Message): string {
  const parts: string[] = []
  for (const block of message.blocks) {
    if (block.type === 'text' || block.type === 'notice') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/** 判断一条消息是否只由 notice 组成：是的话按系统提示行渲染，不套气泡。 */
export function isNoticeOnly(blocks: Block[]): boolean {
  return blocks.length > 0 && blocks.every(block => block.type === 'notice')
}

export function resetMessages(): void {
  messageState.byChannel = {}
  messageState.hasMore = {}
  messageState.delivery = {}
  messageState.revision += 1
  // 交互状态也属于"消息域"：换工作区后不能把上一条线程/编辑目标带过去
  messageUi.replyTo = null
  messageUi.editingId = null
  messageUi.threadRootId = null
  messageUi.highlightId = null
  messageUi.replyCount = {}
  countedReplies.clear()
}
