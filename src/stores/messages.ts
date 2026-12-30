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
 *   ACK 只补服务端 id；广播或 history 给出正式 seq 后再归并排序。
 */

import { reactive } from 'vue'
import type { Block, Message, MessageState } from '../api/types'

import type { Outbox } from './outbox'

export type DeliveryState = 'sending' | 'failed' | 'review'

interface MessagesState {
  byChannel: Record<string, Message[]>
  hasMore: Record<string, boolean>
  /** (channel_id, sender_id, client_msg_id) → 投递状态 */
  delivery: Record<string, DeliveryState>
  /** 内容版本号：任何变更 +1。吸底滚动用它当 watchSource（无需深监听大数组） */
  storageFailed: boolean
  revision: number
}

export const messageState = reactive<MessagesState>({
  byChannel: {},
  hasMore: {},
  delivery: {},
  storageFailed: false,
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

export function replyCountOf(messageId: string): number {
  return messageUi.replyCount[messageId] ?? 0
}

function deliveryKey(message: Message): string {
  return JSON.stringify([message.channel_id, message.sender_id, message.meta?.client_msg_id])
}

function sameClientMessage(a: Message, b: Message): boolean {
  const cid = a.meta?.client_msg_id
  return !!cid && cid === b.meta?.client_msg_id &&
    a.channel_id === b.channel_id && a.sender_id === b.sender_id
}

/** 只统计已落库的回复，让 ThreadPanel 在正式消息到达时刷新。 */
function adjustReply(message: Message, delta: 1 | -1): void {
  const parent = message.reply_to
  if (!parent || message.seq === 0) return
  const count = (messageUi.replyCount[parent] ?? 0) + delta
  if (count > 0) messageUi.replyCount[parent] = count
  else delete messageUi.replyCount[parent]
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

/** 正式消息按 seq 升序；包括已 ACK 的占位符在内，所有 seq=0 消息稳定留在末尾。 */
function insertBySeq(list: Message[], message: Message): void {
  const index = message.seq > 0
    ? list.findIndex(item => item.seq === 0 || item.seq > message.seq)
    : -1
  if (index < 0) list.push(message)
  else list.splice(index, 0, message)
}

/**
 * 新增或替换一条消息（`message_created` / `message_updated` / `history` 共用）。
 *
 * 替换而不是追加：流式生成期间服务端会多次发 `message_updated`（工具状态、
 * 整体换块），同一条消息在列表里必须始终只有一个节点，否则会出现"重复气泡"。
 */
export function upsertMessage(message: Message): void {
  const list = ensureList(message.channel_id)
  // ACK 可能已改写 id，但 seq=0 仍是占位符，不能用客户端时钟拒绝正式消息。
  const matches = list.filter(item => {
    if (item.sender_id !== message.sender_id) return false
    if (sameClientMessage(item, message)) return true
    // 只有正式 id（含 ACK 补上的 id）才能在缺少 cid 时关联。
    return item.id === message.id && !item.id.startsWith(LOCAL_PREFIX) &&
      (item.seq > 0 || !item.meta?.client_msg_id || !message.meta?.client_msg_id)
  })
  let merged = message
  for (const item of matches) {
    if (item.seq > 0 && (merged.seq <= 0 || item.updated_at > merged.updated_at)) merged = item
  }
  if (matches.length === 1 && merged !== message) return
  const cid = merged.meta?.client_msg_id || message.meta?.client_msg_id ||
    matches.find(item => item.meta?.client_msg_id)?.meta?.client_msg_id
  if (cid && !merged.meta?.client_msg_id) {
    merged = { ...merged, meta: { ...merged.meta, client_msg_id: cid } }
  }
  for (const item of matches) {
    list.splice(list.indexOf(item), 1)
    adjustReply(item, -1)
    if (merged.seq > 0 && item.seq === 0) confirmLocal(item)
  }
  insertBySeq(list, merged)
  adjustReply(merged, 1)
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
interface HistoryWindow {
  anchor: number
  before: number
  pages: number
  waiting: boolean
  older: boolean
}

// subscribe 和 load_more 共用 history，没有请求 ID；每频道只允许一个在途游标。
const windows = new Map<string, HistoryWindow>()

function latestSeq(channelId: string): number {
  const list = messagesOf(channelId)
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].seq > 0) return list[i].seq
  }
  return 0
}

export function beginHistory(channelId: string): void {
  // 再次断线不能把已合入的尾页当作连续水位。
  const previous = windows.get(channelId)
  windows.set(channelId, {
    anchor: previous?.anchor ?? latestSeq(channelId),
    older: previous?.older ?? messageState.hasMore[channelId] ?? false,
    before: Infinity, pages: 0, waiting: true,
  })
}

export function pauseHistory(channelId: string): void {
  const page = windows.get(channelId)
  if (page) page.waiting = false
}

// markRead 即使传旧 seq 也会清空本地未读数，缺口期间必须完全跳过。
export function readableSeq(channelId: string): number {
  return windows.has(channelId) ? 0 : latestSeq(channelId)
}

export function receiveHistory(
  channelId: string, messages: Message[], hasMore: boolean,
  request: (before: number, limit: number) => boolean,
): void {
  const page = windows.get(channelId)
  if (!page?.waiting) return
  const valid = messages.filter(m => m.channel_id === channelId && Number.isSafeInteger(m.seq) && m.seq > 0)
  const fresh = valid.filter(m => m.seq < page.before)
  // 重发/乱序的尾页不能触发第二个请求，也不能结束真正的在途请求。
  if (valid.length && !fresh.length) return
  page.waiting = false
  if (valid.length !== messages.length || (!fresh.length && (hasMore || page.anchor > 0))) return
  const min = fresh.reduce((seq, m) => Math.min(seq, m.seq), Infinity)
  const gap = page.anchor > 0 && min > page.anchor + 1
  // hasMore 描述整个缓存最早端，而不是本次补洞页的前端。
  const older = page.anchor > 0 && min > (messagesOf(channelId)[0]?.seq ?? 0)
    ? page.older : hasMore
  setHistory(channelId, fresh, older)
  if (!gap) {
    windows.delete(channelId)
    return
  }
  // 异常耗尽、发送失败或达到上限：保持未读保护，下一次订阅从原基线重试。
  if (!hasMore || ++page.pages > 100) return
  page.before = min
  page.waiting = request(min, Math.min(100, min - page.anchor - 1))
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

/** 旧协议 ACK 不含频道。只接受唯一的未确认本地气泡，歧义时等广播。 */
function pendingMessage(cid: string, senderId?: string, channelId?: string): Message | undefined {
  if (!cid) return undefined
  let result: Message | undefined
  for (const list of Object.values(messageState.byChannel)) {
    for (const item of list) {
      if (item.seq !== 0 || item.meta?.client_msg_id !== cid || !deliveryOf(item)) continue
      if (senderId !== undefined && item.sender_id !== senderId) continue
      if (channelId !== undefined && item.channel_id !== channelId) continue
      if (result) return undefined
      result = item
    }
  }
  return result
}

export function applyAck(clientMsgId: string, messageId: string, senderId?: string): void {
  if (!clientMsgId || !messageId) return
  const pending = pendingMessage(clientMsgId, senderId)
  if (!pending) return
  for (const list of Object.values(messageState.byChannel)) {
    const known = list.find(item => item.id === messageId)
    if (!known) continue
    // 无 cid 的历史可能先到；已知 id 属于别的发送者或频道时不能认领。
    if (known.seq > 0 && known.channel_id === pending.channel_id &&
        known.sender_id === pending.sender_id && !known.meta?.client_msg_id) {
      upsertMessage({ ...known, meta: { ...known.meta, client_msg_id: clientMsgId } })
    }
    return
  }
  pending.id = messageId
  confirmLocal(pending)
  touch()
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
  const existing = list.find(item => sameClientMessage(item, message))
  if (existing) return existing
  if (list.some(item => item.id === message.id)) message.id += `:${input.senderId}`
  list.push(message)
  messageState.delivery[deliveryKey(message)] = 'sending'
  touch()
  return message
}

export function markSendFailed(clientMsgId: string, channelId?: string, senderId?: string): void {
  const pending = pendingMessage(clientMsgId, senderId, channelId)
  if (!pending) return
  messageState.delivery[deliveryKey(pending)] = 'failed'
  touch()
}

export function deliveryOf(message: Message): DeliveryState | undefined {
  if (message.seq > 0 || !message.meta?.client_msg_id) return undefined
  return messageState.delivery[deliveryKey(message)]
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

// 不依赖 session / WS：恢复路径没有发送能力。对象身份也是异步操作的代际标识。
let active: Outbox | undefined
export function currentOutbox() { return active }

function confirmLocal(message: Message): void {
  if (!deliveryOf(message)) return
  delete messageState.delivery[deliveryKey(message)]
  const box = active
  if (box && box.user === message.sender_id) {
    void box.remove(message).catch(() => {
      if (active === box) messageState.storageFailed = true
    })
  }
}

/** 仅用户发送入口调用；先等事务提交，再允许调用方发 WS。 */
export async function stageLocal(input: LocalMessageInput, encrypted: boolean, box: Outbox | undefined) {
  if (!box || active !== box || box.user !== input.senderId) return false
  if (messagesOf(input.channelId).some(m => m.sender_id === input.senderId &&
      m.meta?.client_msg_id === input.clientMsgId)) return false
  const message = addLocalMessage(input)
  if (deliveryOf(message) !== 'sending') return false
  try { await box.put(message, encrypted) }
  catch { if (active === box) messageState.storageFailed = true }
  return active === box && deliveryOf(message) === 'sending'
}

export async function restoreOutbox(box: Outbox, channelEncryption: (id: string) => boolean | undefined,
  valid: (value: unknown) => value is Message) {
  if (active && active !== box) resetMessages()
  active = box
  try {
    const rows = await box.load()
    if (active !== box) return
    const restored: Message[] = []
    for (const value of rows) {
      if (!value || typeof value !== 'object') continue
      const row = value as Record<string, unknown>
      if (row.sender_id !== box.user || typeof row.cid !== 'string' || !row.cid ||
          typeof row.channel_id !== 'string' || typeof row.encrypted !== 'boolean' ||
          row.encrypted !== channelEncryption(row.channel_id) || !Array.isArray(row.blocks)) continue
      const message = { id: LOCAL_PREFIX + row.cid, seq: 0, sender_id: box.user,
        channel_id: row.channel_id, meta: { client_msg_id: row.cid }, depth: 0,
        state: 'final', created_at: row.created_at, updated_at: row.created_at, reply_to: row.reply_to,
        blocks: row.blocks.length ? row.blocks : [{ type: 'notice', text: '附件内容未缓存，待核对' }] }
      if (!valid(message) || (row.encrypted && row.blocks.some(b => b.type !== 'encrypted'))) continue
      restored.push(message)
    }
    for (const message of restored.sort((a, b) => a.created_at - b.created_at)) {
      const list = ensureList(message.channel_id)
      const existing = list.find(m => sameClientMessage(m, message))
      if (existing) {
        if (!deliveryOf(existing)) await box.remove(message)
        if (active !== box) return
        continue
      }
      list.push(message)
      messageState.delivery[deliveryKey(message)] = 'review'
      touch()
    }
  } catch { if (active === box) messageState.storageFailed = true }
}

export function resetMessages(): void {
  active = undefined
  messageState.storageFailed = false
  windows.clear()
  messageState.byChannel = {}
  messageState.hasMore = {}
  messageState.delivery = {}
  messageState.revision += 1
  // 交互状态也属于"消息域"：换工作区后不能把上一条线程/编辑目标带过去
  messageUi.replyTo = null
  messageUi.editingId = null
  messageUi.threadRootId = null
  messageUi.replyCount = {}
  closeMessageActions()
}
