<script setup lang="ts">
/**
 * 组织管理：子组织（部门）树 + 子组织详情 + 频道。
 *
 * ## 模型对照（对齐飞书）
 *
 * | 飞书 | 这里 |
 * |---|---|
 * | 部门树 | 左侧树，可无限嵌套 |
 * | 部门负责人 | 「负责人」下拉（**不要求**是本子组织成员，与飞书一致） |
 * | 部门成员 | 「成员」区，多归属：一个人可以同时在多个部门 |
 *
 * ## 三个交互上的取舍
 *
 * **一、移动子组织用下拉，不做拖拽。**
 * 拖拽在树上要处理"拖到自己的后代"（非法）、"拖到滚动区域外自动滚动"、
 * "拖到折叠节点上要不要展开"——每一条都是独立的状态机，而收益只是少点两下。
 * 下拉把非法操作**从交互层面消除**（候选里根本不列自己的后代），比事后报错好。
 *
 * **二、删除前把级联后果说清楚。**
 * 删中间节点会带走整棵子树。确认框里点名"会一并删除 N 个子组织"，而不是
 * 只说"确定删除吗"——后者让人以为只删这一个。
 *
 * **三、树是拍平 + 缩进渲染，不是递归组件。**
 * 递归组件要处理 name、自引用、key 冲突；而"拍平成带 depth 的数组"能让
 * 折叠、搜索过滤、拖放落点都变成对这个数组的简单操作。
 */
import { computed, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismSelect,
  NeumorphismTabs,
  NeumorphismTag,
  useToast,
} from '@echolab-auto/ui-frame'
import { errorMessage } from '../api/http'
import type { Channel } from '../api/types'
import { useOrgAdmin } from '../composables/useOrgAdmin'
import { channelState, upsertChannel } from '../stores/channels'
import { session } from '../stores/session'
import { squareImageDataUrl } from '../utils/avatar'
import { channelIcon } from '../utils/channel'
import { initialsOf } from '../utils/format'
import DocSpaceModal from './DocSpaceModal.vue'
import NewChannelModal from './NewChannelModal.vue'

const props = defineProps<{
  modelValue: boolean
  /**
   * 打开时要直接进入的动作：侧栏「＋ 新建」菜单要求「一打开就是新建表单」，
   * 不用再点一次树底的按钮。消费一次即止（宿主要在关闭时清掉它）。
   */
  initialAction?: 'new-team' | 'new-group' | null
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  /** 在这里新建的频道（已挂到子组织下）→ 交给宿主并入列表并切过去 */
  (e: 'channel-created', channel: Channel): void
  /** 在组织管理的频道列表里点了一个频道 → 关掉弹窗并切过去（宿主转成 channel-created） */
  (e: 'channel-open', channel: Channel): void
}>()

const toast = useToast({ maxCount: 4 })

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

/**
 * 当前标签：子组织（部门树）与用户组是两套东西——
 *
 * | | 子组织 | 用户组 |
 * |---|---|---|
 * | 形状 | 树，有负责人 | 扁平，无层级 |
 * | 语义 | 组织归属 | 批量授权/通知的对象 |
 *
 * 放在同一个弹窗的两个标签里，是因为它们是同一件事的两面（"组织怎么分组"），
 * 而不是因为它们结构相似——后者并不成立。
 */
const tab = ref('teams')

const ORG_TABS = [
  { key: 'teams', label: '子组织' },
  { key: 'groups', label: '用户组' },
]

/*
 * 数据与动作全部来自 `useOrgAdmin()`：手机端的组织管理页（OrgManagePage.vue）
 * 用的是同一个 composable。这个文件只剩"桌面两栏布局怎么摆"。
 */
const {
  canManage,
  teams,
  loading,
  loadError,
  orgTeamId,
  isOrgTeam,
  canDeleteTeam,
  childrenOf,
  collapsed,
  toggleCollapsed,
  flatTree,
  selectedId,
  selected,
  reload,
  teamMembers,
  membersLoading,
  loadSelectedMembers,
  newName,
  newDescription,
  newParent,
  creating,
  draftError,
  parentOptions,
  submitCreate,
  editName,
  editDescription,
  changeTeamAvatar,
  saving,
  editError,
  saveBasic,
  leadOptions,
  changeLead,
  moveOptions,
  moveTo,
  addableMembers,
  addMemberPick,
  addMember,
  removeMember,
  groups,
  groupsLoading,
  groupsError,
  selectedGroupId,
  selectedGroup,
  reloadGroups,
  newGroupName,
  creatingGroup,
  groupDraftError,
  submitCreateGroup,
  groupName,
  groupDescription,
  savingGroup,
  groupEditError,
  saveGroup,
  groupMembers,
  groupMembersLoading,
  addGroupMemberPick,
  addableGroupMembers,
  addToGroup,
  removeFromGroup,
  confirmingGroupDelete,
  runDeleteGroup,
  confirmingDelete,
  deleteWarning,
  askDelete,
  runDelete,
} = useOrgAdmin(toast)

/**
 * 「添加」是先点按钮、再填表：点左边树下的「添加子组织」，右栏切成创建表单。
 *
 * 之前是树底下常驻一个输入框 + 下拉 + 创建按钮（先输入再点创建）。改成
 * 先点再填，是因为常驻表单会让"看结构"和"创建"挤在同一栏里，而且新建
 * 入口不显眼、容易被当成筛选项。
 */
const newTeamOpen = ref(false)
const newGroupOpen = ref(false)

/**
 * 打开「添加子组织」表单。
 *
 * 草稿保留：点一下别的树节点再回来，已经敲进去的名字不该消失（以前每次
 * `openNewTeam` 都清空 → 切走等于静默丢草稿）。只有「取消」或建成才清。
 */
function openNewTeam(parentId?: string): void {
  if (newName.value.trim() === '' && newDescription.value.trim() === '') {
    newName.value = ''
    newDescription.value = ''
  }
  draftError.value = ''
  // 指定了上级（树节点行的 ＋）就用它；否则挂到当前选中的子组织下面（没选 = 组织）
  newParent.value = parentId ?? selected.value?.id ?? orgTeamId.value ?? ''
  newTeamOpen.value = true
}

/** 树节点行的「＋」：在该节点下新建子组织（先选中它，再开表单） */
function openNewTeamUnder(teamId: string): void {
  selectedId.value = teamId
  openNewTeam(teamId)
}

function cancelNewTeam(): void {
  newTeamOpen.value = false
  draftError.value = ''
  newName.value = ''
  newDescription.value = ''
}

async function createTeamNow(): Promise<void> {
  await submitCreate()
  if (draftError.value === '') newTeamOpen.value = false
}

function openNewGroup(): void {
  groupDraftError.value = ''
  newGroupName.value = ''
  newGroupOpen.value = true
}

function cancelNewGroup(): void {
  newGroupOpen.value = false
  groupDraftError.value = ''
  newGroupName.value = ''
}

async function createGroupNow(): Promise<void> {
  await submitCreateGroup()
  if (groupDraftError.value === '') newGroupOpen.value = false
}

// ─────────────────────────── 新建频道 ───────────────────────────
//
// 「新建频道」的入口搬到了这里（侧栏那颗按钮已去掉）：频道按「组织 → 子组织 →
// 频道」挂在某个子组织下面，所以它的创建属于组织管理的一部分。
//
// 建频道直接复用 `NewChannelModal`（类型 / 成员 / 加密那一整套都还在）。
// 建完把 `team_id` 补成当前选中的子组织——服务端的建频道接口不收 team_id，
// 只能建完再 PATCH 一次（同 `ChannelSettingsModal` 改归属的路子）。

/** 访客不能建频道（服务端 `Capability::CreateChannel`）；成员可以。 */
const canCreateChannel = computed<boolean>(() => session.me?.role !== 'guest')

const newChannelOpen = ref(false)
/** 文档空间弹窗（这个团队自己的文档：列表 + Markdown 编辑器） */
const docSpaceOpen = ref(false)

/**
 * 建完频道：不再关弹窗、也不再补一次 PATCH。
 *
 * `team_id` 已经在创建请求里一次带上（服务端校验并落库，见 http_channels.rs）——
 * 以前是「建完再 PATCH team_id」，一旦 PATCH 失败就留下一个没归属的孤儿频道。
 * 现在弹窗留在原地：右边的「频道」区立刻多出这一条，可以接着「再建一个」，
 * 也可以点它「打开」。
 */
function onChannelCreated(channel: Channel): void {
  newChannelOpen.value = false
  upsertChannel(channel)
  emit('channel-created', channel)
}

/** 频道区里点一条频道：关掉组织管理，切过去 */
function openChannel(channel: Channel): void {
  open.value = false
  emit('channel-open', channel)
}

/** 当前选中子组织名下的频道（群聊；单聊不进组织树） */
const selectedChannels = computed<Channel[]>(() => {
  const id = selected.value?.id
  if (id === undefined) return []
  return channelState.channels.filter(channel => channel.kind !== 'dm' && channel.team_id === id)
})

// ─────────────────────────── 头像 ───────────────────────────
//
// 选一张图 → `squareImageDataUrl` 裁成正方形缩到 128×128 PNG data URL →
// `PATCH /api/teams/{id} { avatar }`。不直接传原图：头像随 `/api/teams` 发给
// 每个客户端、也进库，原图几 MB 会把所有人都拖慢（服务端上限 256KB）。

const avatarInputRef = ref<HTMLInputElement | null>(null)
const avatarBusy = ref(false)

function pickAvatar(): void {
  avatarInputRef.value?.click()
}

async function onAvatarFile(event: Event): Promise<void> {
  const input = event.target
  if (!(input instanceof HTMLInputElement)) return
  const file = input.files?.[0]
  input.value = '' // 连续选同一个文件也要能触发 change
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

watch(
  () => props.modelValue,
  isOpen => {
    if (isOpen) {
      draftError.value = ''
      newName.value = ''
      newDescription.value = ''
      newTeamOpen.value = false
      newGroupOpen.value = false
      newChannelOpen.value = false
      // 默认挂在组织下面（组织只有一个，子组织都挂在它下面）
      newParent.value = orgTeamId.value ?? ''
      // 侧栏「＋ 新建」菜单：一打开就进对应的新建表单
      if (props.initialAction === 'new-team') openNewTeam()
      else if (props.initialAction === 'new-group') { tab.value = 'groups'; openNewGroup() }
      void reload()
      void loadSelectedMembers()
      void reloadGroups()
    }
  },
)
</script>

<template>
  <NeumorphismModal v-model="open" title="组织管理" :size="820" :footer="false">
    <div class="org-wrap">
      <NeumorphismTabs v-model="tab" :tabs="ORG_TABS" :size="13">
        <template #default>
          <span />
        </template>
      </NeumorphismTabs>

      <div v-if="tab === 'teams'" class="org">
      <!-- ─── 左：树 ─── -->
      <aside class="org__tree" aria-label="子组织树">
        <div class="org__tree-head">
          <span class="org__tree-title">子组织</span>
          <span class="org__tree-count">{{ teams.length }}</span>
        </div>

        <NeumorphismAlert
          v-if="loadError"
          type="error"
          title="加载失败"
          :message="loadError"
          :closable="false"
        />

        <p v-else-if="loading && teams.length === 0" class="org__hint">加载中…</p>

        <p v-else-if="teams.length === 0" class="org__hint">
          还没有子组织。点下面的「添加子组织」建第一个——子组织是组织的一层，
          成员可以同时属于多个子组织。
        </p>

        <ul v-else class="org__tree-list">
          <li
            v-for="node in flatTree"
            :key="node.team.id"
            class="org__node"
            :class="{ 'org__node--active': node.team.id === selectedId }"
            :style="{ paddingLeft: `${8 + node.depth * 16}px` }"
            @click="selectedId = node.team.id; newTeamOpen = false"
          >
            <button
              v-if="(childrenOf.get(node.team.id) ?? []).length > 0"
              type="button"
              class="org__twisty"
              :aria-label="collapsed.has(node.team.id) ? '展开' : '折叠'"
              @click.stop="toggleCollapsed(node.team.id)"
            >
              <NeumorphismIcon
                :name="collapsed.has(node.team.id) ? 'chevron-right' : 'chevron-down'"
                size="xs"
              />
            </button>
            <span v-else class="org__twisty org__twisty--empty" />

            <span class="org__node-name">{{ node.team.name }}</span>
            <NeumorphismTag v-if="node.team.member_count > 0" variant="info" :size="10" rounded>
              {{ node.team.member_count }}
            </NeumorphismTag>
            <!-- 就地新建：在这个子组织下面加一个下级（不用先点底部「添加子组织」再挑上级） -->
            <button
              v-if="canManage"
              type="button"
              class="org__node-add"
              :title="`在「${node.team.name}」下新建子组织`"
              :aria-label="`在「${node.team.name}」下新建子组织`"
              @click.stop="openNewTeamUnder(node.team.id)"
            >
              <NeumorphismIcon name="plus" size="xs" />
            </button>
          </li>
        </ul>

        <button
          type="button"
          class="org__add"
          :class="{ 'org__add--active': newTeamOpen }"
          :disabled="!canManage"
          :title="canManage ? '新建子组织，挂到当前选中的子组织或组织下' : '需要管理员权限'"
          @click="openNewTeam()"
        >
          <NeumorphismIcon name="plus" size="xs" />
          添加子组织
        </button>
        <button
          type="button"
          class="org__add"
          :disabled="!canCreateChannel"
          :title="canCreateChannel
            ? '新建的频道会挂在当前选中的子组织下面'
            : '访客不能新建频道'"
          @click="newChannelOpen = true"
        >
          <NeumorphismIcon name="plus" size="xs" />
          新建频道
        </button>
        <p v-if="!canManage" class="org__note">
          只有所有者或管理员能新建子组织；{{ canCreateChannel ? '成员可以新建频道。' : '访客不能新建频道。' }}
        </p>
      </aside>

      <!-- ─── 右：详情 ─── -->
      <section class="org__detail" aria-label="子组织详情">
        <!-- 添加子组织：先点「添加子组织」，再在这里填信息 -->
        <template v-if="newTeamOpen">
          <header class="org__detail-head">
            <h3 class="org__detail-title">添加子组织</h3>
          </header>

          <div class="org__section">
            <div class="org__field">
              <span class="org__label">名称</span>
              <NeumorphismInput
                v-model="newName"
                :size="34"
                placeholder="例如：前端组"
                required
                @keydown.enter="createTeamNow"
              />
            </div>
            <div class="org__field">
              <span class="org__label">描述</span>
              <NeumorphismInput
                v-model="newDescription"
                :size="34"
                placeholder="这个子组织负责什么"
              />
            </div>
            <div class="org__field">
              <span class="org__label">上级组织</span>
              <NeumorphismSelect
                v-model="newParent"
                :size="34"
                :options="parentOptions"
                aria-label="建在哪个组织下面"
              />
            </div>
            <p class="org__note">
              上级组织选谁，这个子组织就挂在谁下面；默认是刚选中的那一个。
            </p>

            <NeumorphismAlert
              v-if="draftError"
              type="error"
              title="创建失败"
              :message="draftError"
              :closable="false"
            />
            <div class="org__actions">
              <NeumorphismButton
                variant="primary"
                :size="34"
                :loading="creating"
                :disabled="creating"
                @click="createTeamNow"
              >
                创建
              </NeumorphismButton>
              <NeumorphismButton variant="ghost" :size="34" :disabled="creating" @click="cancelNewTeam">
                取消
              </NeumorphismButton>
            </div>
          </div>
        </template>

        <p v-else-if="selected === null" class="org__hint">
          从左边选一个子组织查看详情；或者直接建一个新的。
        </p>

        <template v-else>
          <header class="org__detail-head">
            <h3 class="org__detail-title">{{ selected.name }}</h3>
            <NeumorphismTag v-if="isOrgTeam(selected.id)" variant="primary" :size="10" rounded>
              组织
            </NeumorphismTag>
            <NeumorphismButton
              v-if="canManage && canDeleteTeam(selected.id)"
              class="org__danger"
              variant="ghost"
              :size="26"
              @click="askDelete"
            >
              <NeumorphismIcon name="trash" size="xs" />
              删除
            </NeumorphismButton>
          </header>

          <!-- 基本信息 -->
          <div class="org__section">
            <div class="org__field">
              <span class="org__label">头像</span>
              <div class="org__avatar-row">
                <NeumorphismAvatar
                  :src="selected.avatar ?? undefined"
                  :initials="initialsOf(selected.name)"
                  :alt="selected.name"
                  :size="48"
                  shape="rounded"
                  class="org__avatar"
                />
                <div class="org__avatar-actions">
                  <NeumorphismButton
                    v-if="canManage"
                    :size="30"
                    variant="raised"
                    :loading="avatarBusy"
                    @click="pickAvatar"
                  >
                    换头像
                  </NeumorphismButton>
                  <NeumorphismButton
                    v-if="canManage && selected.avatar"
                    :size="30"
                    variant="ghost"
                    :disabled="avatarBusy"
                    @click="clearAvatar"
                  >
                    移除
                  </NeumorphismButton>
                  <span class="org__note org__note--inline">
                    {{ selected.avatar ? '已设置' : '未设置（用名字首字母）' }}
                  </span>
                </div>
              </div>
              <input
                ref="avatarInputRef"
                type="file"
                accept="image/*"
                class="org__avatar-file"
                aria-label="选择子组织头像图片"
                @change="onAvatarFile"
              />
            </div>

            <div class="org__field">
              <span class="org__label">名称</span>
              <NeumorphismInput v-model="editName" :size="34" :disabled="!canManage" />
            </div>
            <div class="org__field">
              <span class="org__label">描述</span>
              <NeumorphismInput
                v-model="editDescription"
                :size="34"
                :disabled="!canManage"
                placeholder="这个子组织负责什么"
              />
            </div>
            <div class="org__field">
              <span class="org__label">负责人</span>
              <NeumorphismSelect
                :model-value="selected.lead?.id ?? ''"
                :size="34"
                :options="leadOptions"
                :disabled="!canManage"
                @update:model-value="changeLead"
              />
            </div>
            <div class="org__field">
              <span class="org__label">上级组织</span>
              <NeumorphismSelect
                :model-value="selected.parent_id ?? ''"
                :size="34"
                :options="moveOptions"
                :placeholder="isOrgTeam(selected.id) ? '无上级' : '请选择'"
                :disabled="!canManage || isOrgTeam(selected.id)"
                @update:model-value="moveTo"
              />
            </div>
            <p v-if="isOrgTeam(selected.id)" class="org__note">
              组织没有上级：不能删除，也不能改上级。
            </p>
            <p v-else-if="selected.parent_id !== null" class="org__note">
              移动的候选里不含它自己与它的下级组织——那些落点会成环。
            </p>

            <NeumorphismAlert
              v-if="editError"
              type="error"
              title="保存失败"
              :message="editError"
              :closable="false"
            />
            <div v-if="canManage" class="org__actions">
              <NeumorphismButton
                variant="primary"
                :size="34"
                :loading="saving"
                :disabled="saving"
                @click="saveBasic"
              >
                保存名称与描述
              </NeumorphismButton>
            </div>
          </div>

          <!-- 成员 -->
          <div class="org__section">
            <div class="org__section-head">
              <span class="org__section-title">成员 · {{ teamMembers.length }}</span>
              <span class="org__note org__note--inline">
                一个人可以同时在多个子组织
              </span>
            </div>

            <p v-if="membersLoading" class="org__hint">加载中…</p>
            <p v-else-if="teamMembers.length === 0" class="org__hint">这个子组织还没有人。</p>

            <ul v-else class="org__members">
              <li v-for="member in teamMembers" :key="member.id" class="org__member">
                <NeumorphismAvatar :initials="initialsOf(member.display_name)" :size="26" shape="circle" />
                <span class="org__member-name">{{ member.display_name }}</span>
                <span class="org__member-username">@{{ member.username }}</span>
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
                <NeumorphismButton
                  v-if="canManage"
                  variant="ghost"
                  shape="square"
                  :size="24"
                  title="移出子组织"
                  aria-label="移出子组织"
                  @click="removeMember(member)"
                >
                  <NeumorphismIcon name="close" size="xs" />
                </NeumorphismButton>
              </li>
            </ul>

            <div v-if="canManage" class="org__add-member">
              <NeumorphismSelect
                v-model="addMemberPick"
                :size="34"
                :options="addableMembers"
                placeholder="选择成员加入"
                aria-label="选择成员加入"
              />
              <NeumorphismButton
                variant="primary"
                :size="34"
                :disabled="addMemberPick === ''"
                @click="addMember"
              >
                加入
              </NeumorphismButton>
            </div>
            <p v-if="canManage && addableMembers.length === 0" class="org__note">
              组织里所有人都在这个子组织里了。
            </p>
          </div>

          <!-- 频道：这个子组织下面挂着哪些频道（以前组织管理里完全看不到） -->
          <div class="org__section">
            <div class="org__section-head">
              <span class="org__section-title">频道 · {{ selectedChannels.length }}</span>
              <NeumorphismButton
                v-if="canCreateChannel"
                variant="ghost"
                :size="28"
                title="新建频道，挂在当前选中的子组织下面"
                @click="newChannelOpen = true"
              >
                <NeumorphismIcon name="plus" size="xs" />
                新建频道
              </NeumorphismButton>
            </div>

            <p v-if="selectedChannels.length === 0" class="org__hint">
              这个子组织下面还没有频道。点「新建频道」建一个，它会直接挂在这里。
            </p>
            <div v-else class="org__channel-list">
              <button
                v-for="channel in selectedChannels"
                :key="channel.id"
                type="button"
                class="org__channel"
                :title="`打开「${channel.name}」`"
                @click="openChannel(channel)"
              >
                <NeumorphismIcon :name="channelIcon(channel)" size="xs" tone="muted" />
                <span class="org__channel-name">{{ channel.name }}</span>
                <span v-if="channel.readonly" class="org__channel-tag">只读</span>
                <span v-if="channel.kind === 'private'" class="org__channel-tag">私有</span>
                <span class="org__channel-count">{{ channel.member_ids.length }} 人</span>
              </button>
            </div>
          </div>

          <!-- 文档空间：这个子组织自己的文档（组织 / 子组织一视同仁，都是团队节点） -->
          <div class="org__section">
            <div class="org__section-head">
              <span class="org__section-title">文档空间</span>
              <NeumorphismButton
                variant="ghost"
                :size="28"
                title="打开这个子组织的文档空间"
                @click="docSpaceOpen = true"
              >
                <NeumorphismIcon name="file-text" size="xs" />
                打开文档空间
              </NeumorphismButton>
            </div>
            <p class="org__note">
              这个子组织自己的文档空间：新建、编辑（Markdown）、删除。工作区成员都能看、都能编辑；
              删除限创建者或管理员。
            </p>
          </div>
        </template>
      </section>
      </div>

      <!-- ─── 用户组（扁平，无层级）────────────── -->
      <div v-else class="org">
        <aside class="org__tree" aria-label="用户组列表">
          <div class="org__tree-head">
            <span class="org__tree-title">用户组</span>
            <span class="org__tree-count">{{ groups.length }}</span>
          </div>

          <NeumorphismAlert
            v-if="groupsError"
            type="error"
            title="加载失败"
            :message="groupsError"
            :closable="false"
          />
          <p v-else-if="groupsLoading && groups.length === 0" class="org__hint">加载中…</p>
          <p v-else-if="groups.length === 0" class="org__hint">
            还没有用户组。用户组是<strong>跨部门</strong>的一批人——用于批量授权或通知，
            与子组织的层级无关。
          </p>

          <ul v-else class="org__tree-list">
            <li
              v-for="group in groups"
              :key="group.id"
              class="org__node"
              :class="{ 'org__node--active': group.id === selectedGroupId }"
              @click="selectedGroupId = group.id; newGroupOpen = false"
            >
              <span class="org__node-name">{{ group.name }}</span>
              <NeumorphismTag v-if="group.member_count > 0" variant="info" :size="10" rounded>
                {{ group.member_count }}
              </NeumorphismTag>
            </li>
          </ul>

          <button
            type="button"
            class="org__add"
            :class="{ 'org__add--active': newGroupOpen }"
            :disabled="!canManage"
            :title="canManage ? '新建用户组' : '需要管理员权限'"
            @click="openNewGroup"
          >
            <NeumorphismIcon name="plus" size="xs" />
            添加用户组
          </button>
        </aside>

        <section class="org__detail" aria-label="用户组详情">
          <!-- 添加用户组：先点「添加用户组」，再在这里填信息 -->
          <template v-if="newGroupOpen">
            <header class="org__detail-head">
              <h3 class="org__detail-title">添加用户组</h3>
            </header>

            <div class="org__section">
              <div class="org__field">
                <span class="org__label">名称</span>
                <NeumorphismInput
                  v-model="newGroupName"
                  :size="34"
                  placeholder="例如：值班组"
                  required
                  @keydown.enter="createGroupNow"
                />
              </div>
              <p class="org__note">
                用户组是<strong>跨部门</strong>的一批人——用于批量授权或通知，与子组织的层级无关。
              </p>

              <NeumorphismAlert
                v-if="groupDraftError"
                type="error"
                title="创建失败"
                :message="groupDraftError"
                :closable="false"
              />
              <div class="org__actions">
                <NeumorphismButton
                  variant="primary"
                  :size="34"
                  :loading="creatingGroup"
                  :disabled="creatingGroup"
                  @click="createGroupNow"
                >
                  创建
                </NeumorphismButton>
                <NeumorphismButton variant="ghost" :size="34" :disabled="creatingGroup" @click="cancelNewGroup">
                  取消
                </NeumorphismButton>
              </div>
            </div>
          </template>

          <p v-else-if="selectedGroup === null" class="org__hint">
            从左边选一个用户组查看详情；或者直接建一个新的。
          </p>

          <template v-else>
            <header class="org__detail-head">
              <h3 class="org__detail-title">{{ selectedGroup.name }}</h3>
              <NeumorphismButton
                v-if="canManage"
                class="org__danger"
                variant="ghost"
                :size="26"
                @click="confirmingGroupDelete = true"
              >
                <NeumorphismIcon name="trash" size="xs" />
                删除
              </NeumorphismButton>
            </header>

            <div class="org__section">
              <div class="org__field">
                <span class="org__label">名称</span>
                <NeumorphismInput v-model="groupName" :size="34" :disabled="!canManage" />
              </div>
              <div class="org__field">
                <span class="org__label">描述</span>
                <NeumorphismInput
                  v-model="groupDescription"
                  :size="34"
                  :disabled="!canManage"
                  placeholder="这组人是干什么的"
                />
              </div>
              <p class="org__note">
                用户组名在<strong>整个组织内唯一</strong>——它没有层级，重名就无法指认。
              </p>

              <NeumorphismAlert
                v-if="groupEditError"
                type="error"
                title="保存失败"
                :message="groupEditError"
                :closable="false"
              />
              <div v-if="canManage" class="org__actions">
                <NeumorphismButton
                  variant="primary"
                  :size="34"
                  :loading="savingGroup"
                  :disabled="savingGroup"
                  @click="saveGroup"
                >
                  保存名称与描述
                </NeumorphismButton>
              </div>
            </div>

            <div class="org__section">
              <div class="org__section-head">
                <span class="org__section-title">成员 · {{ groupMembers.length }}</span>
                <span class="org__note org__note--inline">可以来自任何子组织</span>
              </div>

              <p v-if="groupMembersLoading" class="org__hint">加载中…</p>
              <p v-else-if="groupMembers.length === 0" class="org__hint">这个组还没有人。</p>

              <ul v-else class="org__members">
                <li v-for="member in groupMembers" :key="member.id" class="org__member">
                  <NeumorphismAvatar :initials="initialsOf(member.display_name)" :size="26" shape="circle" />
                  <span class="org__member-name">{{ member.display_name }}</span>
                  <span class="org__member-username">@{{ member.username }}</span>
                  <NeumorphismTag v-if="member.kind === 'agent'" variant="primary" :size="10" rounded>
                    Agent
                  </NeumorphismTag>
                  <NeumorphismButton
                    v-if="canManage"
                    variant="ghost"
                    shape="square"
                    :size="24"
                    title="移出用户组"
                    aria-label="移出用户组"
                    @click="removeFromGroup(member)"
                  >
                    <NeumorphismIcon name="close" size="xs" />
                  </NeumorphismButton>
                </li>
              </ul>

              <div v-if="canManage" class="org__add-member">
                <NeumorphismSelect
                  v-model="addGroupMemberPick"
                  :size="34"
                  :options="addableGroupMembers"
                  placeholder="选择成员加入"
                  aria-label="选择成员加入用户组"
                />
                <NeumorphismButton
                  variant="primary"
                  :size="34"
                  :disabled="addGroupMemberPick === ''"
                  @click="addToGroup"
                >
                  加入
                </NeumorphismButton>
              </div>
              <p v-if="canManage && addableGroupMembers.length === 0" class="org__note">
                组织里所有人都在这个用户组里了。
              </p>
            </div>
          </template>
        </section>
      </div>
    </div>
  </NeumorphismModal>

  <NeumorphismModal
    v-model="confirmingGroupDelete"
    title="删除用户组"
    :size="420"
    :footer="true"
    confirm-label="删除"
    cancel-label="取消"
    @confirm="runDeleteGroup"
  >
    <p class="org__confirm">
      确定删除「{{ selectedGroup?.name }}」？组里的成员不受影响，但这个组会消失。
    </p>
  </NeumorphismModal>

  <NeumorphismModal
    v-model="confirmingDelete"
    title="删除子组织"
    :size="420"
    :footer="true"
    confirm-label="删除"
    cancel-label="取消"
    @confirm="runDelete"
  >
    <p class="org__confirm">{{ deleteWarning }}</p>
  </NeumorphismModal>

  <!-- 新建频道：复用主弹窗那套（类型 / 成员 / 加密） -->
  <!-- 新建频道：归属子组织默认就是当前选中的这个子组织（建频道 = 一次请求带上 team_id） -->
  <NewChannelModal
    v-model="newChannelOpen"
    initial-kind="public"
    :initial-team-id="selected?.id ?? ''"
    @created="onChannelCreated"
  />

  <!-- 文档空间：这个团队（组织 / 子组织）自己的文档 -->
  <DocSpaceModal
    v-model="docSpaceOpen"
    :team-id="selected?.id ?? null"
    :team-name="selected?.name ?? ''"
  />
</template>

<style scoped lang="scss">
.org-wrap {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.org {
  display: flex;
  gap: var(--et-gap-section);
  min-height: min(60vh, 560px);
  max-height: min(68vh, 640px);
}

/* ─── 左：树 ─── */

.org__tree {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  flex: 0 0 260px;
  min-width: 0;
  padding-right: var(--et-gap-section);
  border-right: 1px solid var(--nm-shadow-dark);
}

.org__tree-head {
  display: flex;
  align-items: baseline;
  gap: var(--et-gap-tight);
}

.org__tree-title {
  font-size: var(--nm-font-sm);
  font-weight: 700;
  color: var(--nm-text-secondary);
}

.org__tree-count {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.org__tree-list {
  flex: 1;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
  scrollbar-width: thin;
}

.org__node {
  display: flex;
  align-items: center;
  gap: var(--et-gap-tight);
  padding: 5px 8px;
  border-radius: var(--nm-border-radius-sm);
  cursor: pointer;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-primary);

  &:hover {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }
}

.org__node--active {
  background-color: color-mix(in srgb, var(--nm-color-primary, #6b8afd) 14%, transparent);
  color: var(--nm-color-primary, #6b8afd);
}

/* 树节点行的「＋」：hover / 聚焦才出现（平时不抢缩进与名字） */
.org__node-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 18px;
  margin-left: auto;
  padding: 0;
  border: 0;
  border-radius: var(--nm-border-radius-xs, 4px);
  background: transparent;
  color: var(--nm-text-placeholder);
  opacity: 0;
  cursor: pointer;

  &:hover {
    color: var(--nm-accent-text);
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 70%, transparent);
  }
}

.org__node:hover .org__node-add,
.org__node-add:focus-visible {
  opacity: 1;
}

/* 详情里的「频道」列表 */
.org__channel-list {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.org__channel {
  appearance: none;
  border: 0;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: 6px 8px;
  border-radius: var(--nm-border-radius-sm);
  background: transparent;
  color: var(--nm-text-primary);
  font: inherit;
  font-size: var(--nm-font-xs);
  text-align: left;
  cursor: pointer;

  &:hover {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }
}

.org__channel-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.org__channel-tag,
.org__channel-count {
  flex: none;
  font-size: 10px;
  color: var(--nm-text-placeholder);
}

.org__twisty {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  cursor: pointer;
}

.org__twisty--empty {
  cursor: default;
}

.org__node-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 「添加子组织」：树下方的一行按钮（以前这里是常驻的输入框 + 下拉 + 创建）。
   先点它 → 右栏切成创建表单。虚线框让它读起来像"往树里加一个节点"。 */
.org__add {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--et-gap-tight);
  width: 100%;
  flex: none;
  min-height: 32px;
  padding: 0 var(--et-pad-row);
  border: 1px dashed var(--nm-shadow-dark);
  border-radius: var(--nm-border-radius-sm);
  background: transparent;
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-xs);
  cursor: pointer;
  transition:
    color var(--nm-transition-fast),
    background-color var(--nm-transition-fast),
    border-color var(--nm-transition-fast);

  &:not(:disabled):hover,
  &--active {
    color: var(--nm-color-primary, #6b8afd);
    border-color: currentColor;
    background-color: color-mix(in srgb, var(--nm-color-primary, #6b8afd) 8%, transparent);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

/* ─── 右：详情 ─── */

.org__detail {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  scrollbar-width: thin;
}

.org__detail-head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
}

.org__detail-title {
  margin: 0;
  font-size: var(--nm-font-md);
  font-weight: 700;
  color: var(--nm-text-primary);
}

.org__danger {
  margin-left: auto;
  color: var(--nm-color-error, #d1534b);
}

.org__section {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  padding-top: var(--et-gap-tight);
  border-top: 1px solid var(--nm-shadow-dark);
}

.org__section-head {
  display: flex;
  align-items: baseline;
  gap: var(--et-gap-inline);
}

.org__section-title {
  font-size: var(--nm-font-sm);
  font-weight: 700;
  color: var(--nm-text-secondary);
}

.org__field {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
}

/* 头像那一行：标签 + [头像 48] + 按钮组；输入框只是隐藏的原生 file input */
.org__avatar-row {
  display: flex;
  align-items: center;
  gap: var(--et-gap-block);
  flex: 1;
  min-width: 0;
}

.org__avatar {
  flex: none;
}

.org__avatar-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--et-gap-inline);
  min-width: 0;
}

.org__avatar-file {
  display: none;
}

.org__label {
  flex: 0 0 72px;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.org__actions {
  display: flex;
  gap: var(--et-gap-inline);
}

.org__members {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.org__member {
  display: flex;
  align-items: center;
  gap: var(--et-gap-tight);
  padding: 4px 6px;
  border-radius: var(--nm-border-radius-sm);

  &:hover {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }
}

.org__member-name {
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.org__member-username {
  flex: 1;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.org__add-member {
  display: flex;
  gap: var(--et-gap-tight);
  margin-top: var(--et-gap-tight);
}

.org__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-placeholder);
}

.org__note {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  color: var(--nm-text-placeholder);
}

.org__note--inline {
  font-size: var(--nm-font-xs);
}

.org__confirm {
  margin: 0;
  font-size: var(--nm-font-sm);
  line-height: 1.65;
  color: var(--nm-text-primary);
}
</style>
