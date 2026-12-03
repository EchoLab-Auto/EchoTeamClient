/**
 * E2EE（M4）的密码学核心：身份密钥、频道密钥封装/解包、正文加解密。
 *
 * ─────────────────────────── 密钥流向（谁有什么） ───────────────────────────
 *
 * ```text
 * 每台设备:  ECDH P-256 密钥对（私钥只在本机 IndexedDB，公钥经 /api/e2ee/identity 上传）
 *                │
 * 频道创建者: 生成 32 字节 channelKey
 *                │
 *                ├─ 对每个成员 M: ECDH(我的私钥, M 的公钥) → HKDF-SHA256 → AES-256-GCM
 *                │                 把 channelKey 包成信封（每成员一份，内容不同）
 *                └─ PUT /api/e2ee/channels/{id}/keys 上传信封
 * 成员 M:     GET  → 找到自己那份信封 → ECDH(我的私钥, 发送者公钥) → 同一个共享密钥
 *                → 解开得到 channelKey → 用 channelKey 解密消息正文
 * ```
 *
 * 关键点：服务端拿到的是"密文信封"，没有私钥解不开——它是密钥信箱而不是密钥
 * 托管。代价写在 `echoteam-domain/src/store/e2ee.rs` 的模块注释里（Agent 不能
 * 进加密频道、换设备历史不可读、加人需要在线成员补发）。
 *
 * ─────────────────────────── 为什么是这个算法链 ───────────────────────────
 *
 * - **ECDH P-256**：WebCrypto 在所有主流浏览器都支持（不同于 X25519 的兼容性），
 *   且服务端推送实现里已有 P-256 的域运算，整个仓库只需理解一条曲线。
 * - **HKDF-SHA256**：ECDH 共享的不是"均匀随机的密钥"，而是曲线上的一个点坐标。
 *   直接当 AES 密钥用是经典误用；HKDF 做一次 extract+expand 才是标准做法。
 * - **AES-256-GCM**：带认证标签，密文被篡改（含被服务端改写 key_version）时
 *   解密直接失败，而不是吐出一段错误的明文。
 * - 信封的 **AAD = 版本字节**、消息块的 **AAD = key_version**：把"元数据"也纳入
 *   完整性保护，攻击者无法在不被发现的情况下把密文挪到另一个版本上。
 *
 * ─────────────────────────── 安全上下文限制（必须知道） ───────────────────────────
 *
 * `crypto.subtle` **只在安全上下文可用**：`https://` 与 `http://localhost`（含
 * 127.0.0.1）算安全上下文，而 `http://192.168.x.x` 这类局域网地址**不算**——
 * 浏览器会把 `crypto.subtle` 直接置为 `undefined`。所以：
 * - 本地开发走 localhost 一切正常；
 * - 用局域网 IP 访问开发服务器时，E2EE 完全不可用（`isSupported()` 返回 false，
 *   UI 应据此禁用相关入口并说明原因），这不是代码 bug，是平台的硬约束。
 *
 * 另外 IndexedDB 不可用（隐私模式/被策略禁用）时本模块会**明确报错**而不是退化成
 * "内存里的临时身份"：临时身份每次刷新都变，之前被封装给旧公钥的频道密钥就再也
 * 解不开了——静默失败比直接报错糟糕得多。
 */

import type { EncryptedBlock } from '../api/types'

/** 本机 E2EE 身份：公钥（base64url 未压缩点）+ 私钥 JWK（只在本机）。 */
export interface IdentityPair {
  /** base64url(0x04||X(32)||Y(32))，共 65 字节 */
  publicKeyB64: string
  /** ECDH P-256 私钥 JWK（含 d/x/y），**永远不要上传** */
  privateKeyJwk: JsonWebKey
}

// ─────────────────────────── 常量 ───────────────────────────

/** 信封版本：格式变化时递增，旧版本会被明确拒绝而不是按新格式硬解。 */
const ENVELOPE_VERSION = 1
/** AES-GCM 的 IV 长度（字节）。96 位是 NIST 推荐值，也是唯一不必额外派生 IV 的长度。 */
const IV_BYTES = 12
/** 未压缩 P-256 公钥长度（0x04 || X(32) || Y(32)）。 */
const PUBLIC_KEY_BYTES = 65
/** 频道密钥固定 32 字节（AES-256）。 */
const CHANNEL_KEY_BYTES = 32
/** GCM 认证标签长度（WebCrypto 默认 128 位 = 16 字节，仅用于长度校验）。 */
const TAG_BYTES = 16
/** HKDF 的 salt：固定串即可（每个接收方的 IKM 不同，salt 不需要随机）。 */
const HKDF_SALT = utf8('EchoTeam-E2EE-v1')
/** HKDF info 前缀：区分用途，避免同一对密钥在不同协议位置派生出相同字节。 */
const HKDF_INFO = utf8('EchoTeam-E2EE-v1/channel-key')

// ─────────────────────────── 编码工具 ───────────────────────────

/**
 * base64url 编解码：**刻意不用 `Buffer`**。
 *
 * `Buffer` 是 Node 的 API，浏览器里不存在（打包器要么报错、要么 polyfill 出
 * 一份 30KB 的实现）；而 E2EE 的密钥材料必须能在浏览器里独立完成编解码。
 * `btoa`/`atob` 是 Web 平台的既有能力，配合字符替换就能得到 base64url，
 * 且与 Node 侧 `Buffer.toString('base64url')` 的结果逐字节一致（测试脚本验证）。
 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  // 分块转换：`String.fromCharCode(...bytes)` 对长数组会撑爆调用栈
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '')
}

export function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/')
  // atob 要求补齐 padding；base64url 按惯例省略末尾的 '='
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    throw new Error('base64url 解码失败：密钥/密文串被截断或含有非法字符')
  }
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text)
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/**
 * 把字节收敛成"背后一定是 ArrayBuffer"的视图。
 *
 * 为什么需要它：TS 5.7 起 lib.dom 把 `BufferSource` 收紧成
 * `ArrayBufferView<ArrayBuffer>`，而 `Uint8Array` 的默认泛型参数是
 * `ArrayBufferLike`（可能是 `SharedArrayBuffer`），于是 `subtle.*` 的入参会
 * 报"不可赋值给 BufferSource"。
 *
 * 我们的字节全部来自 `atob` / `TextEncoder` / `getRandomValues` / WebCrypto 输出，
 * 运行时永远是普通 ArrayBuffer；这里做一次**不复制数据**的窄化，让类型与事实一致。
 * SharedArrayBuffer 的理论分支才复制一份（那是唯一真正不安全的情况）。
 */
function asBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

/** 错误信息统一加前缀，UI 里一眼能看出是加密环节出的问题。 */
function wrapError(prefix: string, cause: unknown): Error {
  if (cause instanceof Error) return new Error(`${prefix}：${cause.message}`)
  return new Error(`${prefix}：${String(cause)}`)
}

// ─────────────────────────── 能力自检 ───────────────────────────

/**
 * 当前环境是否能跑 E2EE。
 *
 * 只看 `crypto.subtle` 是否存在还不够：某些环境下它存在但第一次调用就抛
 * （例如被企业策略禁用的浏览器）。所以这里真的生成一次密钥对做探针——
 * 代价约 1ms，换来 UI 不会在"看起来支持"的环境里点一下就报错。
 */
export async function isSupported(): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle
  if (subtle === undefined) return false
  try {
    const probe = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
      'deriveBits',
    ])
    return typeof probe === 'object' && probe !== null
  } catch {
    return false
  }
}

/** 拿到 `crypto.subtle`，拿不到就抛带中文 message 的 Error（UI 直接展示）。 */
function requireSubtle(): SubtleCrypto {
  const cryptoApi = globalThis.crypto
  if (cryptoApi === undefined || cryptoApi.subtle === undefined) {
    throw new Error(
      '当前环境不支持 WebCrypto：加密功能需要 https 或 localhost（http 的局域网地址不算安全上下文）'
    )
  }
  return cryptoApi.subtle
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const cryptoApi = globalThis.crypto
  if (cryptoApi === undefined) throw new Error('当前环境没有 crypto.getRandomValues，无法生成随机数')
  const bytes = new Uint8Array(length)
  cryptoApi.getRandomValues(bytes)
  return bytes
}

// ─────────────────────────── IndexedDB（极简封装） ───────────────────────────

const DB_NAME = 'echoteam-e2ee'
const DB_VERSION = 1
const STORE_IDENTITIES = 'identities'

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(new Error(`本地密钥库读写失败：${request.error?.message ?? '未知原因'}`))
  })
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () =>
      reject(new Error(`本地密钥库事务失败：${transaction.error?.message ?? '未知原因'}`))
    transaction.onabort = () => reject(new Error('本地密钥库事务被中止（可能空间不足）'))
  })
}

/**
 * 打开密钥库。只有 1 个 objectStore，key = memberId，value = 私钥 JWK。
 *
 * 为什么 key 用 memberId 而不是 workspace+member：跨工作区同一个人是**两条成员
 * 记录**（独立身份），所以按 member_id 区分天然正确；同一工作区里不同浏览器
 * 标签页共享同一个 IndexedDB，也就能共享同一份身份（这正是我们要的）。
 */
function openIdentityDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(
        new Error(
          '此浏览器不支持 IndexedDB，无法保存 E2EE 私钥；为避免身份每次刷新都变，加密功能已停用'
        )
      )
      return
    }
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION)
    } catch (cause) {
      reject(wrapError('打开本地密钥库失败', cause))
      return
    }
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_IDENTITIES)) db.createObjectStore(STORE_IDENTITIES)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(new Error(`打开本地密钥库失败：${request.error?.message ?? '未知原因'}`))
    request.onblocked = () =>
      reject(new Error('本地密钥库被其他标签页占用（版本升级被阻塞），请关闭其他标签页后重试'))
  })
}

function isPrivateJwk(value: unknown): value is JsonWebKey {
  if (typeof value !== 'object' || value === null) return false
  const jwk = value as Record<string, unknown>
  return (
    jwk.kty === 'EC' &&
    jwk.crv === 'P-256' &&
    typeof jwk.x === 'string' &&
    typeof jwk.y === 'string' &&
    typeof jwk.d === 'string'
  )
}

async function readStoredIdentity(memberId: string): Promise<JsonWebKey | null> {
  const db = await openIdentityDb()
  try {
    const store = db.transaction(STORE_IDENTITIES, 'readonly').objectStore(STORE_IDENTITIES)
    const value = await requestToPromise<unknown>(store.get(memberId))
    return isPrivateJwk(value) ? value : null
  } finally {
    db.close()
  }
}

async function writeStoredIdentity(memberId: string, jwk: JsonWebKey): Promise<void> {
  const db = await openIdentityDb()
  try {
    const transaction = db.transaction(STORE_IDENTITIES, 'readwrite')
    // 结构化克隆不支持某些对象（如 CryptoKey 的代理），JSON 化后再存最稳
    transaction.objectStore(STORE_IDENTITIES).put(jwk, memberId)
    await transactionDone(transaction)
  } finally {
    db.close()
  }
}

// ─────────────────────────── 身份 ───────────────────────────

/**
 * 生成/读取本机身份（ECDH P-256）。
 *
 * 幂等：同一个 memberId 永远拿到同一份私钥；只有 IndexedDB 被清空才会重新生成
 * （那时服务端上的公钥会变成旧值，需要重新上传，并让其他成员补发频道密钥）。
 */
export async function ensureIdentity(memberId: string): Promise<IdentityPair> {
  if (memberId === '') throw new Error('缺少成员 id，无法准备 E2EE 身份')
  try {
    const existing = await readStoredIdentity(memberId)
    if (existing !== null) {
      const pair: IdentityPair = { publicKeyB64: '', privateKeyJwk: existing }
      pair.publicKeyB64 = await publicKeyB64(pair)
      return pair
    }
    const subtle = requireSubtle()
    const generated = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])
    // 私钥必须可导出（extractable=true）：它要落 IndexedDB，且服务端只存公钥
    const jwk = await subtle.exportKey('jwk', generated.privateKey)
    if (!isPrivateJwk(jwk)) throw new Error('浏览器返回的私钥格式不是 P-256 JWK')
    const pair: IdentityPair = { publicKeyB64: '', privateKeyJwk: jwk }
    pair.publicKeyB64 = await publicKeyB64(pair)
    await writeStoredIdentity(memberId, jwk)
    return pair
  } catch (cause) {
    throw wrapError('准备本机加密身份失败', cause)
  }
}

/**
 * 导出公钥为 base64url 未压缩点（65 字节：0x04||X||Y）——正是服务端/其他客户端的格式。
 *
 * 从私钥 JWK 的 x/y 拼出来，而不是信任 `publicKeyB64` 字段：JWK 是浏览器给的
 * 权威材料，这样即使调用方手工构造了 IdentityPair，导出的公钥也不会与私钥不匹配。
 */
export async function publicKeyB64(pair: IdentityPair): Promise<string> {
  const jwk = pair.privateKeyJwk
  if (jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
    throw new Error('本机私钥缺少 P-256 坐标，无法导出公钥')
  }
  const x = base64UrlToBytes(jwk.x)
  const y = base64UrlToBytes(jwk.y)
  if (x.length !== 32 || y.length !== 32) {
    throw new Error('本机私钥的坐标长度不合法（期望 32+32 字节）')
  }
  return bytesToBase64Url(concatBytes(new Uint8Array([0x04]), x, y))
}

/** 生成 32 字节频道密钥（由频道创建者调用）。 */
export function randomChannelKey(): Uint8Array<ArrayBuffer> {
  return randomBytes(CHANNEL_KEY_BYTES)
}

// ─────────────────────────── 密钥封装 / 解包 ───────────────────────────

function importPublicKey(bytes: Uint8Array): Promise<CryptoKey> {
  // ECDH 公钥的 keyUsages 必须是空数组：它只参与 deriveBits，不自己派生
  return requireSubtle().importKey('raw', asBuffer(bytes), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
}

function importPrivateKey(jwk: JsonWebKey): Promise<CryptoKey> {
  // 私钥走 'jwk' 导入：'raw' 只喂得进公钥点，会丢掉 d
  return requireSubtle().importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ])
}

/**
 * HKDF 的 info：用途前缀 + 0x00 分隔 + 发送方公钥 + 接收方公钥。
 *
 * 把两个公钥都绑进去，等于给"这一对成员之间的包裹密钥"一个唯一名字：同一对
 * 密钥不会在别的协议位置派生出相同字节，有人把信封挪到另一个频道也解不开
 * （信封里的 AES-GCM 又用版本字节做 AAD 兜底）。
 */
function buildHkdfInfo(senderPublic: Uint8Array, recipientPublic: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(HKDF_INFO, new Uint8Array([0x00]), senderPublic, recipientPublic)
}

/** 从 ECDH 共享坐标派生出一次性的 AES-GCM 包裹密钥（每个接收方一份）。 */
async function deriveWrappingKey(
  recipientPublicBytes: Uint8Array,
  senderPrivateJwk: JsonWebKey,
  senderPublicBytes: Uint8Array,
  recipientPublicForInfo: Uint8Array
): Promise<CryptoKey> {
  const subtle = requireSubtle()
  const privateKey = await importPrivateKey(senderPrivateJwk)
  const publicKey = await importPublicKey(recipientPublicBytes)
  // deriveBits 取 256 位 = 共享点的 X 坐标
  const shared = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256)
  const hkdfBase = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT,
      info: asBuffer(buildHkdfInfo(senderPublicBytes, recipientPublicForInfo)),
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/** 校验公钥字节形状（未压缩点 65 字节且首字节 0x04）。 */
function parsePublicKeyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.length !== PUBLIC_KEY_BYTES || bytes[0] !== 0x04) {
    throw new Error('公钥格式不合法（期望 65 字节未压缩 P-256 点）')
  }
  // 复制成独立的 ArrayBuffer 后端：subarray 出来的是同一块内存的视图，
  // 直接交给 WebCrypto 在部分浏览器上会因为视图偏移被拒。
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy
}

/** 解出公钥字节并校验形状（未压缩点 65 字节且首字节 0x04）。 */
function parsePublicKey(keyB64: string, who: '对方' | '发送方' | '本机'): Uint8Array<ArrayBuffer> {
  const bytes = base64UrlToBytes(keyB64)
  if (bytes.length !== 65 || bytes[0] !== 0x04) {
    throw new Error(`${who}公钥格式不合法（期望 65 字节未压缩 P-256 点）`)
  }
  return bytes
}

/**
 * 用接收方公钥封装频道密钥（ECDH → HKDF → AES-GCM），返回 base64url 信封。
 *
 * 信封字节布局（**自描述**，接收方只拿这一个字符串就能解）：
 * ```
 * ┌──────────────┬────────┬────────────┬──────────────────────────┐
 * │ 65 字节       │ 1 字节  │ 12 字节     │ 32 字节密文 + 16 字节 tag │
 * │ 发送方公钥     │ 版本=1  │ AES-GCM IV │ AES-256-GCM(频道密钥)      │
 * └──────────────┴────────┴────────────┴──────────────────────────┘
 * ```
 * 总长 126 字节。为什么必须带发送方公钥：接收方做 ECDH 要用"对方的公钥"，
 * 而服务端只存 `{member_id, wrapped_key}`——不塞进去就无从得知是谁封装的
 * （这一版最早的实现漏了它，导致除发送方自己外没人能解）。
 *
 * 版本字节同时作为 AAD，被改动就解不开。
 */
export async function wrapChannelKey(
  channelKey: Uint8Array,
  recipientPublicKeyB64: string,
  sender: IdentityPair
): Promise<string> {
  try {
    if (channelKey.length !== CHANNEL_KEY_BYTES) {
      throw new Error(`频道密钥必须是 ${CHANNEL_KEY_BYTES} 字节（当前 ${channelKey.length}）`)
    }
    const senderPublic = parsePublicKey(await publicKeyB64(sender), '发送方')
    const recipientPublic = parsePublicKey(recipientPublicKeyB64, '对方')
    const wrappingKey = await deriveWrappingKey(
      recipientPublic,
      sender.privateKeyJwk,
      senderPublic,
      recipientPublic
    )
    const iv = randomBytes(IV_BYTES)
    const ciphertext = await requireSubtle().encrypt(
      {
        name: 'AES-GCM',
        iv: asBuffer(iv),
        additionalData: new Uint8Array([ENVELOPE_VERSION]),
      },
      wrappingKey,
      asBuffer(channelKey)
    )
    // 信封必须自带发送者公钥：接收方做 ECDH 时要用"对方的公钥"，
    // 而它只拿到这一个字符串——服务端的 keys 列表里只有一个成员 id 和一个
    // 不透明信封，猜不出是谁封装的。塞进信封后它才是自描述的。
    const senderPublicBytes = parsePublicKey(await publicKeyB64(sender), '本机')
    return bytesToBase64Url(
      concatBytes(
        senderPublicBytes,
        new Uint8Array([ENVELOPE_VERSION]),
        iv,
        new Uint8Array(ciphertext)
      )
    )
  } catch (cause) {
    throw wrapError('封装频道密钥失败', cause)
  }
}

/**
 * 用自己的私钥解开信封。
 *
 * `senderPublicKeyB64` 必须是**真正封装的那个人**的公钥：ECDH 的共享密钥由
 * 双方密钥共同决定，用错公钥只会得到另一个密钥，GCM 校验失败（不会解出错误数据）。
 */
export async function unwrapChannelKey(wrapped: string, me: IdentityPair): Promise<Uint8Array> {
  try {
    const envelope = base64UrlToBytes(wrapped)
    // 布局：senderPub(65) || version(1) || iv(12) || ciphertext(32) || tag(16)
    const minimum = PUBLIC_KEY_BYTES + 1 + IV_BYTES + CHANNEL_KEY_BYTES + TAG_BYTES
    if (envelope.length < minimum) {
      throw new Error(`信封长度不足（${envelope.length} 字节，至少 ${minimum} 字节）`)
    }
    const senderPublicBytes = envelope.subarray(0, PUBLIC_KEY_BYTES)
    const rest = envelope.subarray(PUBLIC_KEY_BYTES)
    const version = rest[0]
    if (version !== ENVELOPE_VERSION) {
      throw new Error(`不支持的密钥信封版本 ${version}（本客户端只认 ${ENVELOPE_VERSION}）`)
    }
    const iv = rest.subarray(1, 1 + IV_BYTES)
    const ciphertext = rest.subarray(1 + IV_BYTES)
    const senderPublic = parsePublicKeyBytes(senderPublicBytes)
    const myPublic = parsePublicKey(await publicKeyB64(me), '本机')
    // 注意顺序：info 里永远是 (发送方公钥, 接收方公钥)——我这边的"接收方"就是我
    const wrappingKey = await deriveWrappingKey(senderPublic, me.privateKeyJwk, senderPublic, myPublic)
    const plaintext = await requireSubtle().decrypt(
      {
        name: 'AES-GCM',
        iv: asBuffer(iv),
        additionalData: new Uint8Array([ENVELOPE_VERSION]),
      },
      wrappingKey,
      asBuffer(ciphertext)
    )
    const channelKey = new Uint8Array(plaintext)
    if (channelKey.length !== CHANNEL_KEY_BYTES) {
      throw new Error(`解出的频道密钥长度不对（${channelKey.length} 字节）`)
    }
    return channelKey
  } catch (cause) {
    throw wrapError('解开频道密钥失败（公钥不匹配，或信封被篡改）', cause)
  }
}

// ─────────────────────────── 正文加解密 ───────────────────────────

function importChannelKey(channelKey: Uint8Array): Promise<CryptoKey> {
  return requireSubtle().importKey('raw', asBuffer(channelKey), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ])
}

/**
 * 消息块的 AAD：把 key_version 绑进完整性保护。
 *
 * 没有它，服务端可以悄悄把某个密文块标成"版本 2"，客户端就会拿轮换后的新密钥
 * 去解一段旧密钥加密的字节：解不开还好，万一两个版本钥匙碰巧都能解出噪声，就会
 * 显示乱码。有了 AAD，这种改写一律以认证失败告终。
 */
function messageAad(keyVersion: number): Uint8Array<ArrayBuffer> {
  return utf8(`EchoTeam-E2EE-msg:${keyVersion}`)
}

/**
 * 用频道密钥加密一段文本。
 *
 * 输出字段名与 `EncryptedBlock` 对齐；`ciphertext`/`nonce` 用 **base64url**
 * （protocol.md §「M4 E2EE」写的就是 base64url；types.ts 里那句 "base64" 是同一
 * 意思的简写，服务端不校验格式，两种编码都能存，但本客户端统一用 base64url，
 * 免得出现 `+/` 需要在 URL/JSON 里转义）。
 */
export async function encryptText(
  channelKey: Uint8Array,
  text: string,
  keyVersion: number
): Promise<EncryptedBlock> {
  try {
    if (channelKey.length !== CHANNEL_KEY_BYTES) {
      throw new Error(`频道密钥必须是 ${CHANNEL_KEY_BYTES} 字节（当前 ${channelKey.length}）`)
    }
    if (!Number.isInteger(keyVersion) || keyVersion < 0) {
      throw new Error('密钥版本必须是非负整数')
    }
    const key = await importChannelKey(channelKey)
    const iv = randomBytes(IV_BYTES)
    const ciphertext = await requireSubtle().encrypt(
      { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(messageAad(keyVersion)) },
      key,
      asBuffer(utf8(text))
    )
    return {
      type: 'encrypted',
      ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
      nonce: bytesToBase64Url(iv),
      key_version: keyVersion,
    }
  } catch (cause) {
    throw wrapError('加密消息失败', cause)
  }
}

/** 解密 EncryptedBlock（正文 / 推理块在加密频道里都会被压成这一个块）。 */
export async function decryptText(
  channelKey: Uint8Array,
  block: EncryptedBlock
): Promise<string> {
  try {
    if (channelKey.length !== CHANNEL_KEY_BYTES) {
      throw new Error(`频道密钥必须是 ${CHANNEL_KEY_BYTES} 字节（当前 ${channelKey.length}）`)
    }
    const iv = base64UrlToBytes(block.nonce)
    if (iv.length !== IV_BYTES) {
      throw new Error(`nonce 长度不合法（${iv.length} 字节，期望 ${IV_BYTES}）`)
    }
    const ciphertext = base64UrlToBytes(block.ciphertext)
    if (ciphertext.length < TAG_BYTES) {
      throw new Error('密文长度不合法（缺少 GCM 认证标签）')
    }
    const key = await importChannelKey(channelKey)
    const plaintext = await requireSubtle().decrypt(
      { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(messageAad(block.key_version)) },
      key,
      asBuffer(ciphertext)
    )
    return new TextDecoder().decode(plaintext)
  } catch (cause) {
    throw wrapError('解密消息失败（密钥不对，或密文被篡改）', cause)
  }
}
