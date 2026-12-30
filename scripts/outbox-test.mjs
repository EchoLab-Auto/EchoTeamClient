// Node 22.18+：node --test scripts/outbox-test.mjs
// 加测 IndexedDB 事务：npm i --prefix /tmp/idb fake-indexeddb@6
// NODE_PATH=/tmp/idb/node_modules node --test scripts/outbox-test.mjs
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { isMessage } from '../src/api/types.ts'
import { createOutbox } from '../src/stores/outbox.ts'
import {
  applyAck, deliveryOf, markSendFailed, messagesOf, messageState, resetMessages,
  restoreOutbox, stageLocal, upsertMessage,
} from '../src/stores/messages.ts'

beforeEach(resetMessages)
const input = { channelId: 'c', senderId: 'u', clientMsgId: 'cid', text: '正文', replyTo: 'root' }
const restore = (box, encrypted = false) => restoreOutbox(box, id => id === 'c' ? encrypted : undefined, isMessage)
const box = createOutbox('https://a/path', 'u', 'w')
const row = { channel_id: 'c', sender_id: 'u', cid: 'cid', created_at: 3, encrypted: false,
  blocks: [{ type: 'text', text: '正文' }], reply_to: 'root' }

test('恢复只生成待核对，不触发写入或发送；忽略坏数据和不可见频道', async () => {
  let writes = 0
  const source = { ...box, load: async () => [null, { ...row, blocks: [null] },
    { ...row, channel_id: 'other' }, { ...row, sender_id: 'other' }, row, row], put: () => writes++ }
  await restore(source)
  assert.equal(messagesOf('c').length, 1)
  assert.equal(messagesOf('other').length, 0)
  assert.equal(deliveryOf(messagesOf('c')[0]), 'review')
  assert.equal(writes, 0)
})

test('事务提交前不能发；退出后旧写入、恢复均失效', async () => {
  const write = Promise.withResolvers()
  const source = { ...box, load: async () => [], put: () => write.promise }
  await restore(source)
  const pending = stageLocal(input, false, source)
  await Promise.resolve()
  resetMessages()
  write.resolve()
  assert.equal(await pending, false)
  const read = Promise.withResolvers()
  const loading = restore({ ...box, load: () => read.promise })
  resetMessages()
  read.resolve([row])
  await loading
  assert.deepEqual(messagesOf('c'), [])
})

test('存储读写失败退回内存，不阻断手动发送与确认', async () => {
  const fail = async () => { throw Error('quota') }
  const source = { ...box, load: fail, put: fail, remove: fail }
  await restore(source)
  assert.equal(messageState.storageFailed, true)
  assert.equal(await stageLocal(input, false, source), true)
  applyAck('cid', 'm', 'u')
  assert.equal(deliveryOf(messagesOf('c')[0]), undefined)
})

try { createRequire(import.meta.url)('fake-indexeddb/auto') }
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error }
const idb = globalThis.indexedDB ? test : test.skip
idb('实际 IDB 接口：重启、失败、ACK、正式广播与历史抢先到达', async () => {
  await restore(box)
  await stageLocal(input, false, box)
  markSendFailed('cid')
  resetMessages()
  await restore(box)
  assert.equal(messagesOf('c')[0].reply_to, 'root')
  assert.equal(deliveryOf(messagesOf('c')[0]), 'review')
  applyAck('cid', 'm', 'wrong')
  assert.equal((await box.load()).length, 1)
  applyAck('cid', 'm', 'u')
  assert.deepEqual(await box.load(), [])
  for (const early of [true, false]) {
    resetMessages()
    await restore(box)
    await stageLocal(input, false, box)
    const server = { ...messagesOf('c')[0], id: 'm', seq: 5 }
    resetMessages()
    const loading = restore(box)
    if (!early) await loading
    upsertMessage(server)
    await loading
    assert.equal(messagesOf('c').length, 1)
    assert.deepEqual(await box.load(), [])
  }
})

idb('服务路径、用户、工作区隔离；退出按服务和用户清理，包括未完成的写入', async () => {
  const other = createOutbox('https://a/path', 'u', 'other')
  const user = createOutbox('https://a/path', 'v', 'w')
  const server = createOutbox('https://a/other', 'u', 'w')
  for (const scope of [box, other, user, server]) {
    await restore(scope)
    assert.deepEqual(messagesOf('c'), [])
    await stageLocal({ ...input, senderId: scope.user }, false, scope)
  }
  await restore(box)
  const pending = stageLocal({ ...input, clientMsgId: 'new' }, false, box)
  const clearing = box.clear()
  resetMessages()
  await clearing
  assert.equal(await pending, false)
  for (const scope of [box, other]) assert.deepEqual(await scope.load(), [])
  for (const scope of [server, user]) assert.equal((await scope.load()).length, 1)
})

idb('加密记录仅保留密文白名单，不写任何正文、额外字段或附件名', async () => {
  await restore(box, true)
  const cipher = { type: 'encrypted', ciphertext: 'abc', nonce: 'iv', key_version: 1 }
  await stageLocal({ ...input, blocks: [{ ...cipher, extra: '正文' }, ...row.blocks,
    { type: 'attachment', name: '正文' }] }, true, box)
  const rows = await box.load()
  assert.ok(!JSON.stringify(rows).includes('正文'))
  resetMessages()
  await restore(box, true)
  assert.deepEqual(messagesOf('c')[0].blocks, [cipher])
})
