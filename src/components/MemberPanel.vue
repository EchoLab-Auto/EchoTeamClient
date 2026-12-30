<script setup lang="ts">
/**
 * 右栏：成员面板。
 *
 * 分「成员」「Agent」两组不是装饰：Agent 有普通成员没有的信息（能力声明、
 * 模型、活跃任务数），混在一列里会让这些字段无处安放。分组后 Agent 可以
 * 用卡片形态展示能力标签，人类成员保持单行紧凑。
 *
 * M1 起这里还是两个"人员自助"入口的落点：
 * - 「组织管理」→ TeamManageModal（子组织树 + 频道；所有人可看，写操作要 owner/admin）；
 * - 「管理成员」→ MemberManageModal（仅 owner/admin 可见，服务端仍会再校验）；
 * - 自己那一行的「修改密码」→ 本地弹窗（设置抽屉由 M4 负责，改密不放那边，
 *   避免两个 agent 同时改同一个文件）。
 */
import { computed, ref } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismCheckbox,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismStatusDot,
  useToast,
} from '@echolab-auto/ui-frame'
import { addChannelMembers, changePassword, errorMessage } from '../api/http'
import type { AgentCapabilities, Channel, Member } from '../api/types'
import { agentActivityOf, channelState, membersOfChannel, upsertChannel } from '../stores/channels'
import { isAdminRole, session } from '../stores/session'
import { initialsOf } from '../utils/format'
import AgentTaskHistory from './AgentTaskHistory.vue'
import MemberManageModal from './MemberManageModal.vue'
import TeamManageModal from './TeamManageModal.vue'

const emit = defineEmits<{
  (e: 'direct-message', id: string): void
  /** 桌面端：用户点了成员栏头部的「折叠」按钮。由 AppShell 把这一栏收掉。 */
  (e: 'collapse'): void
}>()
const props = defineProps<{
  channel: Channel | null
  /**
   * 是否显示「折叠成员栏」按钮。桌面三栏才给；移动端这一栏是抽屉，
   * 点遮罩 / 返回手势就关，不需要再放一个折叠按钮。
   */
  collapsible?: boolean
}>()

const channelMembers = computed(() => membersOfChannel(props.channel))
const humans = computed(() => channelMembers.value.filter(member => member.kind === 'human'))
const agents = computed(() => channelMembers.value.filter(member => member.kind === 'agent'))

function presenceStatus(member: Member): 'online' | 'offline' | 'busy' | 'connecting' {
  switch (member.presence) {
    case 'online':
      return 'online'
    case 'busy':
      return 'busy'
    case 'away':
      // StatusDot 没有 away 档：用 busy 的视觉语义（"不在最佳响应状态"）
      return 'busy'
    default:
      return 'offline'
  }
}

function presenceLabel(member: Member): string {
  switch (member.presence) {
    case 'online':
      return '在线'
    case 'away':
      return '离开'
    case 'busy':
      return member.kind === 'agent' ? '执行任务中' : '忙碌'
    default:
      return '离线'
  }
}

/** 能力标签：只展示 Agent 声明支持的项，未声明的能力显示出来只会误导。 */
const capabilityLabels: Array<{ key: keyof AgentCapabilities; label: string }> = [
  { key: 'streaming', label: '流式' },
  { key: 'reasoning', label: '推理' },
  { key: 'tool_calls', label: '工具' },
  { key: 'proactive', label: '主动' },
]

function capabilitiesOf(member: Member): Array<{ key: string; label: string }> {
  const capabilities = member.agent?.capabilities
  if (capabilities === undefined) return []
  return capabilityLabels
    .filter(item => capabilities[item.key])
    .map(item => ({ key: item.key, label: item.label }))
}

function activeTasksOf(member: Member): number {
  return agentActivityOf(member.id)
}

// ─────────────────────────── 成员管理入口 ───────────────────────────

const me = computed(() => session.me)
const canManageMembers = computed(() => isAdminRole(me.value?.role))
const showManage = ref(false)
/** 组织管理弹窗（子组织树 + 频道）。 */
const showTeams = ref(false)

// ─────────────────────────── 添加现有成员 / Agent 到本频道 ───────────────────────────
//
// 分组标题旁的「+ 添加」是**往当前频道加人**（从工作区已有的成员 / Agent 里挑），
// 不是新建账号——新建账号 / 建 Agent 仍然在「管理成员」里。
// 公开频道的成员是显式名单（0.3.63 起），所以公开频道也要能「加人」。
// 服务端 `POST /api/channels/{id}/members`：频道成员或管理员都能加；私聊不能加。

/** 当前频道还能不能加人：私聊固定两位；访客不能。 */
const canAddToChannel = computed<boolean>(() => {
  const channel = props.channel
  if (channel === null) return false
  return channel.kind !== 'dm' && me.value?.role !== 'guest'
})

const addOpen = ref(false)
/** 这次要加的是「成员」还是「Agent」 */
const addKind = ref<'human' | 'agent'>('agent')
const addPick = ref<string[]>([])
const addError = ref('')
const adding = ref(false)

/** 候选 = 工作区里还没进这个频道的同类成员（停用账号不进候选）。 */
const addCandidates = computed<Member[]>(() => {
  const channel = props.channel
  if (channel === null) return []
  const inChannel = new Set(channel.member_ids)
  return channelState.members.filter(
    member =>
      member.kind === addKind.value && !member.disabled && !inChannel.has(member.id),
  )
})

const addTitle = computed(() => (addKind.value === 'agent' ? '添加 Agent' : '添加成员'))
const addNoun = computed(() => (addKind.value === 'agent' ? 'Agent' : '成员'))

/** 加密频道不能加 Agent（服务端 `allow_join_encrypted` 会拒）——提前说明，别让人选了才报错。 */
const addBlockedReason = computed<string | null>(() => {
  const channel = props.channel
  if (channel === null) return null
  if (addKind.value === 'agent' && channel.encrypted) {
    return '加密频道不能加入 Agent：Agent 拿不到频道密钥'
  }
  return null
})

function openAdd(kind: 'human' | 'agent'): void {
  if (props.channel === null) return
  addKind.value = kind
  addPick.value = []
  addError.value = ''
  addOpen.value = true
}

function toggleAddPick(id: string, checked: boolean): void {
  if (adding.value) return
  addError.value = ''
  addPick.value = checked
    ? addPick.value.includes(id) ? addPick.value : [...addPick.value, id]
    : addPick.value.filter(item => item !== id)
}

async function submitAdd(): Promise<void> {
  const channel = props.channel
  if (channel === null || adding.value || addPick.value.length === 0) return
  adding.value = true
  addError.value = ''
  try {
    const updated = await addChannelMembers(channel.id, addPick.value)
    upsertChannel(updated)
    const count = addPick.value.length
    const added = addKind.value === 'agent' ? `${count} 个 Agent` : `${count} 位成员`
    toast.addToast({ message: `已添加 ${added} 到「${channel.name}」`, type: 'success' })
    addOpen.value = false
    addPick.value = []
  } catch (cause) {
    addError.value = errorMessage(cause)
  } finally {
    adding.value = false
  }
}

/** 没有想要的？去「管理成员」新建（邀请成员 / 添加 Agent）。 */
function openManageFromAdd(): void {
  addOpen.value = false
  showManage.value = true
}

/**
 * 自己是否在当前频道的成员列表里。
 * 公开频道可以不加入就发言，所以"我的那一行"不一定存在；这种情况下
 * 改密入口退到面板头部，否则用户会找不到它。
 */
const selfInChannel = computed(() =>
  channelMembers.value.some(member => member.id === me.value?.id)
)

// ─────────────────────────── 修改密码 ───────────────────────────

const toast = useToast({ maxCount: 4 })

const showPassword = ref(false)
const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const passwordError = ref('')
const changingPassword = ref(false)

const MIN_PASSWORD_LENGTH = 8

function openPasswordModal(): void {
  currentPassword.value = ''
  newPassword.value = ''
  confirmPassword.value = ''
  passwordError.value = ''
  changingPassword.value = false
  showPassword.value = true
}

async function submitPassword(): Promise<void> {
  if (changingPassword.value) return
  passwordError.value = ''
  // 前端先做本地校验：这两条规则不需要往返，早点告诉用户
  if (currentPassword.value === '') {
    passwordError.value = '请输入当前密码'
    return
  }
  if (newPassword.value.length < MIN_PASSWORD_LENGTH) {
    passwordError.value = `新密码至少 ${MIN_PASSWORD_LENGTH} 个字符`
    return
  }
  if (newPassword.value !== confirmPassword.value) {
    passwordError.value = '两次输入的新密码不一致'
    return
  }
  changingPassword.value = true
  try {
    await changePassword(currentPassword.value, newPassword.value)
    toast.addToast({ message: '密码已修改', type: 'success' })
    showPassword.value = false
  } catch (cause) {
    // 服务端 message 原样展示（例如"当前密码不正确"）
    passwordError.value = errorMessage(cause)
  } finally {
    changingPassword.value = false
  }
}
</script>

<template>
  <aside class="member-panel">
    <header class="member-panel__head">
      <span class="member-panel__title">成员</span>
      <span class="member-panel__count">{{ channelMembers.length }}</span>
      <span class="member-panel__spacer" />
      <NeumorphismButton
        v-if="!selfInChannel"
        variant="ghost"
        shape="square"
        :size="26"
        title="修改密码"
        aria-label="修改密码"
        @click="openPasswordModal"
      >
        <NeumorphismIcon name="lock" size="xs" />
      </NeumorphismButton>
      <NeumorphismButton
        variant="ghost"
        shape="square"
        :size="26"
        title="组织管理：子组织树、负责人、成员、频道"
        aria-label="组织管理"
        @click="showTeams = true"
      >
        <NeumorphismIcon name="network" size="xs" />
      </NeumorphismButton>
      <NeumorphismButton
        v-if="canManageMembers"
        variant="ghost"
        :size="26"
        title="邀请成员、创建 Agent、改角色、换令牌、停用或移除成员"
        @click="showManage = true"
      >
        <NeumorphismIcon name="users" size="xs" />
        管理成员
      </NeumorphismButton>
      <!--
        桌面端：折叠这一栏（AppShell 收到 collapse 后把第三列收成 0）。
        移动端不渲染——那边的这一栏本来就是抽屉，点遮罩就关。
      -->
      <NeumorphismButton
        v-if="collapsible"
        class="member-panel__collapse"
        variant="ghost"
        shape="square"
        :size="26"
        title="折叠成员栏"
        aria-label="折叠成员栏"
        @click="emit('collapse')"
      >
        <NeumorphismIcon name="chevrons-right" size="xs" />
      </NeumorphismButton>
    </header>

    <div class="member-panel__scroll">
      <section class="member-group" aria-label="人类成员">
        <h3 class="member-group__title">
          成员 · {{ humans.length }}
          <button
            v-if="canAddToChannel"
            type="button"
            class="member-group__action"
            title="把工作区里已有的成员加进这个频道"
            @click="openAdd('human')"
          >
            + 添加
          </button>
        </h3>
        <div
          v-for="member in humans"
          :key="member.id"
          class="human"
          :title="presenceLabel(member)"
        >
          <NeumorphismAvatar :initials="initialsOf(member.display_name)" :size="26" shape="circle" />
          <div class="human__text">
            <span class="human__name">{{ member.display_name }}</span>
            <span class="human__username">@{{ member.username }}</span>
          </div>
          <NeumorphismButton
            v-if="member.id === me?.id"
            class="human__password"
            variant="ghost"
            shape="square"
            :size="22"
            title="修改密码"
            aria-label="修改密码"
            @click="openPasswordModal"
          >
            <NeumorphismIcon name="lock" size="xs" />
          </NeumorphismButton>
          <button v-if="member.id !== me?.id && !member.disabled && me?.role !== 'guest'" type="button"
            class="dm-action" :aria-label="`私聊 ${member.display_name}`" @click="emit('direct-message', member.id)">私聊</button>
          <NeumorphismStatusDot
            :status="presenceStatus(member)"
            :size="8"
            :pulse="false"
            :label="presenceLabel(member)"
          />
        </div>
        <p v-if="humans.length === 0" class="member-group__empty">没有人类成员</p>
      </section>

      <section class="member-group" aria-label="Agent">
        <h3 class="member-group__title">
          Agent · {{ agents.length }}
          <button
            v-if="canAddToChannel"
            type="button"
            class="member-group__action"
            title="把工作区里已有的 Agent 加进这个频道"
            @click="openAdd('agent')"
          >
            + 添加
          </button>
        </h3>
        <AgentTaskHistory v-if="channel" :channel-id="channel.id" />
        <div v-if="agents.length > 0" class="agent-list">
          <article
            v-for="agent in agents"
            :key="agent.id"
            class="agent"
            :class="{ 'agent--busy': activeTasksOf(agent) > 0 }"
          >
            <div class="agent__head">
              <NeumorphismAvatar :initials="initialsOf(agent.display_name)" :size="28" shape="circle" />
              <div class="agent__text">
                <span class="agent__name">
                  {{ agent.display_name }}
                  <NeumorphismStatusDot
                    :status="presenceStatus(agent)"
                    :size="7"
                    :pulse="agent.presence === 'online'"
                    :label="presenceLabel(agent)"
                  />
                </span>
                <span class="agent__username">@{{ agent.username }}</span>
              </div>
              <!--
                私聊入口放在名字行最右，不单独占一行。
                Agent 卡片是 flex 列，按钮以前是它的直接子节点 —— 默认 stretch
                被拉成整行宽（实测 247px），把卡片撑高、看着像个大横条。
              -->
              <button
                v-if="!agent.disabled && me?.role !== 'guest'"
                type="button"
                class="dm-action"
                :aria-label="`私聊 ${agent.display_name}`"
                :title="`私聊 ${agent.display_name}`"
                @click="emit('direct-message', agent.id)"
              >
                私聊
              </button>
            </div>
            <p v-if="agent.agent?.description" class="agent__desc">{{ agent.agent.description }}</p>

            <div class="agent__caps">
              <span
                v-for="capability in capabilitiesOf(agent)"
                :key="capability.key"
                class="cap-chip"
              >
                {{ capability.label }}
              </span>
              <span v-if="capabilitiesOf(agent).length === 0" class="agent__caps-empty">未声明能力</span>
            </div>

            <div class="agent__foot">
              <span class="agent__model">{{ agent.agent?.model ?? '未标注模型' }}</span>
              <span class="agent__tasks" :class="{ 'agent__tasks--busy': activeTasksOf(agent) > 0 }">
                {{ activeTasksOf(agent) > 0 ? `${activeTasksOf(agent)} 个任务执行中` : '空闲' }}
              </span>
            </div>
          </article>
        </div>
        <p v-if="agents.length === 0" class="member-group__empty">当前频道没有 Agent</p>
      </section>
    </div>

    <!--
      「+ 添加」：从工作区里**已有的**同类成员里挑人进当前频道（不是新建账号）。
      新建账号 / 建 Agent 仍走「管理成员」——弹窗底部留了入口。
    -->
    <NeumorphismModal v-model="addOpen" :title="addTitle" :size="420" :footer="false">
      <div class="add-existing">
        <p class="add-existing__hint">
          从工作区里已有的{{ addNoun }}中选——选中的会加入「{{ props.channel?.name ?? '' }}」。
        </p>

        <NeumorphismAlert
          v-if="addBlockedReason !== null"
          type="warning"
          title="不能添加"
          :message="addBlockedReason"
          :closable="false"
        />
        <template v-else>
          <ul v-if="addCandidates.length > 0" class="add-existing__list">
            <li v-for="candidate in addCandidates" :key="candidate.id">
              <!-- Checkbox 根节点是 label：套在可点行里时用 click.stop 避免"行 + 控件"各触发一次 -->
              <div
                class="add-existing__row"
                :class="{ 'add-existing__row--picked': addPick.includes(candidate.id) }"
                role="checkbox"
                :aria-checked="addPick.includes(candidate.id)"
                tabindex="0"
                @click="toggleAddPick(candidate.id, !addPick.includes(candidate.id))"
                @keydown.space.prevent="toggleAddPick(candidate.id, !addPick.includes(candidate.id))"
                @keydown.enter.prevent="toggleAddPick(candidate.id, !addPick.includes(candidate.id))"
              >
                <span class="add-existing__check" @click.stop>
                  <NeumorphismCheckbox
                    :model-value="addPick.includes(candidate.id)"
                    :size="14"
                    :disabled="adding"
                    @update:model-value="toggleAddPick(candidate.id, $event)"
                  />
                </span>
                <NeumorphismAvatar :initials="initialsOf(candidate.display_name)" :size="24" shape="circle" />
                <span class="add-existing__text">
                  <span class="add-existing__name">{{ candidate.display_name }}</span>
                  <span class="add-existing__username">@{{ candidate.username }}</span>
                </span>
                <span v-if="candidate.kind === 'agent'" class="add-existing__tag">Agent</span>
              </div>
            </li>
          </ul>
          <p v-else class="add-existing__empty">
            工作区里没有还能加入的{{ addNoun }}了。
          </p>

          <NeumorphismAlert
            v-if="addError"
            type="error"
            title="添加失败"
            :message="addError"
            :closable="false"
          />

          <div class="add-existing__actions">
            <NeumorphismButton variant="ghost" :size="34" :disabled="adding" @click="addOpen = false">
              取消
            </NeumorphismButton>
            <NeumorphismButton
              variant="primary"
              :size="34"
              :loading="adding"
              :disabled="adding || addPick.length === 0"
              @click="submitAdd"
            >
              添加{{ addPick.length > 0 ? `（${addPick.length}）` : '' }}
            </NeumorphismButton>
          </div>
        </template>

        <p v-if="canManageMembers" class="add-existing__more">
          要新建{{ addNoun }}？<button type="button" class="add-existing__link" @click="openManageFromAdd">打开「管理成员」</button>
        </p>
      </div>
    </NeumorphismModal>

    <MemberManageModal v-model="showManage" />
    <TeamManageModal v-model="showTeams" />

    <NeumorphismModal
      v-model="showPassword"
      title="修改密码"
      :size="420"
      :mask-closable="false"
      :footer="false"
    >
      <div class="password-form">
        <NeumorphismInput
          v-model="currentPassword"
          type="password"
          label="当前密码"
          autocomplete="current-password"
          :size="40"
        />
        <NeumorphismInput
          v-model="newPassword"
          type="password"
          label="新密码（至少 8 个字符）"
          autocomplete="new-password"
          :size="40"
        />
        <NeumorphismInput
          v-model="confirmPassword"
          type="password"
          label="确认新密码"
          autocomplete="new-password"
          :size="40"
        />

        <NeumorphismAlert
          v-if="passwordError"
          type="error"
          title="修改失败"
          :message="passwordError"
          :closable="false"
        />

        <div class="password-form__actions">
          <NeumorphismButton variant="ghost" :size="36" @click="showPassword = false">取消</NeumorphismButton>
          <NeumorphismButton
            variant="primary"
            :size="36"
            :loading="changingPassword"
            :disabled="changingPassword"
            @click="submitPassword"
          >
            保存
          </NeumorphismButton>
        </div>
      </div>
    </NeumorphismModal>
  </aside>
</template>

<style scoped lang="scss">
// 与左侧栏对称：竖骨架 8+4=12px，横骨架 head 高 56px（= 中栏顶栏 = 左栏 workspace 区）
.member-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 0 var(--et-pad-row) var(--et-pad-panel);
  // 容器内的区块（头部 / 操作区 / 列表 / 底部）之间：同一个 gap-block，
  // 与消息流、卡片内保持一致。列表**分组**之间才升到 gap-section(16)。
  gap: var(--et-gap-block);
  background-color: var(--nm-surface-color);
  border-left: 1px solid var(--nm-shadow-dark);
  box-shadow: -1px 0 0 var(--nm-shadow-light);
}

// 原来用 baseline 对齐，与左栏 workspace 区的 center 不是同一套；
// 统一 center 后三栏头部文字基线才落在同一条横线上。
.member-panel__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  flex: none;
  height: var(--et-header-height);
  padding: 0 var(--et-pad-gutter);
}

.member-panel__title {
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
}

.member-panel__count {
  font-size: var(--nm-font-sm);
  color: var(--nm-text-placeholder);
  font-variant-numeric: tabular-nums;
}

.member-panel__spacer {
  flex: 1;
}

.password-form {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.password-form__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
  margin-top: var(--et-gap-block);
}

.member-panel__scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
  padding: var(--et-pad-gutter);
  scrollbar-width: thin;
}

.member-group {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.member-group__title {
  display: flex;
  align-items: baseline;
  gap: var(--et-gap-inline);
  margin: 0;
  padding: 0 var(--et-gap-inline) var(--et-pad-gutter);
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-placeholder);
  letter-spacing: 0.06em;
}

/* 「+ 添加」：贴着分组标题，用极轻的样式——它是个辅助入口，
   不该和成员行的按钮抢注意力。 */
.member-group__action {
  margin-left: auto;
  padding: 0 2px;
  border: none;
  background: none;
  font-size: inherit;
  font-weight: 500;
  letter-spacing: inherit;
  color: var(--nm-text-placeholder);
  cursor: pointer;

  &:hover {
    color: var(--nm-color-primary, #6b8afd);
  }
}

/*
 * 触屏：这个按钮实测只有 38×16 —— 手指点不中，而且它是"添加 Agent"的唯一
 * 入口（在成员抽屉里）。把命中区抬到 44 高、左右多给一点内边距。
 */
@media (pointer: coarse) {
  .member-group__action {
    min-height: 44px;
    padding: 0 var(--et-gap-inline);
  }
}

.member-group__empty {
  margin: 0;
  padding: 0 var(--et-gap-inline);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

// 左右内边距与左栏频道行同源（列表 4 + 行 8 = 16，头像左线落在 20px）
.human {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  min-height: 40px;
  padding: var(--et-pad-gutter) var(--et-pad-row);
  border-radius: var(--nm-border-radius-sm);
}

.human__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.human__name {
  font-size: var(--nm-font-sm);
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.human__username {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-family: var(--nm-font-mono);
}

// 改密入口：只有自己那一行有，平时淡一点，hover 才完全显出来
.human__password {
  flex: none;
  opacity: 0.55;
  transition: opacity var(--nm-transition-fast);

  &:hover {
    opacity: 1;
  }

  @media (hover: none) {
    opacity: 1;
  }
}

/*
 * Agent 卡片列表：卡片之间 12px，不用 `.member-group` 的 2px（那是给文字行用的）。
 *
 * 每张卡带 `3px 3px 10px` 暗影 + `-2px -2px 8px` 亮影，实测 2px 间隙时上下两张
 * 卡的阴影叠在一起，看起来像一张卡中间被横切了一刀。12px 与卡片内边距同值，
 * 卡片之间读得开，也不至于把一屏塞不下三张卡。
 */
.agent-list {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.agent {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    3px 3px 10px var(--nm-shadow-dark),
    -2px -2px 8px var(--nm-shadow-light);

  // 有任务在跑时给一点主色底，让"Agent 正在工作"在右栏可见
  &--busy {
    background-color: var(--nm-chat-user-bg);
  }
}

.agent__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
}

.agent__text {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.agent__name {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-tight);
  font-size: var(--nm-font-base);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.agent__username {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-family: var(--nm-font-mono);
}

.agent__desc {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  color: var(--nm-text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agent__caps {
  display: flex;
  flex-wrap: wrap;
  gap: var(--et-gap-stack);
}

/*
 * 能力标签（流式 / 推理 / 工具 / 主动）：**扁平的「字签」**，不是可按的胶囊。
 *
 * 原来用的是 `NeumorphismTag`（凸起阴影 + 触屏强制 44px 最小高度）——
 * 在触屏上实测 36×44：一个两字标签变成竖长的胶囊，比宽还高，像颗按钮，
 * 还把卡片撑高一截。而且它并不是可点的东西（role=button 是组件自带的）。
 *
 * 现在照「消息头上的 Agent 角标」同一套配方：无阴影、无 hover、5px 圆角、
 * 10px 字、主色 8% 底。触屏不再放大（不可交互的东西不需要 44 的命中区）。
 */
.cap-chip {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0.02em;
  white-space: nowrap;
  color: var(--nm-text-secondary);
  background-color: color-mix(in srgb, var(--nm-text-primary) 8%, transparent);
  user-select: none;
}

.agent__caps-empty {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.agent__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-gap-inline);
  font-size: var(--nm-font-xs);
}

.agent__model {
  color: var(--nm-text-disabled);
  font-family: var(--nm-font-mono);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent__tasks {
  flex: none;
  color: var(--nm-text-placeholder);

  &--busy {
    color: var(--nm-accent-text);
    font-weight: 600;
  }
}
/*
 * 私聊入口：一枚小胶囊，跟着名字行走（人类行里在名字右边、Agent 卡片里在
 * 名字行最右）。不再是整行宽的横条 —— 它在页面里的权重只是个快捷动作。
 */
.dm-action {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--nm-border-radius-full);
  background-color: color-mix(in srgb, var(--nm-accent-text) 12%, transparent);
  color: var(--nm-accent-text);
  font-size: var(--nm-font-xs);
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--nm-transition-fast);

  &:hover {
    background-color: color-mix(in srgb, var(--nm-accent-text) 22%, transparent);
  }

  /* 触屏把命中区抬到 44 —— 视觉高度不变（用 ::after 放大，不占布局） */
  @media (pointer: coarse) {
    position: relative;

    &::after {
      content: '';
      position: absolute;
      inset: -11px -8px;
    }
  }
}

/* ── 「+ 添加」弹窗：从工作区已有的成员 / Agent 里挑人进当前频道 ── */
.add-existing {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.add-existing__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-placeholder);
}

.add-existing__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 300px;
  overflow-y: auto;
  scrollbar-width: thin;
}

.add-existing__row {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: 6px 8px;
  border-radius: var(--nm-border-radius-sm);
  cursor: pointer;

  &:hover {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }

  &--picked {
    background-color: color-mix(in srgb, var(--nm-accent-text) 12%, transparent);
  }
}

.add-existing__check {
  display: inline-flex;
  flex: none;
}

.add-existing__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.add-existing__name {
  font-size: var(--nm-font-sm);
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.add-existing__username {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-family: var(--nm-font-mono);
}

.add-existing__tag {
  flex: none;
  font-size: 10px;
  color: var(--nm-text-placeholder);
}

.add-existing__empty {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.add-existing__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
}

.add-existing__more {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.add-existing__link {
  border: 0;
  background: none;
  padding: 0;
  font: inherit;
  color: var(--nm-accent-text);
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}
</style>
