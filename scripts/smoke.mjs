#!/usr/bin/env node
/**
 * EchoTeam 客户端 ↔ 服务端的「协议契约回归脚本」。
 *
 * 为什么需要它：`src/api/types.ts` 是前端的协议镜像，但 TypeScript 只能保证
 * "我们相信的形状"，不能保证"服务端真的这么发"。这个脚本用 Node 原生
 * fetch + WebSocket 走一遍完整链路（登录 → bootstrap → WS → 订阅 →
 * @echo → 流式增量 → final），并逐帧校验 JSON 形状与关键字段。
 *
 * 说明：TS 文件不能被 node 直接 import，所以下面的守卫是 `src/api/types.ts`
 * 里守卫的等价纯 JS 版本——两边任何字段改动都必须同步修改。这里不做"看起来
 * 差不多"的宽松断言：每个断言失败都会打印实际收到的 JSON，便于定位协议漂移。
 *
 * 用法：
 *   node scripts/smoke.mjs
 *   ECHOTEAM_BASE=http://127.0.0.1:8787 ECHOTEAM_AGENT=echo node scripts/smoke.mjs
 */

const BASE = process.env.ECHOTEAM_BASE ?? 'http://127.0.0.1:8787'
const USERNAME = process.env.ECHOTEAM_USER ?? 'admin'
const PASSWORD = process.env.ECHOTEAM_PASSWORD ?? 'admin123'
const AGENT_USERNAME = process.env.ECHOTEAM_AGENT ?? 'echo'
const PROTOCOL_VERSION = 1
const OVERALL_TIMEOUT_MS = 45_000

// ─────────────────────────── 断言与输出 ───────────────────────────

let passed = 0
const failures = []

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${name}`)
    return
  }
  const suffix = detail === undefined ? '' : `\n      实际：${safeJson(detail)}`
  failures.push(`${name}${suffix}`)
  console.error(`  ✗ ${name}${suffix}`)
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2).slice(0, 1400)
  } catch {
    return String(value)
  }
}

// ─────────────────────────── 与 types.ts 对应的守卫 ───────────────────────────

const isRecord = v => typeof v === 'object' && v !== null && !Array.isArray(v)
const isString = v => typeof v === 'string'
const isNumber = v => typeof v === 'number' && Number.isFinite(v)
const isBoolean = v => typeof v === 'boolean'
const isStringArray = v => Array.isArray(v) && v.every(isString)
const isPresence = v => v === 'online' || v === 'away' || v === 'busy' || v === 'offline'
const isMessageState = v =>
  v === 'streaming' ||
  v === 'final' ||
  v === 'cancelled' ||
  v === 'failed' ||
  v === 'deleted'
const isToolStatus = v => v === 'running' || v === 'succeeded' || v === 'failed'
const isChannelKind = v => v === 'public' || v === 'private' || v === 'dm'

function isAgentTool(v) {
  return (
    isRecord(v) &&
    isString(v.name) &&
    isString(v.description) &&
    isBoolean(v.requires_approval)
  )
}

function isAgentCapabilities(v) {
  return (
    isRecord(v) &&
    isBoolean(v.streaming) &&
    isBoolean(v.reasoning) &&
    isBoolean(v.tool_calls) &&
    isBoolean(v.multi_turn) &&
    isBoolean(v.proactive)
  )
}

function isAgentProfile(v) {
  return (
    isRecord(v) &&
    isString(v.description) &&
    (v.model === undefined || v.model === null || isString(v.model)) &&
    isAgentCapabilities(v.capabilities) &&
    Array.isArray(v.tools) &&
    v.tools.every(isAgentTool) &&
    isStringArray(v.subscriptions)
  )
}

function isMember(v) {
  return (
    isRecord(v) &&
    isString(v.id) &&
    isString(v.username) &&
    isString(v.display_name) &&
    (v.kind === 'human' || v.kind === 'agent') &&
    isPresence(v.presence) &&
    isNumber(v.created_at) &&
    (v.agent === undefined || v.agent === null || isAgentProfile(v.agent))
  )
}

function isChannel(v) {
  return (
    isRecord(v) &&
    isString(v.id) &&
    isString(v.name) &&
    isString(v.topic) &&
    isChannelKind(v.kind) &&
    isStringArray(v.member_ids) &&
    isBoolean(v.pinned) &&
    isBoolean(v.archived) &&
    isNumber(v.created_at) &&
    isNumber(v.last_message_at) &&
    isNumber(v.last_seq)
  )
}

function isWorkspace(v) {
  return (
    isRecord(v) &&
    isString(v.id) &&
    isString(v.name) &&
    isString(v.owner_id) &&
    isNumber(v.created_at)
  )
}

function isServerInfo(v) {
  return isRecord(v) && isString(v.name) && isString(v.version) && isNumber(v.protocol_version)
}

function isBlock(v) {
  if (!isRecord(v)) return false
  switch (v.type) {
    case 'text':
    case 'reasoning':
    case 'notice':
      return isString(v.text)
    case 'tool':
      return (
        isString(v.call_id) &&
        isString(v.name) &&
        (v.input === undefined || isString(v.input)) &&
        isToolStatus(v.status) &&
        (v.output === undefined || v.output === null || isString(v.output)) &&
        (v.error === undefined || v.error === null || isString(v.error))
      )
    case 'attachment':
      return (
        isString(v.name) &&
        isString(v.url) &&
        (v.mime === undefined || isString(v.mime)) &&
        (v.size === undefined || isNumber(v.size))
      )
    // M4 密文块
    case 'encrypted':
      return isString(v.ciphertext) && isString(v.nonce) && isNumber(v.key_version)
    default:
      return false
  }
}

function isMessageMeta(v) {
  return (
    isRecord(v) &&
    (v.agent_run === undefined ||
      v.agent_run === null ||
      (isRecord(v.agent_run) &&
        isString(v.agent_run.agent_id) &&
        isString(v.agent_run.task_id))) &&
    (v.mentions === undefined || v.mentions === null || isStringArray(v.mentions)) &&
    (v.client_msg_id === undefined || v.client_msg_id === null || isString(v.client_msg_id))
  )
}

function isMessage(v) {
  return (
    isRecord(v) &&
    isString(v.id) &&
    isString(v.channel_id) &&
    isNumber(v.seq) &&
    isString(v.sender_id) &&
    Array.isArray(v.blocks) &&
    v.blocks.every(isBlock) &&
    isMessageState(v.state) &&
    isNumber(v.created_at) &&
    isNumber(v.updated_at) &&
    (v.reply_to === undefined || v.reply_to === null || isString(v.reply_to)) &&
    (v.meta === undefined || isMessageMeta(v.meta))
  )
}

function isApiError(v) {
  return isRecord(v) && isString(v.code) && isString(v.message)
}

/** 客户端发行信息：与 types.ts 的 `isUpdateRelease` 一一对应。 */
function isUpdateRelease(v) {
  return (
    isRecord(v) &&
    isString(v.version) &&
    isString(v.url) &&
    isNumber(v.size) &&
    isString(v.sha256) &&
    isNumber(v.pub_date) &&
    isString(v.kind) &&
    (v.notes === undefined || isString(v.notes))
  )
}

/** 下行帧守卫：与 types.ts 的 `isServerFrame` 一一对应。 */
function isServerFrame(v) {
  if (!isRecord(v) || !isString(v.type)) return false
  switch (v.type) {
    case 'hello':
      return isServerInfo(v.server) && isMember(v.me)
    case 'snapshot':
      return (
        isWorkspace(v.workspace) &&
        Array.isArray(v.channels) &&
        v.channels.every(isChannel) &&
        Array.isArray(v.members) &&
        v.members.every(isMember) &&
        isMember(v.me)
      )
    case 'history':
      return (
        isString(v.channel_id) &&
        Array.isArray(v.messages) &&
        v.messages.every(isMessage) &&
        isBoolean(v.has_more)
      )
    case 'message_created':
    case 'message_updated':
      return isMessage(v.message)
    case 'block_delta':
      return (
        isString(v.channel_id) &&
        isString(v.message_id) &&
        isNumber(v.block_index) &&
        isString(v.delta)
      )
    case 'message_state_changed':
      return isString(v.channel_id) && isString(v.message_id) && isMessageState(v.state)
    case 'presence_changed':
      return isString(v.member_id) && isPresence(v.presence)
    case 'agent_activity':
      return isString(v.member_id) && isNumber(v.active_tasks)
    case 'channel_changed':
      return isChannel(v.channel)
    case 'typing':
      return isString(v.channel_id) && isString(v.member_id)
    case 'ack':
      return isString(v.client_msg_id) && isString(v.message_id)
    // ── M1-M4 新增帧（与 types.ts 的 isServerFrame 保持一一对应）──
    case 'unread_summary':
      return (
        Array.isArray(v.counts) &&
        v.counts.every(
          (c) => isRecord(c) && isString(c.channel_id) && isNumber(c.count) && isNumber(c.first_seq),
        )
      )
    case 'member_changed':
      return isMember(v.member)
    case 'member_removed':
      return isString(v.member_id)
    case 'approval_requested':
    case 'approval_decided':
      return (
        isRecord(v.approval) &&
        isString(v.approval.id) &&
        isString(v.approval.agent_id) &&
        isString(v.approval.tool_name) &&
        isString(v.approval.call_id) &&
        isString(v.approval.status)
      )
    case 'call_state':
      return (
        isRecord(v.call) &&
        isString(v.call.id) &&
        isString(v.call.channel_id) &&
        isString(v.call.state) &&
        Array.isArray(v.call.participants)
      )
    case 'call_signal':
      return isString(v.call_id) && isString(v.from)
    // 客户端更新推送（M5）：形状与 types.ts 的 isUpdateRelease 一一对应
    case 'update_available':
      return isUpdateRelease(v.release)
    case 'error':
      return isString(v.code) && isString(v.message)
    case 'pong':
      return true
    default:
      return false
  }
}

// ─────────────────────────── HTTP ───────────────────────────

async function api(path, { token, method = 'GET', body } = {}) {
  const headers = { accept: 'application/json' }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const detail = isApiError(payload) ? `${payload.code}: ${payload.message}` : `HTTP ${response.status}`
    throw new Error(`${method} ${path} 失败 → ${detail}`)
  }
  return payload
}

// ─────────────────────────── WS 帧收集 ───────────────────────────

function createFrameCollector() {
  const frames = []
  const listeners = new Set()

  function push(frame) {
    frames.push(frame)
    for (const listener of [...listeners]) listener(frame)
  }

  /**
   * 等待满足条件的帧。先查历史（可能已经先到），再登记监听——
   * WS 事件是异步的，如果只登记未来帧会漏掉竞态窗口。
   */
  function waitFor(predicate, label, timeoutMs = 15_000) {
    const existing = frames.find(predicate)
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(handler)
        reject(new Error(`等待帧超时：${label}`))
      }, timeoutMs)
      const handler = frame => {
        if (!predicate(frame)) return
        clearTimeout(timer)
        listeners.delete(handler)
        resolve(frame)
      }
      listeners.add(handler)
    })
  }

  return { frames, push, waitFor }
}

// ─────────────────────────── 主流程 ───────────────────────────

async function main() {
  console.log(`EchoTeam 协议契约 smoke：${BASE}\n`)

  // 1. 登录
  console.log('[1/6] POST /api/auth/login')
  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { username: USERNAME, password: PASSWORD },
  })
  check('login 返回 token', isString(login.token) && login.token.length > 0, login)
  // 注意：protocol.md 声明"所有时间戳是 Unix 毫秒"，但服务端的令牌 TTL 实际按
  // Unix 秒签发（auth.rs 用 now_secs）。这里按实测的服务端行为断言，并在
  // src/api/types.ts 里对该字段做了注释——不改服务端，只把差异记录下来。
  check(
    'login 返回 expires_at（实测为 Unix 秒）',
    isNumber(login.expires_at) && login.expires_at > Math.floor(Date.now() / 1000),
    login.expires_at
  )
  check('login 返回的 me 是合法 Member', isMember(login.me), login.me)
  check('me.kind 是 human', login.me?.kind === 'human', login.me?.kind)
  const token = login.token
  const me = login.me

  // 2. bootstrap
  console.log('[2/6] GET /api/bootstrap')
  const boot = await api('/api/bootstrap', { token })
  check('bootstrap.workspace 形状正确', isWorkspace(boot.workspace), boot.workspace)
  check('bootstrap.me 形状正确', isMember(boot.me), boot.me)
  check('bootstrap.channels 全部是合法 Channel', Array.isArray(boot.channels) && boot.channels.every(isChannel), boot.channels)
  check('bootstrap.members 全部是合法 Member', Array.isArray(boot.members) && boot.members.every(isMember), boot.members)
  check(
    'bootstrap.server.protocol_version 与客户端一致',
    isServerInfo(boot.server) && boot.server.protocol_version === PROTOCOL_VERSION,
    boot.server
  )

  const agent = boot.members.find(member => member.username === AGENT_USERNAME && member.kind === 'agent')
  check(`工作区里存在示例 Agent「${AGENT_USERNAME}」`, agent !== undefined, boot.members.map(m => m.username))

  if (agent === undefined) throw new Error(`工作区里没有 Agent「${AGENT_USERNAME}」，请先启动示例 Agent`)

  // 选一个 Agent 在里面的频道（优先 general），避免每次都新建频道
  let channel =
    boot.channels.find(ch => ch.name === 'general' && ch.member_ids.includes(agent.id)) ??
    boot.channels.find(ch => ch.kind === 'public' && ch.member_ids.includes(agent.id)) ??
    boot.channels.find(ch => ch.member_ids.includes(agent.id))

  if (channel === undefined) {
    // 全新的工作区可能还没有带 Agent 的频道：建一个临时的，保证脚本自包含
    channel = await api('/api/channels', {
      token,
      method: 'POST',
      body: {
        name: `smoke-${Date.now()}`,
        topic: '协议契约回归脚本自动创建',
        kind: 'public',
        member_ids: [boot.me.id, agent.id],
      },
    })
    check('没有可用频道时自动创建 smoke 频道', isChannel(channel), channel)
  } else {
    check('找到包含该 Agent 的频道', true)
  }

  // 3. 连接 WS
  console.log('[3/6] 连接 WS /ws?token=…')
  const wsUrl = `${BASE.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(token)}`
  if (typeof WebSocket === 'undefined') {
    throw new Error(`当前 Node ${process.version} 没有全局 WebSocket，请用 Node 22+ 运行`)
  }
  const socket = new WebSocket(wsUrl)
  const collector = createFrameCollector()
  const invalidFrames = []
  const errorFrames = []

  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS 建连超时（10s）')), 10_000)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve()
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('WS 建连失败（token 或地址不对）'))
    })
  })

  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string') return
    let frame
    try {
      frame = JSON.parse(event.data)
    } catch {
      invalidFrames.push(event.data)
      return
    }
    if (!isServerFrame(frame)) {
      invalidFrames.push(frame)
      return
    }
    if (frame.type === 'error') errorFrames.push(frame)
    collector.push(frame)
  })

  await opened
  console.log('  已连接')

  // 4. hello / snapshot / subscribe → history
  console.log('[4/6] 校验 hello / snapshot / history')
  const hello = await collector.waitFor(frame => frame.type === 'hello', 'hello', 10_000)
  check('hello.server 形状正确', isServerInfo(hello.server), hello.server)
  check('hello 协议版本一致', hello.server.protocol_version === PROTOCOL_VERSION, hello.server)
  check('hello.me 形状正确且是我', isMember(hello.me) && hello.me.id === me.id, hello.me)

  // 更新端点：没有登记发行时必须回 204（不是 404——404 与"部署挂了"无法区分）
  const updateCheck = await fetch(
    `${BASE}/api/updates/check?platform=linux&arch=x86_64&version=0.0.0`,
    { headers: { authorization: `Bearer ${token}` } }
  )
  check(
    '更新检查返回 204 或 200（不是 404）',
    updateCheck.status === 204 || updateCheck.status === 200,
    updateCheck.status
  )
  if (updateCheck.status === 200) {
    const release = await updateCheck.json()
    check('更新信息形状合法', isUpdateRelease(release), release)
    check('更新信息带 url 与 sha256', isString(release.url) && isString(release.sha256), release)
  }

  const snapshot = await collector.waitFor(frame => frame.type === 'snapshot', 'snapshot', 10_000)
  check('snapshot.workspace 形状正确', isWorkspace(snapshot.workspace), snapshot.workspace)
  check('snapshot.channels 全部合法', snapshot.channels.every(isChannel), snapshot.channels)
  check('snapshot.members 全部合法', snapshot.members.every(isMember), snapshot.members)
  check('snapshot.me 是我', isMember(snapshot.me) && snapshot.me.id === me.id, snapshot.me)

  // 客户端自报版本（真实客户端在 open 后立刻发这一帧）。服务端不认这一帧时
  // 会回一条 bad_frame 错误帧——第 6 步的"链路中没有 error 帧"会当场抓到。
  socket.send(
    JSON.stringify({
      type: 'client_hello',
      version: '0.1.0',
      platform: 'linux',
      arch: 'x86_64',
      flavor: 'desktop',
    })
  )

  socket.send(JSON.stringify({ type: 'subscribe', channel_ids: [channel.id] }))
  const history = await collector.waitFor(
    frame => frame.type === 'history' && frame.channel_id === channel.id,
    `history(${channel.id})`,
    10_000
  )
  check('history.channel_id 正确', history.channel_id === channel.id, history.channel_id)
  check('history.messages 全部合法 Message', history.messages.every(isMessage), history.messages)
  check('history.has_more 是布尔', isBoolean(history.has_more), history.has_more)
  const seqs = history.messages.map(message => message.seq)
  check(
    'history.messages 按 seq 升序',
    seqs.every((seq, index) => index === 0 || seq >= seqs[index - 1]),
    seqs
  )

  // 5. 发送 @echo 消息
  console.log('[5/6] 发送 @echo 消息并等待流式增量')
  const clientMsgId = `smoke-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const text = `@${AGENT_USERNAME} smoke-${Date.now()}`
  socket.send(
    JSON.stringify({
      type: 'send',
      channel_id: channel.id,
      text,
      client_msg_id: clientMsgId,
    })
  )

  const ack = await collector.waitFor(frame => frame.type === 'ack' && frame.client_msg_id === clientMsgId, 'ack', 10_000)
  check('ack.client_msg_id 匹配本地临时 id', ack.client_msg_id === clientMsgId, ack)
  check('ack.message_id 以 msg_ 开头', isString(ack.message_id) && ack.message_id.startsWith('msg_'), ack.message_id)

  const mine = await collector.waitFor(
    frame => frame.type === 'message_created' && frame.message.meta?.client_msg_id === clientMsgId,
    'message_created(我发的消息)',
    10_000
  )
  check('我发的消息 seq > 0', mine.message.seq > 0, mine.message.seq)
  check('我发的消息 blocks 是 text', mine.message.blocks.some(block => block.type === 'text'), mine.message.blocks)
  check('我发的消息 meta.client_msg_id 回显', mine.message.meta?.client_msg_id === clientMsgId, mine.message.meta)

  const agentMessageCreated = await collector.waitFor(
    frame =>
      frame.type === 'message_created' &&
      frame.message.sender_id === agent.id &&
      frame.message.state === 'streaming',
    'message_created(Agent 流式消息)',
    15_000
  )
  const agentMessageId = agentMessageCreated.message.id
  check('Agent 消息的 sender 是 agent', agentMessageCreated.message.sender_id === agent.id, agentMessageCreated.message.sender_id)
  check('Agent 消息 state=streaming', agentMessageCreated.message.state === 'streaming', agentMessageCreated.message.state)

  const delta = await collector.waitFor(
    frame => frame.type === 'block_delta' && frame.message_id === agentMessageId,
    'block_delta(Agent)',
    15_000
  )
  check('block_delta.channel_id 正确', delta.channel_id === channel.id, delta.channel_id)
  check('block_delta.block_index 是整数', Number.isInteger(delta.block_index) && delta.block_index >= 0, delta.block_index)
  check('block_delta.delta 非空', isString(delta.delta) && delta.delta.length > 0, delta.delta)

  const stateChanged = await collector.waitFor(
    frame =>
      frame.type === 'message_state_changed' &&
      frame.message_id === agentMessageId &&
      frame.state === 'final',
    'message_state_changed(final)',
    20_000
  )
  check('message_state_changed.state=final', stateChanged.state === 'final', stateChanged.state)

  // 6. 最终消息形状（从 message_created / message_updated 里取最新一份）
  console.log('[6/6] 校验最终 Agent 消息（推理块 / 工具块 / final）')
  const snapshots = collector.frames
    .filter(
      frame =>
        (frame.type === 'message_created' || frame.type === 'message_updated') &&
        frame.message.id === agentMessageId
    )
    .map(frame => frame.message)
  const finalMessage = snapshots[snapshots.length - 1]
  check('收到 Agent 消息的至少一次完整快照', finalMessage !== undefined, snapshots.length)
  if (finalMessage !== undefined) {
    check('最终消息 blocks 全部合法', finalMessage.blocks.every(isBlock), finalMessage.blocks)
    check('最终消息是 final', finalMessage.state === 'final', finalMessage.state)
    check('最终消息含正文块', finalMessage.blocks.some(block => block.type === 'text'), finalMessage.blocks.map(b => b.type))
    check('最终消息含推理块', finalMessage.blocks.some(block => block.type === 'reasoning'), finalMessage.blocks.map(b => b.type))
    const toolBlock = finalMessage.blocks.find(block => block.type === 'tool')
    check('最终消息含工具调用块', toolBlock !== undefined, finalMessage.blocks.map(b => b.type))
    if (toolBlock !== undefined) {
      check('工具块 status=succeeded', toolBlock.status === 'succeeded', toolBlock.status)
      check('工具块 name 非空', isString(toolBlock.name) && toolBlock.name.length > 0, toolBlock.name)
      check('工具块 input 是字符串', isString(toolBlock.input), toolBlock.input)
      check('工具块 output 是字符串', isString(toolBlock.output), toolBlock.output)
    }
    check(
      '最终消息 meta.agent_run 指向该 Agent',
      finalMessage.meta?.agent_run?.agent_id === agent.id,
      finalMessage.meta
    )
  }

  // 顺带验证"可选的实时帧"：出现即校验字段语义，未出现只打印跳过
  const seen = new Set(collector.frames.map(frame => frame.type))
  const membersById = new Map(boot.members.map(member => [member.id, member]))

  const presenceFrames = collector.frames.filter(frame => frame.type === 'presence_changed')
  check(
    `presence_changed 帧的 member_id / presence 合法（收到 ${presenceFrames.length} 条）`,
    presenceFrames.every(frame => membersById.has(frame.member_id) && isPresence(frame.presence)) &&
      presenceFrames.every(frame => isPresence(frame.presence)),
    presenceFrames
  )

  const activityFrames = collector.frames.filter(frame => frame.type === 'agent_activity')
  check(
    `agent_activity 帧指向 Agent 且 active_tasks 非负（收到 ${activityFrames.length} 条）`,
    activityFrames.every(
      frame =>
        membersById.get(frame.member_id)?.kind === 'agent' &&
        Number.isInteger(frame.active_tasks) &&
        frame.active_tasks >= 0
    ),
    activityFrames
  )

  const channelFrames = collector.frames.filter(frame => frame.type === 'channel_changed')
  check(
    `channel_changed 帧携带合法 Channel（收到 ${channelFrames.length} 条）`,
    channelFrames.every(frame => isChannel(frame.channel)),
    channelFrames
  )

  const typingFrames = collector.frames.filter(frame => frame.type === 'typing')
  check(
    `typing 帧的 channel_id / member_id 合法（收到 ${typingFrames.length} 条）`,
    typingFrames.every(frame => isString(frame.channel_id) && isString(frame.member_id)),
    typingFrames
  )

  check('所有收到的帧都通过 isServerFrame 守卫', invalidFrames.length === 0, invalidFrames.slice(0, 3))
  check('链路中没有 error 帧', errorFrames.length === 0, errorFrames)

  socket.close()

  console.log(`\n收到帧类型：${[...seen].sort().join(', ')}`)
  console.log(`\n结果：${passed} 项通过，${failures.length} 项失败`)
  if (failures.length > 0) {
    console.error('\n失败项：')
    for (const failure of failures) console.error(` - ${failure}`)
    process.exitCode = 1
  }
}

const timer = setTimeout(() => {
  console.error(`\n整体超时（${OVERALL_TIMEOUT_MS}ms）：服务端未在预期时间内完成流式回包`)
  process.exit(2)
}, OVERALL_TIMEOUT_MS)
timer.unref?.()

main()
  .catch(error => {
    console.error(`\nsmoke 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
  .finally(() => {
    clearTimeout(timer)
  })
