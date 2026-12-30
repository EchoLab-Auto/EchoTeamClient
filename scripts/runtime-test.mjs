// Node 22.18+：node --test scripts/runtime-test.mjs，无需浏览器或后端。
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { handleMessageFrame } from '../src/runtime/messageFrames.ts'
import * as messages from '../src/stores/messages.ts'
import * as channels from '../src/stores/channels.ts'

const msg = (seq, sender_id = 'peer') => ({
  id: `m${seq}`, channel_id: 'a', seq, sender_id, created_at: 10, updated_at: 10,
  state: 'streaming', blocks: [{ type: 'text', text: 'a' }],
})
let ctx, events
const receive = frame => handleMessageFrame(frame, ctx)
beforeEach(() => {
  messages.resetMessages()
  channels.applySnapshot([{ id: 'a', last_seq: 0, last_message_at: 0 }], [])
  events = []
  ctx = {
    messages, channels,
    connected: { value: true }, subscribed: new Set(['a']),
    session: { status: 'authenticated', me: { id: 'me' } },
    send(frame) { events.push(frame); return true },
    unread: {
      noteIncomingMessage(input) { events.push(input) },
      applyUnreadSummary(counts) { events.push(counts) },
    },
    notifyIncoming(message) { events.push(message.id) },
  }
})

test('历史页逐帧检查连接、订阅、登录与频道可见性，补洞请求保留游标与条数', () => {
  messages.setHistory('a', [msg(1)], false)
  messages.beginHistory('a')
  const page = { type: 'history', channel_id: 'a', messages: [msg(5)], has_more: true }
  ctx.connected.value = false
  receive(page)
  ctx.connected.value = true
  ctx.subscribed.clear()
  receive(page)
  ctx.subscribed.add('a')
  ctx.session.status = 'anonymous'
  receive(page)
  ctx.session.status = 'authenticated'
  channels.applySnapshot([], [])
  receive(page)
  assert.deepEqual(events, [])
  assert.deepEqual(messages.messagesOf('a').map(m => m.seq), [1])
  channels.applySnapshot([{ id: 'a' }], [])
  receive(page)
  assert.deepEqual(events, [{ type: 'load_more', channel_id: 'a', before_seq: 5, limit: 3 }])
})

test('新消息推进水位，仅他人触发通知；未读汇总原样传递', () => {
  receive({ type: 'message_created', message: msg(1) })
  receive({ type: 'message_created', message: msg(2, 'me') })
  const counts = [{ channel_id: 'a', count: 1, first_seq: 1 }]
  receive({ type: 'unread_summary', counts })
  assert.deepEqual(events, [
    { channelId: 'a', seq: 1, fromSelf: false }, 'm1',
    { channelId: 'a', seq: 2, fromSelf: true }, counts,
  ])
  assert.equal(messages.messagesOf('a').length, 2)
  assert.equal(channels.channelState.channels[0].last_seq, 2)
  assert.equal(channels.channelState.channels[0].last_message_at, 10)
})

test('更新、增量、状态、输入提示不产生新消息副作用', () => {
  receive({ type: 'message_updated', message: msg(3) })
  const target = { channel_id: 'a', message_id: 'm3' }
  receive({ type: 'block_delta', ...target, block_index: 0, delta: 'b' })
  receive({ type: 'message_state_changed', ...target, state: 'final' })
  receive({ type: 'typing', channel_id: 'a', member_id: 'peer' })
  const [message] = messages.messagesOf('a')
  assert.equal(message.blocks[0].text, 'ab')
  assert.equal(message.state, 'final')
  assert.equal(channels.channelState.typing.a[0].memberId, 'peer')
  assert.equal(channels.channelState.channels[0].last_seq, 0)
  assert.deepEqual(events, [])
})

test('ACK 只确认当前用户的本地消息', () => {
  messages.addLocalMessage({ channelId: 'a', senderId: 'me', clientMsgId: 'x', text: 'local' })
  const ack = { type: 'ack', client_msg_id: 'x', message_id: 'confirmed' }
  for (const me of [null, { id: 'other' }]) {
    ctx.session.me = me
    receive(ack)
    assert.notEqual(messages.messagesOf('a')[0].id, 'confirmed')
  }
  ctx.session.me = { id: 'me' }
  receive(ack)
  assert.equal(messages.messagesOf('a')[0].id, 'confirmed')
})
