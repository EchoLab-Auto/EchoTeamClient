/**
 * 未读红点：`unread_summary` 是唯一权威，本地只在"确实读了"时做乐观清零。
 *
 * 为什么要有本地清零这一层：
 * - `read` 是上行帧，服务端处理完才会回推新的 `unread_summary`。中间这段
 *   RTT 里如果只等服务端，用户点进频道后红点会"闪一下才消失"，观感很差；
 * - 反过来，如果只本地清零不发帧，刷新页面 / 换端登录后红点会全部复活。
 *   所以两者必须成对：**本地先清零保证即时反馈，`read` 帧保证服务端状态**。
 *
 * 为什么还要记 `readWatermark`：
 * `read` 帧与 `unread_summary` 之间没有因果顺序（服务端可能先广播了别人
 * 发消息引起的汇总，再处理我们刚发的 read）。一条"first_seq 落在已读水位
 * 之内"的汇总一定是过期快照，直接采信会让刚消失的红点复活——这类条目丢弃，
 * 等处理完 `read` 后服务端自然会再推一份正确的汇总。
 */

import { reactive } from 'vue'
import type { UnreadCount } from '../api/types'
import { realtime } from '../api/ws'

export interface UnreadEntry {
  count: number
  /** 第一条未读的 seq（0 = 无未读） */
  first_seq: number
}

interface UnreadStateShape {
  /** channel_id → 未读数 */
  counts: Record<string, UnreadEntry>
}

export const unreadState = reactive<UnreadStateShape>({ counts: {} })

/** 本地已读到的最远 seq：判定过期汇总用（见文件头注释）。 */
const readWatermark: Record<string, number> = {}
/** 已经发出去的 `read` 帧最高 seq：滚动会高频触发，同一个水位不重复发。 */
const sentRead: Record<string, number> = {}

/**
 * 应用服务端推来的未读汇总。
 *
 * 服务端给的是"当前可见频道"的完整快照（含 0），所以这里整体替换：
 * 不在列表里的频道等于不可见，红点一并丢掉。
 */
export function applyUnreadSummary(counts: UnreadCount[]): void {
  const next: Record<string, UnreadEntry> = {}
  for (const item of counts) {
    const watermark = readWatermark[item.channel_id] ?? 0
    if (item.first_seq > 0 && item.first_seq <= watermark) {
      // 过期快照：保留本地（通常已经是 0），别把刚读过的红点又画回来
      const local = unreadState.counts[item.channel_id]
      if (local !== undefined) next[item.channel_id] = local
      continue
    }
    if (item.count > 0) {
      next[item.channel_id] = { count: item.count, first_seq: item.first_seq }
    }
  }
  unreadState.counts = next
}

export function countOf(channelId: string): number {
  return unreadState.counts[channelId]?.count ?? 0
}

/** 点红点跳转时用：第一条未读的 seq（0 = 没有）。 */
export function firstUnreadSeqOf(channelId: string): number {
  return unreadState.counts[channelId]?.first_seq ?? 0
}

/**
 * 标记"我已读到 seq"。
 *
 * 本地先清零（即时反馈），再发 `read` 帧（服务端据此推进 read cursor）。
 * `seq <= 0` 直接返回：空频道没有可标记的游标，发出去只会让服务端做无用功。
 */
export function markRead(channelId: string, seq: number): void {
  if (channelId === '' || seq <= 0) return

  const watermark = readWatermark[channelId] ?? 0
  if (seq > watermark) readWatermark[channelId] = seq

  const entry = unreadState.counts[channelId]
  if (entry !== undefined) {
    entry.count = 0
    entry.first_seq = 0
  }

  if (seq <= (sentRead[channelId] ?? 0)) return
  sentRead[channelId] = seq
  // 发送失败（连接未就绪）不回滚本地清零：重连后服务端会重推汇总，
  // 届时 applyUnreadSummary 会用服务端状态覆盖，用户看到的是真实未读。
  realtime.send({ type: 'read', channel_id: channelId, seq })
}

/**
 * 收到一条新消息时本地 +1（**乐观显示**，不再是唯一来源）。
 *
 * 历史：服务端原本只在三个时机推 `unread_summary`——连接建立、订阅、处理完
 * 我们的 `read` 帧，别人发消息的那一刻不推。那时没有这个增量，侧栏红点要等到
 * 下次重连才会亮，实时聊天里等于没有未读提示。
 *
 * 现在服务端已经在 `announce_message` 里对频道内每个在线成员重推汇总
 * （`push_unread_summary`），权威值几乎与消息同时到达。这里保留本地 +1 是
 * 为了**帧顺序无关**：`MessageCreated` 与 `UnreadSummary` 谁先到取决于
 * 队列调度，先到消息的那一瞬红点应该已经亮起来，而不是等第二个帧。
 *
 * 本地计数是乐观值：下一次权威汇总会整体覆盖它（见 applyUnreadSummary），
 * 所以多算/少算都只影响"下一次汇总之前"的短暂窗口。
 */
export function noteIncomingMessage(input: {
  channelId: string
  seq: number
  /** 自己发的消息不进未读（服务端 unread 统计同样排除 sender = me） */
  fromSelf: boolean
}): void {
  if (input.fromSelf || input.seq <= 0) return
  const watermark = readWatermark[input.channelId] ?? 0
  if (input.seq <= watermark) return
  const entry = unreadState.counts[input.channelId]
  if (entry === undefined) {
    unreadState.counts[input.channelId] = { count: 1, first_seq: input.seq }
    return
  }
  entry.count += 1
  if (entry.first_seq === 0) entry.first_seq = input.seq
}

/** 退出登录 / 换工作区：红点与水位都必须清空，否则会带到下一个身份。 */
export function resetUnread(): void {
  unreadState.counts = {}
  for (const key of Object.keys(readWatermark)) delete readWatermark[key]
  for (const key of Object.keys(sentRead)) delete sentRead[key]
}
