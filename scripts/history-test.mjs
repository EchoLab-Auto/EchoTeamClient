// Node 22.18+：node --test scripts/*-test.mjs
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import {
  addLocalMessage, applyAck, beginHistory, messageState, messagesOf, pauseHistory,
  readableSeq, receiveHistory, replyCountOf, resetMessages, setHistory, upsertMessage,
} from '../src/stores/messages.ts'

beforeEach(resetMessages)
const msg = (seq, channel_id = 'a') => ({
  id: `${channel_id}:${seq}`, channel_id, seq, sender_id: 'peer', reply_to: 'root',
  depth: 1, state: 'final', blocks: [], updated_at: 10, created_at: 10,
})
const unexpected = () => assert.fail('多余的 load_more')

test('离线 1000 条：倒序、重发、实时抢先、ACK 占位、翻页中再次断线', () => {
  setHistory('a', [msg(10)], false)
  addLocalMessage({ channelId: 'a', senderId: 'me', clientMsgId: 'p', text: 'pending' })
  applyAck('p', 'ack')
  beginHistory('a')
  upsertMessage(msg(1011))
  const offline = Array.from({ length: 1000 }, (_, i) => msg(1010 - i))
  const requests = []
  const send = (before, limit) => { requests.push([before, limit]); return true }
  const tail = offline.slice(0, 50)
  receiveHistory('a', tail, true, send)
  receiveHistory('a', tail, true, unexpected)
  assert.deepEqual(requests.shift(), [961, 100])
  beginHistory('a')
  receiveHistory('a', tail, true, send)
  let cursor = 1011
  while (requests.length) {
    assert.equal(readableSeq('a'), 0)
    const [before, limit] = requests.shift()
    assert.ok(before < cursor && limit > 0 && limit <= 100)
    cursor = before
    const page = offline.filter(m => m.seq < before).slice(0, limit)
    receiveHistory('a', [msg(before), ...page.reverse()], true, send)
  }
  assert.equal(readableSeq('a'), 1011)
  assert.deepEqual(messagesOf('a').map(m => m.seq), [...Array.from({ length: 1002 }, (_, i) => i + 10), 0])
  assert.equal(replyCountOf('root'), 1002)
  assert.equal(messageState.hasMore.a, false)
  receiveHistory('a', tail, true, unexpected)
})

test('首次加载无正式基线不追全史；频道隔离、移除、退出后迟到帧无效', () => {
  beginHistory('a')
  receiveHistory('a', [msg(90)], true, unexpected)
  assert.equal(readableSeq('a'), 90)
  beginHistory('a')
  beginHistory('b')
  receiveHistory('b', [msg(22, 'b')], true, unexpected)
  assert.equal(readableSeq('b'), 22)
  receiveHistory('a', [msg(100, 'b')], true, unexpected)
  assert.equal(messagesOf('b').length, 1)
  pauseHistory('a')
  receiveHistory('a', [msg(100)], true, unexpected)
  assert.equal(messagesOf('a').length, 1)
  beginHistory('a')
  resetMessages()
  receiveHistory('a', [msg(120)], true, unexpected)
  assert.equal(messagesOf('a').length, 0)
})

test('发送失败、空页、提前耗尽、页数上限都不误读或循环', () => {
  upsertMessage(msg(1))
  beginHistory('a')
  receiveHistory('a', [msg(300)], true, () => false)
  receiveHistory('a', [msg(299)], true, unexpected)
  for (const [messages, more] of [[[], true], [[msg(300)], false]]) {
    beginHistory('a')
    receiveHistory('a', messages, more, unexpected)
    assert.equal(readableSeq('a'), 0)
  }
  beginHistory('a')
  let calls = 0
  for (let i = 300; i > 190; i--) receiveHistory('a', [msg(i)], true, () => { calls++; return true })
  assert.equal(calls, 100)
  assert.equal(readableSeq('a'), 0)
})
