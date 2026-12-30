// Node 22.18+：node --test scripts/messages-test.mjs，无需后端。
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import {
  addLocalMessage, applyAck, deliveryOf, markSendFailed, messagesOf, messageState,
  messageUi, replyCountOf, resetMessages, setHistory, upsertMessage,
} from '../src/stores/messages.ts'

beforeEach(resetMessages)
const local = (clientMsgId = 'x', senderId = 'me', channelId = 'a') =>
  addLocalMessage({ channelId, senderId, clientMsgId, text: 'local', replyTo: 'root' })
const server = (seq, cid = 'x', sender = 'me') => ({
  id: `m${seq}`, channel_id: 'a', sender_id: sender, seq, meta: { client_msg_id: cid },
  updated_at: 10, created_at: 10, depth: 0, state: 'final', reply_to: 'root',
  blocks: [{ type: 'text', text: 'server' }],
})
const ids = () => messagesOf('a').map(m => m.id)

for (const order of ['ack-first', 'broadcast-first', 'history-first']) {
  test(order, () => {
    local('p')
    const own = local()
    local('q')
    const ack = () => applyAck('x', 'm2')
    const history = () => setHistory('a', [server(3, null), server(2), server(1, null)], false)
    if (order === 'ack-first') {
      ack()
      ack()
      upsertMessage(server(4, 'z'))
      assert.deepEqual(ids(), ['m4', 'local:p', 'm2', 'local:q'])
    } else if (order === 'broadcast-first') upsertMessage(server(2))
    else history()
    ack()
    history()
    upsertMessage(server(2))
    history()
    ack()
    assert.equal(deliveryOf(own), undefined)
    assert.deepEqual(ids(), ['m1', 'm2', 'm3', ...(order === 'ack-first' ? ['m4'] : []), 'local:p', 'local:q'])
    assert.equal(messagesOf('a')[1].seq, 2)
    assert.equal(messagesOf('a')[1].updated_at, 10)
    assert.equal(replyCountOf('root'), ids().length - 2)
  })
}

test('跨用户同 cid：他人广播不覆盖本地，ACK 不改他人 id', () => {
  const own = local()
  upsertMessage(server(1, 'x', 'other'))
  assert.equal(deliveryOf(own), 'sending')
  assert.equal(deliveryOf(messagesOf('a')[0]), undefined)
  applyAck('x', 'm1', 'me')
  assert.equal(deliveryOf(own), 'sending')
  applyAck('x', 'm2', 'me')
  upsertMessage(server(2))
  assert.deepEqual(ids(), ['m1', 'm2'])
  assert.equal(replyCountOf('root'), 2)
})

test('多频道和多用户待发送：歧义 ACK 忽略，失败和重放不串号', () => {
  const a = local()
  local()
  const b = local('x', 'me', 'b')
  const other = local('x', 'other')
  applyAck('x', 'm2', 'me')
  assert.equal(deliveryOf(a), 'sending')
  markSendFailed('x', 'b', 'me')
  upsertMessage(server(2))
  applyAck('x', 'm2', 'me')
  assert.equal(deliveryOf(b), 'failed')
  assert.equal(deliveryOf(other), 'sending')
  assert.equal(ids().length, 2)
})

test('缺 cid 的历史先到，ACK 按正式 id 收敛；旧历史不能回滚', () => {
  local()
  setHistory('a', [server(1, null)], true)
  applyAck('x', 'm1')
  upsertMessage({ ...server(1), updated_at: 20, seq: 3 })
  upsertMessage(server(2, ''))
  upsertMessage(server(1))
  assert.deepEqual(ids(), ['m2', 'm1'])
  assert.equal(replyCountOf('root'), 2)
  messageUi.actionsOpenId = 'm1'
  resetMessages()
  assert.equal(messageUi.actionsOpenId, null)
  assert.equal(replyCountOf('root'), 0)
  assert.deepEqual(messageState.delivery, {})
  assert.deepEqual(ids(), [])
})
