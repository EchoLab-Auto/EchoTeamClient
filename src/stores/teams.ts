/**
 * 组织树（组织 → 子组织 → 频道）—— 侧栏分组的唯一数据源。
 *
 * 不变量：
 * - 一棵树只有一份：桌面侧栏（ChannelSidebar）与手机会话列表（MobileShell）
 *   都读这里的 computed，不在各自组件里拉一次（两份真相会让两端显示的
 *   分组结构对不上）。
 * - 分组**只改展示**：频道是否可见仍由 `visible_channels` / `isChannelVisible`
 *   决定。子组织不是权限边界（服务端 `Channel::team_id` 注释写明它只是标签）。
 * - 一个频道只挂一个子组织：`channel.team_id` 是单值。`team_id` 为空、或者
 *   指向一个已经不存在的子组织 → 都归「未归属」。
 * - 挂不到子组织（拉不到 teams，或子组织为空）时侧栏退化成平铺的频道列表，
 *   和改版前一样——分组失败了也不能让人看不见频道。
 */

import { computed, reactive } from 'vue'
import { listTeams } from '../api/http'
import type { Channel, TeamView } from '../api/types'
import { sortedChannels } from './channels'

interface TeamsState {
  teams: TeamView[]
  /** 至少成功拉过一次（失败不置真：下次 snapshot 还会再试） */
  loaded: boolean
  loading: boolean
  /** 折叠的子组织 id → true。默认全展开（同 useOrgAdmin 的组织树） */
  collapsed: Record<string, boolean>
  /**
   * 当前查看的组织（顶层团队的 id）；`''` = 还没选 → 用第一个顶层团队。
   *
   * 顶层团队可以有好几个（「组织」= parent_id 为 null 的团队）——侧栏顶部
   * 的下拉在它们之间切。选过的存 localStorage，刷新后还停在上次看的那一个。
   */
  currentOrgId: string
}

/** localStorage 里的键：上次选的组织 id。 */
const CURRENT_ORG_KEY = 'echoteam.currentOrgId'

function readStoredOrgId(): string {
  try {
    return window.localStorage.getItem(CURRENT_ORG_KEY) ?? ''
  } catch {
    // 隐私模式 / 沙箱里 localStorage 可能抛：当作没选过
    return ''
  }
}

export const teamState = reactive<TeamsState>({
  teams: [],
  loaded: false,
  loading: false,
  collapsed: {},
  currentOrgId: readStoredOrgId(),
})

/** 拉取子组织列表（幂等：并发调用只发一次请求）。 */
export async function loadTeams(): Promise<void> {
  if (teamState.loading) return
  teamState.loading = true
  try {
    teamState.teams = await listTeams()
    teamState.loaded = true
  } catch {
    // 子组织拉不到不该挡住看频道：`channelTreeRows` 会退化成平铺。
  } finally {
    teamState.loading = false
  }
}

/** 别处（组织管理 / 频道设置）已经拉到一份新的子组织表时，直接写进来。 */
export function setTeams(teams: TeamView[]): void {
  teamState.teams = teams
  teamState.loaded = true
}

export function resetTeams(): void {
  teamState.teams = []
  teamState.loaded = false
  teamState.loading = false
  teamState.collapsed = {}
}

export function toggleTeamCollapsed(teamId: string): void {
  const next = { ...teamState.collapsed }
  if (next[teamId]) delete next[teamId]
  else next[teamId] = true
  teamState.collapsed = next
}

/** 一个子组织子树里有几个频道（折叠时也要能看出「里面还有东西」）。 */
function countChannels(node: ChannelTreeNode): number {
  let total = node.channels.length
  for (const child of node.children) total += countChannels(child)
  return total
}

export interface ChannelTreeNode {
  team: TeamView
  /** 缩进层级：0 = 最外层（组织的下一级） */
  depth: number
  /** team_id 正好指向它的频道（room，不含单聊） */
  channels: Channel[]
  children: ChannelTreeNode[]
  channelCount: number
}

// ─────────────────────────── 纯函数（侧栏与组织管理共用） ───────────────────────────

/**
 * `parent_id → 子节点`，同级按 position、created_at 排。
 *
 * 侧栏（这里）与组织管理（`useOrgAdmin`）各要一份同样的分组——放一个纯函数，
 * 免得一边改了排序、另一边没改（两边显示的顺序就对不上了）。
 */
export function groupTeamsByParent(teams: TeamView[]): Map<string | null, TeamView[]> {
  const map = new Map<string | null, TeamView[]>()
  for (const team of teams) {
    const key = team.parent_id
    const bucket = map.get(key)
    if (bucket === undefined) map.set(key, [team])
    else bucket.push(team)
  }
  for (const bucket of map.values()) {
    bucket.sort((a, b) => a.position - b.position || a.created_at - b.created_at)
  }
  return map
}

const childrenByParent = computed<Map<string | null, TeamView[]>>(() =>
  groupTeamsByParent(teamState.teams)
)

/**
 * 全部**组织**：`parent_id === null` 的顶层团队（同级按 position、created_at 排）。
 *
 * 「组织」不是单独的实体，就是顶层团队。可以有多个，侧栏顶部的下拉在它们之间切。
 */
export const orgTeams = computed<TeamView[]>(() => childrenByParent.value.get(null) ?? [])

/** 子组织 id → 直属频道（保持侧栏的频道顺序：置顶 → 最近消息时间 → 名字）。 */
const channelsByTeam = computed<Map<string, Channel[]>>(() => {
  const map = new Map<string, Channel[]>()
  for (const channel of sortedChannels.value) {
    if (channel.kind === 'dm') continue
    const teamId = channel.team_id ?? ''
    if (teamId === '') continue
    const bucket = map.get(teamId)
    if (bucket === undefined) map.set(teamId, [channel])
    else bucket.push(channel)
  }
  return map
})

/**
 * 当前查看的组织（侧栏顶部那块 + 频道树的范围）：
 * 选过的那一个（`currentOrgId`），没选过 / 那个组织已不存在 → 第一个顶层团队。
 * 一个组织都没有时是 `null`（侧栏顶部退回显示工作区，树形分组也回到普通样子）。
 */
export const orgTeam = computed<TeamView | null>(() => {
  const list = orgTeams.value
  if (list.length === 0) return null
  return list.find(team => team.id === teamState.currentOrgId) ?? list[0] ?? null
})

/** 切到另一个组织（只认顶层团队；不存在 / 已经是它 → 不动）。 */
export function setCurrentOrg(teamId: string): void {
  if (!orgTeams.value.some(team => team.id === teamId)) return
  if (teamState.currentOrgId === teamId) return
  teamState.currentOrgId = teamId
  try {
    window.localStorage.setItem(CURRENT_ORG_KEY, teamId)
  } catch {
    // 存不下也只是刷新后回到第一个组织，不影响本次切换
  }
}

/** 子组织树（只含「子树里有频道」的：空子组织在侧栏里只是噪音）。 */
export const channelTree = computed<ChannelTreeNode[]>(() => {
  const known = new Set(teamState.teams.map(team => team.id))
  const build = (team: TeamView, depth: number, path: Set<string>): ChannelTreeNode => {
    const children: ChannelTreeNode[] = []
    for (const child of childrenByParent.value.get(team.id) ?? []) {
      // 防御：库里若有环（parent 链绕回自己）就掐掉，别在这里无限递归
      if (path.has(child.id)) continue
      const next = new Set(path)
      next.add(child.id)
      const node = build(child, depth + 1, next)
      // 整棵子树都没频道的子组织不出现在侧栏（空分组只是噪音）
      if (node.channelCount > 0) children.push(node)
    }
    const channels = channelsByTeam.value.get(team.id) ?? []
    const node: ChannelTreeNode = { team, depth, channels, children, channelCount: 0 }
    node.channelCount = countChannels(node)
    return node
  }
  const roots: ChannelTreeNode[] = []
  for (const team of childrenByParent.value.get(null) ?? []) {
    const node = build(team, 0, new Set([team.id]))
    if (node.channelCount > 0) roots.push(node)
  }
  for (const team of teamState.teams) {
    // 坏数据：parent_id 指向不存在的子组织 → 当根节点展示，别把它的频道弄丢
    if (team.parent_id !== null && !known.has(team.parent_id)) {
      const node = build(team, 0, new Set([team.id]))
      if (node.channelCount > 0) roots.push(node)
    }
  }
  return roots
})

/** 没挂子组织（或挂的子组织不存在）的频道。 */
export const unassignedChannels = computed<Channel[]>(() => {
  const known = new Set(teamState.teams.map(team => team.id))
  return sortedChannels.value.filter(channel => {
    if (channel.kind === 'dm') return false
    const teamId = channel.team_id ?? ''
    return teamId === '' || !known.has(teamId)
  })
})

/** 侧栏要渲染的一行：子组织标题（可折叠）或频道。 */
export type ChannelTreeRow =
  | {
      kind: 'team'
      id: string
      name: string
      depth: number
      collapsed: boolean
      channelCount: number
    }
  | { kind: 'channel'; channel: Channel; depth: number }

/** 「未归属」伪子组织的 id（不是真 Team，不会与 `tem_` 撞）。 */
export const UNASSIGNED_GROUP_ID = '__unassigned__'

/**
 * 当前组织的直属频道：`team_id` 正好指向它的那些频道。
 *
 * 没挂子组织（`team_id` 空 / 指向已删子组织）的频道算**第一个组织**（默认组织）
 * 直属——多组织之后它们不该在每个组织下都冒出来。
 */
const orgDirectChannels = computed<Channel[]>(() => {
  const org = orgTeam.value
  if (org === null) return []
  const known = new Set(teamState.teams.map(team => team.id))
  const isDefaultOrg = orgTeams.value[0]?.id === org.id
  return sortedChannels.value.filter(channel => {
    if (channel.kind === 'dm') return false
    const teamId = channel.team_id ?? ''
    if (teamId === org.id) return true
    if (!isDefaultOrg) return false
    return teamId === '' || !known.has(teamId)
  })
})

/**
 * 拍平成按顺序的行（折叠的子树整个跳过）：
 * 子组织标题 → 它的下级子组织（缩进）→ 它的频道（缩进）。
 *
 * 频道只在 team_id 指向的子组织节点下出现一次（不向上汇总）。
 *
 * 组织已经放在侧栏顶部：它自己那一行不再渲染，子组织与直属频道（含没挂
 * 子组织的）直接从最外层起步。没有组织时，`team_id` 为空的频道仍装在
 * 「未归属」伪分组里。
 */
export const channelTreeRows = computed<ChannelTreeRow[]>(() => {
  const rows: ChannelTreeRow[] = []
  const walk = (node: ChannelTreeNode, depth: number): void => {
    const collapsed = teamState.collapsed[node.team.id] === true
    rows.push({
      kind: 'team',
      id: node.team.id,
      name: node.team.name,
      depth,
      collapsed,
      channelCount: node.channelCount,
    })
    if (collapsed) return
    for (const child of node.children) walk(child, depth + 1)
    for (const channel of node.channels) {
      rows.push({ kind: 'channel', channel, depth: depth + 1 })
    }
  }

  const orgId = orgTeam.value?.id ?? null

  if (orgId !== null) {
    // 只画**当前组织**的子树：组织在顶部不重复出现，它的子组织从最外层起步。
    // 别的组织（顶层团队）不进这个列表——它们要切过去才看得到。
    const orgNode = channelTree.value.find(node => node.team.id === orgId)
    for (const child of orgNode?.children ?? []) walk(child, 0)
    // 组织的直属频道（默认组织还包括没挂子组织的）直接列在最外层
    for (const channel of orgDirectChannels.value) {
      rows.push({ kind: 'channel', channel, depth: 0 })
    }
  } else if (unassignedChannels.value.length > 0) {
    const collapsed = teamState.collapsed[UNASSIGNED_GROUP_ID] === true
    rows.push({
      kind: 'team',
      id: UNASSIGNED_GROUP_ID,
      name: '未归属',
      depth: 0,
      collapsed,
      channelCount: unassignedChannels.value.length,
    })
    if (!collapsed) {
      for (const channel of unassignedChannels.value) {
        rows.push({ kind: 'channel', channel, depth: 1 })
      }
    }
  }
  return rows
})

/** 侧栏是否用树形分组：有组织或子组织挂着频道即用；一个都没有就退回平铺的频道列表。 */
export const hasChannelTree = computed<boolean>(() => channelTree.value.length > 0 || orgTeam.value !== null)
