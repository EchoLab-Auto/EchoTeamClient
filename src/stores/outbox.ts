import type { Message } from '../api/types'

const STORE = 'pending'
// 串行提交，避免慢 put 越过确认删除、退出清理或下一次登录的读取。
let tail = Promise.resolve()
function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>) {
  const result = tail.then(() => new Promise<T>((resolve, reject) => {
    const open = indexedDB.open('echoteam-outbox', 1)
    let expired = false
    let tx: IDBTransaction | undefined
    const fail = () => {
      expired = true
      clearTimeout(timer)
      reject(new Error('发件箱不可用'))
    }
    const timer = setTimeout(() => {
      fail()
      try { tx?.abort() } catch { /* 事务已结束 */ }
    }, 2000)
    open.onerror = open.onblocked = fail
    open.onupgradeneeded = () => open.result.createObjectStore(STORE)
    open.onsuccess = () => {
      const db = open.result
      try {
        if (expired) return
        tx = db.transaction(STORE, mode)
        tx.onabort = fail
        const request = run(tx.objectStore(STORE))
        tx.oncomplete = () => {
          clearTimeout(timer)
          resolve(request.result)
        }
      } catch { fail() } finally { db.close() }
    }
  }))
  tail = result.then(() => {}, () => {})
  return result
}

function prefix(parts: string[]) {
  // 后续键分量始终为字符串，排序在数组之前。
  return IDBKeyRange.bound(parts, [...parts, []], false, true)
}

export function createOutbox(server: string, user: string, workspace: string) {
  const scope = [server, user, workspace]
  const key = (m: Message) => [...scope, m.channel_id, m.meta!.client_msg_id!]
  return {
    server,
    user,
    workspace,
    load: () => transaction<unknown[]>('readonly', store => store.getAll(prefix(scope))),
    clear: () => transaction('readwrite', store => store.delete(prefix([server, user]))),
    remove: (m: Message) => transaction('readwrite', store => store.delete(key(m))),
    async put(m: Message, encrypted: boolean) {
      if (m.sender_id !== user || !m.meta?.client_msg_id || m.seq !== 0) throw new Error('非法发件记录')
      // 白名单重建，既不写 Vue Proxy，也不带入附件名、预览或解密缓存等额外字段。
      const blocks = m.blocks.flatMap<Message['blocks'][number]>(b => {
        if (encrypted) return b.type === 'encrypted'
          ? [{ type: b.type, ciphertext: b.ciphertext, nonce: b.nonce, key_version: b.key_version }] : []
        if (b.type === 'text') return [{ type: b.type, text: b.text }]
        if (b.type === 'attachment') return [{ type: b.type, name: b.name, url: b.url, size: b.size, mime: b.mime }]
        return []
      })
      const row = { channel_id: m.channel_id, sender_id: user, created_at: m.created_at,
        reply_to: m.reply_to, cid: m.meta.client_msg_id, blocks, encrypted }
      await transaction('readwrite', store => store.put(row, key(m)))
    },
  }
}

export type Outbox = ReturnType<typeof createOutbox>
