<script setup lang="ts">
/**
 * 新建频道 / 发起私聊弹窗。
 *
 * 用 ui-frame 的 NeumorphismModal（遮罩/焦点陷阱/Esc 关闭都由组件负责），
 * 宿主只管表单内容。错误提示放在弹窗内而不是全局横幅：创建动作的上下文
 * 就在这个弹窗里，用户不需要在两个地方之间来回看。
 *
 * 三种类型共用一个弹窗：
 * - dm：私聊，单选一位成员（排除自己与停用账号），不需要填频道名；
 * - private：私有频道，可多选成员，支持端到端加密；
 * - public：公开频道，可多选成员；公开频道成员会变化，服务端不允许加密。
 *
 * `initialKind` 只作为打开时的预选：每次打开仍会重置成干净表单，宿主不需要
 * 额外的打开 API，原有 `update:modelValue` / `created` 事件保持不变。
 */
import { computed, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismCheckbox,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismRadio,
  NeumorphismSelect,
  NeumorphismSwitch,
  useToast,
} from '@echolab-auto/ui-frame'
import type { NeumorphismSelectOption } from '@echolab-auto/ui-frame'
import type { Channel, ChannelKind, Member, TeamView } from '../api/types'
import { createChannel, errorMessage, listTeams } from '../api/http'
import { channelState } from '../stores/channels'
import { distributeChannelKey, e2eeState } from '../stores/e2ee'
import { session } from '../stores/session'
import { setTeams, teamState } from '../stores/teams'
import { initialsOf } from '../utils/format'

const props = defineProps<{
  modelValue: boolean
  /** 打开时预选的类型；缺省保持原有行为（公开频道）。 */
  initialKind?: 'dm' | 'private' | 'public'
  /**
   * 打开时预选的「归属子组织」（组织管理里点某个子组织的「＋ 新建频道」时传进来）。
   * 缺省 = 不归属；每次打开都是干净表单，宿主不需要额外的重置 API。
   */
  initialTeamId?: string
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'created', channel: Channel): void
}>()

const toast = useToast({ maxCount: 4 })

const name = ref('')
const topic = ref('')
const kind = ref<ChannelKind>('public')
/** M4：加密频道（只允许私有/单聊；创建后要为每个成员分发密钥信封）。 */
const encrypted = ref(false)
const selectedMemberIds = ref<string[]>([])
const memberQuery = ref('')
/** 归属子组织（'' = 不归属；单聊忽略） */
const teamId = ref('')
const teams = ref<TeamView[]>([])
const error = ref('')
const submitting = ref(false)

/**
 * 归属子组织候选：`（不归属）` + 全部子组织（按层级缩进）。
 *
 * 拉不到时退回 store 里已有的那份（侧栏/组织管理通常已经拉过）——选不了归属
 * 不该挡住建频道。
 */
const teamOptions = computed<NeumorphismSelectOption[]>(() => [
  { label: '（不归属任何子组织）', value: '' },
  ...teams.value.map(team => ({ label: team.name, value: team.id })),
])

async function reloadTeams(): Promise<void> {
  try {
    teams.value = await listTeams()
    setTeams(teams.value)
  } catch {
    teams.value = teamState.teams
  }
}

const open = computed({
  get: () => props.modelValue,
  set: value => emit('update:modelValue', value),
})

/** 非法入参（或旧宿主传了 undefined）回落到公开频道，保持接口宽松兼容。 */
function resolveInitialKind(value: ChannelKind | undefined): ChannelKind {
  return value === 'dm' || value === 'private' || value === 'public' ? value : 'public'
}

/**
 * 可选成员 = 工作区里除自己以外的可用成员（含 Agent）。
 * 停用账号不能登录也不能发言，不放进任何候选；私聊因此同时排除了本人与停用账号。
 */
const candidates = computed<Member[]>(() => {
  const meId = session.me?.id ?? ''
  return channelState.members.filter(member => member.id !== meId && !member.disabled)
})

const normalizedQuery = computed(() => memberQuery.value.trim().toLowerCase().replace(/^@/, ''))

/** 可按显示名或用户名搜索；搜索只影响列表，不会丢掉已选成员。 */
const visibleCandidates = computed<Member[]>(() => {
  const query = normalizedQuery.value
  if (query === '') return candidates.value
  return candidates.value.filter(
    member =>
      member.display_name.toLowerCase().includes(query) ||
      member.username.toLowerCase().includes(query)
  )
})

/** 私聊当前选中的对象（必须仍在本工作区的可选成员中）。 */
const dmPartner = computed<Member | null>(() => {
  if (kind.value !== 'dm') return null
  const targetId = selectedMemberIds.value[0]
  if (targetId === undefined) return null
  return candidates.value.find(member => member.id === targetId) ?? null
})

const hasSelectedAgent = computed(() => {
  if (selectedMemberIds.value.length === 0) return false
  const selected = new Set(selectedMemberIds.value)
  return channelState.members.some(member => selected.has(member.id) && member.kind === 'agent')
})

/** 公开频道不允许加密；选中的成员含 Agent 时也不能开启（Agent 拿不到频道密钥）。 */
const canEncrypt = computed(() => kind.value === 'private' && !hasSelectedAgent.value)

const modalTitle = computed(() => (kind.value === 'dm' ? '发起私聊' : '新建频道'))
const submitLabel = computed(() => (kind.value === 'dm' ? '发起私聊' : '创建'))
const errorTitle = computed(() => (kind.value === 'dm' ? '发起失败' : '创建失败'))
const membersLabel = computed(() =>
  kind.value === 'dm'
    ? '选择私聊对象（单选）'
    : `邀请成员（可选 ${candidates.value.length} 人）`
)
const kindHint = computed(() => {
  switch (kind.value) {
    case 'dm':
      return '选择一位成员，只有你们两人能看到消息'
    case 'private':
      return '仅被邀请的成员可见'
    default:
      return '工作区所有成员都能看到；成员 = 你邀请的人 + 之后在这里发言的人'
  }
})
const emptyMemberText = computed(() => {
  if (candidates.value.length === 0) {
    return kind.value === 'dm' ? '工作区里没有可发起私聊的成员' : '工作区里还没有其他成员'
  }
  return '没有匹配的成员'
})

watch(
  () => props.modelValue,
  isOpen => {
    if (!isOpen) return
    // 每次打开都是干净的表单：残留上一次的输入会让人误以为已经填过
    name.value = ''
    topic.value = ''
    kind.value = resolveInitialKind(props.initialKind)
    encrypted.value = false
    selectedMemberIds.value = []
    memberQuery.value = ''
    teamId.value = props.initialTeamId ?? ''
    error.value = ''
    submitting.value = false
    void reloadTeams()
  },
  { immediate: true }
)

/** 加密开关被隐藏/禁用时同步关掉，避免把 public 或含 Agent 的请求发到服务端。 */
watch(canEncrypt, allowed => {
  if (!allowed) encrypted.value = false
})

function changeKind(next: ChannelKind): void {
  if (submitting.value || kind.value === next) return
  kind.value = next
  error.value = ''
  memberQuery.value = ''
  if (next === 'dm') {
    // 从多人选择切到私聊：只保留第一位仍可选中的成员，保证单选语义。
    const first = selectedMemberIds.value.find(id =>
      candidates.value.some(member => member.id === id)
    )
    selectedMemberIds.value = first === undefined ? [] : [first]
  }
}

function clearMemberError(): void {
  if (error.value !== '') error.value = ''
}

function setMemberSelected(memberId: string, checked: boolean): void {
  if (submitting.value) return
  clearMemberError()
  if (checked) {
    if (!selectedMemberIds.value.includes(memberId)) {
      selectedMemberIds.value = [...selectedMemberIds.value, memberId]
    }
  } else {
    selectedMemberIds.value = selectedMemberIds.value.filter(id => id !== memberId)
  }
}

function toggleMember(memberId: string): void {
  if (submitting.value) return
  clearMemberError()
  if (kind.value === 'dm') {
    // 私聊单选：点击即替换；不把唯一对象在界面上取消成空选。
    selectedMemberIds.value = [memberId]
    return
  }
  setMemberSelected(memberId, !selectedMemberIds.value.includes(memberId))
}

function selectDmMember(memberId: string): void {
  if (submitting.value) return
  clearMemberError()
  selectedMemberIds.value = [memberId]
}

async function submit(): Promise<void> {
  if (submitting.value) return
  error.value = ''
  const me = session.me
  if (me === null) {
    error.value = '登录状态已失效，请重新登录'
    return
  }

  const requestKind = kind.value
  let channelName: string
  let channelTopic: string
  let memberIds: string[]
  let dmTarget: Member | null = null

  if (requestKind === 'dm') {
    dmTarget = dmPartner.value
    if (dmTarget === null) {
      error.value = '请选择一位成员发起私聊'
      return
    }
    // 服务端会按 kind=dm 生成展示名（dm::对方显示名::短 id）；这里仍带上非空
    // name 保持请求形状兼容，服务端不拿它当单聊的最终标题。
    channelName = dmTarget.display_name || dmTarget.username || '单聊'
    channelTopic = ''
    memberIds = [me.id, dmTarget.id]
  } else {
    channelName = name.value.trim()
    if (channelName === '') {
      error.value = '请输入频道名称'
      return
    }
    channelTopic = topic.value.trim()
    memberIds = [me.id, ...selectedMemberIds.value]
  }

  submitting.value = true
  try {
    const channel = await createChannel({
      name: channelName,
      topic: channelTopic,
      kind: requestKind,
      encrypted: encrypted.value && canEncrypt.value,
      // 服务端会自动补齐发起人，但显式带上自己更直观
      member_ids: memberIds,
      // 归属子组织：一次请求带过去（服务端建频道时校验并落库），不再「建完再 PATCH」
      ...(requestKind === 'dm' || teamId.value === '' ? {} : { team_id: teamId.value }),
    })
    // 加密频道：创建后立刻生成频道密钥并给每个成员写入信封。
    // 这一步失败不算创建失败（频道已经存在），但要明确告知——否则用户以为
    // 加密生效了，实际没人拿得到密钥。
    if (channel.encrypted && requestKind === 'private') {
      const entry = await distributeChannelKey(channel, me.id, channel.member_ids)
      if (entry === null) {
        error.value = e2eeState.error === '' ? '密钥分发失败' : `密钥分发失败：${e2eeState.error}`
        toast.addToast({ message: `频道已创建，但密钥分发失败`, type: 'error' })
      }
    }
    const successMessage =
      dmTarget === null
        ? `频道「${channel.name}」已创建`
        : `已与 ${dmTarget.display_name || dmTarget.username} 发起私聊`
    toast.addToast({ message: successMessage, type: 'success' })
    emit('created', channel)
    open.value = false
  } catch (cause) {
    // 服务端 {code,message} 的 message 原样展示
    error.value = errorMessage(cause)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <NeumorphismModal
    v-model="open"
    :title="modalTitle"
    :size="480"
    :mask-closable="false"
    :footer="true"
  >
    <div class="new-channel">
      <template v-if="kind !== 'dm'">
        <NeumorphismInput
          v-model="name"
          label="频道名称"
          placeholder="例如 product-design"
          :size="40"
          :maxlength="48"
          required
        />
        <NeumorphismInput
          v-model="topic"
          label="主题（可选）"
          placeholder="这个频道用来讨论什么？"
          :size="40"
          :maxlength="120"
        />
      </template>

      <div class="new-channel__kind">
        <span class="new-channel__label">类型</span>
        <div class="new-channel__kind-buttons" role="group" aria-label="频道类型">
          <NeumorphismButton
            :pressed="kind === 'public'"
            :size="30"
            variant="ghost"
            :disabled="submitting"
            @click="changeKind('public')"
          >
            公开频道
          </NeumorphismButton>
          <NeumorphismButton
            :pressed="kind === 'private'"
            :size="30"
            variant="ghost"
            :disabled="submitting"
            @click="changeKind('private')"
          >
            私有频道
          </NeumorphismButton>
          <NeumorphismButton
            :pressed="kind === 'dm'"
            :size="30"
            variant="ghost"
            :disabled="submitting"
            @click="changeKind('dm')"
          >
            私聊
          </NeumorphismButton>
        </div>
        <span class="new-channel__hint">
          {{ kindHint }}
          <template v-if="kind === 'private'">
            <br />
            <span
              class="new-channel__encrypted"
              :class="{ 'new-channel__encrypted--disabled': !canEncrypt }"
            >
              <NeumorphismSwitch v-model="encrypted" :size="12" :disabled="!canEncrypt" />
              <span>
                端到端加密（服务端读不到正文；Agent 无法加入）
                <template v-if="!canEncrypt"> · 已选成员含 Agent，暂不可开启</template>
              </span>
            </span>
          </template>
        </span>
      </div>

      <!-- 归属子组织：建的时候一次带上（以前只能建完再去频道设置里挂） -->
      <div v-if="kind !== 'dm'" class="new-channel__team">
        <span class="new-channel__label">归属子组织</span>
        <NeumorphismSelect
          v-model="teamId"
          :size="36"
          :options="teamOptions"
          :disabled="submitting"
          aria-label="频道归属的子组织"
        />
        <span class="new-channel__hint">
          频道挂在哪个子组织下面——只是归属标签，不改变谁能看到它；可以不选。
        </span>
      </div>

      <div class="new-channel__members">
        <span class="new-channel__label">
          {{ membersLabel }}
          <span v-if="selectedMemberIds.length > 0" class="new-channel__selected">
            已选 {{ selectedMemberIds.length }} 人
          </span>
        </span>
        <div class="new-channel__search">
          <NeumorphismInput
            v-model="memberQuery"
            inputmode="search"
            placeholder="搜索显示名或用户名"
            :size="36"
            :maxlength="48"
            aria-label="搜索成员"
          >
            <template #prefix>
              <NeumorphismIcon name="search" size="sm" tone="muted" />
            </template>
          </NeumorphismInput>
        </div>
        <div class="new-channel__member-list">
          <div
            v-for="member in visibleCandidates"
            :key="member.id"
            class="member-option"
            :class="{ 'member-option--checked': selectedMemberIds.includes(member.id) }"
            @click="toggleMember(member.id)"
          >
            <!-- Checkbox / Radio 根节点是 label：套在可点击行里时用 click.stop 避免"行 + 控件"各触发一次 -->
            <span class="member-option__check" @click.stop>
              <NeumorphismRadio
                v-if="kind === 'dm'"
                :model-value="selectedMemberIds[0] ?? ''"
                :value="member.id"
                name="new-channel-dm-target"
                :size="14"
                @update:model-value="selectDmMember(member.id)"
              />
              <NeumorphismCheckbox
                v-else
                :model-value="selectedMemberIds.includes(member.id)"
                :size="14"
                @update:model-value="setMemberSelected(member.id, $event)"
              />
            </span>
            <NeumorphismAvatar :initials="initialsOf(member.display_name)" :size="22" shape="circle" />
            <span class="member-option__name">{{ member.display_name }}</span>
            <span class="member-option__username">@{{ member.username }}</span>
            <span v-if="member.kind === 'agent'" class="member-option__agent">Agent</span>
          </div>
          <p v-if="visibleCandidates.length === 0" class="new-channel__empty">
            {{ emptyMemberText }}
          </p>
        </div>
      </div>

      <NeumorphismAlert
        v-if="error"
        type="error"
        :title="errorTitle"
        :message="error"
        :closable="false"
      />
    </div>

    <template #footer>
      <div class="new-channel__footer">
        <NeumorphismButton :size="34" variant="ghost" :disabled="submitting" @click="open = false">
          取消
        </NeumorphismButton>
        <NeumorphismButton
          :size="34"
          variant="primary"
          :loading="submitting"
          :disabled="submitting"
          @click="submit()"
        >
          {{ submitLabel }}
        </NeumorphismButton>
      </div>
    </template>
  </NeumorphismModal>
</template>

<style scoped lang="scss">
.new-channel {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
}

.new-channel__label {
  display: block;
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-secondary);
  margin-bottom: var(--et-gap-inline);
}

.new-channel__selected {
  margin-left: var(--et-gap-inline);
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-accent-text);
}

.new-channel__kind,
.new-channel__team {
  display: flex;
  flex-direction: column;
}

.new-channel__kind-buttons {
  display: flex;
  flex-wrap: wrap;
  gap: var(--et-gap-inline);
}

.new-channel__hint {
  display: block;
  margin-top: var(--et-gap-tight);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.new-channel__encrypted {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-inline);
  margin-top: var(--et-gap-tight);
  vertical-align: middle;

  &--disabled {
    opacity: 0.65;
  }
}

.new-channel__members {
  display: flex;
  flex-direction: column;
}

.new-channel__search {
  margin-bottom: var(--et-gap-inline);
}

.new-channel__member-list {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  max-height: 220px;
  max-height: min(220px, 34dvh);
  overflow-y: auto;
  padding: var(--et-pad-gutter);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-chat-sunk-bg);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
  scrollbar-width: thin;
}

.member-option {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row);
  border-radius: var(--nm-border-radius-sm);
  cursor: pointer;
  transition: background-color var(--nm-transition-fast);

  @media (hover: hover) {
    &:hover {
      background-color: color-mix(in srgb, var(--nm-accent-text) 8%, transparent);
    }
  }

  &--checked {
    background-color: var(--nm-chat-user-bg);
  }
}

.member-option__check {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.member-option__name {
  min-width: 0;
  overflow: hidden;
  font-size: var(--nm-font-sm);
  color: var(--nm-text-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.member-option__username {
  min-width: 0;
  overflow: hidden;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-family: var(--nm-font-mono);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.member-option__agent {
  margin-left: auto;
  flex-shrink: 0;
  font-size: var(--nm-font-xs);
  padding: 1px var(--et-pad-row);
  border-radius: var(--nm-border-radius-full);
  color: var(--nm-accent-text);
  border: 1px solid var(--nm-accent-text);
}

.new-channel__empty {
  margin: 0;
  padding: var(--et-pad-row);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.new-channel__footer {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
  width: 100%;
}

/*
 * 触屏：选中行从视觉上的紧凑高度抬到 44px 命中区（与 ChannelSidebar / MemberPanel 同判据）。
 * 底色 / 圆角 / 内距仍走新拟物 token，不改变其余布局。
 */
@media (pointer: coarse) {
  .member-option {
    min-height: 44px;
  }
}
</style>
