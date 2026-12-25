<script setup lang="ts">
/**
 * 成员管理（M1）：邀请 / 改角色 / 停用 / 移除 / 转移所有权。
 *
 * 权限策略是"前端先灰掉 + 服务端仍会拒"的双层：
 * 前端禁用只是省一次必然失败的往返，**不是**授权——真正的判定在
 * `Permissions::allow`（服务端 permissions.rs）。所以这里所有写操作都把
 * 服务端返回的 message 原样抛给用户，不做文案改写（否则两端口径会对不上）。
 *
 * 角色下拉的规则（与 http_admin.rs 对齐）：
 * - `owner` 不能在这里"选出来"：所有权只能通过独立的转移接口交接
 *   （服务端会直接拒绝邀请/修改成 owner），所以 owner 那一行显示标签而不是下拉；
 * - `admin` 只有 owner 能授予（服务端 invite_member / update_member 都有这条校验）；
 * - 自己的角色不能改（"避免自封管理员"），因此自己那一行的下拉是禁用的。
 */
import { computed, reactive, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismCheckbox,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismSelect,
  NeumorphismSwitch,
  NeumorphismTag,
  useToast,
} from '@echolab-auto/ui-frame'
import type { NeumorphismSelectOption } from '@echolab-auto/ui-frame'
import {
  createAgent,
  errorMessage,
  inviteMember,
  listAgents,
  removeMember,
  rotateAgentToken,
  transferOwnership,
  updateAgent,
  updateMember,
} from '../api/http'
import type { AgentStatusSummary, Member, Role } from '../api/types'
import { channelState, upsertMember } from '../stores/channels'
import { session } from '../stores/session'
import { initialsOf } from '../utils/format'
import { writeClipboardText } from '../utils/clipboard'

const props = defineProps<{ modelValue: boolean }>()

const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const toast = useToast({ maxCount: 4 })

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const me = computed(() => session.me)
const isOwner = computed(() => me.value?.role === 'owner')
const canManage = computed(() => me.value?.role === 'owner' || me.value?.role === 'admin')

const members = computed<Member[]>(() => channelState.members)

// ─────────────────────────── 角色下拉 ───────────────────────────

const ROLE_LABEL: Record<Role, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
  guest: '访客',
}

/**
 * 可授予的角色。`admin` 在非 owner 视角下 disabled 而不是隐藏：
 * 隐藏会让人以为"这个版位不存在"，置灰 + 提示才能解释规则。
 */
const roleOptions = computed<NeumorphismSelectOption[]>(() => [
  { label: ROLE_LABEL.admin, value: 'admin', disabled: !isOwner.value },
  { label: ROLE_LABEL.member, value: 'member' },
  { label: ROLE_LABEL.guest, value: 'guest' },
])

/** 单行是否允许改角色 / 停用 / 移除。 */
function canEditRole(member: Member): boolean {
  if (!canManage.value) return false
  if (member.role === 'owner') return false
  if (member.id === me.value?.id) return false
  // admin 之间平级：只有 owner 能改 admin（与服务端一致）
  if (member.role === 'admin' && !isOwner.value) return false
  return true
}

function canToggleDisabled(member: Member): boolean {
  return canEditRole(member)
}

function canRemove(member: Member): boolean {
  if (member.role === 'owner') return false
  if (member.id === me.value?.id) return false
  if (!canManage.value) return false
  if (member.role === 'admin' && !isOwner.value) return false
  return true
}

// ─────────────────────────── 行级修改 ───────────────────────────

/** 正在提交的成员 id：逐行禁用，避免连点发出两次 PATCH。 */
const busyMemberId = ref<string | null>(null)

async function changeRole(member: Member, value: string | number | (string | number)[] | undefined): Promise<void> {
  if (typeof value !== 'string') return
  const role = value as Role
  if (role === member.role) return
  if (role === 'owner') {
    // owner 只能转移（见文件头注释）：这条分支理论上不会走到，防御性保留
    toast.addToast({ message: '所有权只能通过「转移所有权」交接', type: 'warning' })
    return
  }
  busyMemberId.value = member.id
  try {
    const updated = await updateMember(member.id, { role })
    upsertMember(updated)
    toast.addToast({ message: `${member.display_name} 的角色已改为${ROLE_LABEL[role]}`, type: 'success' })
  } catch (cause) {
    // 服务端 message 原样展示
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    busyMemberId.value = null
  }
}

async function toggleDisabled(member: Member, disabled: boolean): Promise<void> {
  busyMemberId.value = member.id
  try {
    const updated = await updateMember(member.id, { disabled })
    upsertMember(updated)
    toast.addToast({
      message: `${member.display_name} 已${disabled ? '停用' : '启用'}`,
      type: 'success',
    })
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    busyMemberId.value = null
  }
}

// ─────────────────────────── 二次确认（移除 / 转移） ───────────────────────────

interface PendingAction {
  title: string
  message: string
  confirmLabel: string
  /** 真正执行的动作 */
  run: () => Promise<void>
}

const pendingAction = ref<PendingAction | null>(null)
const confirming = ref(false)

function askRemove(member: Member): void {
  pendingAction.value = {
    title: '移除成员',
    message: `确定把 ${member.display_name}（@${member.username}）移出工作区？TA 在该工作区的身份与登录凭据都会被删除。`,
    confirmLabel: '移除',
    run: async () => {
      await removeMember(member.id)
      toast.addToast({ message: `${member.display_name} 已被移出工作区`, type: 'success' })
    },
  }
  confirming.value = true
}

function askTransfer(member: Member): void {
  pendingAction.value = {
    title: '转移所有权',
    message: `把工作区所有权转移给 ${member.display_name}？转移后你自己的角色会变成管理员，且无法自行撤销。`,
    confirmLabel: '转移',
    run: async () => {
      await transferOwnership(member.id)
      toast.addToast({ message: `工作区所有权已转移给 ${member.display_name}`, type: 'success' })
      // 角色变化由服务端广播 member_changed 帧驱动；这里不动本地状态，避免两处真相
    },
  }
  confirming.value = true
}

async function runPendingAction(): Promise<void> {
  const action = pendingAction.value
  if (action === null) return
  try {
    await action.run()
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    confirming.value = false
    pendingAction.value = null
  }
}

// ─────────────────────────── 邀请成员 ───────────────────────────

interface InviteForm {
  username: string
  displayName: string
  role: Role
}

const invite = reactive<InviteForm>({ username: '', displayName: '', role: 'member' })
const inviting = ref(false)
const inviteError = ref('')
/** 服务端只在邀请响应里回一次明文密码，必须留在界面上让管理员抄走 */
const issuedPassword = ref('')
const issuedFor = ref('')

const inviteRoleOptions = computed<NeumorphismSelectOption[]>(() =>
  roleOptions.value.filter(option => option.value !== 'owner')
)

function resetInvite(): void {
  invite.username = ''
  invite.displayName = ''
  invite.role = 'member'
  inviteError.value = ''
  issuedPassword.value = ''
  issuedFor.value = ''
}

watch(
  () => props.modelValue,
  isOpen => {
    // 每次打开都清空：上一次邀请的初始密码 / Agent 令牌绝不能留在屏幕上
    // （"只显示这一次" 的承诺要在界面上兑现，而不是靠用户自觉）
    if (isOpen) {
      resetInvite()
      resetAgentForm()
      issuedToken.value = ''
      issuedTokenFor.value = ''
      void refreshAgentStatus()
    }
  }
)

// ─────────────────────────── Agent ───────────────────────────
//
// Agent 与人类共用成员表，但**创建与凭证的规则完全不同**：
//
// - 人类靠"邀请 + 初始密码登录"，密码可由本人修改；
// - Agent 只有一条长期令牌，**明文只在签发的那一刻出现一次**（创建 / 换令牌），
//   之后服务端只存哈希——所以界面上必须把这两次返回的值摆出来让人抄走，
//   关掉窗口就再也拿不到了。
//
// 这也是"为什么换令牌要二次确认"的由来：轮换会**立刻断开**该 Agent 当前连接，
// 而且旧令牌永久失效。agent-module-echo-team 那类常驻客户端会开始用旧值
// 重连失败，直到有人把新值填过去。

/** Agent 在线状态：`id → 状态`。拿不到就不显示状态，不影响其它操作。 */
const agentStatus = ref<Map<string, AgentStatusSummary>>(new Map())
/** 正在签发令牌的成员 id（换令牌是逐行动作，避免连点）。 */
const rotatingId = ref<string | null>(null)
/** 刚签发的明文令牌，只留在界面上一次。 */
const issuedToken = ref('')
const issuedTokenFor = ref('')

async function refreshAgentStatus(): Promise<void> {
  try {
    const list = await listAgents()
    agentStatus.value = new Map(list.map(item => [item.member.id, item]))
  } catch {
    // 状态是"锦上添花"：这个接口挂了不该让整个管理面打不开
  }
}

/** 某个 Agent 的在线摘要；`undefined` = 状态未知（接口还没回来 / 失败）。 */
function agentPresence(member: Member): string {
  const status = agentStatus.value.get(member.id)
  if (status === undefined) return ''
  if (!status.online) return '离线'
  return status.active_tasks > 0 ? `在线 · ${status.active_tasks} 个任务` : '在线'
}

async function rotateToken(member: Member): Promise<void> {
  if (rotatingId.value !== null) return
  rotatingId.value = member.id
  try {
    const result = await rotateAgentToken(member.id)
    issuedToken.value = result.token
    issuedTokenFor.value = member.username
    await refreshAgentStatus()
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    rotatingId.value = null
  }
}

interface AgentForm {
  username: string
  displayName: string
  description: string
  /** 能力位。只暴露对 Team 场景有意义的三个，其余走缺省。 */
  streaming: boolean
  toolCalls: boolean
  proactive: boolean
}

const agentForm = reactive<AgentForm>({
  username: '',
  displayName: '',
  description: '',
  streaming: true,
  toolCalls: true,
  proactive: true,
})
const creatingAgent = ref(false)
const agentError = ref('')

function resetAgentForm(): void {
  agentForm.username = ''
  agentForm.displayName = ''
  agentForm.description = ''
  agentForm.streaming = true
  agentForm.toolCalls = true
  agentForm.proactive = true
  agentError.value = ''
}

/** 创建成功后只清输入框，保留刚签发的令牌提示。 */
function resetAgentDraftOnly(): void {
  agentForm.username = ''
  agentForm.displayName = ''
  agentForm.description = ''
}

async function submitAgent(): Promise<void> {
  if (creatingAgent.value) return
  agentError.value = ''
  const username = agentForm.username.trim()
  if (username === '') {
    agentError.value = '请输入 Agent 的用户名'
    return
  }
  creatingAgent.value = true
  try {
    const result = await createAgent({
      username,
      display_name: agentForm.displayName.trim() === '' ? undefined : agentForm.displayName.trim(),
      description: agentForm.description.trim() === '' ? undefined : agentForm.description.trim(),
      capabilities: {
        streaming: agentForm.streaming,
        reasoning: false,
        tool_calls: agentForm.toolCalls,
        multi_turn: true,
        proactive: agentForm.proactive,
      },
    })
    upsertMember(result.me)
    issuedToken.value = result.token
    issuedTokenFor.value = result.me.username
    resetAgentDraftOnly()
    await refreshAgentStatus()
  } catch (cause) {
    const message = errorMessage(cause)
    agentError.value = message
    toast.addToast({ message, type: 'error' })
  } finally {
    creatingAgent.value = false
  }
}

/** 复制明文令牌（剪贴板不可用时如实报错，不假装成功）。 */
const copiedToken = ref(false)

async function copyToken(): Promise<void> {
  if (issuedToken.value === '') return
  try {
    await writeClipboardText(issuedToken.value)
    copiedToken.value = true
    window.setTimeout(() => {
      copiedToken.value = false
    }, 1500)
  } catch (cause) {
    toast.addToast({ message: `复制失败：${errorMessage(cause)}`, type: 'error' })
  }
}

async function submitInvite(): Promise<void> {
  if (inviting.value) return
  inviteError.value = ''
  const username = invite.username.trim()
  if (username === '') {
    inviteError.value = '请输入用户名'
    return
  }
  if (invite.role === 'admin' && !isOwner.value) {
    inviteError.value = '只有所有者可以邀请管理员'
    return
  }
  inviting.value = true
  try {
    const result = await inviteMember({
      username,
      display_name: invite.displayName.trim() === '' ? undefined : invite.displayName.trim(),
      role: invite.role,
    })
    upsertMember(result.member)
    if (result.password !== undefined && result.password !== '') {
      issuedPassword.value = result.password
      issuedFor.value = result.member.username
    } else {
      toast.addToast({ message: `已邀请 ${result.member.display_name}`, type: 'success' })
    }
    resetInviteDraftOnly()
  } catch (cause) {
    const message = errorMessage(cause)
    // 弹窗内留一份（表单上下文），同时用 Toast 广播：邀请失败常发生在
    // "以为已经发出去了"的瞬间，两个位置都能看到才不会漏
    inviteError.value = message
    toast.addToast({ message, type: 'error' })
  } finally {
    inviting.value = false
  }
}

/** 邀请成功后只清输入框，保留刚生成的初始密码提示。 */
function resetInviteDraftOnly(): void {
  invite.username = ''
  invite.displayName = ''
  invite.role = 'member'
}

// ─────────────────────────── Agent：能力与订阅（编辑已有 Agent） ───────────────────────────

/*
 * 桌面端原来没有「改已有 Agent 能力」的入口：那三个开关只在**新建** Agent 时
 * 出现（「可主动发言」的勾选只在手机端的「组织」页有）。于是"让 Agent 不用被
 * @ 也能接常规消息"这件事，在桌面客户端里无处可点 —— 这个弹窗补的就是这一格。
 *
 * 两个字段一起改，因为它们是一件事的两个维度：
 * - `capabilities.proactive`：要不要主动响应（不勾 → 只有被 @ 或单聊才叫醒）；
 * - `subscriptions`：在哪些频道里响应。**空数组 = 它所在的所有频道**（服务端
 *   `agents_to_wake` 的判据），勾了就是白名单。
 */

/** 正在编辑能力的 Agent；`null` = 弹窗关着。 */
const capsAgent = ref<Member | null>(null)
const capsOpen = computed({
  get: () => capsAgent.value !== null,
  set: (value: boolean) => {
    if (!value) capsAgent.value = null
  },
})

const capsForm = reactive({
  streaming: true,
  toolCalls: true,
  proactive: false,
  /** 订阅的频道 id；空 = 全部（服务端口径） */
  subscriptions: [] as string[],
})
const savingCaps = ref(false)
const capsError = ref('')

/** 这个 Agent 所在的（非单聊）频道——订阅只能从它自己的频道里选。 */
const capsChannels = computed(() => {
  const agent = capsAgent.value
  if (agent === null) return []
  return channelState.channels.filter(
    channel => channel.kind !== 'dm' && channel.member_ids.includes(agent.id)
  )
})

function openCapabilities(member: Member): void {
  const capabilities = member.agent?.capabilities
  capsForm.streaming = capabilities?.streaming ?? true
  capsForm.toolCalls = capabilities?.tool_calls ?? true
  capsForm.proactive = capabilities?.proactive ?? false
  capsForm.subscriptions = [...(member.agent?.subscriptions ?? [])]
  capsError.value = ''
  capsAgent.value = member
}

function toggleCapsChannel(channelId: string, checked: boolean): void {
  const next = new Set(capsForm.subscriptions)
  if (checked) next.add(channelId)
  else next.delete(channelId)
  capsForm.subscriptions = [...next]
}

async function submitCapabilities(): Promise<void> {
  const agent = capsAgent.value
  if (agent === null || savingCaps.value) return
  savingCaps.value = true
  capsError.value = ''
  try {
    const current = agent.agent?.capabilities
    const updated = await updateAgent(agent.id, {
      capabilities: {
        streaming: capsForm.streaming,
        reasoning: current?.reasoning ?? false,
        tool_calls: capsForm.toolCalls,
        multi_turn: current?.multi_turn ?? true,
        proactive: capsForm.proactive,
      },
      subscriptions: capsForm.subscriptions,
    })
    upsertMember(updated)
    toast.addToast({ message: `${agent.display_name} 的能力已更新`, type: 'success' })
    capsAgent.value = null
  } catch (cause) {
    capsError.value = errorMessage(cause)
  } finally {
    savingCaps.value = false
  }
}
</script>


<template>
  <NeumorphismModal v-model="open" title="成员管理" :size="640" :footer="false">
    <div class="manage">
      <p v-if="!canManage" class="manage__readonly">
        你的角色只能查看成员列表；邀请、改角色、停用与移除需要管理员权限。
      </p>

      <!-- 明文令牌：只在签发那一刻存在。放在列表之前是刻意的——它比
           任何一行成员都重要，滚到下面才看见等于没提示。 -->
      <div v-if="issuedToken !== ''" class="issued-token" role="alert">
        <div class="issued-token__head">
          <span class="issued-token__title">@{{ issuedTokenFor }} 的令牌</span>
          <NeumorphismTag variant="warning" :size="10" rounded>只显示这一次</NeumorphismTag>
        </div>
        <code class="issued-token__value">{{ issuedToken }}</code>
        <div class="issued-token__foot">
          <span class="issued-token__hint">
            关掉本窗口后无法再次查看；丢了只能重新签发（旧令牌会同时失效）。
          </span>
          <NeumorphismButton variant="ghost" :size="28" @click="copyToken">
            {{ copiedToken ? '已复制' : '复制' }}
          </NeumorphismButton>
        </div>
      </div>

      <section class="manage__list" aria-label="成员列表">
        <article v-for="member in members" :key="member.id" class="member-row">
          <NeumorphismAvatar :initials="initialsOf(member.display_name)" :size="30" shape="circle" />
          <div class="member-row__text">
            <span class="member-row__name">
              {{ member.display_name }}
              <NeumorphismTag v-if="member.id === me?.id" variant="info" :size="10" rounded>我</NeumorphismTag>
              <NeumorphismTag v-if="member.kind === 'agent'" variant="primary" :size="10" rounded>Agent</NeumorphismTag>
              <NeumorphismTag v-if="member.disabled" variant="error" :size="10" rounded>已停用</NeumorphismTag>
            </span>
            <span class="member-row__username">
              @{{ member.username }}<template v-if="agentPresence(member) !== ''"> · {{ agentPresence(member) }}</template>
            </span>
          </div>

          <!-- owner 不能通过下拉产生，只能走转移 -->
          <NeumorphismTag v-if="member.role === 'owner'" variant="warning" :size="11">
            {{ ROLE_LABEL.owner }}
          </NeumorphismTag>
          <NeumorphismSelect
            v-else-if="member.kind === 'human'"
            class="member-row__role"
            :model-value="member.role"
            :options="roleOptions"
            :size="30"
            :disabled="!canEditRole(member) || busyMemberId === member.id"
            @update:model-value="value => changeRole(member, value)"
          />

          <NeumorphismSwitch
            v-if="member.kind === 'human' && member.role !== 'owner'"
            class="member-row__switch"
            :model-value="member.disabled"
            :size="22"
            :disabled="!canToggleDisabled(member) || busyMemberId === member.id"
            @update:model-value="value => toggleDisabled(member, value)"
          />

          <NeumorphismButton
            v-if="isOwner && member.kind === 'human' && member.role !== 'owner'"
            variant="ghost"
            shape="square"
            :size="26"
            title="转移所有权给该成员"
            aria-label="转移所有权"
            :disabled="busyMemberId === member.id"
            @click="askTransfer(member)"
          >
            <NeumorphismIcon name="star" size="xs" />
          </NeumorphismButton>

          <NeumorphismButton
            v-if="member.kind === 'agent' && canManage"
            class="member-row__caps"
            variant="ghost"
            shape="square"
            :size="26"
            :title="`能力与频道订阅（主动响应：${member.agent?.capabilities.proactive ? '开' : '关'}）`"
            aria-label="能力与订阅"
            @click="openCapabilities(member)"
          >
            <NeumorphismIcon name="gear" size="xs" />
          </NeumorphismButton>

          <NeumorphismButton
            v-if="member.kind === 'agent' && canManage"
            variant="ghost"
            shape="square"
            :size="26"
            title="重新签发令牌（旧令牌立即失效）"
            aria-label="换令牌"
            :disabled="rotatingId !== null"
            @click="rotateToken(member)"
          >
            <NeumorphismIcon name="refresh" size="xs" />
          </NeumorphismButton>

          <NeumorphismButton
            v-if="canRemove(member)"
            variant="ghost"
            shape="square"
            :size="26"
            title="移除成员"
            aria-label="移除成员"
            :disabled="busyMemberId === member.id"
            @click="askRemove(member)"
          >
            <NeumorphismIcon name="trash" size="xs" />
          </NeumorphismButton>
        </article>
      </section>

      <!-- 邀请表单：只有有管理权限的人需要看到 -->
      <section v-if="canManage" class="invite" aria-label="邀请成员">
        <h3 class="invite__title">邀请成员</h3>
        <div class="invite__row">
          <NeumorphismInput
            v-model="invite.username"
            class="invite__field"
            label="用户名"
            placeholder="只能包含字母、数字、下划线与连字符"
            :size="38"
          />
          <NeumorphismInput
            v-model="invite.displayName"
            class="invite__field"
            label="显示名（可选）"
            placeholder="缺省与用户名相同"
            :size="38"
          />
          <NeumorphismSelect
            v-model="invite.role"
            class="invite__role"
            label="角色"
            :options="inviteRoleOptions"
            :size="38"
          />
          <NeumorphismButton
            class="invite__submit"
            variant="primary"
            :size="38"
            :loading="inviting"
            :disabled="inviting"
            @click="submitInvite"
          >
            邀请
          </NeumorphismButton>
        </div>

        <NeumorphismAlert
          v-if="inviteError"
          type="error"
          title="邀请失败"
          :message="inviteError"
          :closable="false"
        />

        <!-- 初始密码只回一次，必须醒目且可抄写 -->
        <NeumorphismAlert
          v-if="issuedPassword"
          type="warning"
          title="初始密码（只显示这一次）"
          :message="`@${issuedFor} 的初始密码：${issuedPassword} — 请立即转交给对方，关闭本窗口后无法再次查看。`"
          :closable="false"
        />
      </section>

      <!-- ───────────── 新建 Agent ─────────────
           Agent 与人类走两条完全不同的创建路径：这里不设密码、只签发令牌。
           令牌的展示在列表上方那个唯一的区块里（同一时刻只显示一份）。 -->
      <section v-if="canManage" class="invite" aria-label="新建 Agent">
        <h3 class="invite__title">新建 Agent</h3>
        <p class="invite__note">
          Agent 只有一条长期令牌，没有密码。创建后立刻签发，明文只显示一次。
        </p>
        <div class="invite__row">
          <NeumorphismInput
            v-model="agentForm.username"
            class="invite__field"
            label="用户名"
            placeholder="只能包含字母、数字、下划线与连字符"
            :size="38"
          />
          <NeumorphismInput
            v-model="agentForm.displayName"
            class="invite__field"
            label="显示名（可选）"
            placeholder="缺省与用户名相同"
            :size="38"
          />
          <NeumorphismButton
            class="invite__submit"
            variant="primary"
            :size="38"
            :loading="creatingAgent"
            :disabled="creatingAgent"
            @click="submitAgent"
          >
            创建
          </NeumorphismButton>
        </div>
        <NeumorphismInput
          v-model="agentForm.description"
          class="invite__field"
          label="描述（可选）"
          placeholder="这个 Agent 负责什么——它会出现在成员列表里，也是给人看的"
          :size="38"
        />

        <div class="agent-caps">
          <!-- NeumorphismSwitch 没有 label 插槽/属性，文字只能自己包一层 -->
          <label class="agent-cap">
            <NeumorphismSwitch v-model="agentForm.streaming" :size="22" />
            <span class="agent-cap__text">流式输出</span>
          </label>
          <label class="agent-cap">
            <NeumorphismSwitch v-model="agentForm.toolCalls" :size="22" />
            <span class="agent-cap__text">可以调工具</span>
          </label>
          <label class="agent-cap">
            <NeumorphismSwitch v-model="agentForm.proactive" :size="22" />
            <span class="agent-cap__text">主动响应频道消息</span>
          </label>
        </div>
        <p class="invite__note">
          这三个能力位决定服务端在什么情况下把消息派给它：不勾「主动响应」时，
          只有被 <code>@</code> 或单聊才会叫醒它。
        </p>

        <NeumorphismAlert
          v-if="agentError"
          type="error"
          title="创建失败"
          :message="agentError"
          :closable="false"
        />
      </section>
    </div>
  </NeumorphismModal>

  <!--
    已有 Agent 的能力与频道订阅（只有管理员 / 所有者能打开 —— 入口按钮 v-if 已挡一层，
    服务端 update_agent 还会再校验一次）。
  -->
  <NeumorphismModal
    v-model="capsOpen"
    :title="`能力与订阅 · ${capsAgent?.display_name ?? ''}`"
    :size="440"
    :footer="true"
    confirm-label="保存"
    cancel-label="取消"
    @confirm="submitCapabilities"
  >
    <div class="caps">
      <section class="caps__block" aria-label="能力">
        <label class="agent-cap">
          <NeumorphismSwitch v-model="capsForm.streaming" :size="22" />
          <span class="agent-cap__text">流式输出</span>
        </label>
        <label class="agent-cap">
          <NeumorphismSwitch v-model="capsForm.toolCalls" :size="22" />
          <span class="agent-cap__text">可以调工具</span>
        </label>
        <label class="agent-cap">
          <NeumorphismSwitch v-model="capsForm.proactive" :size="22" />
          <span class="agent-cap__text">主动响应频道消息</span>
        </label>
        <p class="invite__note">
          不勾「主动响应」时，只有被 <code>@</code> 或单聊才会叫醒它；
          勾上之后，它所在频道里的每一条消息都会派给它（每条都开一轮推理）。
        </p>
      </section>

      <section class="caps__block" aria-label="频道订阅">
        <h4 class="caps__title">在哪些频道里主动响应</h4>
        <p class="invite__note">
          <template v-if="capsForm.subscriptions.length === 0">
            当前不勾选 = <strong>它所在的所有频道</strong>都响应。
          </template>
          <template v-else>
            只在这些频道里响应（别的频道仍然只有被 @ 或单聊才响应）。
          </template>
        </p>
        <p v-if="capsChannels.length === 0" class="caps__empty">它还没加入任何频道。</p>
        <NeumorphismCheckbox
          v-for="channel in capsChannels"
          :key="channel.id"
          class="caps__channel"
          :model-value="capsForm.subscriptions.includes(channel.id)"
          :size="16"
          :label="channel.name"
          @update:model-value="checked => toggleCapsChannel(channel.id, checked)"
        />
      </section>

      <NeumorphismAlert
        v-if="capsError"
        type="error"
        title="保存失败"
        :message="capsError"
        :closable="false"
      />
    </div>
  </NeumorphismModal>

  <NeumorphismModal
    v-model="confirming"
    :title="pendingAction?.title ?? ''"
    :size="400"
    :footer="true"
    :confirm-label="pendingAction?.confirmLabel ?? '确定'"
    cancel-label="取消"
    @confirm="runPendingAction"
  >
    <p class="confirm-text">{{ pendingAction?.message ?? '' }}</p>
  </NeumorphismModal>
</template>

<style scoped lang="scss">
.manage {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
  max-height: min(64vh, 620px);
  overflow-y: auto;
  scrollbar-width: thin;
}

.manage__readonly {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.manage__list {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.member-row {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row);
  border-radius: var(--nm-border-radius-sm);

  &:hover {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }
}

.member-row__text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}

.member-row__name {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.member-row__username {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.member-row__role {
  flex: none;
  width: 110px;
}

.member-row__switch {
  flex: none;
}

.invite {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  padding-top: var(--et-gap-inline);
  border-top: 1px solid var(--nm-shadow-dark);
}

.invite__title {
  margin: 0;
  font-size: var(--nm-font-sm);
  font-weight: 700;
  color: var(--nm-text-secondary);
}

.invite__row {
  display: flex;
  align-items: flex-end;
  gap: var(--et-gap-inline);
  flex-wrap: wrap;
}

.invite__field {
  flex: 1 1 160px;
  min-width: 140px;
}

.invite__role {
  flex: none;
  width: 120px;
}

.invite__submit {
  flex: none;
}

/* 明文令牌：视觉上要比普通提示更"扎眼"——它是这个窗口里唯一不可再生的东西。
   用警示色边框 + 等宽字体，复制按钮靠右，扫一眼就能定位。 */
.issued-token {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  padding: var(--et-pad-row) var(--et-pad-panel);
  border: 1px solid var(--nm-color-warning, #d99a2b);
  border-radius: var(--nm-border-radius-sm);
  background-color: color-mix(in srgb, var(--nm-color-warning, #d99a2b) 8%, transparent);
}

.issued-token__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
}

.issued-token__title {
  font-size: var(--nm-font-sm);
  font-weight: 700;
  color: var(--nm-text-primary);
}

.issued-token__value {
  display: block;
  padding: var(--et-pad-gutter) var(--et-pad-row);
  border-radius: var(--nm-border-radius-xs, 4px);
  background-color: var(--nm-surface-sunken, rgba(0, 0, 0, 0.12));
  font-family: var(--nm-font-mono, ui-monospace, monospace);
  font-size: var(--nm-font-xs);
  word-break: break-all;
  user-select: all;
}

.issued-token__foot {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
}

.issued-token__hint {
  flex: 1;
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  color: var(--nm-text-placeholder);
}

/* 能力位：三个开关横排，窄容器下自动折行 */
.agent-caps {
  display: flex;
  gap: var(--et-gap-section);
  flex-wrap: wrap;
}

.agent-cap {
  display: flex;
  align-items: center;
  gap: var(--et-gap-tight);
  cursor: pointer;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
}

.agent-cap__text {
  user-select: none;
}

.invite__note {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-placeholder);
}

.confirm-text {
  margin: 0;
  font-size: var(--nm-font-sm);
  line-height: 1.65;
  color: var(--nm-text-secondary);
}

/* 能力与订阅弹窗：两块内容（能力开关 / 频道订阅）上下排 */
.caps {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
}

.caps__block {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
}

.caps__title {
  margin: 0;
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-placeholder);
  letter-spacing: 0.06em;
}

.caps__channel {
  align-self: flex-start;
}

.caps__empty {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}
</style>
