<script setup lang="ts">
/**
 * 左栏：组织 + 搜索入口 + 频道列表 + "我"。
 *
 * 这里**没有**「新建频道」——它属于组织结构的范畴（频道挂在哪个子组织下），
 * 入口统一在底部的「组织设置」（`TeamManageModal`）里；侧栏只负责"看"和"切"。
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

/** 组织设置弹窗（组织名 / 描述、子组织树、负责人、成员、用户组） */
const showOrgSettings = ref(false)

const emit = defineEmits<{
  (e: 'new-channel', kind?: 'dm'): void
  /** 组织设置里新建了频道：交给 AppShell 统一接管（并入列表 / 订阅 / 切过去） */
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
/** 只有 owner / admin 能新建组织（服务端 `ManageTeams` 权限） */
const canManageOrgs = computed<boolean>(() => isAdminRole(me.value?.role))

function toggleOrgMenu(): void {
  orgMenuOpen.value = !orgMenuOpen.value
}

function closeOrgMenu(): void {
  orgMenuOpen.value = false
}

/** 选中一个组织：切过去（`currentOrgId` 决定侧栏那棵树画谁），收起下拉。 */
function pickOrg(teamId: string): void {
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
  closeOrgMenu()
}
function onDocKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') closeOrgMenu()
}

watch(orgMenuOpen, open => {
  if (open) {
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
    setCurrentOrg(created.id)
    newOrgOpen.value = false
    toast.addToast({ message: `已创建组织「${created.name}」`, type: 'success' })
  } catch (cause) {
    newOrgError.value = errorMessage(cause)
  } finally {
    newOrgBusy.value = false
  }
}

function selectChannel(channel: Channel): void {
  setCurrentChannel(channel.id)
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
            :class="{ 'channel--active': row.channel.id === channelState.currentChannelId }"
            :style="{ '--depth': row.depth }"
            :title="channelHint(row.channel)"
            @click="selectChannel(row.channel)"
          >
            <NeumorphismIcon
              :name="channelIcon(row.channel)"
              size="sm"
              class="channel__icon"
              :tone="row.channel.id === channelState.currentChannelId ? 'accent' : 'muted'"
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
          :class="{ 'channel--active': channel.id === channelState.currentChannelId }"
          :title="channelHint(channel)"
          @click="selectChannel(channel)"
        >
          <NeumorphismIcon
            name="users"
            size="sm"
            class="channel__icon"
            :tone="channel.id === channelState.currentChannelId ? 'accent' : 'muted'"
          />
          <span class="channel__name">{{ channelTitle(channel, me?.id ?? '') }}</span>
          <span v-if="unreadLabel(channel)" class="channel__unread" :aria-label="`${unreadLabel(channel)} 条未读`">
            {{ unreadLabel(channel) }}
          </span>
          <span v-else class="channel__time">{{ formatRelativeTime(channel.last_message_at) }}</span>
        </button>
      </div>
    </nav>

    <!-- 组织设置：侧栏最下方的常驻入口。点开就是「组织架构」那套页面
         （组织名称与描述、子组织树、负责人、成员、用户组）—— 桌面端除了
         成员栏里那颗小图标，这里是唯一明显的入口。 -->
    <button
      type="button"
      class="sidebar__org-settings"
      aria-label="组织设置"
      title="组织设置：组织名称与描述、子组织、成员、用户组"
      @click="showOrgSettings = true"
    >
      <NeumorphismIcon name="network" size="xs" />
      <span class="sidebar__org-settings-label">组织设置</span>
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
        <p class="org-new__hint">新组织是一个空的顶层组织：建完切过去，可在「组织设置」里添加子组织与频道。</p>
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
    <TeamManageModal v-model="showOrgSettings" @channel-created="emit('channel-created', $event)" />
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

/* 频道行的设置按钮：默认隐藏，hover / 聚焦时淡入。
   不占额外宽度——它覆盖在时间/未读那一格上（`position: absolute` 由 .channel
   的 position: relative 提供定位基准）。 */
.channel__gear {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: var(--nm-border-radius-xs, 4px);
  opacity: 0;
  color: var(--nm-text-placeholder);
  background: var(--nm-surface-sunken, rgba(0, 0, 0, 0.12));
  cursor: pointer;

  &:hover {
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
