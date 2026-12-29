<script setup lang="ts">
/**
 * 组织看板：手机上的第三个顶层页面（会话 / 组织 / 账号）。
 *
 * # 它是什么
 *
 * 一张"这个工作区的组织健康度"的看板，加**完整的 Agent 配置能力**：
 *
 * | 标签 | 内容 |
 * | --- | --- |
 * | 概览 | 成员与 Agent 的数量、Agent 在线/忙碌、子组织与用户组规模 |
 * | Agent | 增删改查的入口：创建、换令牌、改能力开关、看模型与工具数 |
 * | 组织结构 | 子组织树（可折叠）与用户组列表；点一行进 `OrgManagePage`（三层页面，不弹窗） |
 *
 * # 组织管理为什么是「页面」而不是弹窗
 *
 * 桌面的 `TeamManageModal` 是 820px 的左右两栏（树 260px + 详情）。390px 的
 * 手机上两栏并排，详情栏实测只剩 66px —— 4 个输入框全塞在 66px 里。
 * 所以手机上换成「一屏只做一件事」的页面栈：列表 → 子组织详情 → 选择器 / 新建，
 * 组件是 `OrgManagePage.vue`，栈在 `stores/orgNav.ts`（AppShell 里登记逐层返回）。
 *
 * 这一页本身做两件它真正擅长的事：
 * 1. **看**——手机竖屏一次能列出十来个条目，扫一眼就知道谁在线、有几个子组织；
 * 2. **Agent 配置**——表单是单列的，本来就适合窄屏，不需要任何改造。
 *
 * # 为什么 Agent 配置在这里重写而不搬 MemberManageModal
 *
 * 那个弹窗把「成员管理」与「Agent 创建」混在一个 640px 的列表里（每行右侧
 * 挂一排图标按钮）。在手机上它的按钮密度过高、且和"组织看板"的信息架构
 * （以 Agent 为主角）不是一回事。这里按"卡片 + 展开编辑"重写，状态与校验
 * 规则照抄（用户名必填、令牌只显示一次、能力开关的默认值）。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismCheckbox,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismStatusDot,
  NeumorphismTag,
  useToast,
} from '@echolab-auto/ui-frame'
import {
  createAgent,
  errorMessage,
  listAgents,
  listGroups,
  listTeams,
  rotateAgentToken,
  updateAgent,
} from '../api/http'
import type { AgentStatusSummary, GroupView, Member, TeamView } from '../api/types'
import { agentMembers, humanMembers, setAgentActivity, setCurrentChannel, upsertMember } from '../stores/channels'
import { isAdminRole, session } from '../stores/session'
import { groupTeamsByParent } from '../stores/teams'
import { initialsOf } from '../utils/format'
import { writeClipboardText } from '../utils/clipboard'
import OrgManagePage from './OrgManagePage.vue'
import { orgStack, pushOrg } from '../stores/orgNav'

const toast = useToast({ maxCount: 3 })

const emit = defineEmits<{
  /** 在这个子组织下新建频道（带 teamId → NewChannelModal 的「归属子组织」预选） */
  (e: 'new-channel', kind: 'public', teamId: string): void
  /** 点了一个频道 → 打开聊天页 */
  (e: 'open-channel', channelId: string): void
}>()

type BoardTab = 'overview' | 'agents' | 'org'
const tab = ref<BoardTab>('overview')
const BOARD_TABS: Array<{ key: BoardTab; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'agents', label: 'Agent' },
  { key: 'org', label: '组织管理' },
]

const me = computed(() => session.me)
/** 写操作的权限闸门。服务端仍会再校验一次——这里只用来"别让人点了才被拒"。 */
const canManage = computed(() => isAdminRole(me.value?.role))
/** 访客不能建频道（服务端 `CreateChannel`） */
const canCreateChannel = computed(() => me.value?.role !== 'guest')

/** 在某个子组织下面新建频道：交给 AppShell 的 NewChannelModal（预选归属） */
function newChannelInTeam(teamId: string): void {
  emit('new-channel', 'public', teamId)
}

/** 打开聊天页（先切当前频道，再让 AppShell 打开手机聊天页） */
function openChannel(channelId: string): void {
  setCurrentChannel(channelId)
  emit('open-channel', channelId)
}
const workspaceName = computed(() => session.workspace?.name ?? 'EchoTeam')

// ─────────────────────────── 数据 ───────────────────────────

const teams = ref<TeamView[]>([])
const groups = ref<GroupView[]>([])
const agentStatus = ref<AgentStatusSummary[]>([])
const loading = ref(false)
const loadError = ref('')

/**
 * 一次取齐三份数据。
 *
 * 用 `allSettled` 而不是 `all`：三者互不依赖，一份失败不该让整页空白。
 * 失败的项记进 `loadError`，其余照常显示——看板上"缺一块"比"全白"有用。
 */
async function refresh(): Promise<void> {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  const [t, g, a] = await Promise.allSettled([listTeams(), listGroups(), listAgents()])
  if (t.status === 'fulfilled') teams.value = t.value
  if (g.status === 'fulfilled') groups.value = g.value
  if (a.status === 'fulfilled') {
    agentStatus.value = a.value
    // 顺带把活跃任务数同步给 store：侧栏/成员面板读的是同一个数，避免两处不一致
    for (const item of a.value) setAgentActivity(item.member.id, item.active_tasks)
  }
  const failures = [
    t.status === 'rejected' ? `子组织：${errorMessage(t.reason)}` : '',
    g.status === 'rejected' ? `用户组：${errorMessage(g.reason)}` : '',
    a.status === 'rejected' ? `Agent：${errorMessage(a.reason)}` : '',
  ].filter(Boolean)
  if (failures.length > 0) loadError.value = failures.join('；')
  loading.value = false
}

onMounted(refresh)

// ─────────────────────────── 概览 ───────────────────────────

const humanCount = computed(() => humanMembers.value.length)
const agentCount = computed(() => agentMembers.value.length)
const onlineAgents = computed(() => agentStatus.value.filter(item => item.online).length)
const busyAgents = computed(() => agentStatus.value.filter(item => item.active_tasks > 0).length)

/** 子组织按父子关系摊平成"缩进的一行一项"，手机上不做折叠（层级浅，折叠反而多一次点击）。 */
interface FlatTeam {
  team: TeamView
  depth: number
}

/** 分组（同级排序）与侧栏 / 组织管理同一个纯函数 `groupTeamsByParent`。 */
const teamsByParent = computed(() => groupTeamsByParent(teams.value))

/**
 * 拍平成带 depth 的数组。`collapsed` 传 `null` = 不折叠（概览里那份全展开）。
 * 深度上限 8 是防御环：数据坏了也不该把页面卡死。
 */
function flattenTeams(collapsed: Set<string> | null): FlatTeam[] {
  const out: FlatTeam[] = []
  const walk = (parentId: string | null, depth: number): void => {
    for (const team of teamsByParent.value.get(parentId) ?? []) {
      out.push({ team, depth })
      if (depth < 8 && (collapsed === null || !collapsed.has(team.id))) walk(team.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

const flatTeams = computed<FlatTeam[]>(() => flattenTeams(null))

function statusOf(member: Member): AgentStatusSummary | undefined {
  return agentStatus.value.find(item => item.member.id === member.id)
}

// ─────────────────────────── Agent：创建 ───────────────────────────

/*
 * 创建表单。
 *
 * 用户名单独放出来（服务端按它生成 @提及 与唤醒），显示名/描述可选。
 * 能力开关只暴露两个真正影响对话行为的：
 * - `streaming`：是否流式输出。关掉的话回复会一次性出现，长回答时体验差，
 *   但某些模型/网关不支持增量，所以留开关；
 * - `proactive`：能否主动发言（默认回应所有接入的频道：公开频道全员可见，私有频道看成员）。这决定了
 *   Agent 是"被 @ 才说话"还是"看到就说话"，语义差别很大，必须让人显式选。
 *
 * `reasoning` / `multi_turn` / `tool_calls` 不在这里露：前者由模型决定，
 * 后两者是所有正经 Agent 的必然项，做成开关只会带来"关了就跑不动"的坑。
 */
const agentForm = reactive({
  username: '',
  displayName: '',
  description: '',
  streaming: true,
  proactive: true,
})
const creating = ref(false)
const createError = ref('')

const showCreate = ref(false)

function openCreate(): void {
  agentForm.username = ''
  agentForm.displayName = ''
  agentForm.description = ''
  agentForm.streaming = true
  agentForm.proactive = true
  createError.value = ''
  creating.value = false
  showCreate.value = true
}

async function submitCreate(): Promise<void> {
  if (creating.value) return
  createError.value = ''
  const username = agentForm.username.trim()
  if (username === '') {
    createError.value = '请输入 Agent 的用户名'
    return
  }
  creating.value = true
  try {
    const result = await createAgent({
      username,
      display_name: agentForm.displayName.trim() === '' ? undefined : agentForm.displayName.trim(),
      description: agentForm.description.trim() === '' ? undefined : agentForm.description.trim(),
      capabilities: {
        streaming: agentForm.streaming,
        reasoning: false,
        tool_calls: true,
        multi_turn: true,
        proactive: agentForm.proactive,
      },
    })
    upsertMember(result.me)
    showCreate.value = false
    // 令牌只出现一次：用弹窗挡住，避免用户"关掉就再也看不到"
    issuedToken.value = result.token
    issuedFor.value = result.me.display_name || result.me.username
    await refresh()
  } catch (cause) {
    createError.value = errorMessage(cause)
  } finally {
    creating.value = false
  }
}

// ─────────────────────────── Agent：令牌 ───────────────────────────

const issuedToken = ref('')
const issuedFor = ref('')
const copied = ref(false)

async function copyToken(): Promise<void> {
  if (issuedToken.value === '') return
  try {
    await writeClipboardText(issuedToken.value)
    copied.value = true
    window.setTimeout(() => (copied.value = false), 2000)
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  }
}

function closeToken(): void {
  issuedToken.value = ''
  issuedFor.value = ''
  copied.value = false
}

const rotatingId = ref('')
const confirmRotate = ref<Member | null>(null)

async function doRotate(member: Member): Promise<void> {
  if (rotatingId.value !== '') return
  rotatingId.value = member.id
  try {
    const result = await rotateAgentToken(member.id)
    confirmRotate.value = null
    issuedToken.value = result.token
    issuedFor.value = member.display_name || member.username
    await refresh()
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    rotatingId.value = ''
  }
}

// ─────────────────────────── Agent：能力开关 ───────────────────────────

const savingId = ref('')

/**
 * 切换单个能力。
 *
 * 为什么逐个提交而不是"编辑模式 + 保存按钮"：能力只有 2~3 个，每个都是
 * 独立可逆的小动作。手机上"点一下立即生效"比"改三处再点保存"少两次交互，
 * 而且失败时只回滚一个开关，不会把其他改动一起丢掉。
 */
async function toggleCapability(
  member: Member,
  key: 'streaming' | 'proactive',
  value: boolean
): Promise<void> {
  if (savingId.value !== '') return
  savingId.value = member.id
  try {
    const current = member.agent?.capabilities
    const updated = await updateAgent(member.id, {
      capabilities: {
        streaming: key === 'streaming' ? value : (current?.streaming ?? true),
        reasoning: current?.reasoning ?? false,
        tool_calls: current?.tool_calls ?? true,
        multi_turn: current?.multi_turn ?? true,
        proactive: key === 'proactive' ? value : (current?.proactive ?? false),
      },
    })
    upsertMember(updated)
    toast.addToast({ message: '已更新', type: 'success' })
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    savingId.value = ''
  }
}

// ─────────────────────────── 组织结构：树折叠 ───────────────────────────

/*
 * 折叠只影响「组织结构」这个 tab 的列表；概览里的子组织一览照旧全展开（flatTeams）。
 */
const collapsedTeams = ref<Set<string>>(new Set())

function hasChildren(teamId: string): boolean {
  return teams.value.some(team => team.parent_id === teamId)
}

function toggleTeamCollapsed(teamId: string): void {
  const next = new Set(collapsedTeams.value)
  if (next.has(teamId)) next.delete(teamId)
  else next.add(teamId)
  collapsedTeams.value = next
}

/** 折叠后的子组织树（与 flatTeams 同一个 flattenTeams，只是带上折叠集） */
const visibleTeams = computed<FlatTeam[]>(() => flattenTeams(collapsedTeams.value))

/*
 * 从组织管理页退回列表（orgStack 清空）时刷新一次：在详情页里改过名字 / 成员数 /
 * 删过子组织，列表上的数字要跟着变。
 */
watch(
  () => orgStack.value.length,
  length => {
    if (length === 0) void refresh()
  },
)
</script>

<template>
  <!--
    组织管理页（详情 / 选择器 / 新建）打开时，整页让位给它：那几层是「页面」
    不是弹窗，页头与标签条都该换掉。
  -->
  <OrgManagePage
    v-if="orgStack.length > 0"
    @new-channel="(kind, teamId) => emit('new-channel', kind, teamId)"
    @open-channel="openChannel"
  />

  <section v-else class="page" aria-label="组织看板">
    <header class="page__head">
      <span class="board__badge">
        <NeumorphismIcon name="grid" size="sm" tone="accent" />
      </span>
      <div class="page__head-text">
        <span class="page__head-name">组织看板</span>
        <span class="page__head-desc">{{ workspaceName }} · {{ humanCount + agentCount }} 名成员</span>
      </div>
      <NeumorphismButton
        variant="ghost"
        shape="square"
        :size="40"
        title="刷新"
        aria-label="刷新"
        :loading="loading"
        @click="refresh"
      >
        <NeumorphismIcon name="refresh" size="sm" />
      </NeumorphismButton>
    </header>

    <!-- 标签条：与设置抽屉同一套 Tabs，只是不占满宽 -->
    <div class="board__tabs" role="tablist" aria-label="看板分区">
      <button
        v-for="item in BOARD_TABS"
        :key="item.key"
        type="button"
        role="tab"
        class="board__tab"
        :class="{ 'board__tab--active': tab === item.key }"
        :aria-selected="tab === item.key"
        @click="tab = item.key"
      >
        {{ item.label }}
      </button>
    </div>

    <div class="page__scroll">
      <NeumorphismAlert
        v-if="loadError"
        type="warning"
        title="部分数据没能加载"
        :message="loadError"
        closable
        @close="loadError = ''"
      />

      <!-- ═══════════ 概览 ═══════════ -->
      <template v-if="tab === 'overview'">
        <div class="stats">
          <div class="stat">
            <span class="stat__value">{{ humanCount }}</span>
            <span class="stat__label">成员</span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ agentCount }}</span>
            <span class="stat__label">Agent</span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ teams.length }}</span>
            <span class="stat__label">子组织</span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ groups.length }}</span>
            <span class="stat__label">用户组</span>
          </div>
        </div>

        <div class="group">
          <h2 class="group__title">Agent 状态</h2>
          <div class="card">
            <div class="kv">
              <span class="card__label">在线</span>
              <span class="kv__value">{{ onlineAgents }} / {{ agentCount }}</span>
            </div>
            <div class="kv">
              <span class="card__label">执行任务中</span>
              <span class="kv__value">{{ busyAgents }}</span>
            </div>
            <div class="kv">
              <span class="card__label">空闲</span>
              <span class="kv__value">{{ Math.max(0, onlineAgents - busyAgents) }}</span>
            </div>
          </div>
        </div>

        <div class="group">
          <h2 class="group__title">
            在线 Agent
            <span class="group__count">{{ onlineAgents }}</span>
          </h2>
          <button
            v-for="item in agentStatus.filter(a => a.online).slice(0, 6)"
            :key="item.member.id"
            type="button"
            class="row"
            @click="tab = 'agents'"
          >
            <span class="row__icon">
              <NeumorphismAvatar :initials="initialsOf(item.member.display_name)" :size="28" shape="circle" />
            </span>
            <span class="row__body">
              <span class="row__title">{{ item.member.display_name }}</span>
              <span class="row__sub">@{{ item.member.username }}</span>
            </span>
            <NeumorphismTag v-if="item.active_tasks > 0" variant="primary" :size="10" rounded>
              {{ item.active_tasks }} 个任务
            </NeumorphismTag>
            <span v-else class="row__time">空闲</span>
          </button>
          <p v-if="onlineAgents === 0" class="group__empty">当前没有在线的 Agent</p>
        </div>

        <div class="group">
          <h2 class="group__title">
            子组织
            <span class="group__count">{{ teams.length }}</span>
          </h2>
          <template v-if="flatTeams.length > 0">
            <div
              v-for="node in flatTeams"
              :key="node.team.id"
              class="card card--row org-line"
              :style="{ marginLeft: `${Math.min(node.depth, 4) * 12}px` }"
            >
              <NeumorphismAvatar
                v-if="node.team.avatar"
                :src="node.team.avatar"
                :alt="node.team.name"
                :size="24"
                shape="rounded"
                class="org-line__avatar"
              />
              <div class="org-line__text">
                <span class="card__title">{{ node.team.name }}</span>
                <span class="card__sub">
                  {{ node.team.lead ? `负责人 ${node.team.lead.display_name}` : '未设负责人' }}
                </span>
              </div>
              <span class="org-line__count">{{ node.team.member_count }} 人</span>
            </div>
          </template>
          <p v-else class="group__empty">还没有子组织</p>
        </div>
      </template>

      <!-- ═══════════ Agent 配置 ═══════════ -->
      <template v-else-if="tab === 'agents'">
        <div v-if="!canManage" class="card">
          <span class="card__sub">
            只有所有者或管理员能创建 Agent、改能力或换令牌。你当前可以查看它们的在线状态。
          </span>
        </div>

        <div class="group">
          <h2 class="group__title">
            Agent
            <span class="group__count">{{ agentCount }}</span>
          </h2>

          <div v-for="member in agentMembers" :key="member.id" class="agent-card">
            <div class="agent-card__head">
              <span class="row__icon">
                <NeumorphismAvatar :initials="initialsOf(member.display_name)" :size="28" shape="circle" />
              </span>
              <div class="row__body">
                <span class="row__title">{{ member.display_name }}</span>
                <span class="row__sub">@{{ member.username }}</span>
              </div>
              <NeumorphismStatusDot
                :status="statusOf(member)?.online ? 'online' : 'offline'"
                :size="8"
                :pulse="statusOf(member)?.online === true"
              />
            </div>

            <div class="agent-card__meta">
              <span class="chiplet">模型 {{ member.agent?.model || '默认' }}</span>
              <span class="chiplet">工具 {{ member.agent?.tools.length ?? 0 }}</span>
              <span v-if="(statusOf(member)?.active_tasks ?? 0) > 0" class="chiplet chiplet--busy">
                执行中 {{ statusOf(member)?.active_tasks }}
              </span>
              <span v-if="member.disabled" class="chiplet chiplet--off">已停用</span>
            </div>

            <p v-if="member.agent?.description" class="agent-card__desc">
              {{ member.agent.description }}
            </p>

            <div v-if="canManage" class="agent-card__actions">
              <label class="switch-row">
                <NeumorphismCheckbox
                  :model-value="member.agent?.capabilities.streaming ?? false"
                  :size="16"
                  :disabled="savingId === member.id"
                  @update:model-value="toggleCapability(member, 'streaming', $event)"
                />
                <span class="switch-row__text">流式输出</span>
              </label>
              <label class="switch-row">
                <NeumorphismCheckbox
                  :model-value="member.agent?.capabilities.proactive ?? false"
                  :size="16"
                  :disabled="savingId === member.id"
                  @update:model-value="toggleCapability(member, 'proactive', $event)"
                />
                <span class="switch-row__text">可主动发言</span>
              </label>
              <NeumorphismButton
                variant="ghost"
                :size="36"
                :loading="rotatingId === member.id"
                :disabled="rotatingId !== ''"
                @click="confirmRotate = member"
              >
                换令牌
              </NeumorphismButton>
            </div>
          </div>

          <p v-if="agentCount === 0" class="group__empty">还没有 Agent</p>
        </div>
      </template>

      <!-- ═══════════ 组织结构（列表 = 组织管理页的第 1 层） ═══════════ -->
      <!--
        每行可点 → 推入 `OrgManagePage`（详情 → 选择器 → …，三层页面，不用弹窗）。
        之前这里只有只读卡片 + 一个「编辑组织架构」按钮去开 820px 的两栏弹窗——
        那两栏在 390px 上详情栏只剩 66px 宽。
      -->
      <template v-else>
        <div class="group">
          <h2 class="group__title">
            子组织
            <span class="group__count">{{ teams.length }}</span>
            <button
              type="button"
              class="group__add"
              :disabled="!canManage"
              :title="canManage ? '新建子组织' : '需要管理员权限'"
              aria-label="新建子组织"
              @click="pushOrg({ name: 'new-team', parentId: null })"
            >
              <NeumorphismIcon name="plus" size="xs" />
            </button>
          </h2>

          <template v-if="visibleTeams.length > 0">
            <button
              v-for="node in visibleTeams"
              :key="node.team.id"
              type="button"
              class="row org-row"
              :style="{ paddingLeft: `${12 + node.depth * 16}px` }"
              @click="pushOrg({ name: 'team', id: node.team.id })"
            >
              <!--
                折叠箭头：只有真有子团队的行才显示（没有的用等宽占位保持缩进对齐）。
                用 span 而不是 button：它嵌在整行那个 button 里，button 不能套 button。
              -->
              <span
                v-if="hasChildren(node.team.id)"
                class="org-row__twisty"
                role="button"
                tabindex="0"
                :aria-label="collapsedTeams.has(node.team.id) ? '展开' : '折叠'"
                @click.stop="toggleTeamCollapsed(node.team.id)"
                @keydown.enter.stop="toggleTeamCollapsed(node.team.id)"
              >
                <NeumorphismIcon
                  :name="collapsedTeams.has(node.team.id) ? 'chevron-right' : 'chevron-down'"
                  size="xs"
                  tone="muted"
                />
              </span>
              <span v-else class="org-row__twisty org-row__twisty--empty" />

              <NeumorphismAvatar
                v-if="node.team.avatar"
                :src="node.team.avatar"
                :alt="node.team.name"
                :size="24"
                shape="rounded"
                class="org-row__avatar"
              />

              <span class="row__body">
                <span class="row__title">{{ node.team.name }}</span>
                <span class="row__sub">
                  {{ node.team.lead ? `负责人 ${node.team.lead.display_name}` : '未设负责人' }}
                </span>
              </span>
              <span class="row__time">{{ node.team.member_count }} 人</span>
              <!-- 在这个子组织下新建频道（嵌在整行 button 里，所以用 span role=button） -->
              <span
                v-if="canCreateChannel"
                class="org-row__add"
                role="button"
                tabindex="0"
                :aria-label="`在「${node.team.name}」下新建频道`"
                :title="`在「${node.team.name}」下新建频道`"
                @click.stop="newChannelInTeam(node.team.id)"
                @keydown.enter.stop="newChannelInTeam(node.team.id)"
              >
                <NeumorphismIcon name="plus" size="xs" tone="muted" />
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>
          </template>
          <p v-else class="group__empty">还没有子组织</p>
        </div>

        <div class="group">
          <h2 class="group__title">
            用户组
            <span class="group__count">{{ groups.length }}</span>
            <button
              type="button"
              class="group__add"
              :disabled="!canManage"
              :title="canManage ? '新建用户组' : '需要管理员权限'"
              aria-label="新建用户组"
              @click="pushOrg({ name: 'new-group' })"
            >
              <NeumorphismIcon name="plus" size="xs" />
            </button>
          </h2>

          <button
            v-for="group in groups"
            :key="group.id"
            type="button"
            class="row"
            @click="pushOrg({ name: 'group', id: group.id })"
          >
            <span class="row__body">
              <span class="row__title">{{ group.name }}</span>
              <span class="row__sub">{{ group.description || '无描述' }}</span>
            </span>
            <span class="row__time">{{ group.member_count }} 人</span>
            <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
          </button>
          <p v-if="groups.length === 0" class="group__empty">还没有用户组</p>
        </div>
      </template>
    </div>

    <!--
      主操作按钮固定在页面底部（不在滚动区里）：手机上"添加 Agent"是这一页
      最常做的事，滚到列表末尾才看得见等于藏起来了。
    -->
    <div v-if="tab === 'agents' && canManage" class="page__foot">
      <NeumorphismButton variant="primary" :size="44" class="page__new" @click="openCreate">
        <NeumorphismIcon name="plus" size="sm" />
        添加 Agent
      </NeumorphismButton>
    </div>

    <!-- ─────────── 添加 Agent ─────────── -->
    <NeumorphismModal
      v-model="showCreate"
      title="添加 Agent"
      :size="420"
      :footer="false"
      :mask-closable="false"
    >
      <div class="form">
        <NeumorphismInput
          v-model="agentForm.username"
          label="用户名（@提及与唤醒用它，创建后不建议改）"
          placeholder="assistant"
          :size="44"
        />
        <NeumorphismInput
          v-model="agentForm.displayName"
          label="显示名（可选）"
          placeholder="助理"
          :size="44"
        />
        <NeumorphismInput
          v-model="agentForm.description"
          label="描述（可选）"
          placeholder="负责什么"
          :size="44"
        />
        <label class="switch-row">
          <NeumorphismCheckbox v-model="agentForm.streaming" :size="16" />
          <span class="switch-row__text">流式输出（回复逐字出现，长回答体验更好）</span>
        </label>
        <label class="switch-row">
          <NeumorphismCheckbox v-model="agentForm.proactive" :size="16" />
          <span class="switch-row__text">可主动发言（订阅频道里有人说话时自行接话）</span>
        </label>

        <NeumorphismAlert
          v-if="createError"
          type="error"
          title="创建失败"
          :message="createError"
          :closable="false"
        />

        <div class="form__actions">
          <NeumorphismButton variant="ghost" :size="44" @click="showCreate = false">取消</NeumorphismButton>
          <NeumorphismButton
            variant="primary"
            :size="44"
            :loading="creating"
            :disabled="creating"
            @click="submitCreate"
          >
            创建
          </NeumorphismButton>
        </div>
      </div>
    </NeumorphismModal>

    <!-- ─────────── 令牌（只显示一次） ─────────── -->
    <!--
      `v-model` 绑的是"是否显示"，不是令牌字符串本身——Modal 的 v-model 语义是
      布尔开合。用 `issuedToken !== ''` 当开关，关闭时清空字符串（见 closeToken），
      这样"关掉就再也看不到"是物理事实，不是靠 UI 藏起来。
    -->
    <NeumorphismModal
      :model-value="issuedToken !== ''"
      :title="`${issuedFor} 的令牌`"
      :size="420"
      :footer="false"
      @update:model-value="value => { if (!value) closeToken() }"
    >
      <div class="form">
        <NeumorphismAlert
          type="warning"
          title="只显示这一次"
          message="关掉就再也看不到明文。请立刻复制并配置到 Agent 的运行环境里；丢了只能重新签发（旧令牌立即失效）。"
          :closable="false"
        />
        <code class="token-block">{{ issuedToken }}</code>
        <div class="form__actions">
          <NeumorphismButton variant="ghost" :size="44" @click="closeToken">关闭</NeumorphismButton>
          <NeumorphismButton variant="primary" :size="44" @click="copyToken">
            {{ copied ? '已复制' : '复制令牌' }}
          </NeumorphismButton>
        </div>
      </div>
    </NeumorphismModal>

    <!-- ─────────── 换令牌确认 ─────────── -->
    <NeumorphismModal
      :model-value="confirmRotate !== null"
      title="重新签发令牌？"
      :size="380"
      :footer="true"
      confirm-label="重新签发"
      cancel-label="取消"
      @update:model-value="value => { if (!value) confirmRotate = null }"
      @confirm="confirmRotate && doRotate(confirmRotate)"
    >
      <p class="confirm-text">
        旧令牌会**立即失效**。如果 {{ confirmRotate?.display_name }} 正在运行，
        它会因为鉴权失败而断开，直到你更新它的配置。
      </p>
    </NeumorphismModal>

  </section>
</template>

<style scoped lang="scss">
/* 页面骨架来自公共 partial——与会话列表(A) 用同一份，保证两页外观一致 */
@use '../styles/mobile-page';

/* 页头左侧的图标位：比 row__icon 小一号，它是页头不是列表行 */
.board__badge {
  flex: none;
  width: 40px;
  height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
}

/* ── 分区标签条 ───────────────────────────────────────────── */
/*
 * 自己画而不是用 NeumorphismTabs：那个组件是"内容占满剩余高度"的容器
 * （panel 会抢 flex: 1），而这一页的滚动区在它下面，需要标签条只是个
 * 定高的小横条。用 44px 的行高保证触屏命中。
 */
.board__tabs {
  flex: none;
  display: flex;
  gap: var(--et-gap-stack);
  padding: var(--et-gap-inline) var(--et-pad-panel);
  border-bottom: 1px solid var(--nm-shadow-dark);
}

.board__tab {
  appearance: none;
  border: 0;
  flex: 1;
  min-height: 40px;
  padding: 0 var(--et-gap-inline);
  border-radius: var(--nm-border-radius-sm);
  background-color: transparent;
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
  font-weight: 600;
  cursor: pointer;
  transition:
    background-color var(--nm-transition-fast),
    color var(--nm-transition-fast);

  /* 选中态与侧栏、底栏同一套语汇：凹陷 + 主色文字 */
  &--active {
    color: var(--nm-accent-text);
    background-color: var(--nm-surface-raised);
    box-shadow:
      inset 2px 2px 5px var(--nm-shadow-dark),
      inset -1px -1px 3px var(--nm-shadow-light);
  }
}

/* ── 概览：四个数字 ───────────────────────────────────────── */
/*
 * 2×2 网格。四个并排的话每个只有 88px，数字稍大就会换行；2×2 每个 178px，
 * 留白与字号都有余地。`auto-fit` 而不是固定两列：横屏（844px）会自动变一行四列。
 */
.stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: var(--et-gap-block);
}

.stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--et-gap-tight);
  padding: var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    2px 2px 6px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
}

.stat__value {
  font-size: var(--nm-font-2xl);
  font-weight: 700;
  color: var(--nm-text-primary);
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.stat__label {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

/* 键值对行 */
.kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-gap-inline);
}

.kv__value {
  font-size: var(--nm-font-base);
  font-weight: 600;
  color: var(--nm-text-primary);
  font-variant-numeric: tabular-nums;
}

/* 子组织行：左文右数 */
.org-line__avatar,
.org-row__avatar {
  flex: none;
}

.org-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--et-gap-block);
}

.org-line__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

.org-line__count {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-variant-numeric: tabular-nums;
}

/* ── Agent 卡片 ───────────────────────────────────────────── */
.agent-card {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  padding: var(--et-pad-panel);
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-raised);
  box-shadow:
    2px 2px 6px var(--nm-shadow-dark),
    -2px -2px 6px var(--nm-shadow-light);
}

.agent-card__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-block);
}

.agent-card__meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--et-gap-inline);
}

.chiplet {
  padding: var(--et-gap-tight) var(--et-gap-inline);
  border-radius: var(--nm-border-radius-full);
  background-color: var(--nm-surface-color);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);

  &--busy {
    color: var(--nm-accent-text);
    background-color: var(--nm-chat-user-bg);
  }

  &--off {
    color: var(--nm-text-disabled);
  }
}

.agent-card__desc {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-secondary);
}

.agent-card__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--et-gap-inline);
  padding-top: var(--et-gap-block);
  border-top: 1px solid var(--nm-shadow-dark);
}

/* 开关行：44px 命中高度，触屏可点 */
.switch-row {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  min-height: 44px;
  cursor: pointer;
}

.switch-row__text {
  font-size: var(--nm-font-sm);
  color: var(--nm-text-secondary);
}

/* ── 表单（创建 / 令牌） ──────────────────────────────────── */
.form {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.form__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
  margin-top: var(--et-gap-block);
}

/*
 * 令牌块：等宽字体 + 强制换行。
 *
 * `overflow-wrap: anywhere` 而不是 `word-break: break-all`：令牌里没有空格，
 * 两者行为相近，但前者只在必要时断，不会把正常的连字符拆开。
 */
.token-block {
  display: block;
  padding: var(--et-pad-panel);
  border-radius: var(--nm-border-radius-sm);
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  overflow-wrap: anywhere;
  color: var(--nm-text-secondary);
  background-color: var(--nm-chat-sunk-bg);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
}

.confirm-text {
  margin: 0;
  font-size: var(--nm-font-sm);
  line-height: 1.6;
  color: var(--nm-text-secondary);
}

/* ── 组织结构列表 ─────────────────────────────────────────── */

/*
 * 分组标题右侧的「＋」：新建子组织 / 新建用户组。
 * 40px 命中区（手指），负数 margin 让图标和标题文字的左缘对齐而不是顶着字。
 */
.group__add {
  appearance: none;
  border: 0;
  margin-left: auto;
  width: 40px;
  height: 40px;
  margin-block: -8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--nm-border-radius-sm);
  background: transparent;
  color: var(--nm-text-secondary);
  cursor: pointer;

  &:not(:disabled):active {
    background-color: var(--nm-surface-color);
  }

  &:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
}

/* 子组织行：比普通 .row 矮一点（树行要一屏塞得下十来个），折叠箭头占 24px 宽 */
.org-row {
  min-height: 56px;
}

.org-row__add {
  flex: none;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--nm-border-radius-sm);
  color: var(--nm-text-placeholder);

  &:active {
    background-color: var(--nm-surface-color);
  }
}

.org-row__twisty {
  flex: none;
  width: 24px;
  height: 24px;
  margin-left: -8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--nm-border-radius-sm);
  color: var(--nm-text-placeholder);

  &:active {
    background-color: var(--nm-surface-color);
  }
}

/* 没子组织的叶子：只占位，不显示图标（保持同一深度的行左缘对齐） */
.org-row__twisty--empty {
  pointer-events: none;
}
</style>
