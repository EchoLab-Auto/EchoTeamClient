/**
 * 通话状态与 WebRTC 协商（M4）。
 *
 * ─────────────────────────── 谁负责什么 ───────────────────────────
 *
 * 服务端只做信令中转（`crates/echoteam-server/src/rtc.rs`）：记录"某频道有一通电话"，
 * 把 offer/answer/candidate 原样转发给同频道的其他人，然后兜底清理超时响铃。
 * **媒体是 P2P 的**，服务端不碰音视频（那需要 SFU，是另一个量级的工程）。
 *
 * ─────────────────────────── 呼叫时序 ───────────────────────────
 *
 * ```text
 * 主叫 A                          服务端                        被叫 B
 *  │ getUserMedia（先要权限再响铃）  │                              │
 *  │ ── call_start ───────────────►│                              │
 *  │ ◄── call_state{ringing, A} ───│── call_state{ringing} ──────►│ 弹来电
 *  │ createOffer + setLocalDescription                             │
 *  │ ── call_signal{offer} ───────►│── call_signal{offer, from A}►│ 先缓存（还没接听，不碰麦克风）
 *  │                               │                              │ 用户点接听
 *  │                               │◄── call_accept ──────────────│
 *  │ ◄── call_state{active} ───────│── call_state{active} ───────►│ getUserMedia
 *  │                               │                              │ setRemoteDescription(offer)
 *  │ ◄── call_signal{answer} ──────│◄── call_signal{answer} ──────│ createAnswer + setLocalDescription
 *  │ setRemoteDescription(answer)  │                              │
 *  │ ◄══ ICE candidate 双向转发 ═══│══►                           │
 *  │ ═══════════════ 媒体 P2P（SRTP，不经过服务端）═══════════════ │
 * ```
 *
 * 两个刻意为之的细节：
 * 1. **被叫必须点了"接听"才 getUserMedia**：响铃阶段就请求麦克风权限，会让用户
 *    在还没决定接不接的时候被弹权限框（体验与信任都崩）。所以 offer 先缓存。
 * 2. **`call_start` 之后才建 RTCPeerConnection / 发 offer**：信令帧必须带
 *    `call_id`，而这个 id 是服务端在 `call_state` 里给的；提前造 offer 也没有
 *    地方发。
 *
 * ─────────────────────────── 为什么 STUN 不够（重要） ───────────────────────────
 *
 * 这里只配了 `stun:stun.l.google.com:19302`：它只能帮双方发现自己的**公网
 * 地址**，让"至少一方可直连"的情况建立 P2P。当双方都在对称 NAT / 企业防火墙
 * 后面（或 UDP 被禁）时，打洞失败，必须由 **TURN 中继**转发媒体——那需要单独部署
 * 一台带宽付费的服务器，且媒体会经过它（不再是纯 P2P）。
 *
 * 所以现状是：**同一台机器的两个标签页（loopback）一定能通，同局域网通常能通，
 * 跨 NAT 常常不通**。失败时 `callState.error` 会明确提示需要 TURN，而不是让界面
 * 假装"正在连接"。生产部署要接 TURN 时，只需要把 ICE 服务器列表换成配置项。
 */

import { reactive } from 'vue'
import type { CallKind, CallView, ServerFrame } from '../api/types'
import { realtime } from '../api/ws'
import { session } from './session'

/** 只配了 STUN（见文件头的取舍说明）。 */
const ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }]

interface CallState {
  /** 当前通话（含我自己发起的、以及别人向我发起的响铃） */
  current: CallView | null
  localStream: MediaStream | null
  remoteStream: MediaStream | null
  micMuted: boolean
  cameraOff: boolean
  elapsedSeconds: number
  /** 对端成员 id（用于显示名字）；未知时为 null */
  peerId: string | null
  /** 正在接听/建立连接（按钮展示 loading） */
  connecting: boolean
  /** 最近一次失败原因（中文，UI 直接展示） */
  error: string | null
}

export const callState = reactive<CallState>({
  current: null,
  localStream: null,
  remoteStream: null,
  micMuted: false,
  cameraOff: false,
  elapsedSeconds: 0,
  peerId: null,
  connecting: false,
  error: null,
})

// ─────────────────────────── 模块内状态（不进响应式） ───────────────────────────

let peer: RTCPeerConnection | null = null
let timer: ReturnType<typeof setInterval> | null = null
/** 还没接听时先到的 offer：等用户点"接听"再处理 */
let pendingOffer: RTCSessionDescriptionInit | null = null
/** remoteDescription 还没设好时先到的 candidate */
const pendingCandidates: RTCIceCandidateInit[] = []
let remoteDescriptionReady = false
/** 已为哪通电话建立过 pc / 发过 offer（防止重复的 call_state 帧导致二次协商） */
let negotiatedCallId: string | null = null
/** 我拒绝/挂断过的通话：服务端可能再广播一次 ringing，别让它重新弹出来 */
const ignoredCallIds = new Set<string>()
/** 通话结束后保留"已结束"状态的时长，让浮层把结果文案显示完 */
const ENDED_LINGER_MS = 6000
let endedCleanupTimer: ReturnType<typeof setTimeout> | null = null
/**
 * 发起后等待 call_state 的兜底时长。
 *
 * 服务端拒绝（频道只有我一个人、已有一通电话……）只会回一个 `error` 帧，
 * 我们的 store 收不到"这次呼叫失败了"的通知。若不兜底，已经打开的麦克风会一直
 * 亮着——那是最容易被用户发现的隐私问题。超时没拿到 call_state 就自己收摊。
 */
const START_TIMEOUT_MS = 8000
let startTimeout: ReturnType<typeof setTimeout> | null = null

function meId(): string {
  return session.me?.id ?? ''
}

// ─────────────────────────── 信令解析（payload 是 unknown） ───────────────────────────

type CallSignal =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'candidate'; candidate: RTCIceCandidateInit }

/**
 * 解析 `call_signal.payload`。
 *
 * 协议里它是 `unknown`（服务端不解 SDP），所以必须自己守卫：脏 payload 直接丢掉，
 * 不能让一条坏帧把通话状态机带崩。
 */
function parseSignal(payload: unknown): CallSignal | null {
  if (typeof payload !== 'object' || payload === null) return null
  const record = payload as Record<string, unknown>
  const kind = record.kind
  if (kind === 'offer' || kind === 'answer') {
    const sdp = record.sdp
    if (typeof sdp !== 'string' || sdp === '') return null
    return kind === 'offer' ? { kind: 'offer', sdp } : { kind: 'answer', sdp }
  }
  if (kind === 'candidate') {
    const raw = record.candidate
    if (typeof raw !== 'object' || raw === null) return null
    const candidate = raw as Record<string, unknown>
    if (typeof candidate.candidate !== 'string') return null
    const init: RTCIceCandidateInit = { candidate: candidate.candidate }
    if (typeof candidate.sdpMid === 'string') init.sdpMid = candidate.sdpMid
    if (typeof candidate.sdpMLineIndex === 'number') init.sdpMLineIndex = candidate.sdpMLineIndex
    if (typeof candidate.usernameFragment === 'string') {
      init.usernameFragment = candidate.usernameFragment
    }
    return { kind: 'candidate', candidate: init }
  }
  return null
}

// ─────────────────────────── 错误与媒体辅助 ───────────────────────────

function describe(prefix: string, cause: unknown): string {
  if (cause instanceof Error) return `${prefix}：${cause.message}`
  return `${prefix}：${String(cause)}`
}

/** getUserMedia 的错误按类型翻译成人话（浏览器原始 message 对用户没意义）。 */
function mediaErrorMessage(cause: unknown): string {
  if (typeof DOMException !== 'undefined' && cause instanceof DOMException) {
    switch (cause.name) {
      case 'NotAllowedError':
        return '麦克风/摄像头权限被拒绝：请在地址栏左侧的网站设置里允许后重试'
      case 'NotFoundError':
        return '没有找到可用的麦克风或摄像头'
      case 'NotReadableError':
        return '麦克风/摄像头被其他程序占用（例如另一个会议软件）'
      case 'OverconstrainedError':
        return '当前设备不满足采集参数要求'
      default:
        break
    }
  }
  if (cause instanceof Error) return cause.message
  return String(cause)
}

function stopLocalMedia(): void {
  const stream = callState.localStream
  if (stream === null) return
  for (const track of stream.getTracks()) track.stop()
  callState.localStream = null
}

async function ensureLocalMedia(kind: CallKind): Promise<void> {
  if (callState.localStream !== null) return
  if (typeof navigator === 'undefined' || navigator.mediaDevices === undefined) {
    throw new Error('当前浏览器不支持 getUserMedia（需要 https 或 localhost）')
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: true,
    video: kind === 'video',
  })
  callState.localStream = stream
  callState.micMuted = false
  callState.cameraOff = false
}

function sendSignal(payload: Record<string, unknown>): void {
  const call = callState.current
  if (call === null) return
  if (!realtime.send({ type: 'call_signal', call_id: call.id, payload })) {
    callState.error = '实时连接未建立，通话信令发送失败'
  }
}

// ─────────────────────────── 连接与协商 ───────────────────────────

function ensurePeer(): RTCPeerConnection {
  if (peer !== null) return peer
  const connection = new RTCPeerConnection({ iceServers: ICE_SERVERS })
  remoteDescriptionReady = false

  connection.onicecandidate = event => {
    // null 表示候选收集结束，不需要转发
    if (event.candidate === null) return
    sendSignal({ kind: 'candidate', candidate: event.candidate.toJSON() })
  }

  connection.ontrack = event => {
    const incoming = event.streams[0]
    if (incoming !== undefined) {
      callState.remoteStream = incoming
      return
    }
    // 没有 stream 的轨迹（某些 SFU/老浏览器）：自己拼一个
    const fallback = callState.remoteStream ?? new MediaStream()
    fallback.addTrack(event.track)
    callState.remoteStream = fallback
  }

  connection.onconnectionstatechange = () => {
    if (connection.connectionState === 'failed') {
      callState.error =
        '媒体连接失败：双方之间无法建立 P2P（跨 NAT/对称 NAT 需要 TURN 中继，当前只配了 STUN）'
    }
  }

  peer = connection
  return connection
}

async function addLocalTracks(connection: RTCPeerConnection): Promise<void> {
  const stream = callState.localStream
  if (stream === null) return
  for (const track of stream.getTracks()) connection.addTrack(track, stream)
}

async function flushCandidates(): Promise<void> {
  if (peer === null || !remoteDescriptionReady) return
  const queued = pendingCandidates.splice(0, pendingCandidates.length)
  for (const candidate of queued) {
    try {
      await peer.addIceCandidate(candidate)
    } catch {
      // 单个候选失败不影响其它候选（可能是已经过期的 trickle）
    }
  }
}

/** 主叫：拿到 call_id 后建 pc、发 offer。 */
async function beginCaller(call: CallView): Promise<void> {
  try {
    await ensureLocalMedia(call.kind)
    if (callState.current?.id !== call.id) return
    const connection = ensurePeer()
    await addLocalTracks(connection)
    if (callState.current?.id !== call.id) return
    const offer = await connection.createOffer()
    await connection.setLocalDescription(offer)
    sendSignal({ kind: 'offer', sdp: connection.localDescription?.sdp ?? offer.sdp ?? '' })
  } catch (cause) {
    callState.error = describe('发起通话失败', mediaErrorMessage(cause))
  }
}

/** 被叫：处理 offer（缓存或立即应答）。 */
async function answerOffer(offer: RTCSessionDescriptionInit): Promise<void> {
  const call = callState.current
  if (call === null) return
  const connection = ensurePeer()
  // 同一个 offer 可能因为重连被转发多次：已经应用过就直接忽略
  if (
    connection.remoteDescription !== null &&
    connection.remoteDescription.sdp === offer.sdp &&
    connection.signalingState === 'stable'
  ) {
    return
  }
  await connection.setRemoteDescription(offer)
  remoteDescriptionReady = true
  await flushCandidates()
  const answer = await connection.createAnswer()
  await connection.setLocalDescription(answer)
  sendSignal({ kind: 'answer', sdp: connection.localDescription?.sdp ?? answer.sdp ?? '' })
}

async function applySignal(callId: string, from: string, payload: unknown): Promise<void> {
  if (from === meId()) return
  const call = callState.current
  if (call === null || call.id !== callId) return
  const signal = parseSignal(payload)
  if (signal === null) return

  try {
    switch (signal.kind) {
      case 'offer': {
        const offer: RTCSessionDescriptionInit = { type: 'offer', sdp: signal.sdp }
        // 还没接听（或还没拿到麦克风）：先缓存，等用户点"接听"
        if (callState.localStream === null) {
          pendingOffer = offer
          return
        }
        await answerOffer(offer)
        break
      }
      case 'answer': {
        if (peer === null) return
        if (peer.signalingState !== 'have-local-offer') return
        await peer.setRemoteDescription({ type: 'answer', sdp: signal.sdp })
        remoteDescriptionReady = true
        await flushCandidates()
        break
      }
      case 'candidate': {
        if (peer === null || !remoteDescriptionReady) {
          pendingCandidates.push(signal.candidate)
          return
        }
        await peer.addIceCandidate(signal.candidate)
        break
      }
      default:
        break
    }
  } catch (cause) {
    callState.error = describe('通话信令处理失败', cause)
  }
}

// ─────────────────────────── 计时器 ───────────────────────────

function startTimer(): void {
  if (timer !== null) return
  timer = setInterval(() => {
    callState.elapsedSeconds += 1
  }, 1000)
}

function stopTimer(): void {
  if (timer === null) return
  clearInterval(timer)
  timer = null
}

// ─────────────────────────── 状态收尾 ───────────────────────────

/**
 * 释放媒体资源（轨道 / pc / 计时器 / 缓存），但**保留** `callState.current`。
 *
 * 分成两步是给"对方挂断"留出展示时间：CallOverlay 会把 `state === 'ended'` 渲染成
 * "通话已结束 03:12"并在 3 秒后自动收起；如果这里立刻把 current 清空，浮层会瞬间
 * 消失，用户根本看不到是谁结束了通话。媒体必须最早释放——不能在已结束的通话上
 * 继续占用麦克风/摄像头。
 */
function releaseMedia(): void {
  stopTimer()
  stopLocalMedia()
  if (peer !== null) {
    peer.onicecandidate = null
    peer.ontrack = null
    peer.onconnectionstatechange = null
    peer.close()
    peer = null
  }
  callState.remoteStream = null
  callState.micMuted = false
  callState.cameraOff = false
  pendingOffer = null
  pendingCandidates.length = 0
  remoteDescriptionReady = false
}

function clearStartTimeout(): void {
  if (startTimeout === null) return
  clearTimeout(startTimeout)
  startTimeout = null
}

/** 连"这一通电话"也忘掉：回到完全空闲的状态。 */
function clearCall(): void {
  releaseMedia()
  clearStartTimeout()
  if (endedCleanupTimer !== null) {
    clearTimeout(endedCleanupTimer)
    endedCleanupTimer = null
  }
  callState.current = null
  callState.peerId = null
  callState.elapsedSeconds = 0
  callState.connecting = false
  negotiatedCallId = null
}

function applyCallState(call: CallView): void {
  if (call.state === 'ended') {
    ignoredCallIds.delete(call.id)
    if (callState.current?.id !== call.id) return
    // 先把媒体放掉，再让浮层展示"已结束"
    releaseMedia()
    callState.current = call
    if (endedCleanupTimer !== null) clearTimeout(endedCleanupTimer)
    endedCleanupTimer = setTimeout(() => {
      endedCleanupTimer = null
      if (callState.current?.id === call.id) clearCall()
    }, ENDED_LINGER_MS)
    return
  }
  if (ignoredCallIds.has(call.id)) return
  if (callState.current !== null && callState.current.id !== call.id) {
    // 同一时间只处理一通：别的频道的来电只提示，不抢占当前通话（媒体资源只有一个）
    callState.error = '其他频道有新的通话，结束当前通话后再试'
    return
  }

  // 真正的 call_state 到了：发起阶段的兜底计时器可以撤了
  clearStartTimeout()
  callState.current = call
  const mine = meId()
  callState.peerId =
    call.participants.find(id => id !== mine) ??
    (call.initiator_id !== mine ? call.initiator_id : null)

  if (call.state === 'active') startTimer()
  else stopTimer()

  // 主叫：ringing 的 call_state 回来才有 call_id，此刻才发 offer
  if (call.initiator_id === mine && negotiatedCallId !== call.id) {
    negotiatedCallId = call.id
    void beginCaller(call)
  }
}

// ─────────────────────────── 对外 API ───────────────────────────

/** 发起通话。先要媒体权限再响铃（否则对方接了才发现我没麦克风）。 */
export async function startCall(channelId: string, kind: CallKind): Promise<void> {
  callState.error = null
  if (callState.current !== null) {
    callState.error = '已经有一通进行中的通话'
    return
  }
  if (channelId === '') {
    callState.error = '请先选择一个频道'
    return
  }
  try {
    await ensureLocalMedia(kind)
    if (!realtime.send({ type: 'call_start', channel_id: channelId, kind })) {
      throw new Error('实时连接未建立，无法发起通话')
    }
    // 等服务端回 call_state（它才带 call_id）；拿不到就释放麦克风，见 START_TIMEOUT_MS
    clearStartTimeout()
    startTimeout = setTimeout(() => {
      startTimeout = null
      if (callState.current !== null) return
      stopLocalMedia()
      callState.error = '通话没有建立：服务端没有返回通话状态（可能频道里只有你一个人，或已有通话进行中）'
    }, START_TIMEOUT_MS)
  } catch (cause) {
    stopLocalMedia()
    callState.error = describe('发起通话失败', mediaErrorMessage(cause))
  }
}

/** 接听来电：先回 call_accept，再请求麦克风（顺序见文件头）。 */
export async function acceptCall(): Promise<void> {
  const call = callState.current
  if (call === null || call.state === 'ended') return
  if (call.initiator_id === meId()) return

  callState.error = null
  callState.connecting = true
  try {
    if (!realtime.send({ type: 'call_accept', call_id: call.id })) {
      throw new Error('实时连接未建立，无法接听')
    }
    await ensureLocalMedia(call.kind)
    const connection = ensurePeer()
    await addLocalTracks(connection)
    if (pendingOffer !== null) {
      const offer = pendingOffer
      pendingOffer = null
      await answerOffer(offer)
    }
  } catch (cause) {
    callState.error = describe('接听失败', mediaErrorMessage(cause))
    // 接听失败不该留下半个会话：直接结束（对方会收到 call_state ended）
    await hangup()
  } finally {
    callState.connecting = false
  }
}

/** 挂断 / 拒绝：发 call_end 并释放本地资源。 */
export async function hangup(): Promise<void> {
  const call = callState.current
  if (call !== null && call.state !== 'ended') {
    realtime.send({ type: 'call_end', call_id: call.id })
    // 我拒绝的来电：服务端只是把我从参与者里移除，通话仍在响铃（会再广播一次 ringing）。
    // 记下来，避免它立刻又弹回我屏幕上。
    if (call.state === 'ringing' && call.initiator_id !== meId()) ignoredCallIds.add(call.id)
  }
  clearCall()
}

/** 下行帧入口：处理 `call_state` / `call_signal`，其它帧原样忽略。 */
export function handleFrame(frame: ServerFrame): void {
  if (frame.type === 'call_state') {
    applyCallState(frame.call)
    return
  }
  if (frame.type === 'call_signal') {
    void applySignal(frame.call_id, frame.from, frame.payload)
  }
}

/**
 * 订阅通话相关的下行帧（CallBar 在挂载时调用）。
 *
 * 为什么 store 自己也订阅：通话界面（CallBar）必须始终挂载才能收到来电，
 * 把它做成"外壳里忘了接线就彻底收不到电话"的隐式依赖太脆。这里做**引用计数**，
 * 多个订阅者只挂一个处理器：`realtime.onFrame` 是集合语义，重复注册会让同一个
 * 帧被处理多次（重复 createAnswer）。若 AppShell 也调用了 `handleFrame`，
 * 影响可控（状态帧幂等、重复 offer 被相同 SDP 判断拦下、重复 candidate 会被浏览器忽略）。
 */
let frameSubscribers = 0
let detachFrames: (() => void) | null = null

export function attachCallFrames(): () => void {
  frameSubscribers += 1
  if (detachFrames === null) {
    detachFrames = realtime.onFrame(frame => {
      if (frame.type === 'call_state' || frame.type === 'call_signal') handleFrame(frame)
    })
  }
  let released = false
  return () => {
    if (released) return
    released = true
    frameSubscribers -= 1
    if (frameSubscribers === 0 && detachFrames !== null) {
      detachFrames()
      detachFrames = null
    }
  }
}

/** 静音 / 取消静音：只切 track.enabled，不重建轨道（重建会让对端短暂听到静音）。 */
export function toggleMic(): void {
  const stream = callState.localStream
  if (stream === null) return
  const nextMuted = !callState.micMuted
  for (const track of stream.getAudioTracks()) track.enabled = !nextMuted
  callState.micMuted = nextMuted
}

/** 开关摄像头（语音通话里没有视频轨道，点了是空操作）。 */
export function toggleCamera(): void {
  const stream = callState.localStream
  if (stream === null) return
  const videoTracks = stream.getVideoTracks()
  if (videoTracks.length === 0) return
  const nextOff = !callState.cameraOff
  for (const track of videoTracks) track.enabled = !nextOff
  callState.cameraOff = nextOff
}
