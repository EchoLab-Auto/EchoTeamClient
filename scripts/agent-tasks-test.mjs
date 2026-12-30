import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { effectScope, nextTick, ref } from 'vue'
import { useAgentTaskHistory } from '../src/components/agentTaskHistory.ts'

function setup(t) {
  const requests = []
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise(resolve => {
    requests.push({ url, ...options, send: (body, status = 200) => resolve(Response.json(body, { status })) })
  }))
  const scope = effectScope()
  t.after(() => scope.stop())
  const id = ref(null)
  const state = scope.run(() => useAgentTaskHistory(() => id.value, path => path, () => 'test'))
  return { id, requests, ...state }
}

test('展开后只读 GET，切频道时忽略迟到的旧响应，折叠后清空', async t => {
  const { id, requests, tasks, loading } = setup(t)
  assert.equal(requests.length, 0)
  id.value = 'a/1'
  await nextTick()
  assert.equal(requests[0].url, '/api/channels/a%2F1/agent-tasks?limit=50')
  assert.equal(requests[0].headers.authorization, 'Bearer test')
  id.value = 'b'
  await nextTick()
  assert.ok(requests[0].signal.aborted)
  assert.ok(loading.value)
  requests[1].send({ tasks: [{ task_id: 'new' }] })
  await settle()
  requests[0].send({ tasks: [{ task_id: 'old' }] })
  await settle()
  assert.deepEqual(tasks.value, [{ task_id: 'new' }])
  id.value = null
  await nextTick()
  assert.deepEqual(tasks.value, [])
  assert.deepEqual(requests.map(r => r.method), ['GET', 'GET'])
})

test('失败不自动重试，手动刷新后可显示空态', async t => {
  const { id, requests, tasks, error, loading, refresh } = setup(t)
  id.value = 'a'
  await nextTick()
  requests[0].send({ message: '不可用' }, 503)
  await settle()
  assert.equal(error.value, '不可用')
  assert.equal(requests.length, 1)
  refresh()
  await nextTick()
  requests[1].send({ tasks: [] })
  await settle()
  assert.equal(error.value, '')
  assert.equal(loading.value, false)
  assert.deepEqual(tasks.value, [])
})
