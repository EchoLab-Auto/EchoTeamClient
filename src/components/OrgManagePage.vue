<script setup lang="ts">
/**
 * 手机端组织管理：三层页面（子组织 / 用户组详情 → 选择器 → 新建）。
 *
 * ## 为什么不用弹窗
 *
 * 桌面的 `TeamManageModal` 是 820px 的左右两栏（树 260px + 详情）。390px 的
 * 手机上两栏并排，详情栏实测只剩 **66px** —— 名称 / 描述 / 负责人 / 上级
 * 这 4 个输入框全塞在 66px 里，等于没法用。
 *
 * 所以手机上换成「一屏只做一件事」的页面栈：
 *
 *   OrgBoard（组织结构 tab，列表）──点一行──▶ 子组织详情 ──▶ 选负责人 / 选上级 / 加成员
 *                                              └──▶ 新建子组织
 *
 * 页面栈在 `stores/orgNav.ts`（模块级），因为它要跟 AppShell 里的返回手势
 * （useBackLayer）对齐——AppShell 不卸载，OrgBoard 会。
 *
 * ## 数据从哪来
 *
 * `useOrgAdmin()`：和桌面弹窗同一份状态与动作（"哪些子组织能当上级"、"删这个
 * 会级联删几个"、"谁还不在这个子组织里"都只有一份实现）。
 */
import { computed, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismTag,
  useToast,
} from '@echolab-auto/ui-frame'
import { errorMessage } from '../api/http'
import type { Channel } from '../api/types'
import { useOrgAdmin } from '../composables/useOrgAdmin'
import { channelState } from '../stores/channels'
import { session } from '../stores/session'
import { orgStack, popOrg, pushOrg, replaceOrg, unwindOrgTo, type OrgScreen } from '../stores/orgNav'
import { squareImageDataUrl } from '../utils/avatar'
import { channelIcon } from '../utils/channel'
import { initialsOf } from '../utils/format'
import DocSpaceModal from './DocSpaceModal.vue'

const toast = useToast({ maxCount: 4 })

/** 向宿主（OrgBoard → MobileShell → AppShell）要 NewChannelModal / 打开聊天页 */
const emit = defineEmits<{
  /** 在某个子组织下新建频道（预选「归属子组织」） */
  (e: 'new-channel', kind: 'public', teamId: string): void
  /** 点了一个频道 → 切当前频道并打开聊天页（AppShell 会把手机切到聊天页） */
  (e: 'open-channel', channelId: string): void
}>()

const {
  canManage,
  allMembers,
  teams,
  orgTeamId,
  isOrgTeam,
  canDeleteTeam,
  groups,
  loadError,
  selectedId,
  selected,
  teamMembers,
  membersLoading,
  editName,
  editDescription,
  changeTeamAvatar,
  saving,
  editError,
  saveBasic,
  changeLead,
  moveTo,
  moveOptions,
  parentOptions,
  newParent,
  newName,
  newDescription,
  creating,
  draftError,
  submitCreate,
  addMemberById,
  removeMember,
  newGroupName,
  creatingGroup,
  groupDraftError,
  submitCreateGroup,
  selectedGroupId,
  selectedGroup,
  groupName,
  groupDescription,
  savingGroup,
  groupEditError,
  saveGroup,
  groupMembers,
  groupMembersLoading,
  addGroupMemberById,
  removeFromGroup,
  runDeleteGroup,
  deleteGroupBusy,
  pendingDelete,
  runDelete,
  deleteBusy,
  descendantCountOf,
  reload,
  reloadGroups,
} = useOrgAdmin(toast)

/* ─────────────────────────── 频道（子组织详情里） ─────────────────────────── */

/** 访客不能建频道（服务端 `CreateChannel`） */
const canCreateChannel = computed<boolean>(() => session.me?.role !== 'guest')

/** 当前子组织名下挂着的频道（单聊不进组织树） */
const teamChannels = computed<Channel[]>(() => {
  const id = selected.value?.id
  if (id === undefined) return []
  return channelState.channels.filter(channel => channel.kind !== 'dm' && channel.team_id === id)
})

function createChannelInTeam(teamId: string): void {
  emit('new-channel', 'public', teamId)
}

function openChannel(channel: Channel): void {
  emit('open-channel', channel.id)
}

/* ─────────────────────────── 栈顶 ─────────────────────────── */

const top = computed<OrgScreen | null>(() => orgStack.value[orgStack.value.length - 1] ?? null)

/** 当前屏幕对应的子组织 id（详情、以及所有带 teamId 的选择器） */
const teamIdOnScreen = computed<string | null>(() => {
  const s = top.value
  if (s === null) return null
  if (s.name === 'team') return s.id
  if (s.name === 'pick-lead' || s.name === 'pick-team-member' || s.name === 'pick-parent') {
    return s.teamId
  }
  return null
})

/** 当前屏幕对应的用户组 id */
const groupIdOnScreen = computed<string | null>(() => {
  const s = top.value
  if (s === null) return null
  if (s.name === 'group') return s.id
  if (s.name === 'pick-group-member') return s.groupId
  return null
})

/*
 * 屏幕 → useOrgAdmin 的「选中项」。
 *
 * 先设 id 再等 reload：`selected` 是从 teams 派生的对象，teams 还是空的时候
 * 它是 null；等 reload 回来它才变成那个子组织，useOrgAdmin 里 watch(selected)
 * 这时才会去拉成员。
 */
watch(
  teamIdOnScreen,
  id => {
    if (id !== null) selectedId.value = id
  },
  { immediate: true },
)
watch(
  groupIdOnScreen,
  id => {
    if (id !== null) selectedGroupId.value = id
  },
  { immediate: true },
)

/* ─────────────────────────── 生命周期 ─────────────────────────── */

// 进管理页先拉一遍（回到看板列表时那边也会 refresh）
void reload()
void reloadGroups()

/* ─────────────────────────── 头像 ─────────────────────────── */

/** 与桌面弹窗同一个流程：裁成 128×128 方图 → `PATCH /api/teams/{id} { avatar }`。 */
const avatarInputRef = ref<HTMLInputElement | null>(null)
const avatarBusy = ref(false)

function pickAvatar(): void {
  avatarInputRef.value?.click()
}

async function onAvatarFile(event: Event): Promise<void> {
  const input = event.target
  if (!(input instanceof HTMLInputElement)) return
  const file = input.files?.[0]
  input.value = ''
  if (file === undefined || avatarBusy.value) return
  avatarBusy.value = true
  try {
    const dataUrl = await squareImageDataUrl(file)
    await changeTeamAvatar(dataUrl)
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    avatarBusy.value = false
  }
}

async function clearAvatar(): Promise<void> {
  if (avatarBusy.value) return
  avatarBusy.value = true
  try {
    await changeTeamAvatar('')
  } finally {
    avatarBusy.value = false
  }
}

/* ─────────────────────────── 头部文案 ─────────────────────────── */

const screenTitle = computed<string>(() => {
  const s = top.value
  if (s === null) return ''
  switch (s.name) {
    case 'team':
      return selected.value?.name ?? '子组织'
    case 'group':
      return selectedGroup.value?.name ?? '用户组'
    case 'new-team':
      return '新建子组织'
    case 'new-group':
      return '新建用户组'
    case 'pick-lead':
      return '选择负责人'
    case 'pick-parent':
      return '选择上级组织'
    case 'pick-team-member':
    case 'pick-group-member':
      return '添加成员'
  }
})

/** 详情页的上级组织名（组织自己没有上级；没设上级 = 无上级） */
const currentParentName = computed<string>(() => {
  const team = selected.value
  if (team === null) return ''
  if (isOrgTeam(team.id)) return '无上级'
  if (team.parent_id === null) return '无上级'
  return parentOptions.value.find(opt => opt.value === team.parent_id)?.label.trim() ?? '无上级'
})

/** 新建子组织页上「上级组织」那一行显示什么 */
const newTeamParentLabel = computed<string>(() => {
  if (newParent.value === '') return '组织'
  return parentOptions.value.find(opt => opt.value === newParent.value)?.label.trim() ?? '组织'
})

/** 删这个子组织会连带删掉几个子组织（0 则确认文案不提级联） */
const subTeamCount = computed<number>(() => {
  const team = selected.value
  if (team === null) return 0
  return descendantCountOf(team.id)
})

const screenSubtitle = computed<string>(() => {
  const s = top.value
  if (s === null) return ''
  if (s.name === 'team' && selected.value !== null) {
    return `${currentParentName.value} · ${selected.value.member_count} 人`
  }
  if (s.name === 'group' && selectedGroup.value !== null) {
    return `${selectedGroup.value.member_count} 人`
  }
  return ''
})

/* ─────────────────────────── 成员型选择器（负责人 / 加成员） ─────────────────────────── */

const pickQuery = ref('')

type MemberPickerMode = 'lead' | 'team-member' | 'group-member'

/** 三个成员型选择器共用一套列表渲染，这里区分是哪一个 */
const memberPickerMode = computed<MemberPickerMode | null>(() => {
  const s = top.value
  if (s === null) return null
  if (s.name === 'pick-lead') return 'lead'
  if (s.name === 'pick-team-member') return 'team-member'
  if (s.name === 'pick-group-member') return 'group-member'
  return null
})

/** 候选池：负责人 = 全组织；加成员 = 还没在这个子组织 / 用户组里的人 */
const memberCandidates = computed(() => {
  const mode = memberPickerMode.value
  if (mode === 'lead') return allMembers.value
  if (mode === 'team-member') {
    const present = new Set(teamMembers.value.map(member => member.id))
    return allMembers.value.filter(member => !present.has(member.id))
  }
  if (mode === 'group-member') {
    const present = new Set(groupMembers.value.map(member => member.id))
    return allMembers.value.filter(member => !present.has(member.id))
  }
  return []
})

const filteredMemberCandidates = computed(() => {
  const q = pickQuery.value.trim().toLowerCase()
  if (q === '') return memberCandidates.value
  return memberCandidates.value.filter(
    member =>
      member.display_name.toLowerCase().includes(q) || member.username.toLowerCase().includes(q),
  )
})

/** 负责人选择器里，当前这个人是不是现任负责人（打勾） */
function isCurrentLead(memberId: string): boolean {
  return memberPickerMode.value === 'lead' && selected.value?.lead?.id === memberId
}

async function pickMember(memberId: string): Promise<void> {
  const mode = memberPickerMode.value
  if (mode === 'lead') {
    await changeLead(memberId)
    popOrg()
    return
  }
  if (mode === 'team-member') {
    await addMemberById(memberId)
    return
  }
  if (mode === 'group-member') {
    await addGroupMemberById(memberId)
  }
}

async function pickNoLead(): Promise<void> {
  await changeLead('')
  popOrg()
}

/* ─────────────────────────── 上级子组织选择器 ─────────────────────────── */

/** 「选上级子组织」：给新建的子组织选（teamId=null）用全量候选；改已有子组织用排除自己与后代的候选 */
const pickParentForNew = computed<boolean>(() => {
  const s = top.value
  return s !== null && s.name === 'pick-parent' && s.teamId === null
})

const pickParentOptions = computed(() => {
  const list = pickParentForNew.value ? parentOptions.value : moveOptions.value
  const q = pickQuery.value.trim().toLowerCase()
  if (q === '') return list
  return list.filter(opt => opt.label.toLowerCase().includes(q))
})

async function pickParent(value: string): Promise<void> {
  if (pickParentForNew.value) {
    newParent.value = value
    popOrg()
    return
  }
  await moveTo(value)
  popOrg()
}

/* ─────────────────────────── 删除：就地二次确认的状态 ─────────────────────────── */

const confirmDeleteTeam = ref(false)
const confirmDeleteGroup = ref(false)

/** 文档空间弹窗（当前选中的子组织 / 组织） */
const docSpaceOpen = ref(false)

/*
 * 换屏幕时：清空选择器的搜索词、收起就地确认，并把「新建」页的初始值摆好。
 *
 * immediate 必须开：组件是带着栈顶（比如直接是某个子组织详情）挂载的，第一次
 * 不跑的话 new-team 的「上级子组织」永远是空的（newParent 是模块里跨页面存活
 * 的 ref，上一次的值会漏过来）。
 */
let previousScreenName = ''

watch(
  top,
  screen => {
    const cameFrom = previousScreenName
    previousScreenName = screen?.name ?? ''

    pickQuery.value = ''
    confirmDeleteTeam.value = false
    confirmDeleteGroup.value = false

    /*
     * 「新建」页的初始值只在**新进来**时摆：从选择器（pick-parent）选完返回
     * new-team 时不能重置——那样刚选好的上级会被立刻抹回「组织」。
     */
    if (screen?.name === 'new-team' && cameFrom !== 'pick-parent') {
      // 没指定上级 → 默认挂到组织（组织只有一个，子组织都挂在它下面）
      newParent.value = screen.parentId ?? orgTeamId.value ?? ''
      newName.value = ''
      newDescription.value = ''
      draftError.value = ''
    }
    if (screen?.name === 'new-group') {
      newGroupName.value = ''
      groupDraftError.value = ''
    }
  },
  { immediate: true },
)

/* ─────────────────────────── 新建 ─────────────────────────── */

async function createTeamAndOpen(): Promise<void> {
  await submitCreate()
  if (draftError.value !== '') return
  // submitCreate 成功后 selectedId 已经是新子组织：把「新建」这一页换成它的详情
  const created = selectedId.value
  if (created !== null && created !== '') replaceOrg({ name: 'team', id: created })
}

async function createGroupAndOpen(): Promise<void> {
  await submitCreateGroup()
  if (groupDraftError.value !== '') return
  const created = selectedGroupId.value
  if (created !== null && created !== '') replaceOrg({ name: 'group', id: created })
}

/* ─────────────────────────── 删除（就地二次确认，不弹窗） ─────────────────────────── */

async function doDeleteTeam(): Promise<void> {
  const team = selected.value
  if (team === null) return
  pendingDelete.value = team
  await runDelete()
  // 删除成功后该子组织已不在列表里 → 逐层退回看板列表
  if (!teams.value.some(t => t.id === team.id)) await unwindOrgTo(0)
}

async function doDeleteGroup(): Promise<void> {
  const group = selectedGroup.value
  if (group === null) return
  await runDeleteGroup()
  if (!groups.value.some(g => g.id === group.id)) await unwindOrgTo(0)
}
</script>

<template>
  <section class="page" aria-label="组织管理">
    <header class="page__head">
      <NeumorphismButton
        variant="ghost"
        shape="square"
        :size="40"
        title="返回"
        aria-label="返回"
        @click="popOrg"
      >
        <NeumorphismIcon name="arrow-left" size="sm" />
      </NeumorphismButton>
      <div class="page__head-text">
        <span class="page__head-name">{{ screenTitle }}</span>
        <span v-if="screenSubtitle" class="page__head-desc">{{ screenSubtitle }}</span>
      </div>
    </header>

    <div class="page__scroll">
      <NeumorphismAlert
        v-if="loadError"
        type="error"
        title="加载失败"
        :message="loadError"
        :closable="false"
      />

      <!-- ═══════════ 子组织详情 ═══════════ -->
      <template v-if="top?.name === 'team'">
        <p v-if="selected === null" class="group__empty">这个子组织不存在（可能已被删除）。</p>

        <template v-else>
          <div class="group">
            <h2 class="group__title">基本信息</h2>
            <div class="card">
              <div class="field">
                <span class="field__label">头像</span>
                <div class="avatar-row">
                  <NeumorphismAvatar
                    :src="selected.avatar ?? undefined"
                    :initials="initialsOf(selected.name)"
                    :alt="selected.name"
                    :size="56"
                    shape="rounded"
                  />
                  <NeumorphismButton
                    v-if="canManage"
                    :size="44"
                    variant="raised"
                    :loading="avatarBusy"
                    @click="pickAvatar"
                  >
                    换头像
                  </NeumorphismButton>
                  <NeumorphismButton
                    v-if="canManage && selected.avatar"
                    :size="44"
                    variant="ghost"
                    :disabled="avatarBusy"
                    @click="clearAvatar"
                  >
                    移除
                  </NeumorphismButton>
                  <input
                    ref="avatarInputRef"
                    type="file"
                    accept="image/*"
                    hidden
                    aria-label="选择子组织头像图片"
                    @change="onAvatarFile"
                  />
                </div>
              </div>
              <label class="field">
                <span class="field__label">名称</span>
                <NeumorphismInput v-model="editName" :size="44" :disabled="!canManage" />
              </label>
              <label class="field">
                <span class="field__label">描述</span>
                <NeumorphismInput
                  v-model="editDescription"
                  :size="44"
                  :disabled="!canManage"
                  placeholder="这个子组织负责什么"
                />
              </label>
              <NeumorphismAlert
                v-if="editError"
                type="error"
                title="保存失败"
                :message="editError"
                :closable="false"
              />
              <NeumorphismButton
                v-if="canManage"
                variant="primary"
                :size="44"
                class="page__new"
                :loading="saving"
                :disabled="saving"
                @click="saveBasic"
              >
                保存
              </NeumorphismButton>
            </div>
          </div>

          <div class="group">
            <h2 class="group__title">归属</h2>

            <button
              type="button"
              class="row"
              :disabled="!canManage || isOrgTeam(selected.id)"
              @click="pushOrg({ name: 'pick-parent', teamId: selected.id })"
            >
              <span class="row__icon">
                <NeumorphismIcon name="grid" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">{{ currentParentName }}</span>
                <span class="row__sub">上级组织</span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>

            <button
              type="button"
              class="row"
              :disabled="!canManage"
              @click="pushOrg({ name: 'pick-lead', teamId: selected.id })"
            >
              <span class="row__icon">
                <NeumorphismIcon name="user" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">{{ selected.lead?.display_name ?? '未指定' }}</span>
                <span class="row__sub">负责人</span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>
          </div>

          <!-- 频道：这个子组织下面挂着哪些频道（以前手机端组织页完全看不到频道） -->
          <div class="group">
            <h2 class="group__title">
              频道
              <span class="group__count">{{ teamChannels.length }}</span>
            </h2>

            <p v-if="teamChannels.length === 0" class="group__empty">这个子组织下面还没有频道。</p>
            <button
              v-for="channel in teamChannels"
              :key="channel.id"
              type="button"
              class="row"
              @click="openChannel(channel)"
            >
              <span class="row__icon">
                <NeumorphismIcon :name="channelIcon(channel)" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">{{ channel.name }}</span>
                <span class="row__sub">
                  {{ channel.kind === 'private' ? '私有' : '公开' }} · {{ channel.member_ids.length }} 人{{ channel.readonly ? ' · 只读' : '' }}
                </span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>

            <button
              type="button"
              class="row"
              :disabled="!canCreateChannel"
              :title="canCreateChannel ? '' : '访客不能新建频道'"
              @click="createChannelInTeam(selected.id)"
            >
              <span class="row__icon">
                <NeumorphismIcon name="plus" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">新建频道</span>
                <span class="row__sub">
                  {{ canCreateChannel ? `建在「${selected.name}」下面` : '访客不能新建频道' }}
                </span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>
          </div>

          <!-- 文档空间：这个子组织自己的文档（Markdown 编辑器在弹窗里） -->
          <div class="group">
            <h2 class="group__title">文档</h2>

            <button type="button" class="row" @click="docSpaceOpen = true">
              <span class="row__icon">
                <NeumorphismIcon name="file-text" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">文档空间</span>
                <span class="row__sub">这个子组织的文档：新建、编辑、删除</span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>
          </div>

          <!-- 子组织操作：从「成员」分组里挪出来，单独一组（以前它夹在成员列表中间） -->
          <div class="group">
            <h2 class="group__title">子组织</h2>

            <button
              type="button"
              class="row"
              :disabled="!canManage"
              :title="canManage ? '' : '需要管理员权限'"
              @click="pushOrg({ name: 'new-team', parentId: selected.id })"
            >
              <span class="row__icon">
                <NeumorphismIcon name="plus" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">新建子组织</span>
                <span class="row__sub">
                  {{ canManage ? `建在「${selected.name}」下面` : '需要管理员权限' }}
                </span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>
          </div>

          <div class="group">
            <h2 class="group__title">
              成员
              <span class="group__count">{{ teamMembers.length }}</span>
            </h2>

            <p v-if="membersLoading" class="group__empty">加载中…</p>
            <p v-else-if="teamMembers.length === 0" class="group__empty">这个子组织还没有人。</p>

            <div v-for="member in teamMembers" :key="member.id" class="member-row">
              <NeumorphismAvatar
                :initials="initialsOf(member.display_name)"
                :size="32"
                shape="circle"
              />
              <span class="member-row__text">
                <span class="member-row__name">
                  {{ member.display_name }}
                  <NeumorphismTag v-if="member.kind === 'agent'" variant="primary" :size="10" rounded>
                    Agent
                  </NeumorphismTag>
                  <NeumorphismTag
                    v-if="selected.lead?.id === member.id"
                    variant="warning"
                    :size="10"
                    rounded
                  >
                    负责人
                  </NeumorphismTag>
                </span>
                <span class="member-row__sub">@{{ member.username }}</span>
              </span>
              <NeumorphismButton
                v-if="canManage"
                variant="ghost"
                shape="square"
                :size="36"
                title="移出子组织"
                aria-label="移出子组织"
                @click="removeMember(member)"
              >
                <NeumorphismIcon name="close" size="xs" />
              </NeumorphismButton>
            </div>

            <button
              v-if="canManage"
              type="button"
              class="row"
              @click="pushOrg({ name: 'pick-team-member', teamId: selected.id })"
            >
              <span class="row__icon">
                <NeumorphismIcon name="plus" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">添加成员</span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>

          </div>

          <div v-if="canManage && canDeleteTeam(selected.id)" class="group">
            <h2 class="group__title">危险操作</h2>

            <NeumorphismButton
              v-if="!confirmDeleteTeam"
              variant="ghost"
              :size="44"
              class="page__new"
              @click="confirmDeleteTeam = true"
            >
              删除子组织
            </NeumorphismButton>

            <div v-else class="confirm">
              <p class="confirm__text">
                <template v-if="subTeamCount > 0">
                  确定删除「{{ selected.name }}」？会一并删除它下面的 {{ subTeamCount }}
                  个子组织，且无法撤销。
                </template>
                <template v-else>确定删除「{{ selected.name }}」？此操作无法撤销。</template>
              </p>
              <div class="confirm__actions">
                <NeumorphismButton variant="ghost" :size="44" @click="confirmDeleteTeam = false">
                  取消
                </NeumorphismButton>
                <NeumorphismButton
                  variant="primary"
                  :size="44"
                  :loading="deleteBusy"
                  :disabled="deleteBusy"
                  @click="doDeleteTeam"
                >
                  删除
                </NeumorphismButton>
              </div>
            </div>
          </div>
        </template>
      </template>

      <!-- ═══════════ 用户组详情 ═══════════ -->
      <template v-else-if="top?.name === 'group'">
        <p v-if="selectedGroup === null" class="group__empty">这个用户组不存在（可能已被删除）。</p>

        <template v-else>
          <div class="group">
            <h2 class="group__title">基本信息</h2>
            <div class="card">
              <label class="field">
                <span class="field__label">名称</span>
                <NeumorphismInput v-model="groupName" :size="44" :disabled="!canManage" />
              </label>
              <label class="field">
                <span class="field__label">描述</span>
                <NeumorphismInput
                  v-model="groupDescription"
                  :size="44"
                  :disabled="!canManage"
                  placeholder="这组人是干什么的"
                />
              </label>
              <span class="field__hint">用户组名在整个组织内唯一——它没有层级，重名就无法指认。</span>
              <NeumorphismAlert
                v-if="groupEditError"
                type="error"
                title="保存失败"
                :message="groupEditError"
                :closable="false"
              />
              <NeumorphismButton
                v-if="canManage"
                variant="primary"
                :size="44"
                class="page__new"
                :loading="savingGroup"
                :disabled="savingGroup"
                @click="saveGroup"
              >
                保存
              </NeumorphismButton>
            </div>
          </div>

          <div class="group">
            <h2 class="group__title">
              成员
              <span class="group__count">{{ groupMembers.length }}</span>
            </h2>

            <p v-if="groupMembersLoading" class="group__empty">加载中…</p>
            <p v-else-if="groupMembers.length === 0" class="group__empty">这个组还没有人。</p>

            <div v-for="member in groupMembers" :key="member.id" class="member-row">
              <NeumorphismAvatar
                :initials="initialsOf(member.display_name)"
                :size="32"
                shape="circle"
              />
              <span class="member-row__text">
                <span class="member-row__name">
                  {{ member.display_name }}
                  <NeumorphismTag v-if="member.kind === 'agent'" variant="primary" :size="10" rounded>
                    Agent
                  </NeumorphismTag>
                </span>
                <span class="member-row__sub">@{{ member.username }}</span>
              </span>
              <NeumorphismButton
                v-if="canManage"
                variant="ghost"
                shape="square"
                :size="36"
                title="移出用户组"
                aria-label="移出用户组"
                @click="removeFromGroup(member)"
              >
                <NeumorphismIcon name="close" size="xs" />
              </NeumorphismButton>
            </div>

            <button
              v-if="canManage"
              type="button"
              class="row"
              @click="pushOrg({ name: 'pick-group-member', groupId: selectedGroup.id })"
            >
              <span class="row__icon">
                <NeumorphismIcon name="plus" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">添加成员</span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>
          </div>

          <div v-if="canManage" class="group">
            <h2 class="group__title">危险操作</h2>

            <NeumorphismButton
              v-if="!confirmDeleteGroup"
              variant="ghost"
              :size="44"
              class="page__new"
              @click="confirmDeleteGroup = true"
            >
              删除用户组
            </NeumorphismButton>

            <div v-else class="confirm">
              <p class="confirm__text">
                确定删除「{{ selectedGroup.name }}」？组里的成员不受影响，但这个组会消失。
              </p>
              <div class="confirm__actions">
                <NeumorphismButton variant="ghost" :size="44" @click="confirmDeleteGroup = false">
                  取消
                </NeumorphismButton>
                <NeumorphismButton
                  variant="primary"
                  :size="44"
                  :loading="deleteGroupBusy"
                  :disabled="deleteGroupBusy"
                  @click="doDeleteGroup"
                >
                  删除
                </NeumorphismButton>
              </div>
            </div>
          </div>
        </template>
      </template>

      <!-- ═══════════ 新建子组织 ═══════════ -->
      <template v-else-if="top?.name === 'new-team'">
        <div class="group">
          <h2 class="group__title">新子组织</h2>
          <div class="card">
            <label class="field">
              <span class="field__label">子组织名</span>
              <NeumorphismInput
                v-model="newName"
                :size="44"
                placeholder="例如：前端组"
                required
                @keydown.enter="createTeamAndOpen"
              />
            </label>

            <label class="field">
              <span class="field__label">描述（可选）</span>
              <NeumorphismInput
                v-model="newDescription"
                :size="44"
                placeholder="这个子组织负责什么"
                @keydown.enter="createTeamAndOpen"
              />
            </label>

            <button
              type="button"
              class="row"
              @click="pushOrg({ name: 'pick-parent', teamId: null })"
            >
              <span class="row__icon">
                <NeumorphismIcon name="grid" size="sm" tone="muted" />
              </span>
              <span class="row__body">
                <span class="row__title">{{ newTeamParentLabel }}</span>
                <span class="row__sub">上级组织</span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>

            <NeumorphismAlert
              v-if="draftError"
              type="error"
              title="创建失败"
              :message="draftError"
              :closable="false"
            />
          </div>

          <NeumorphismButton
            variant="primary"
            :size="44"
            class="page__new"
            :loading="creating"
            :disabled="creating"
            @click="createTeamAndOpen"
          >
            创建
          </NeumorphismButton>
        </div>
      </template>

      <!-- ═══════════ 新建用户组 ═══════════ -->
      <template v-else-if="top?.name === 'new-group'">
        <div class="group">
          <h2 class="group__title">新用户组</h2>
          <div class="card">
            <label class="field">
              <span class="field__label">用户组名</span>
              <NeumorphismInput
                v-model="newGroupName"
                :size="44"
                placeholder="例如：值班组"
                required
                @keydown.enter="createGroupAndOpen"
              />
            </label>
            <span class="field__hint">用户组是跨部门的一批人，与子组织层级无关。</span>
            <NeumorphismAlert
              v-if="groupDraftError"
              type="error"
              title="创建失败"
              :message="groupDraftError"
              :closable="false"
            />
          </div>

          <NeumorphismButton
            variant="primary"
            :size="44"
            class="page__new"
            :loading="creatingGroup"
            :disabled="creatingGroup"
            @click="createGroupAndOpen"
          >
            创建
          </NeumorphismButton>
        </div>
      </template>

      <!-- ═══════════ 成员型选择器：负责人 / 加成员 ═══════════ -->
      <template v-else-if="memberPickerMode !== null">
        <NeumorphismInput v-model="pickQuery" :size="44" placeholder="搜索成员…" />

        <div class="group">
          <button
            v-if="memberPickerMode === 'lead'"
            type="button"
            class="row"
            @click="pickNoLead"
          >
            <span class="row__icon">
              <NeumorphismIcon name="close" size="sm" tone="muted" />
            </span>
            <span class="row__body">
              <span class="row__title">（未指定）</span>
            </span>
            <NeumorphismIcon
              v-if="!selected?.lead"
              name="check"
              size="sm"
              tone="accent"
            />
          </button>

          <button
            v-for="member in filteredMemberCandidates"
            :key="member.id"
            type="button"
            class="row"
            @click="pickMember(member.id)"
          >
            <NeumorphismAvatar
              :initials="initialsOf(member.display_name)"
              :size="32"
              shape="circle"
            />
            <span class="row__body">
              <span class="row__title">{{ member.display_name }}</span>
              <span class="row__sub">@{{ member.username }}</span>
            </span>
            <NeumorphismTag v-if="member.kind === 'agent'" variant="primary" :size="10" rounded>
              Agent
            </NeumorphismTag>
            <NeumorphismIcon v-if="isCurrentLead(member.id)" name="check" size="sm" tone="accent" />
          </button>

          <p v-if="filteredMemberCandidates.length === 0" class="group__empty">
            {{ pickQuery.trim() === '' ? '没有可选的成员' : '没有匹配的成员' }}
          </p>
        </div>

        <div v-if="memberPickerMode !== 'lead'" class="picker__foot">
          <NeumorphismButton variant="primary" :size="44" class="page__new" @click="popOrg">
            完成
          </NeumorphismButton>
        </div>
      </template>

      <!-- ═══════════ 上级子组织选择器 ═══════════ -->
      <template v-else-if="top?.name === 'pick-parent'">
        <NeumorphismInput v-model="pickQuery" :size="44" placeholder="搜索子组织…" />

        <div class="group">
          <button
            v-for="opt in pickParentOptions"
            :key="String(opt.value)"
            type="button"
            class="row"
            @click="pickParent(String(opt.value))"
          >
            <span class="row__body">
              <span class="row__title">{{ opt.label }}</span>
            </span>
            <NeumorphismIcon
              v-if="String(opt.value) === (pickParentForNew ? newParent : selected?.parent_id ?? '')"
              name="check"
              size="sm"
              tone="accent"
            />
          </button>

          <p v-if="pickParentOptions.length === 0" class="group__empty">没有匹配的子组织</p>
        </div>
      </template>
    </div>
  </section>

  <!-- 文档空间：当前子组织 / 组织自己的文档 -->
  <DocSpaceModal
    v-model="docSpaceOpen"
    :team-id="selected?.id ?? null"
    :team-name="selected?.name ?? ''"
  />
</template>

<style scoped lang="scss">
@use '../styles/mobile-page';

/* 表单字段：label 在上、控件在下（桌面弹窗是左 label 右控件） */
.field {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

/* 头像那一行：头像 + 换头像 / 移除（按钮 44 高，跟页面里其它按钮一个档） */
.avatar-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--et-gap-inline);
}

.field__label {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
}

.field__hint {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  line-height: 1.5;
}

/* 成员行：头像 + 名字/@username + 右侧移除按钮 */
.member-row {
  display: flex;
  align-items: center;
  gap: var(--et-gap-block);
  min-height: 56px;
  padding: var(--et-gap-tight) var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
}

.member-row__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.member-row__name {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--et-gap-tight);
  font-size: var(--nm-font-base);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.member-row__sub {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * Tag 在触屏下会被全局「命中区 ≥44px」规则撑成 44×44（它带 role="button"）——
 * 在成员行里就成了一个比文字高两倍的方块。这里只让它回到自己的 22px 高。
 */
.member-row :deep(.nm-tag) {
  min-height: 0;
}

/* 就地二次确认（删除子组织 / 用户组）：不弹窗，确认块直接长在按钮的位置 */
.confirm {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  padding: var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    inset 2px 2px 6px var(--nm-shadow-dark),
    inset -2px -2px 6px var(--nm-shadow-light);
}

.confirm__text {
  margin: 0;
  font-size: var(--nm-font-sm);
  line-height: 1.6;
  color: var(--nm-text-secondary);
}

.confirm__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
}

/* 选择器底部的「完成」：贴在滚动区末尾而不是固定底栏——多选是"点一下加一个"，
   加完就走，不需要一直停在屏幕上挡着列表。 */
.picker__foot {
  padding-top: var(--et-gap-inline);
}

/* 不可点时（非管理员）仍旧可看见该行，只是点不动 */
.row:disabled {
  cursor: default;
  opacity: 0.7;
}
</style>
