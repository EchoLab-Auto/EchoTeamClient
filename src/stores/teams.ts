/**
 * 团队（组织）树 —— 侧栏「组织 → 频道」分组的唯一数据源。
 *
 * 不变量：
 * - 一棵树只有一份：桌面侧栏（ChannelSidebar）与手机会话列表（MobileShell）
 *   都读这里的 computed，不在各自组件里拉一次（两份真相会让两端显示的
 *   分组结构对不上）。
 * - 分组**只改展示**：频道是否可见仍由 `visible_channels` / `isChannelVisible`
 *   决定。团队不是权限边界（服务端 `Channel::team_id` 注释写明它只是标签）。
 * - 一个频道只挂一个团队：`channel.team_id` 是单值。`team_id` 为空、或者
 *   指向一个已经不存在的团队 → 都归「未归属」。
 * - 挂不到团队（拉不到 teams，或团队为空）时侧栏退化成平铺的频道列表，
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
  /** 折叠的团队 id → true。默认全展开（同 useOrgAdmin 的组织树） */
  collapsed: Record<string, boolean>
}

export const teamState = reactive<TeamsState>({
  teams: [],
  loaded: false,
  loading: false,
  collapsed: {},
})

/** 拉取团队列表（幂等：并发调用只发一次请求）。 */
export async function loadTeams(): Promise<void> {
  if (teamState.loading) return
  teamState.loading = true
  try {
    teamState.teams = await listTeams()
    teamState.loaded = true
  } catch {
    // 团队拉不到不该挡住看频道：`channelTreeRows` 会退化成平铺。
  } finally {
    teamState.loading = false
  }
}

/** 别处（组织管理 / 频道设置）已经拉到一份新的团队表时，直接写进来。 */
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

/** 一个团队子树里有几个频道（折叠时也要能看出「里面还有东西」）。 */
function countChannels(node: ChannelTreeNode): number {
  let total = node.channels.length
  for (const child of node.children) total += countChannels(child)
  return total
}

export interface ChannelTreeNode {
  team: TeamView
  /** 0 = 顶层团队 */
  depth: number
  /** team_id 正好指向它的频道（room，不含单聊） */
  channels: Channel[]
  children: ChannelTreeNode[]
  channelCount: number
}

/** `parent_id → 子团队`（按 position、created_at 排，与组织管理页一致）。 */
const childrenByParent = computed<Map<string | null, TeamView[]>>(() => {
  const map = new Map<string | null, TeamView[]>()
  for (const team of teamState.teams) {
    const key = team.parent_id
    const bucket = map.get(key)
    if (bucket === undefined) map.set(key, [team])
    else bucket.push(team)
  }
  for (const bucket of map.values()) {
    bucket.sort((a, b) => a.position - b.position || a.created_at - b.created_at)
  }
  return map
})

/** 团队 id → 直属频道（保持侧栏的频道顺序：置顶 → 最近消息时间 → 名字）。 */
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
 * 根组织：团队树里没有上级的那个团队（`parent_id === null`）。
 *
 * 数据里没有「根」标记，所以「有多个顶层团队」时取最早创建的那个；一个都
 * 没有时是 `null`（侧栏顶部退回显示工作区，树形分组也回到普通样子）。
 */
export const rootTeam = computed<TeamView | null>(() => {
  const tops = teamState.teams.filter(team => team.parent_id === null)
  if (tops.length === 0) return null
  return [...tops].sort((a, b) => a.created_at - b.created_at || a.position - b.position)[0] ?? null
})

/** 顶层团队树（只含「子树里有频道」的团队：空团队在侧栏里只是噪音）。 */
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
      // 整棵子树都没频道的团队不出现在侧栏（空分组只是噪音）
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
    // 坏数据：parent_id 指向不存在的团队 → 当根节点展示，别把它的频道弄丢
    if (team.parent_id !== null && !known.has(team.parent_id)) {
      const node = build(team, 0, new Set([team.id]))
      if (node.channelCount > 0) roots.push(node)
    }
  }
  return roots
})

/** 没挂团队（或挂的团队不存在）的频道。 */
export const unassignedChannels = computed<Channel[]>(() => {
  const known = new Set(teamState.teams.map(team => team.id))
  return sortedChannels.value.filter(channel => {
    if (channel.kind === 'dm') return false
    const teamId = channel.team_id ?? ''
    return teamId === '' || !known.has(teamId)
  })
})

/** 侧栏要渲染的一行：团队标题（可折叠）或频道。 */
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

/** 「未归属」伪团队的 id（不是真 Team，不会与 `tem_` 撞）。 */
export const UNASSIGNED_GROUP_ID = '__unassigned__'

/**
 * 根组织的直属频道：`team_id` 指向根组织的，加上没挂团队（`team_id` 空 /
 * 指向已删团队）的——根组织是整个组织，没挂团队的频道就是它直属。
 * 只有存在根组织时才有意义。
 */
const rootDirectChannels = computed<Channel[]>(() => {
  const rootId = rootTeam.value?.id
  if (rootId === undefined) return []
  const known = new Set(teamState.teams.map(team => team.id))
  return sortedChannels.value.filter(channel => {
    if (channel.kind === 'dm') return false
    const teamId = channel.team_id ?? ''
    return teamId === rootId || teamId === '' || !known.has(teamId)
  })
})

/**
 * 拍平成按顺序的行（折叠的子树整个跳过）：
 * 团队标题 → 它的子团队（缩进）→ 它的频道（缩进）。
 *
 * 频道只在 team_id 指向的团队节点下出现一次（不向上汇总）。
 *
 * 根组织已经放在侧栏顶部：它自己那一行不再渲染，子团队与直属频道（含
 * 没挂团队的）直接从最外层起步。没有根组织时，`team_id` 为空的频道仍装
 * 在「未归属」伪分组里。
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

  const rootId = rootTeam.value?.id ?? null

  for (const node of channelTree.value) {
    if (node.team.id === rootId) {
      // 根组织在顶部：不重复渲染它这一行，它的子团队从最外层起步
      for (const child of node.children) walk(child, 0)
      continue
    }
    walk(node, 0)
  }

  if (rootId !== null) {
    // 根组织的直属频道（含没挂团队的）直接列在最外层
    for (const channel of rootDirectChannels.value) {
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

/** 侧栏是否用树形分组：有团队挂着频道即用；一个都没有就退回平铺的频道列表。 */
export const hasChannelTree = computed<boolean>(() => channelTree.value.length > 0 || rootTeam.value !== null)
