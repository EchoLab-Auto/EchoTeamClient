#!/usr/bin/env node
/**
 * E2EE 往返验证（M4）——在没有浏览器的情况下证明算法选择是对的。
 *
 * 为什么要有这个脚本：
 * `src/crypto/e2ee.ts` 只能在浏览器里跑（`window.crypto.subtle` + IndexedDB），
 * 但它实现的是一条**跨实现**的密码学约定：别人（另一台设备、另一个客户端、将来
 * 的移动端）必须能用同样的算法解开它产出的信封与密文。所以这里用两套完全独立的
 * 实现互相对撞：
 *
 *   1. **WebCrypto 实现**：逐行镜像 `src/crypto/e2ee.ts`（subtle.importKey/deriveBits/
 *      deriveKey/encrypt）——代表"浏览器会算出的东西"；
 *   2. **node:crypto 实现**：`createECDH` + `hkdfSync` + `createCipheriv('aes-256-gcm')`
 *      ——完全不同的代码路径（OpenSSL），代表"另一端的独立实现"。
 *
 * 任何一边改了算法（曲线、HKDF info、AAD、IV 长度、信封布局），这里都会红。
 * 这也是把"密钥流向"写进文档之外的第二份可执行规格。
 *
 * 运行：`node scripts/e2ee-test.mjs`（Node 22+，不需要后端、不需要浏览器）
 */

import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  hkdfSync,
  randomBytes,
  webcrypto,
} from 'node:crypto'

const { subtle } = webcrypto

// ─────────────────────────── 与 src/crypto/e2ee.ts 完全一致的常量 ───────────────────────────

const ENVELOPE_VERSION = 1
const IV_BYTES = 12
/** 未压缩 P-256 公钥长度。 */
const PUBLIC_KEY_BYTES = 65
const CHANNEL_KEY_BYTES = 32
const TAG_BYTES = 16
const HKDF_SALT = Buffer.from('EchoTeam-E2EE-v1', 'utf8')
const HKDF_INFO = Buffer.from('EchoTeam-E2EE-v1/channel-key', 'utf8')

// ─────────────────────────── 断言收集 ───────────────────────────

let passed = 0
const failures = []

function check(label, condition) {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${label}`)
    return
  }
  failures.push(label)
  console.error(`  ✗ ${label}`)
}

function equalBytes(a, b) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && left.equals(right)
}

// ─────────────────────────── WebCrypto 侧（镜像 e2ee.ts） ───────────────────────────

function bytesToBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

function base64UrlToBytes(text) {
  return Buffer.from(text, 'base64url')
}

function concatBytes(...parts) {
  return Buffer.concat(parts.map(part => Buffer.from(part)))
}

/** 镜像 e2ee.ts 的 publicKeyB64：从私钥 JWK 的 x/y 拼出 65 字节未压缩点。 */
function publicKeyB64FromJwk(jwk) {
  const x = Buffer.from(jwk.x, 'base64url')
  const y = Buffer.from(jwk.y, 'base64url')
  if (x.length !== 32 || y.length !== 32) throw new Error('JWK 坐标长度不对')
  return bytesToBase64Url(Buffer.concat([Buffer.from([0x04]), x, y]))
}

async function generateIdentity() {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const jwk = await subtle.exportKey('jwk', pair.privateKey)
  return { jwk, publicKeyB64: publicKeyB64FromJwk(jwk) }
}

function buildHkdfInfo(senderPublic, recipientPublic) {
  return Buffer.concat([HKDF_INFO, Buffer.from([0x00]), Buffer.from(senderPublic), Buffer.from(recipientPublic)])
}

/** 镜像 e2ee.ts 的 deriveWrappingKey。 */
async function deriveWrappingKey(recipientPublicBytes, senderPrivateJwk, senderPublicBytes, recipientPublicForInfo) {
  const privateKey = await subtle.importKey('jwk', senderPrivateJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  const publicKey = await subtle.importKey('raw', recipientPublicBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256)
  const hkdfBase = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: buildHkdfInfo(senderPublicBytes, recipientPublicForInfo) },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/**
 * 镜像 e2ee.ts 的 wrapChannelKey。
 *
 * 信封布局：senderPub(65) || version(1) || iv(12) || ciphertext(32) || tag(16) = 126B。
 * 发送方公钥必须在信封里——接收方做 ECDH 要用它，而服务端只存
 * `{member_id, wrapped_key}`，不塞进去就无从得知是谁封装的。
 */
async function browserWrap(channelKey, recipientPublicKeyB64, sender) {
  const senderPublic = base64UrlToBytes(sender.publicKeyB64)
  const recipientPublic = base64UrlToBytes(recipientPublicKeyB64)
  const key = await deriveWrappingKey(recipientPublic, sender.jwk, senderPublic, recipientPublic)
  const iv = webcrypto.getRandomValues(new Uint8Array(IV_BYTES))
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array([ENVELOPE_VERSION]) }, key, channelKey)
  return bytesToBase64Url(
    concatBytes(senderPublic, [ENVELOPE_VERSION], iv, new Uint8Array(ciphertext)),
  )
}

/** 镜像 e2ee.ts 的 unwrapChannelKey（只凭信封与自己的私钥）。 */
async function browserUnwrap(wrapped, me) {
  const envelope = base64UrlToBytes(wrapped)
  const minimum = PUBLIC_KEY_BYTES + 1 + IV_BYTES + CHANNEL_KEY_BYTES + TAG_BYTES
  if (envelope.length < minimum) throw new Error(`信封长度不足: ${envelope.length}`)
  const senderPublic = envelope.subarray(0, PUBLIC_KEY_BYTES)
  const rest = envelope.subarray(PUBLIC_KEY_BYTES)
  const version = rest[0]
  if (version !== ENVELOPE_VERSION) throw new Error(`版本不符: ${version}`)
  const iv = rest.subarray(1, 1 + IV_BYTES)
  const ciphertext = rest.subarray(1 + IV_BYTES)
  const myPublic = base64UrlToBytes(me.publicKeyB64)
  const key = await deriveWrappingKey(senderPublic, me.jwk, senderPublic, myPublic)
  const plaintext = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array([ENVELOPE_VERSION]) }, key, ciphertext)
  return new Uint8Array(plaintext)
}

function messageAad(keyVersion) {
  return Buffer.from(`EchoTeam-E2EE-msg:${keyVersion}`, 'utf8')
}

/** 镜像 e2ee.ts 的 encryptText。 */
async function browserEncryptText(channelKey, text, keyVersion) {
  const key = await subtle.importKey('raw', channelKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
  const iv = webcrypto.getRandomValues(new Uint8Array(IV_BYTES))
  const ciphertext = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: messageAad(keyVersion) },
    key,
    Buffer.from(text, 'utf8')
  )
  return { type: 'encrypted', ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)), nonce: bytesToBase64Url(iv), key_version: keyVersion }
}

/** 镜像 e2ee.ts 的 decryptText。 */
async function browserDecryptText(channelKey, block) {
  const key = await subtle.importKey('raw', channelKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
  const iv = base64UrlToBytes(block.nonce)
  const plaintext = await subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: messageAad(block.key_version) },
    key,
    base64UrlToBytes(block.ciphertext)
  )
  return Buffer.from(plaintext).toString('utf8')
}

// ─────────────────────────── node:crypto 侧（独立实现） ───────────────────────────

/** 用 OpenSSL 的 ECDH 算共享坐标（与 WebCrypto 的 deriveBits 等价）。 */
function nodeSharedSecret(myPrivateD, peerPublicBytes) {
  const ecdh = createECDH('prime256v1')
  // 注意：JWK 里的 d 是 base64url 字符串，必须显式按 base64url 解码；
  // `Buffer.from(str)` 默认按 utf8 处理，会把密钥喂成 43 字节的乱码。
  ecdh.setPrivateKey(Buffer.from(myPrivateD, 'base64url'))
  return ecdh.computeSecret(Buffer.from(peerPublicBytes))
}

/** 独立实现的封装：createECDH → hkdfSync → createCipheriv('aes-256-gcm')。 */
function nodeWrap(channelKey, recipientPublicBytes, senderPrivateD, senderPublicBytes) {
  const shared = nodeSharedSecret(senderPrivateD, recipientPublicBytes)
  const info = buildHkdfInfo(senderPublicBytes, recipientPublicBytes)
  const key = Buffer.from(hkdfSync('sha256', shared, HKDF_SALT, info, 32))
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from([ENVELOPE_VERSION]))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(channelKey)), cipher.final()])
  const tag = cipher.getAuthTag()
  // 与浏览器实现同布局：senderPub(65) 在最前，让信封自描述
  return concatBytes(senderPublicBytes, [ENVELOPE_VERSION], iv, ciphertext, tag).toString('base64url')
}

/** 独立实现的解包：按信封布局切段（发送方公钥在信封里），再 ECDH+HKDF+GCM 解密。 */
function nodeUnwrap(wrapped, myPrivateD, myPublicBytes) {
  const envelope = Buffer.from(wrapped, 'base64url')
  const senderPublicBytes = envelope.subarray(0, PUBLIC_KEY_BYTES)
  const rest = envelope.subarray(PUBLIC_KEY_BYTES)
  const version = rest[0]
  if (version !== ENVELOPE_VERSION) throw new Error(`版本不符: ${version}`)
  const iv = rest.subarray(1, 1 + IV_BYTES)
  const tag = rest.subarray(rest.length - TAG_BYTES)
  const ciphertext = rest.subarray(1 + IV_BYTES, rest.length - TAG_BYTES)
  const shared = nodeSharedSecret(myPrivateD, senderPublicBytes)
  const info = buildHkdfInfo(senderPublicBytes, myPublicBytes)
  const key = Buffer.from(hkdfSync('sha256', shared, HKDF_SALT, info, 32))
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(Buffer.from([ENVELOPE_VERSION]))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** 独立实现的正文加密。 */
function nodeEncryptText(channelKey, text, keyVersion) {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(channelKey), iv)
  cipher.setAAD(messageAad(keyVersion))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(text, 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    type: 'encrypted',
    ciphertext: concatBytes(ciphertext, tag).toString('base64url'),
    nonce: iv.toString('base64url'),
    key_version: keyVersion,
  }
}

/** 独立实现的正文解密。 */
function nodeDecryptText(channelKey, block) {
  const iv = Buffer.from(block.nonce, 'base64url')
  const raw = Buffer.from(block.ciphertext, 'base64url')
  const tag = raw.subarray(raw.length - TAG_BYTES)
  const ciphertext = raw.subarray(0, raw.length - TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(channelKey), iv)
  decipher.setAAD(messageAad(block.key_version))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

// ─────────────────────────── 场景 ───────────────────────────

async function main() {
  console.log('EchoTeam E2EE 往返验证（WebCrypto ↔ node:crypto 双实现）\n')

  // 两位成员：alice 生成频道密钥并把信封发给 bob
  const alice = await generateIdentity()
  const bob = await generateIdentity()
  const channelKey = randomBytes(CHANNEL_KEY_BYTES)
  const keyVersion = 3

  // 1) 线格式：公钥是 65 字节未压缩点；信封自描述（version||iv||密文||tag）
  const alicePubBytes = base64UrlToBytes(alice.publicKeyB64)
  const envelope = await browserWrap(channelKey, bob.publicKeyB64, alice)
  const envelopeBytes = base64UrlToBytes(envelope)
  // 布局：senderPub(65) || version(1) || iv(12) || ct(32) || tag(16)
  const expectedEnvelopeBytes = PUBLIC_KEY_BYTES + 1 + IV_BYTES + CHANNEL_KEY_BYTES + TAG_BYTES
  // 信封布局：senderPub(65) || version(1) || iv(12) || ct(32) || tag(16)
  const envelopeVersion = envelopeBytes[PUBLIC_KEY_BYTES]
  check(
    `线格式自描述：公钥 ${alicePubBytes.length}B（0x04 开头），信封 ${envelopeBytes.length}B = ` +
      `senderPub(${PUBLIC_KEY_BYTES})+version(${envelopeVersion})+iv(${IV_BYTES})+密文(${CHANNEL_KEY_BYTES})+tag(${TAG_BYTES})`,
    alicePubBytes.length === PUBLIC_KEY_BYTES &&
      alicePubBytes[0] === 0x04 &&
      envelopeBytes.length === expectedEnvelopeBytes &&
      envelopeVersion === ENVELOPE_VERSION &&
      // 信封里的发送方公钥必须真的等于 alice 的公钥
      equalBytes(
        Uint8Array.prototype.slice.call(envelopeBytes, 0, PUBLIC_KEY_BYTES),
        new Uint8Array(alicePubBytes),
      )
  )

  // 注意：node 侧同样只凭信封与 bob 的私钥解，不再传 alice 的公钥——
  // 这正是"信封自描述"的意义
  const unwrappedByNode = nodeUnwrap(
    envelope,
    base64UrlToBytes(bob.jwk.d),
    base64UrlToBytes(bob.publicKeyB64),
  )
  check('浏览器封装的信封能被 node:crypto 独立实现解开，且密钥逐字节相同', equalBytes(unwrappedByNode, channelKey))

  // 3) 反向：独立实现封装 → 浏览器实现解包（证明方向无关，对端也能发信封）
  const nodeEnvelope = nodeWrap(
    channelKey,
    base64UrlToBytes(bob.publicKeyB64),
    alice.jwk.d,
    base64UrlToBytes(alice.publicKeyB64)
  )
  const unwrappedByBrowser = await browserUnwrap(nodeEnvelope, bob)
  check('node:crypto 封装的信封能被 WebCrypto 实现解开，且密钥逐字节相同', equalBytes(unwrappedByBrowser, channelKey))

  // 4) 正文：浏览器加密 → 独立实现解密（含中文与 emoji，验证 UTF-8 编码路径）
  const plaintext = '你好，EchoTeam！🔐 加密频道里的每条消息都只有成员能读。'
  const block = await browserEncryptText(channelKey, plaintext, keyVersion)
  const blockShapeOk =
    block.type === 'encrypted' &&
    base64UrlToBytes(block.nonce).length === IV_BYTES &&
    block.key_version === keyVersion
  check(
    '浏览器加密的正文（EncryptedBlock 形状合规）能被 node:crypto 独立实现解出原文',
    blockShapeOk && nodeDecryptText(channelKey, block) === plaintext
  )

  // 5) 反向：独立实现加密 → 浏览器实现解密
  const nodeBlock = nodeEncryptText(channelKey, plaintext, keyVersion)
  check('node:crypto 加密的正文能被 WebCrypto 实现解出原文', (await browserDecryptText(channelKey, nodeBlock)) === plaintext)

  // 6) 篡改检测：翻一个 bit，两套实现都必须拒绝（GCM 认证标签 + AAD）
  const tamperedEnvelope = Buffer.from(base64UrlToBytes(envelope))
  tamperedEnvelope[tamperedEnvelope.length - 1] ^= 0x01
  let nodeRejected = false
  try {
    nodeUnwrap(tamperedEnvelope.toString('base64url'), base64UrlToBytes(bob.jwk.d), base64UrlToBytes(bob.publicKeyB64))
  } catch {
    nodeRejected = true
  }
  let browserRejected = false
  try {
    await browserUnwrap(tamperedEnvelope.toString('base64url'), bob)
  } catch {
    browserRejected = true
  }
  check('被篡改一个 bit 的信封：两套实现都拒绝解包（GCM tag 校验生效）', nodeRejected && browserRejected)

  // 7) 版本绑定：把 key_version 改掉后，正文解密必须失败（AAD 把版本纳入完整性）
  const relabeled = { ...block, key_version: keyVersion + 1 }
  let aadRejected = false
  try {
    nodeDecryptText(channelKey, relabeled)
  } catch {
    aadRejected = true
  }
  check('把 key_version 改标后正文解密失败（AAD 阻止服务端改写版本号）', aadRejected)

  // 8) 换错私钥：用第三个人的私钥解 bob 的信封必须失败，而不是"解出垃圾"
  const mallory = await generateIdentity()
  let wrongKeyRejected = false
  try {
    nodeUnwrap(envelope, base64UrlToBytes(mallory.jwk.d), base64UrlToBytes(mallory.publicKeyB64))
  } catch {
    wrongKeyRejected = true
  }
  check('用非接收方的私钥解包失败（ECDH 结果不同 → GCM 校验失败）', wrongKeyRejected)

  console.log('')
  if (failures.length > 0) {
    console.error(`E2EE 验证失败：${failures.length} 条断言不通过（通过 ${passed} 条）`)
    for (const label of failures) console.error(`  - ${label}`)
    process.exitCode = 1
    return
  }
  console.log(`E2EE 验证通过：${passed} 条断言全部成立`)
}

main().catch(error => {
  console.error('E2EE 验证脚本异常终止：', error)
  process.exitCode = 1
})
