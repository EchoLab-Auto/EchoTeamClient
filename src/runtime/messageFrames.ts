import type { ClientFrame, Message, ServerFrame } from '../api/types'

type MessageFrame = Extract<ServerFrame, { type:
  | 'history' | 'message_created' | 'message_updated' | 'block_delta'
  | 'message_state_changed' | 'ack' | 'typing' | 'unread_summary'
}>

// 只借用现有 store 和外壳的实时状态，不持有第二份会话或订阅。
interface Context {
  messages: Pick<typeof import('../stores/messages'),
    'receiveHistory' | 'upsertMessage' | 'applyDelta' | 'applyState' | 'applyAck'>
  channels: Pick<typeof import('../stores/channels'), 'channelState' | 'touchChannel' | 'noteTyping'>
  unread: Pick<typeof import('../stores/unread'), 'noteIncomingMessage' | 'applyUnreadSummary'>
  session: { status: string; me: { id: string } | null }
  connected: { readonly value: boolean }
  subscribed: ReadonlySet<string>
  send: (frame: Extract<ClientFrame, { type: 'load_more' }>) => boolean
  notifyIncoming: (message: Message) => void
}

export function handleMessageFrame(frame: MessageFrame, ctx: Context): void {
  const { messages, channels, unread, session } = ctx
  switch (frame.type) {
    case 'history': {
      const id = frame.channel_id
      if (!ctx.connected.value || !ctx.subscribed.has(id) || session.status !== 'authenticated' ||
          !channels.channelState.channels.some(channel => channel.id === id)) return
      messages.receiveHistory(id, frame.messages, frame.has_more, (before_seq, limit) =>
        ctx.send({ type: 'load_more', channel_id: id, before_seq, limit }))
      return
    }
    case 'message_created': {
      const { message } = frame
      messages.upsertMessage(message)
      channels.touchChannel(message.channel_id, message.seq, message.created_at)
      // 新消息不推汇总，先乐观更新，等 unread_summary 覆盖。
      const fromSelf = message.sender_id === (session.me?.id ?? '')
      unread.noteIncomingMessage({ channelId: message.channel_id, seq: message.seq, fromSelf })
      if (!fromSelf) ctx.notifyIncoming(message)
      return
    }
    case 'message_updated':
      return messages.upsertMessage(frame.message)
    case 'block_delta':
      return messages.applyDelta(frame.channel_id, frame.message_id, frame.block_index, frame.delta)
    case 'message_state_changed':
      return messages.applyState(frame.channel_id, frame.message_id, frame.state)
    case 'ack':
      if (session.me) messages.applyAck(frame.client_msg_id, frame.message_id, session.me.id)
      return
    case 'typing':
      return channels.noteTyping(frame.channel_id, frame.member_id)
    case 'unread_summary':
      return unread.applyUnreadSummary(frame.counts)
    default:
      frame satisfies never
  }
}
