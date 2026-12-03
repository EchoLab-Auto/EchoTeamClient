/**
 * E2EE 频道的密钥管理与正文解密缓存。
 *
 * ## 为什么密钥要在这里而不是组件里
 *
 * 频道密钥是"频道级"状态：同一条消息可能被多个组件渲染（消息流、线程、
 * 搜索结果），但它们必须解出**同一份明文**。如果每个组件各自 unwrap 一次，
 * 既浪费（每次 unwrap 是两次 ECDH）又会出现"同一消息在不同视图里显示不同"
 * 的诡异现象（某次解密失败时）。
 *
 * ## 为什么私钥不进这个 store
 *
 * 私钥在 `crypto/e2ee.ts` 的 IndexedDB 里（`ensureIdentity`），本 store 只在
 * 需要时取用。把私钥放进响应式 state 的坏处是它会被 devtools 序列化、
 * 被 `toJSON` 带出来——那是把长期密钥泄漏到日志里。
 */

import { reactive } from 'vue'
import type { Block, Channel, EncryptedBlock, Member } from '../api/types'
import { getChannelKeys, listE2eeIdentities, putChannelKeys, putE2eeIdentity } from '../api/http'
import {
  decryptText,
  encryptText,
  ensureIdentity,
  isSupported,
  publicKeyB64,
  randomChannelKey,
  unwrapChannelKey,
  wrapChannelKey,
} from '../crypto/e2ee'

interface ChannelKeyEntry {
  key: Uint8Array
  version: number
}

export const e2eeState = reactive({
  /** `<channelId>` → 频道密钥（内存缓存，刷新即失效——私钥在 IndexedDB 里，可以重建）。 */
  keys: {} as Record<string, ChannelKeyEntry>,
  /** `<channelId>:<messageId>:<blockIndex>` → 解出的明文。 */
  plaintext: {} as Record<string, string>,
  /** 解密失败的块（显示"无法解密"而不是一直转圈）。 */
  failed: {} as Record<string, string>,
  /** 正在解密的键（避免重复发起）。 */
  inFlight: {} as Record<string, boolean>,
  /** 最近一次错误（设置抽屉里展示）。 */
  error: '' as string,
})

/** 本机是否具备 E2EE 能力（安全上下文 + WebCrypto）。 */
export const e2eeAvailable = isSupported

/**
 * 把本机公钥上传到服务端（幂等）。
 *
 * 每次进入加密频道前调一次：服务端可能被重置过、本机 IndexedDB 可能被清空过，
 * 两种情况下公钥都会不同步，而症状都是"别人封给你的信封你解不开"。
 */
export async function publishIdentity(memberId: string): Promise<string> {
  const pair = await ensureIdentity(memberId)
  const pub = await publicKeyB64(pair)
  await putE2eeIdentity(pub)
  return pub
}

/**
 * 取频道密钥（必要时解包并缓存）。
 *
 * 返回 `null` 表示"本机还没有信封"——新成员加入时会发生，需要一名在线成员
 * 用 [`distributeChannelKey`] 补发。
 */
export async function ensureChannelKey(
  channelId: string,
  meId: string,
): Promise<ChannelKeyEntry | null> {
  const cached = e2eeState.keys[channelId]
  if (cached !== undefined) return cached

  try {
    const resp = await getChannelKeys(channelId)
    const mine = resp.keys.find((k) => k.member_id === meId)
    if (mine === undefined) {
      e2eeState.error = '这个频道还没有你的密钥信封，需要一名在线成员补发'
      return null
    }
    const pair = await ensureIdentity(meId)
    // 信封自描述（内含发送方公钥），所以这里只传自己
    const key = await unwrapChannelKey(mine.wrapped_key, pair)
    const entry = { key, version: 1 }
    e2eeState.keys[channelId] = entry
    e2eeState.error = ''
    return entry
  } catch (cause) {
    e2eeState.error = describe(cause)
    return null
  }
}

/**
 * 生成（或复用）频道密钥并给**所有成员**写入信封。
 *
 * 只有"已经有密钥的人"能分发——服务端不校验这一点（它读不到明文），
 * 所以这是客户端自觉：拿不到旧密钥的人无法伪造一个把别人钥匙换掉的信封，
 * 因为那会让所有旧消息对新信封持有者不可读。
 */
export async function distributeChannelKey(
  channel: Channel,
  meId: string,
  memberIds: string[],
): Promise<ChannelKeyEntry | null> {
  try {
    const mePair = await ensureIdentity(meId)
    const myPub = await publicKeyB64(mePair)

    // 已有密钥（例如被邀请进来的人给新加入者补发）就复用，不要重新生成：
    // 换密钥会让所有历史消息对还没拿到新信封的人永久不可读。
    let entry = await ensureChannelKey(channel.id, meId)
    if (entry === null) {
      entry = { key: randomChannelKey(), version: 1 }
    }

    // 先确保所有成员的公钥都在服务端（否则无从封装）
    await publishIdentity(meId)
    const identities = await listE2eeIdentities()
    const pubOf = new Map(identities.map((i) => [i.member_id, i.public_key]))

    const envelopes: Array<{ member_id: string; wrapped_key: string }> = []
    for (const memberId of memberIds) {
      if (memberId === meId) {
        // 给自己也存一份：换设备时空手无法解包，但保留信封让同一台设备的
        // 其他标签页能直接取用（并让 missing_members 反映真实状态）
        envelopes.push({
          member_id: meId,
          wrapped_key: await wrapChannelKey(entry.key, myPub, mePair),
        })
        continue
      }
      const recipientPub = pubOf.get(memberId)
      if (recipientPub === undefined) {
        // 对方还没上传公钥（从未打开过加密频道）——记下来，服务端会显示在
        // missing_members 里，前端提示"需要他先打开一次加密频道"
        continue
      }
      envelopes.push({
        member_id: memberId,
        wrapped_key: await wrapChannelKey(entry.key, recipientPub, mePair),
      })
    }

    if (envelopes.length > 0) {
      await putChannelKeys(channel.id, envelopes)
    }
    e2eeState.keys[channel.id] = entry
    e2eeState.error = ''
    return entry
  } catch (cause) {
    e2eeState.error = describe(cause)
    return null
  }
}

/** 发送前的加密：把 text 块换成 encrypted 块，其余（附件）原样保留。 */
export async function encryptBlocks(
  channel: Channel,
  meId: string,
  blocks: Block[],
): Promise<Block[]> {
  const entry = await ensureChannelKey(channel.id, meId)
  if (entry === null) {
    throw new Error('还没有这个频道的密钥，无法发送加密消息')
  }
  const out: Block[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      out.push(await encryptText(entry.key, block.text, entry.version))
    } else {
      out.push(block)
    }
  }
  return out
}

/** 明文缓存键：一条消息可能有多块，必须按块索引区分。 */
function cacheKey(channelId: string, messageId: string, index: number): string {
  return `${channelId}:${messageId}:${index}`
}

/** 取已解出的明文（无缓存返回 undefined，不触发解密）。 */
export function cachedPlaintext(
  channelId: string,
  messageId: string,
  index: number,
): string | undefined {
  return e2eeState.plaintext[cacheKey(channelId, messageId, index)]
}

/** 解密失败的块（渲染"无法解密"用）。 */
export function decryptFailure(
  channelId: string,
  messageId: string,
  index: number,
): string | undefined {
  return e2eeState.failed[cacheKey(channelId, messageId, index)]
}

/**
 * 触发一次解密（幂等；已缓存或正在解密时立即返回）。
 *
 * 刻意做成"组件渲染时按需触发"而不是"消息入库时批量解密"：
 * 批量解密要在 store 里拼 channel/message 上下文，而渲染点本来就知道；
 * 且不可读的历史消息（没有信封时收到的）不该在每次拉历史时重试解密。
 */
export async function primeDecrypt(
  channelId: string,
  messageId: string,
  index: number,
  block: EncryptedBlock,
  meId: string,
): Promise<void> {
  const key = cacheKey(channelId, messageId, index)
  if (e2eeState.plaintext[key] !== undefined) return
  if (e2eeState.inFlight[key] === true) return
  e2eeState.inFlight[key] = true
  try {
    const entry = await ensureChannelKey(channelId, meId)
    if (entry === null) {
      e2eeState.failed[key] = e2eeState.error === '' ? '缺少频道密钥' : e2eeState.error
      return
    }
    e2eeState.plaintext[key] = await decryptText(entry.key, block)
    delete e2eeState.failed[key]
  } catch (cause) {
    e2eeState.failed[key] = describe(cause)
  } finally {
    delete e2eeState.inFlight[key]
  }
}

/** 清掉某个频道的缓存（成员变更后重新拉信封时用）。 */
export function forgetChannel(channelId: string): void {
  delete e2eeState.keys[channelId]
  for (const key of Object.keys(e2eeState.plaintext)) {
    if (key.startsWith(`${channelId}:`)) delete e2eeState.plaintext[key]
  }
  for (const key of Object.keys(e2eeState.failed)) {
    if (key.startsWith(`${channelId}:`)) delete e2eeState.failed[key]
  }
}

/** 该成员是否可加入加密频道（Agent 与访客不行，与服务端一致）。 */
export function canJoinEncrypted(member: Member): boolean {
  return member.kind !== 'agent'
}

function describe(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return '加密操作失败'
}
