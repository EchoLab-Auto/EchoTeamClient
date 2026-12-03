/**
 * 频道 / 成员 / 在线状态 / Agent 忙碌度的单一数据源。
 *
 * 为什么把成员表也放在这里而不是单独一个 store：
 * 频道成员、@ 补全、成员面板、消息发送者展示都依赖同一份 Member 表；
 * 拆开会出现"两处各存一份 presence"的经典不一致。这里只有一份数组，
 * 其余都是 computed（视图拿到的永远是派生结果，不需要手动同步）。
 */

import { computed, reactive } from 'vue'
import type { Channel, ChannelKind, Member, Presence } from '../api/types'

export interface TypingEntry {
  memberId: string
  /** 最近一次 typing 帧的时间戳（Unix 毫秒），UI 据此判定"还在输入" */
  at: number
}

interface ChannelsState {
  channels: Channel[]
  currentChannelId: string
  members: Member[]
  /** agent member_id → 当前活跃任务数（来自 agent_activity 帧 / /api/agents） */
  agentActivity: Record<string, number>
  /** channel_id → 正在输入的人 */
  typing: Record<string, TypingEntry[]>
}

export const channelState = reactive<ChannelsState>({
  channels: [],
  currentChannelId: '',
  members: [],
  agentActivity: {},
  typing: {},
})

/** 成员 id → 成员。用 Map 建索引，消息列表每条都要按 sender_id 查人。 */
const memberIndex = computed<Map<string, Member>>(
  () => new Map(channelState.members.map(member => [member.id, member]))
)

export const currentChannel = computed<Channel | null>(
  () => channelState.channels.find(channel => channel.id === channelState.currentChannelId) ?? null
)

/**
 * 侧栏顺序：置顶 → 房间（公开/私有）→ 单聊 → 最近消息时间倒序。
 * 时间相同的空频道按名字排，避免每次 computed 重算顺序抖动。
 */
export const sortedChannels = computed<Channel[]>(() => {
  const kindRank: Record<ChannelKind, number> = { public: 0, private: 0, dm: 1 }
  return [...channelState.channels].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    const byKind = kindRank[a.kind] - kindRank[b.kind]
    if (byKind !== 0) return byKind
    if (a.last_message_at !== b.last_message_at) return b.last_message_at - a.last_message_at
    return a.name.localeCompare(b.name)
  })
})

export const roomChannels = computed<Channel[]>(() =>
  sortedChannels.value.filter(channel => channel.kind !== 'dm')
)

export const dmChannels = computed<Channel[]>(() =>
  sortedChannels.value.filter(channel => channel.kind === 'dm')
)

export const humanMembers = computed<Member[]>(() =>
  channelState.members.filter(member => member.kind === 'human')
)

export const agentMembers = computed<Member[]>(() =>
  channelState.members.filter(member => member.kind === 'agent')
)

export function memberById(memberId: string): Member | undefined {
  return memberIndex.value.get(memberId)
}

/** 当前频道成员（保持 channel.member_ids 的顺序：创建者 → 被邀请者）。 */
export function membersOfChannel(channel: Channel | null): Member[] {
  if (channel === null) return []
  const result: Member[] = []
  for (const id of channel.member_ids) {
    const member = memberIndex.value.get(id)
    if (member !== undefined) result.push(member)
  }
  return result
}

/**
 * 频道是否对某个成员可见。
 *
 * 服务端的 `visible_channels` 是这条规则的唯一权威（public 全可见，private/dm
 * 看成员关系，archived 不可见）。本地副本也必须有同样的判断：`channel_changed`
 * 帧是**全局广播**（hub.broadcast），如果不加过滤，别人创建的私有频道会漏进
 * 我的侧栏。
 */
export function isChannelVisible(channel: Channel, memberId: string): boolean {
  if (channel.archived) return false
  if (channel.kind === 'public') return true
  return memberId !== '' && channel.member_ids.includes(memberId)
}

/** 单聊显示对方名字，房间显示频道名。 */
export function channelTitle(channel: Channel, meId: string): string {
  if (channel.kind !== 'dm') return channel.name
  const others = channel.member_ids.filter(id => id !== meId)
  const names = others
    .map(id => memberIndex.value.get(id)?.display_name)
    .filter((name): name is string => name !== undefined)
  return names.length > 0 ? names.join('、') : channel.name
}

// ─────────────────────────── 变更入口 ───────────────────────────
// 所有变更都来自两种来源：HTTP bootstrap 或 WS 帧。函数名与帧语义对齐，
// AppShell 的 switch 里一眼能看出哪条帧改了哪块状态。

export function applySnapshot(channels: Channel[], members: Member[]): void {
  channelState.channels = [...channels]
  channelState.members = [...members]
  // 当前频道可能因为权限/删除而不可见：回落到第一个可用频道
  if (!channelState.channels.some(channel => channel.id === channelState.currentChannelId)) {
    channelState.currentChannelId = pickDefaultChannelId()
  }
}

export function upsertChannel(channel: Channel): void {
  const index = channelState.channels.findIndex(item => item.id === channel.id)
  if (index >= 0) channelState.channels.splice(index, 1, channel)
  else channelState.channels.push(channel)
  if (channelState.currentChannelId === '') {
    channelState.currentChannelId = channel.id
  }
}

export function removeChannel(channelId: string): void {
  const index = channelState.channels.findIndex(channel => channel.id === channelId)
  if (index >= 0) channelState.channels.splice(index, 1)
  if (channelState.currentChannelId === channelId) {
    channelState.currentChannelId = pickDefaultChannelId()
  }
}

export function setCurrentChannel(channelId: string): void {
  if (channelState.channels.some(channel => channel.id === channelId)) {
    channelState.currentChannelId = channelId
  }
}

/**
 * 收到消息后推进频道水位。只做"变大"更新：乱序到达的历史帧不能把
 * last_message_at 拉回去，否则侧栏排序会来回跳。
 */
export function touchChannel(channelId: string, seq: number, at: number): void {
  const channel = channelState.channels.find(item => item.id === channelId)
  if (channel === undefined) return
  if (at > channel.last_message_at) channel.last_message_at = at
  if (seq > channel.last_seq) channel.last_seq = seq
}

export function setPresence(memberId: string, presence: Presence): void {
  const member = memberIndex.value.get(memberId)
  if (member !== undefined) member.presence = presence
}

export function setAgentActivity(memberId: string, activeTasks: number): void {
  channelState.agentActivity = { ...channelState.agentActivity, [memberId]: activeTasks }
}

export function agentActivityOf(memberId: string): number {
  return channelState.agentActivity[memberId] ?? 0
}

/**
 * 记录"正在输入"。同一人只保留一条（覆盖时间戳），避免长按/连发时列表膨胀。
 * 清理不靠定时器而靠读取时过滤（见 `typingMembers`）：状态是纯数据的，
 * 不引入后台 timer 就能自动过期，页面不可见时也不会有无谓的调度。
 */
export function noteTyping(channelId: string, memberId: string): void {
  const list = channelState.typing[channelId] ?? []
  const existing = list.find(entry => entry.memberId === memberId)
  const now = Date.now()
  if (existing !== undefined) {
    existing.at = now
  } else {
    list.push({ memberId, at: now })
  }
  channelState.typing[channelId] = list
}

export function typingMembers(channelId: string, now: number, withinMs = 5000): Member[] {
  const list = channelState.typing[channelId]
  if (list === undefined) return []
  return list
    .filter(entry => now - entry.at < withinMs)
    .map(entry => memberIndex.value.get(entry.memberId))
    .filter((member): member is Member => member !== undefined)
}

export function resetChannels(): void {
  channelState.channels = []
  channelState.currentChannelId = ''
  channelState.members = []
  channelState.agentActivity = {}
  channelState.typing = {}
}

/** 默认频道：优先公开的 `general`，否则第一个房间，再否则第一个单聊。 */
function pickDefaultChannelId(): string {
  const general = channelState.channels.find(
    channel => channel.kind === 'public' && channel.name === 'general'
  )
  if (general !== undefined) return general.id
  const room = sortedChannels.value.find(channel => channel.kind !== 'dm')
  return room?.id ?? sortedChannels.value[0]?.id ?? ''
}
