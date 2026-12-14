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
 * | 概览 | 成员与 Agent 的数量、Agent 在线/忙碌、团队与用户组规模 |
 * | Agent | 增删改查的入口：创建、换令牌、改能力开关、看模型与工具数 |
 * | 组织结构 | 团队树与用户组的只读总览；细化编辑仍走 820px 的组织架构弹窗 |
 *
 * # 为什么不直接把 TeamManageModal 铺成页面
 *
 * 那个弹窗是**桌面形态**：820px、左右两栏（树 + 详情）。390px 的手机上两栏
 * 各分到 180px，树里的团队名一律被省略号切掉，"编辑"按钮也会挤成两行。
 * 硬塞的代价是每个操作都要重新设计布局，而收益只是"少一次点击"。
 *
 * 所以这一页做两件它真正擅长的事：
 * 1. **看**——手机竖屏一次能列出十来个条目，扫一眼就知道谁在线、有几个团队；
 * 2. **Agent 配置**——表单是单列的，本来就适合窄屏，不需要任何改造。
 *
 * "改团队/用户组成员"这类重操作给一个按钮打开原弹窗：手机横过来或临时缩放
 * 都能用，也不破坏桌面那套已验证的交互。
 *
 * # 为什么 Agent 配置在这里重写而不搬 MemberManageModal
 *
 * 那个弹窗把「成员管理」与「Agent 创建」混在一个 640px 的列表里（每行右侧
 * 挂一排图标按钮）。在手机上它的按钮密度过高、且和"组织看板"的信息架构
 * （以 Agent 为主角）不是一回事。这里按"卡片 + 展开编辑"重写，状态与校验
 * 规则照抄（用户名必填、令牌只显示一次、能力开关的默认值）。
 */
import { computed, onMounted, reactive, ref } from 'vue'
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
import { agentMembers, humanMembers, setAgentActivity, upsertMember } from '../stores/channels'
import { session } from '../stores/session'
import { initialsOf } from '../utils/format'
import TeamManageModal from './TeamManageModal.vue'

const toast = useToast({ maxCount: 3 })

type BoardTab = 'overview' | 'agents' | 'org'
const tab = ref<BoardTab>('overview')
const BOARD_TABS: Array<{ key: BoardTab; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'agents', label: 'Agent' },
  { key: 'org', label: '组织结构' },
]

const me = computed(() => session.me)
/** 写操作的权限闸门。服务端仍会再校验一次——这里只用来"别让人点了才被拒"。 */
const canManage = computed(() => me.value?.role === 'owner' || me.value?.role === 'admin')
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
    t.status === 'rejected' ? `团队：${errorMessage(t.reason)}` : '',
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

/** 团队按父子关系摊平成"缩进的一行一项"，手机上不做折叠（层级浅，折叠反而多一次点击）。 */
interface FlatTeam {
  team: TeamView
  depth: number
}
const flatTeams = computed<FlatTeam[]>(() => {
  const byParent = new Map<string, TeamView[]>()
  for (const team of teams.value) {
    const key = team.parent_id ?? ''
    const list = byParent.get(key) ?? []
    list.push(team)
    byParent.set(key, list)
  }
  for (const list of byParent.values()) list.sort((a, b) => a.position - b.position)
  const out: FlatTeam[] = []
  const walk = (parentId: string, depth: number): void => {
    for (const team of byParent.get(parentId) ?? []) {
      out.push({ team, depth })
      // 防御环：数据坏了也不该把页面卡死
      if (depth < 8) walk(team.id, depth + 1)
    }
  }
  walk('', 0)
  return out
})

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
 * - `proactive`：能否主动发言（订阅频道里的新消息后自行接话）。这决定了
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
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      throw new Error('浏览器不允许访问剪贴板（可能不是安全上下文）')
    }
    await navigator.clipboard.writeText(issuedToken.value)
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

// ─────────────────────────── 组织：管理入口 ───────────────────────────

/** 组织架构弹窗：这一页自己挂一份（手机上 MemberPanel 是抽屉，不该依赖它） */
const showOrgManage = ref(false)

function openOrgManage(): void {
  if (!canManage.value) {
    toast.addToast({ message: '只有所有者或管理员能修改组织架构', type: 'warning' })
    return
  }
  showOrgManage.value = true
}
</script>

<template>
  <section class="page" aria-label="组织看板">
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
            <span class="stat__label">团队</span>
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
            团队
            <span class="group__count">{{ teams.length }}</span>
          </h2>
          <template v-if="flatTeams.length > 0">
            <div
              v-for="node in flatTeams"
              :key="node.team.id"
              class="card card--row org-line"
              :style="{ marginLeft: `${Math.min(node.depth, 4) * 12}px` }"
            >
              <div class="org-line__text">
                <span class="card__title">{{ node.team.name }}</span>
                <span class="card__sub">
                  {{ node.team.lead ? `负责人 ${node.team.lead.display_name}` : '未设负责人' }}
                </span>
              </div>
              <span class="org-line__count">{{ node.team.member_count }} 人</span>
            </div>
          </template>
          <p v-else class="group__empty">还没有团队</p>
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

      <!-- ═══════════ 组织结构 ═══════════ -->
      <template v-else>
        <div class="group">
          <h2 class="group__title">
            团队（部门）
            <span class="group__count">{{ teams.length }}</span>
          </h2>
          <template v-if="flatTeams.length > 0">
            <div
              v-for="node in flatTeams"
              :key="node.team.id"
              class="card"
              :style="{ marginLeft: `${Math.min(node.depth, 4) * 12}px` }"
            >
              <div class="org-line">
                <div class="org-line__text">
                  <span class="card__title">{{ node.team.name }}</span>
                  <span class="card__sub">
                    {{ node.team.lead ? `负责人 ${node.team.lead.display_name}` : '未设负责人' }}
                  </span>
                </div>
                <span class="org-line__count">{{ node.team.member_count }} 人</span>
              </div>
              <span v-if="node.team.description" class="card__sub">{{ node.team.description }}</span>
            </div>
          </template>
          <p v-else class="group__empty">还没有团队</p>
        </div>

        <div class="group">
          <h2 class="group__title">
            用户组
            <span class="group__count">{{ groups.length }}</span>
          </h2>
          <div v-for="group in groups" :key="group.id" class="card card--row">
            <div class="org-line__text">
              <span class="card__title">{{ group.name }}</span>
              <span class="card__sub">{{ group.description || '无描述' }}</span>
            </div>
            <span class="org-line__count">{{ group.member_count }} 人</span>
          </div>
          <p v-if="groups.length === 0" class="group__empty">还没有用户组</p>
        </div>

        <NeumorphismButton
          variant="raised"
          :size="44"
          class="page__new"
          :disabled="!canManage"
          @click="openOrgManage"
        >
          <NeumorphismIcon name="pencil" size="sm" />
          编辑组织架构
        </NeumorphismButton>
        <p class="board__hint">
          团队树与用户组的成员增删需要在完整界面里操作（两栏布局，手机上放不下）。
        </p>
      </template>
    </div>

    <!--
      主操作按钮固定在页面底部（不在滚动区里）：手机上"新建 Agent"是这一页
      最常做的事，滚到列表末尾才看得见等于藏起来了。
    -->
    <div v-if="tab === 'agents' && canManage" class="page__foot">
      <NeumorphismButton variant="primary" :size="44" class="page__new" @click="openCreate">
        <NeumorphismIcon name="plus" size="sm" />
        新建 Agent
      </NeumorphismButton>
    </div>

    <!-- ─────────── 创建 Agent ─────────── -->
    <NeumorphismModal
      v-model="showCreate"
      title="新建 Agent"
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

    <!-- 完整组织架构：只有点"编辑组织架构"时才挂载（820px 的桌面布局，手机上用完即弃） -->
    <TeamManageModal v-if="showOrgManage" v-model="showOrgManage" />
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

/* 团队行：左文右数 */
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

.board__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-placeholder);
}
</style>
