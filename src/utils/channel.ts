import type { Channel } from '../api/types'

/**
 * 频道列表/聊天页共用的图标名：单聊用「人」，私有频道用「锁」，公开频道用「消息」。
 *
 * 桌面侧栏（ChannelSidebar）与移动端会话列表（MobileShell）各渲染一遍频道列表，
 * 图标必须一致——放在一处避免两边各改各的。
 */
export function channelIcon(channel: Channel): 'message' | 'lock' | 'users' {
  if (channel.kind === 'dm') return 'users'
  if (channel.kind === 'private') return 'lock'
  return 'message'
}
