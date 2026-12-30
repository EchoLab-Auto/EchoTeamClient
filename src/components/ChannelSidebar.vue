<script setup lang="ts">
/**
 * 左栏：组织 + 搜索入口 + 频道列表 + "我"。
 *
 * 新建入口集中在页头的「＋ 新建」菜单（新建频道 / 子组织 / 用户组 / 发起私聊），
 * 深处的结构管理在侧栏底部的「组织管理」（`TeamManageModal`）里；侧栏只负责"看"和"切"。
 *
 * 频道按 kind 分组用图标区分（公开=消息气泡 / 私有=锁 / 单聊=人），
 * 而不是给每行加一段文字标签——列表要能一眼扫过，标签会挤占名字宽度。
 * 最近消息时间用相对格式（今天时刻 / 昨天 / 周几），这是 IM 侧栏的惯例。
 *
 * 未读徽标只读 `unreadState`（由 AppShell 喂 `unread_summary` 帧）：
 * 侧栏不自己发请求，红点永远只有一个数据来源，切频道时不会出现
 * "侧栏还显示 3、点进去已经 0"的两份真相。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismThemeToggle,
  useToast,
} from '@echolab-auto/ui-frame'
import { useTheme } from '@echolab-auto/ui-frame/composables/useTheme'
import { createTeam, errorMessage } from '../api/http'
import type { Channel } from '../api/types'
import ChannelSettingsModal from './ChannelSettingsModal.vue'
import TeamManageModal from './TeamManageModal.vue'
import {
  channelTitle,
  dmChannels,
  roomChannels,
  setCurrentChannel,
  channelState,
} from '../stores/channels'
import { isAdminRole, logout, session } from '../stores/session'
import { countOf } from '../stores/unread'
import {
  channelTreeRows,
  hasChannelTree,
  loadTeams,
  orgTeam,
  orgTeams,
  setCurrentOrg,
  toggleTeamCollapsed,
  type ChannelTreeRow,
} from '../stores/teams'
import { formatRelativeTime, initialsOf } from '../utils/format'
import { channelIcon } from '../utils/channel'
import { isFromOutsideClickIgnoredZone } from '../utils/outsideClick'

/**
 * 「频道」组要渲染的行：有子组织挂频道时按「组织（子组织）→ 频道」树形分组
 * （子组织可折叠、逐级缩进）；一个子组织都没挂上时退回改版前的平铺列表。
 */
const channelRows = computed<ChannelTreeRow[]>(() =>
  hasChannelTree.value
    ? channelTreeRows.value
    : roomChannels.value.map(channel => ({ kind: 'channel' as const, channel, depth: 0 }))
)
/**
 * 频道设置弹窗的目标频道。
 *
 * 放在侧栏而不是 AppShell：只有这里知道"用户点的是哪一行"，而弹窗本身不依赖
 * 侧栏的任何状态——传进去的只是一个 `Channel`。
 */
const settingsTarget = ref<Channel | null>(null)

/** 组织管理弹窗（组织名 / 描述、子组织树、负责人、成员、用户组、频道） */
const showOrgSettings = ref(false)
const props = defineProps<{ docsActive: boolean; leaveDocs: () => boolean }>()
/**
 * 从「＋ 新建」菜单直接进某个新建表单（'new-team' / 'new-group'）：作为
 * `initial-action` 传给 TeamManageModal，弹窗关掉时清回 null（消费一次即止）。
 */
const orgSettingsRequest = ref<'new-team' | 'new-group' | null>(null)

function openOrgManage(action: 'new-team' | 'new-group' | null = null): void {
  if (!props.leaveDocs()) return
  orgSettingsRequest.value = action
  showOrgSettings.value = true
  newMenuOpen.value = false
  orgMenuOpen.value = false
}

/** 组织管理里点了某个频道：关弹窗、切过去（与新建后的处理同一条路） */
function onOrgChannelOpen(channel: Channel): void {
  showOrgSettings.value = false
  emit('channel-created', channel)
}

const emit = defineEmits<{
  (e: 'open-docs'): void
  (e: 'new-channel', kind?: 'dm' | 'public', teamId?: string): void
  /** 新建 / 打开了频道：交给 AppShell 统一接管（并入列表 / 订阅 / 切过去） */
  (e: 'channel-created', channel: Channel): void
  /** 打开搜索：面板由 AppShell 挂（它才知道怎么切频道 + 高亮命中消息） */
  (e: 'search'): void
  /** 打开设置抽屉（工作区/审计/Webhook/通知/加密身份）：同样由 AppShell 挂 */
  (e: 'open-settings'): void
}>()

// 主题上下文来自 App.vue 的 provideTheme，切换后整个组件树 + document 同步
const { theme, setTheme } = useTheme()

const workspaceName = computed(() => session.workspace?.name ?? 'EchoTeam')
const me = computed(() => session.me)

/**
 * 侧栏顶部那块显示**组织**（子组织树里没有上级的那一个）——层级是
 * 「组织 → 子组织 → 频道」：组织在顶部，子组织可堆叠，频道挂在子组织下面。
 * 组织这一行不在树里重复出现，直属频道和子组织直接从它下面起步。
 * 没有组织时退回显示工作区。
 */
const orgName = computed(() => orgTeam.value?.name ?? workspaceName.value)
/**
 * 名字下面那行：有描述就显示描述，没有就**不显示**（以前写死一个「组织」占位，
 * 用户要求去掉）。
 */
const orgDesc = computed(() => {
  const team = orgTeam.value
  if (team !== null) return team.description
  return session.workspace?.description ?? ''
})

// ─────────────────────────── 切换组织（下拉） ───────────────────────────

const toast = useToast({ maxCount: 3 })
const orgMenuOpen = ref(false)
/** 页头的「＋ 新建」菜单（新建频道 / 新建子组织 / 新建用户组 / 发起私聊） */
const newMenuOpen = ref(false)
/** 只有 owner / admin 能新建组织 / 子组织 / 用户组（服务端 `ManageTeams` 权限） */
const canManageOrgs = computed<boolean>(() => isAdminRole(me.value?.role))
/** 访客不能建频道 / 发起私聊（服务端 `CreateChannel` / `CreateDm` 能力位） */
const canCreateChannel = computed<boolean>(() => me.value?.role !== 'guest')

function toggleOrgMenu(): void {
  orgMenuOpen.value = !orgMenuOpen.value
  if (orgMenuOpen.value) newMenuOpen.value = false
}

function toggleNewMenu(): void {
  newMenuOpen.value = !newMenuOpen.value
  if (newMenuOpen.value) orgMenuOpen.value = false
}

function closeMenus(): void {
  orgMenuOpen.value = false
  newMenuOpen.value = false
}

/** 「＋ 新建」菜单：新建频道（可选归属子组织由弹窗里的「归属子组织」字段决定） */
function newChannelFromMenu(): void {
  newMenuOpen.value = false
  emit('new-channel', 'public')
}

/** 选中一个组织：切过去（`currentOrgId` 决定侧栏那棵树画谁），收起下拉。 */
function pickOrg(teamId: string): void {
  if (teamId !== orgTeam.value?.id && !props.leaveDocs()) return
  setCurrentOrg(teamId)
  orgMenuOpen.value = false
}

/**
 * 点下拉以外的地方 / Esc 收起（下拉自己与开关按钮上有 `.stop`，不会误关）。
 *
 * 点在「外点豁免区」（`data-nm-outside-click-ignore`，如截图悬浮球）不算外面——
 * 拿着悬浮球截图时不该把展开的组织下拉收掉。
 */
function onDocClick(event: MouseEvent): void {
  if (isFromOutsideClickIgnoredZone(event)) return
  closeMenus()
}
function onDocKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') closeMenus()
}

watch([orgMenuOpen, newMenuOpen], ([org, menu]) => {
  if (org || menu) {
    document.addEventListener('click', onDocClick)
    document.addEventListener('keydown', onDocKeydown)
  } else {
    document.removeEventListener('click', onDocClick)
    document.removeEventListener('keydown', onDocKeydown)
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onDocKeydown)
})

// ─────────────────────────── 新建组织 ───────────────────────────

const newOrgOpen = ref(false)
const newOrgName = ref('')
const newOrgError = ref('')
const newOrgBusy = ref(false)

function openNewOrg(): void {
  orgMenuOpen.value = false
  newOrgName.value = ''
  newOrgError.value = ''
  newOrgOpen.value = true
}

async function createOrg(): Promise<void> {
  if (newOrgBusy.value) return
  const name = newOrgName.value.trim()
  if (name === '') {
    newOrgError.value = '请输入组织名称'
    return
  }
  newOrgBusy.value = true
  newOrgError.value = ''
  try {
    // 组织 = 顶层团队（parent_id 为 null）
    const created = await createTeam({ name, parent_id: null })
    await loadTeams()
    if (props.leaveDocs()) setCurrentOrg(created.id)
    newOrgOpen.value = false
    toast.addToast({ message: `已创建组织「${created.name}」`, type: 'success' })
  } catch (cause) {
    newOrgError.value = errorMessage(cause)
  } finally {
    newOrgBusy.value = false
  }
}

function selectChannel(channel: Channel): void {
  if (props.leaveDocs()) setCurrentChannel(channel.id)
}

/**
 * 未读徽标的展示文本：>99 归一成 99+（三位数会把侧栏名字挤成省略号），
 * 0 返回空串，模板里用 v-if 判断，避免渲染一个空红点。
 */
function unreadLabel(channel: Channel): string {
  const count = countOf(channel.id)
  if (count <= 0) return ''
  return count > 99 ? '99+' : String(count)
}

function channelHint(channel: Channel): string {
  if (channel.topic !== '') return channel.topic
  if (channel.kind === 'private') return '私有频道'
  if (channel.kind === 'dm') return '单聊'
  return '公开频道'
}
</script>

<template>
  <aside class="sidebar">
    <header class="sidebar__workspace" :title="orgName">
      <!-- 组织块 = 切换组织的下拉开关：头像 + 名字（没描述就只一行）+ 小箭头 -->
      <div class="sidebar__org">
        <button
          type="button"
          class="sidebar__org-switch"
          aria-haspopup="menu"
          :aria-expanded="orgMenuOpen"
          :aria-label="`切换组织（当前：${orgName}）`"
          @click.stop="toggleOrgMenu"
        >
          <NeumorphismAvatar
            :src="orgTeam?.avatar ?? undefined"
            :initials="initialsOf(orgName)"
            :alt="orgName"
            :size="34"
            shape="rounded"
            class="sidebar__workspace-avatar"
          />
          <span class="sidebar__workspace-text">
            <span class="sidebar__workspace-name">{{ orgName }}</span>
            <!-- 没描述就不占那一行（以前写死一个「组织」占位） -->
            <span v-if="orgDesc !== ''" class="sidebar__workspace-desc">{{ orgDesc }}</span>
          </span>
          <NeumorphismIcon
            name="chevron-down"
            size="xs"
            class="sidebar__org-caret"
            :class="{ 'sidebar__org-caret--open': orgMenuOpen }"
          />
        </button>

        <!-- 切换组织：顶层团队（组织）列表；当前那个打勾 -->
        <div v-if="orgMenuOpen" class="sidebar__org-menu" role="menu" aria-label="切换组织" @click.stop>
          <button
            v-for="team in orgTeams"
            :key="team.id"
            type="button"
            role="menuitemradio"
            :aria-checked="team.id === orgTeam?.id"
            class="sidebar__org-option"
            :class="{ 'sidebar__org-option--active': team.id === orgTeam?.id }"
            @click="pickOrg(team.id)"
          >
            <NeumorphismAvatar
              :src="team.avatar ?? undefined"
              :initials="initialsOf(team.name)"
              :alt="team.name"
              :size="22"
              shape="rounded"
            />
            <span class="sidebar__org-option-name">{{ team.name }}</span>
            <NeumorphismIcon v-if="team.id === orgTeam?.id" name="check" size="xs" />
          </button>
          <p v-if="orgTeams.length === 0" class="sidebar__org-menu-empty">还没有组织</p>

          <button
            v-if="canManageOrgs"
            type="button"
            role="menuitem"
            class="sidebar__org-option sidebar__org-option--new"
            @click="openNewOrg"
          >
            <NeumorphismIcon name="plus" size="xs" />
            <span class="sidebar__org-option-name">新建组织</span>
          </button>
        </div>
      </div>

      <!-- 「＋ 新建」：一个入口把四种「新建」收在一起（新建频道 / 子组织 / 用户组 / 发起私聊）。
           以前桌面端新建频道只能进「组织管理」弹窗里点，路径长、归属还藏在"选中谁"里。 -->
      <div class="sidebar__new">
        <NeumorphismButton
          class="sidebar__new-btn"
          variant="ghost"
          shape="square"
          :size="28"
          aria-haspopup="menu"
          :aria-expanded="newMenuOpen"
          aria-label="新建"
          title="新建：频道 / 子组织 / 用户组 / 发起私聊"
          @click.stop="toggleNewMenu"
        >
          <NeumorphismIcon name="plus" size="sm" />
        </NeumorphismButton>
        <div v-if="newMenuOpen" class="sidebar__new-menu" role="menu" aria-label="新建" @click.stop>
          <button
            type="button"
            role="menuitem"
            class="sidebar__new-item"
            :disabled="!canCreateChannel"
            :title="canCreateChannel ? '新建一个频道（可指定归属子组织）' : '访客不能新建频道'"
            @click="newChannelFromMenu"
          >
            <NeumorphismIcon name="message" size="xs" />
            <span>新建频道</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="sidebar__new-item"
            :disabled="!canManageOrgs"
            :title="canManageOrgs ? '新建一个子组织（部门）' : '需要管理员权限'"
            @click="openOrgManage('new-team')"
          >
            <NeumorphismIcon name="grid" size="xs" />
            <span>新建子组织</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="sidebar__new-item"
            :disabled="!canManageOrgs"
            :title="canManageOrgs ? '新建一个用户组' : '需要管理员权限'"
            @click="openOrgManage('new-group')"
          >
            <NeumorphismIcon name="users" size="xs" />
            <span>新建用户组</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="sidebar__new-item"
            :disabled="!canCreateChannel"
            :title="canCreateChannel ? '和某位成员发起私聊' : '访客不能发起私聊'"
            @click="newMenuOpen = false; emit('new-channel', 'dm')"
          >
            <NeumorphismIcon name="user" size="xs" />
            <span>发起私聊</span>
          </button>
        </div>
      </div>

      <!-- 搜索：并进页头那一行。以前它和「新建频道」共占一整行（`sidebar__actions`），
           频道的新建搬进组织设置后，那一行只剩一个按钮，白占 32px 高度。 -->
      <NeumorphismButton
        class="sidebar__search"
        variant="ghost"
        shape="square"
        :size="28"
        aria-label="搜索消息"
        title="搜索消息"
        @click="emit('search')"
      >
        <NeumorphismIcon name="search" size="sm" />
      </NeumorphismButton>
    </header>

    <nav class="sidebar__nav" aria-label="频道列表">
      <div class="sidebar__group">
        <span class="sidebar__group-title">频道</span>
        <template v-for="row in channelRows" :key="row.kind === 'team' ? `team:${row.id}` : row.channel.id">
          <!-- 子组织行：组织层（L0）。可折叠，缩进看层级（子组织缩一级） -->
          <button
            v-if="row.kind === 'team'"
            type="button"
            class="team-row"
            :class="{ 'team-row--collapsed': row.collapsed }"
            :style="{ '--depth': row.depth }"
            :aria-expanded="!row.collapsed"
            :title="row.name"
            @click="toggleTeamCollapsed(row.id)"
          >
            <NeumorphismIcon
              :name="row.collapsed ? 'chevron-right' : 'chevron-down'"
              size="xs"
              class="team-row__chevron"
            />
            <span class="team-row__name">{{ row.name }}</span>
            <span class="team-row__count">{{ row.channelCount }}</span>
          </button>
          <!-- 频道行：群聊层（L1）。挂在 team_id 指向的那个子组织下面 -->
          <button
            v-else
            type="button"
            class="channel"
            :class="{ 'channel--active': !docsActive && row.channel.id === channelState.currentChannelId }"
            :style="{ '--depth': row.depth }"
            :title="channelHint(row.channel)"
            @click="selectChannel(row.channel)"
          >
            <NeumorphismIcon
              :name="channelIcon(row.channel)"
              size="sm"
              class="channel__icon"
              :tone="!docsActive && row.channel.id === channelState.currentChannelId ? 'accent' : 'muted'"
            />
            <span class="channel__name">{{ channelTitle(row.channel, me?.id ?? '') }}</span>
            <span v-if="row.channel.last_seq === 0" class="channel__badge">新</span>
            <span v-if="unreadLabel(row.channel)" class="channel__unread" :aria-label="`${unreadLabel(row.channel)} 条未读`">
              {{ unreadLabel(row.channel) }}
            </span>
            <span v-else class="channel__time">{{ formatRelativeTime(row.channel.last_message_at) }}</span>
            <!-- 设置按钮：hover / 聚焦时出现。放在行内而不是右键菜单——
                 右键在这个应用里没有先例，hover 按钮与已有交互一致。单聊不显示
                 （名字由双方决定，也没有归属团队可言）。 -->
            <span
              class="channel__gear"
              role="button"
              tabindex="0"
              title="频道设置"
              aria-label="频道设置"
              @click.stop="settingsTarget = row.channel"
              @keydown.enter.stop="settingsTarget = row.channel"
            >
              <NeumorphismIcon name="gear" size="xs" />
            </span>
          </button>
        </template>
        <p v-if="channelRows.length === 0" class="sidebar__empty">还没有频道</p>
      </div>

      <div class="sidebar__group">
        <div class="sidebar__dm-head">
          <span class="sidebar__group-title">单聊</span>
          <NeumorphismButton v-if="me?.role !== 'guest'" variant="ghost" :size="32" @click="emit('new-channel', 'dm')">发起私聊</NeumorphismButton>
        </div>
        <button
          v-for="channel in dmChannels"
          :key="channel.id"
          type="button"
          class="channel"
          :class="{ 'channel--active': !docsActive && channel.id === channelState.currentChannelId }"
          :title="channelHint(channel)"
          @click="selectChannel(channel)"
        >
          <NeumorphismIcon
            name="users"
            size="sm"
            class="channel__icon"
            :tone="!docsActive && channel.id === channelState.currentChannelId ? 'accent' : 'muted'"
          />
          <span class="channel__name">{{ channelTitle(channel, me?.id ?? '') }}</span>
          <span v-if="unreadLabel(channel)" class="channel__unread" :aria-label="`${unreadLabel(channel)} 条未读`">
            {{ unreadLabel(channel) }}
          </span>
          <span v-else class="channel__time">{{ formatRelativeTime(channel.last_message_at) }}</span>
        </button>
      </div>
    </nav>

    <!-- 文档：侧栏的常驻入口（在「组织管理」**上方**）——打开当前组织的文档空间。
         组织 / 子组织自己的文档都在里面（子组织的文档从组织管理里点进去）。 -->
    <button
      type="button"
      class="sidebar__org-settings sidebar__docs"
      aria-label="文档中心"
      title="文档中心"
      :aria-current="docsActive ? 'page' : undefined"
      @click="emit('open-docs')"
    >
      <NeumorphismIcon name="file-text" size="xs" />
      <span class="sidebar__org-settings-label">文档中心</span>
    </button>

    <!-- 组织管理：侧栏最下方的常驻入口。点开就是「组织管理」那套页面
         （组织名称与描述、子组织树、负责人、成员、用户组、频道）—— 桌面端除了
         成员栏里那颗小图标，这里是唯一明显的入口。 -->
    <button
      type="button"
      class="sidebar__org-settings"
      aria-label="组织管理"
      title="组织管理：组织名称与描述、子组织、成员、用户组、频道"
      @click="openOrgManage()"
    >
      <NeumorphismIcon name="network" size="xs" />
      <span class="sidebar__org-settings-label">组织管理</span>
    </button>

    <footer class="sidebar__me">
      <NeumorphismAvatar :initials="initialsOf(me?.display_name ?? '我')" :size="30" shape="circle" />
      <div class="sidebar__me-text">
        <span class="sidebar__me-name">{{ me?.display_name ?? '未登录' }}</span>
        <span class="sidebar__me-username">@{{ me?.username ?? '-' }}</span>
      </div>
      <NeumorphismThemeToggle :model-value="theme" :size="5" @update:model-value="setTheme" />
      <NeumorphismButton
        variant="ghost"
        shape="square"
        :size="28"
        aria-label="设置"
        title="设置：工作区 / 审计 / Webhook / 通知 / 加密身份"
        @click="emit('open-settings')"
      >
        <NeumorphismIcon name="gear" size="sm" />
      </NeumorphismButton>
      <NeumorphismButton
        variant="ghost"
        shape="square"
        :size="28"
        aria-label="退出登录"
        title="退出登录"
        @click="logout()"
      >
        <NeumorphismIcon name="arrow-right" size="sm" />
      </NeumorphismButton>
    </footer>
    <ChannelSettingsModal
      :model-value="settingsTarget !== null"
      :channel="settingsTarget"
      @update:model-value="value => { if (!value) settingsTarget = null }"
    />

    <!-- 新建组织：名字一栏（组织 = 顶层团队，建完自动切过去） -->
    <NeumorphismModal v-model="newOrgOpen" title="新建组织" :size="420" :footer="true">
      <div class="org-new">
        <NeumorphismInput
          v-model="newOrgName"
          label="组织名称"
          placeholder="例如：新业务线"
          :size="40"
          :maxlength="48"
          @keydown.enter="createOrg"
        />
        <p class="org-new__hint">新组织是一个空的顶层组织：建完切过去，可在「组织管理」里添加子组织与频道。</p>
        <NeumorphismAlert
          v-if="newOrgError !== ''"
          type="error"
          title="创建失败"
          :message="newOrgError"
          :closable="false"
        />
      </div>
      <template #footer>
        <div class="org-new__actions">
          <NeumorphismButton :size="34" variant="ghost" :disabled="newOrgBusy" @click="newOrgOpen = false">
            取消
          </NeumorphismButton>
          <NeumorphismButton
            :size="34"
            variant="primary"
            :loading="newOrgBusy"
            :disabled="newOrgBusy"
            @click="createOrg"
          >
            创建
          </NeumorphismButton>
        </div>
      </template>
    </NeumorphismModal>
    <TeamManageModal
      v-model="showOrgSettings"
      :initial-action="orgSettingsRequest"
      @update:model-value="value => { if (!value) orgSettingsRequest = null }"
      @channel-created="emit('channel-created', $event)"
      @channel-open="onOrgChannelOpen"
    />
  </aside>
</template>

<style scoped lang="scss">
// 竖骨架：容器左内边距 8 + 列表内边距 4 = 12px（与中栏消息流、右栏成员栏同一条线）。
// 横骨架：workspace 区高 56px，与中栏顶栏 / 右栏 head 等高，三栏第一行内容齐平。
.sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 0 var(--et-pad-row) var(--et-pad-panel);
  // 容器内的区块（头部 / 操作区 / 列表 / 底部）之间：同一个 gap-block，
  // 与消息流、卡片内保持一致。列表**分组**之间才升到 gap-section(16)。
  gap: var(--et-gap-block);
  background-color: var(--nm-surface-color);
  border-right: 1px solid var(--nm-shadow-dark);
  box-shadow: 1px 0 0 var(--nm-shadow-light);
}

.sidebar__workspace {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  flex: none;
  height: var(--et-header-height);
  padding: 0 var(--et-pad-gutter);
  min-width: 0;
}

/* 组织块（头像 + 名字 + 箭头）：整块是一个按钮，点开切换组织的下拉 */
.sidebar__org {
  position: relative;
  flex: 1;
  min-width: 0;
}

.sidebar__org-switch {
  appearance: none;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  width: 100%;
  min-width: 0;
  height: 44px;
  padding: 0 2px 0 0;
  border: 0;
  border-radius: var(--nm-border-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 55%, transparent);
  }
}

.sidebar__org-caret {
  flex: none;
  color: var(--nm-text-placeholder);
  transition: transform var(--nm-transition-fast);

  &--open {
    transform: rotate(180deg);
  }
}

/* 切换组织的下拉：绝对定位在组织块下面，压过频道列表 */
.sidebar__org-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(320px, 50vh);
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--nm-border-color);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-color);
  box-shadow:
    0 10px 24px var(--nm-shadow-dark),
    0 2px 6px var(--nm-shadow-ambient-md);
  scrollbar-width: thin;
}

.sidebar__org-option {
  appearance: none;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  width: 100%;
  min-height: 34px;
  padding: 0 var(--et-pad-row);
  border: 0;
  border-radius: var(--nm-border-radius-sm);
  background: transparent;
  color: var(--nm-text-secondary);
  font: inherit;
  font-size: var(--nm-font-sm);
  text-align: left;
  cursor: pointer;

  &:hover {
    color: var(--nm-text-primary);
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }

  &--active {
    color: var(--nm-accent-text);
    font-weight: 600;
  }

  &--new {
    color: var(--nm-text-placeholder);
    font-size: var(--nm-font-xs);
  }
}

.sidebar__org-option-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__org-menu-empty {
  margin: 0;
  padding: var(--et-pad-row);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.sidebar__workspace-avatar {
  flex: none;
}

.sidebar__workspace-text {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}

.sidebar__workspace-name {
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__workspace-desc {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__search {
  flex: none;
}

/* 页头「＋ 新建」：按钮 + 下拉菜单（菜单贴在按钮右下方） */
.sidebar__new {
  position: relative;
  flex: none;
}

.sidebar__new-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 30;
  min-width: 168px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px;
  border-radius: var(--nm-border-radius-md, 10px);
  background: var(--nm-surface-color);
  box-shadow:
    0 8px 20px var(--nm-shadow-ambient-xl, rgba(0, 0, 0, 0.14)),
    3px 3px 8px var(--nm-shadow-dark),
    -3px -3px 8px var(--nm-shadow-light);
}

.sidebar__new-item {
  appearance: none;
  border: 0;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  width: 100%;
  min-height: 32px;
  padding: 0 8px;
  border-radius: var(--nm-border-radius-sm);
  background: transparent;
  color: var(--nm-text-primary);
  font-size: var(--nm-font-sm);
  text-align: left;
  cursor: pointer;

  &:hover:not(:disabled) {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 70%, transparent);
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
}

.sidebar__nav {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
  padding: var(--et-pad-gutter);
  scrollbar-width: thin;
}

.sidebar__group {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

// 分组标题左线与频道行图标左线严格对齐（容器 8 + 列表 4 + 内边距 8 = 20px）
.sidebar__dm-head { display: flex; align-items: baseline; justify-content: space-between; }
.sidebar__group-title {
  padding: 0 var(--et-gap-inline) var(--et-pad-gutter);
  font-size: var(--nm-font-xs);
  font-weight: 600;
  color: var(--nm-text-placeholder);
  letter-spacing: 0.06em;
}

.sidebar__empty {
  margin: 0;
  padding: var(--et-pad-gutter) var(--et-gap-inline);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

/* 子组织行（组织层 L0）：比频道行矮一档、字更小——它是「分组标题」不是会话。
   整行可点 = 折叠 / 展开。缩进按 depth 逐级 12px（与频道行同一套）。 */
.team-row {
  appearance: none;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: var(--et-gap-stack);
  width: 100%;
  min-height: 24px;
  padding: 0 var(--et-pad-row) 0 calc(var(--et-pad-row) + var(--depth, 0) * 12px);
  border-radius: var(--nm-border-radius-sm);
  color: var(--nm-text-placeholder);
  font-size: var(--nm-font-xs);
  font-weight: 600;
  letter-spacing: 0.04em;
  text-align: left;
  cursor: pointer;

  &:hover {
    color: var(--nm-text-secondary);
  }
}

.team-row__chevron {
  flex: none;
}

.team-row__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.team-row__count {
  flex: none;
  font-variant-numeric: tabular-nums;
  color: var(--nm-text-disabled);
}

.channel {
  appearance: none;
  border: 0;
  background: transparent;
  /* 齿轮按钮绝对定位的基准 */
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  width: 100%;
  min-height: 32px;
  /* 缩进：depth 0 = 平铺列表 / 未分组；每深一级 +12（与子组织行同一套） */
  padding: 0 var(--et-pad-row) 0 calc(var(--et-pad-row) + var(--depth, 0) * 12px);
  border-radius: var(--nm-border-radius-sm);
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-base);
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--nm-transition-fast),
    color var(--nm-transition-fast);

  &:hover {
    color: var(--nm-text-primary);
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 70%, transparent);
  }

  // 当前频道：凹陷 + 主色强调文字，用"按下去"表达选中
  &--active {
    color: var(--nm-text-primary);
    font-weight: 600;
    background-color: var(--nm-surface-raised);
    box-shadow:
      inset 2px 2px 5px var(--nm-shadow-dark),
      inset -1px -1px 3px var(--nm-shadow-light);
  }
}

.channel__icon {
  flex: none;
}

.channel__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 频道行的设置按钮：**常显**（以前 hover 才出现——触屏 / 新手根本找不到
   频道设置入口）。它现在是行内的最后一个 flex 子项，不再盖住时间/未读。 */
.channel__gear {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--nm-border-radius-xs, 4px);
  opacity: 0.55;
  color: var(--nm-text-placeholder);
  cursor: pointer;

  &:hover {
    opacity: 1;
    color: var(--nm-color-primary, #6b8afd);
  }
}

.channel:hover .channel__gear,
.channel__gear:focus-visible {
  opacity: 1;
}

.channel__time {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}

.channel__badge {
  flex: none;
  font-size: var(--nm-font-xs);
  line-height: 1;
  padding: var(--et-gap-tight) var(--et-pad-gutter);
  border-radius: var(--nm-border-radius-full);
  color: var(--nm-text-on-primary);
  background-color: var(--nm-primary-color);
}

// 未读徽标：小红点 + 数字。用 error 色而不是主色——未读是"注意我"，
// 与"选中/品牌"的语义要分开，否则侧栏会一片同色。
.channel__unread {
  flex: none;
  min-width: 16px;
  height: 16px;
  padding: 0 var(--et-pad-gutter);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--nm-border-radius-full);
  font-size: var(--nm-font-xs);
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--nm-text-on-primary);
  background-color: var(--nm-color-error);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--nm-color-error) 40%, transparent);
}

/* 组织设置：侧栏底部的常驻入口（在「我」那一行上面）。
   样式向频道行看齐：同宽、同圆角、同 hover——它也是可点的一行，
   只是不参与未读/选中的那套状态。 */
.sidebar__org-settings {
  appearance: none;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  width: 100%;
  flex: none;
  min-height: 30px;
  padding: 0 var(--et-pad-row);
  border-radius: var(--nm-border-radius-sm);
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--nm-transition-fast),
    color var(--nm-transition-fast);

  &:hover {
    color: var(--nm-text-primary);
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 70%, transparent);
  }
}

/* 「文档」入口：就在「组织管理」上面，同款行样式；多给一条分隔线让它与频道列表分开 */
.sidebar__docs[aria-current="page"] {
  color: var(--nm-accent);
  background: color-mix(in srgb, currentColor 10%, transparent);
  font-weight: 600;
}

.sidebar__docs {
  margin-bottom: calc(var(--et-gap-block) * -1);
}

.sidebar__org-settings-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── 新建组织弹窗 ── */
.org-new {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.org-new__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.org-new__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
}

.sidebar__me {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-panel) 0 0;
  border-top: 1px solid var(--nm-shadow-dark);
  box-shadow: 0 -1px 0 var(--nm-shadow-light);
}

.sidebar__me-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.sidebar__me-name {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__me-username {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-family: var(--nm-font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * 触屏：频道行 32 → 44。
 *
 * 桌面用鼠标时 32px 行高是合适的（一屏能看更多频道）；手指点 32px 的行
 * 命中率明显不够，点击经常落到相邻行上。判据用 pointer: coarse 而不是
 * 屏宽——窄窗口的桌面浏览器仍然是鼠标。
 */
@media (pointer: coarse) {
  .channel {
    min-height: 44px;
  }
}

</style>
