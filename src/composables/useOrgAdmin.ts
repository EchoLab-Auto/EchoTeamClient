/**
 * 组织架构（子组织树 + 用户组）的状态与动作。
 *
 * ## 为什么抽出来
 *
 * 同一套「看 / 建 / 改 / 移动 / 增删成员 / 删」的语义有两处界面要用：
 *
 * - 桌面：`TeamManageModal.vue`（820px 的左右两栏弹窗）
 * - 手机：`OrgManagePage.vue`（三层页面：列表 → 详情 → 选择器）
 *
 * 两套布局的**形状**完全不同（一个是并排两栏，一个是逐层下钻），但底下的
 * 判断——"哪些子组织能当上级（要排除自己与后代）"、"删这个子组织会级联删几个"、
 * "谁还不在这个子组织里"——必须只有一份。各写一份的话，过两轮就会出现
 * "手机上能选、桌面上选不了"这种漂移。
 *
 * ## 约定
 *
 * - 所有写操作都先调接口、成功后 `reload()` 拿服务端的最新状态（不在本地
 *   猜），与 TeamManageModal 原本的做法一致。
 * - `toast` 由调用方传进来：两个界面的 toast 容器不同，不能在这里用一个模块级单例。
 * - `selectedId` / `selectedGroupId` 是「当前选中项」：桌面上两个栏一起看，
 *   手机上每个详情页自己带一个 id（调用方设 `selectedId.value = id` 即可）。
 */
import { computed, ref, watch } from 'vue'
import {
  addGroupMember,
  addTeamMember,
  createGroup,
  createTeam,
  deleteGroup,
  deleteTeam,
  errorMessage,
  listGroupMembers,
  listGroups,
  listTeamMembers,
  listTeams,
  removeGroupMember,
  removeTeamMember,
  updateGroup,
  updateTeam,
} from '../api/http'
import type { GroupView, Member, TeamView } from '../api/types'
import { channelState } from '../stores/channels'
import { isAdminRole, session } from '../stores/session'
import { groupTeamsByParent, orgTeam as currentOrgTeam, setTeams } from '../stores/teams'

export interface ToastSink {
  addToast: (input: { message: string; type: 'success' | 'error' | 'warning' | 'info' }) => void
}

export function useOrgAdmin(toast: ToastSink) {
  const me = computed(() => session.me)
  const canManage = computed(() => isAdminRole(me.value?.role))
  /** 组织里全部成员（子组织成员的候选池）。 */
  const allMembers = computed<Member[]>(() => channelState.members)

  // ─────────────────────────── 子组织数据 ───────────────────────────

  const teams = ref<TeamView[]>([])
  const loading = ref(false)
  const loadError = ref('')

  /**
   * 组织：`parent_id === null` 的顶层团队（可以有多个；侧栏顶部的下拉切换「当前
   * 组织」）。层级是「组织 → 子组织 → 频道」：组织是顶层，下面是可堆叠的子组织。
   *
   * `orgTeamId` = **当前查看**的那个组织（与侧栏同一份 `orgTeam`）——新建子组织
   * 时默认挂在它下面。
   */
  const orgTeamId = computed<string | null>(() => currentOrgTeam.value?.id ?? null)

  /** 是不是组织（顶层团队）——不是"当前组织"：别的组织同样是组织。 */
  function isOrgTeam(id: string | null | undefined): boolean {
    if (id == null) return false
    return teams.value.find(team => team.id === id)?.parent_id === null
  }

  /**
   * 能不能删：子组织都能删；组织（顶层）只有**不止一个组织**时才能删——
   * 最后一个组织就是这个工作区的组织本身，删掉就什么都不剩了。
   */
  function canDeleteTeam(id: string | null | undefined): boolean {
    if (id == null) return false
    if (!isOrgTeam(id)) return true
    return teams.value.filter(team => team.parent_id === null).length > 1
  }

  /** `id → 子组织`（已按 position 排好；分组逻辑与侧栏共用 `groupTeamsByParent`）。 */
  const childrenOf = computed<Map<string | null, TeamView[]>>(() => groupTeamsByParent(teams.value))

  /** 折叠的子组织 id。默认全展开——组织树通常不大，藏着反而要点开。 */
  const collapsed = ref<Set<string>>(new Set())

  function toggleCollapsed(id: string): void {
    const next = new Set(collapsed.value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    collapsed.value = next
  }

  /** 拍平成 `{ team, depth }[]`（折叠的子树整体跳过）。 */
  const flatTree = computed<Array<{ team: TeamView; depth: number }>>(() => {
    const out: Array<{ team: TeamView; depth: number }> = []
    const walk = (parentId: string | null, depth: number): void => {
      for (const team of childrenOf.value.get(parentId) ?? []) {
        out.push({ team, depth })
        if (!collapsed.value.has(team.id)) walk(team.id, depth + 1)
      }
    }
    walk(null, 0)
    return out
  })

  const selectedId = ref<string | null>(null)
  const selected = computed<TeamView | null>(
    () => teams.value.find(team => team.id === selectedId.value) ?? null,
  )

  /** 某子组织的**全部**后代 id（含间接）。用于"移动"候选的排除与删除确认的计数。 */
  function descendantsOf(id: string): string[] {
    const out: string[] = []
    const stack = [id]
    const seen = new Set<string>([id])
    while (stack.length > 0) {
      const current = stack.pop() as string
      for (const child of childrenOf.value.get(current) ?? []) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        out.push(child.id)
        stack.push(child.id)
      }
    }
    return out
  }

  function depthOf(id: string): number {
    let depth = 0
    let cursor = teams.value.find(team => team.id === id)
    while (cursor?.parent_id != null) {
      depth += 1
      const parentId = cursor.parent_id
      cursor = teams.value.find(team => team.id === parentId)
      if (depth > 64) break // 防御：库里若有环，别在这里死循环
    }
    return depth
  }

  async function reload(): Promise<void> {
    loading.value = true
    loadError.value = ''
    try {
      teams.value = await listTeams()
      // 选中的子组织可能已被别处删掉
      // 同一份子组织表同步进侧栏的 store：组织管理里改了子组织（改名 / 移动 /
      // 删除）后，侧栏的分组要立刻跟着变
      setTeams(teams.value)
      if (selectedId.value !== null && !teams.value.some(t => t.id === selectedId.value)) {
        selectedId.value = teams.value[0]?.id ?? null
      }
      if (selectedId.value === null && teams.value.length > 0) {
        selectedId.value = teams.value[0]!.id
      }
      // 新建子组织的默认上级：组织（组织只有一个，新子组织都挂在它下面）
      if (newParent.value === '' && orgTeamId.value !== null) newParent.value = orgTeamId.value
    } catch (cause) {
      loadError.value = errorMessage(cause)
    } finally {
      loading.value = false
    }
  }

  // ─────────────────────────── 选中子组织的成员 ───────────────────────────

  const teamMembers = ref<Member[]>([])
  const membersLoading = ref(false)

  async function loadSelectedMembers(): Promise<void> {
    const team = selected.value
    if (team === null) {
      teamMembers.value = []
      return
    }
    membersLoading.value = true
    try {
      teamMembers.value = await listTeamMembers(team.id)
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
      teamMembers.value = []
    } finally {
      membersLoading.value = false
    }
  }

  // ─────────────────────────── 新建子组织 ───────────────────────────

  const newName = ref('')
  const newDescription = ref('')
  const newParent = ref('')
  const creating = ref(false)
  const draftError = ref('')

  /**
   * 「建在哪个组织下面」的候选：全部子组织（含组织自己）。
   *
   * 没有「顶层」这一项——组织只有一个，新子组织只能挂在组织或某个子组织
   * 下面（不选时默认挂到组织）。
   */
  const parentOptions = computed(() => teams.value.map(team => ({
    label: `${'　'.repeat(depthOf(team.id))}${team.name}`,
    value: team.id,
  })))

  async function submitCreate(): Promise<void> {
    if (creating.value) return
    draftError.value = ''
    const name = newName.value.trim()
    if (name === '') {
      draftError.value = '请输入子组织名'
      return
    }
    creating.value = true
    try {
      const created = await createTeam({
        name,
        description: newDescription.value.trim() || undefined,
        // 没选上级 → 挂到组织下面
        parent_id: newParent.value === '' ? orgTeamId.value : newParent.value,
      })
      newName.value = ''
      newDescription.value = ''
      await reload()
      selectedId.value = created.id
      // 建完把上级展开，否则新子组织藏在折叠节点里看不见
      if (created.parent_id !== null) {
        const next = new Set(collapsed.value)
        next.delete(created.parent_id)
        collapsed.value = next
      }
      toast.addToast({ message: `已创建「${created.name}」`, type: 'success' })
    } catch (cause) {
      draftError.value = errorMessage(cause)
    } finally {
      creating.value = false
    }
  }

  // ─────────────────────────── 编辑选中子组织 ───────────────────────────

  const editName = ref('')
  const editDescription = ref('')
  const saving = ref(false)
  const editError = ref('')

  function resetDraft(): void {
    const team = selected.value
    editName.value = team?.name ?? ''
    editDescription.value = team?.description ?? ''
    editError.value = ''
  }

  /*
   * 选中的子组织一变（换 id、或 reload 之后拿到新对象）就重置草稿并拉成员。
   *
   * 这里盯的是 `selected`（由 teams 派生的对象）而不是 `selectedId`：手机端的
   * 详情页会先设 selectedId 再 reload()——那一刻 teams 还是空的，`selected`
   * 仍是 null；等 reload 回来才真的变成那个子组织。只盯 selectedId 的话这次变化
   * 就漏掉了，成员区会一直空着。
   */
  watch(selected, team => {
    resetDraft()
    if (team === null) {
      teamMembers.value = []
      return
    }
    void loadSelectedMembers()
  }, { immediate: true })

  async function saveBasic(): Promise<void> {
    const team = selected.value
    if (team === null || saving.value) return
    saving.value = true
    editError.value = ''
    try {
      const name = editName.value.trim()
      await updateTeam(team.id, {
        // 只有真的改了才发（省一次无意义的写，也避免"没改名却撞重名"）
        ...(name !== team.name && name !== '' ? { name } : {}),
        ...(editDescription.value !== team.description
          ? { description: editDescription.value }
          : {}),
      })
      await reload()
      toast.addToast({ message: '已保存', type: 'success' })
    } catch (cause) {
      editError.value = errorMessage(cause)
    } finally {
      saving.value = false
    }
  }

  /**
   * 换 / 清子组织头像。`dataUrl === ''` = 清掉（服务端约定：空串 = 清空）。
   * 成功后 `reload()`：侧栏顶部（组织头像）与列表都读同一份 teams，立刻跟着变。
   */
  async function changeTeamAvatar(dataUrl: string): Promise<void> {
    const team = selected.value
    if (team === null) return
    try {
      await updateTeam(team.id, { avatar: dataUrl })
      await reload()
      toast.addToast({ message: dataUrl === '' ? '已移除头像' : '头像已更新', type: 'success' })
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    }
  }

  /** 负责人候选：全部成员（服务端允许负责人不在本子组织，与飞书一致）。 */
  const leadOptions = computed(() => [
    { label: '（未指定）', value: '' },
    ...allMembers.value.map(member => ({
      label: `${member.display_name}（@${member.username}）`,
      value: member.id,
    })),
  ])

  async function changeLead(value: string | number | (string | number)[] | undefined): Promise<void> {
    const team = selected.value
    if (team === null) return
    const leadId = typeof value === 'string' ? value : ''
    try {
      // 空字符串 → null，表示"清空负责人"（服务端用 Option<Option<T>> 区分）
      await updateTeam(team.id, { lead_id: leadId === '' ? null : leadId })
      await reload()
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    }
  }

  /**
   * 移动候选：排除自己与自己的全部后代（那些落点必然成环）。
   *
   * 组织没有上级、也不能改上级；其它子组织必须挂在组织或某个子组织下面
   * （没有「顶层」这一项）。
   */
  const moveOptions = computed(() => {
    const team = selected.value
    if (team === null || isOrgTeam(team.id)) return []
    const banned = new Set<string>([team.id, ...descendantsOf(team.id)])
    return teams.value
      .filter(candidate => !banned.has(candidate.id))
      .map(candidate => ({
        label: `${'　'.repeat(depthOf(candidate.id))}${candidate.name}`,
        value: candidate.id,
      }))
  })

  async function moveTo(value: string | number | (string | number)[] | undefined): Promise<void> {
    const team = selected.value
    if (team === null || isOrgTeam(team.id)) return
    const parentId = typeof value === 'string' ? value : ''
    if (parentId === '') return
    if ((team.parent_id ?? '') === parentId) return
    try {
      await updateTeam(team.id, { parent_id: parentId })
      await reload()
      toast.addToast({ message: '已移动', type: 'success' })
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    }
  }

  // ─────────────────────────── 子组织成员 ───────────────────────────

  /** 还没在本子组织里的人（候选）。 */
  const addableMembers = computed(() => {
    const present = new Set(teamMembers.value.map(member => member.id))
    return allMembers.value
      .filter(member => !present.has(member.id))
      .map(member => ({
        label: `${member.display_name}（@${member.username}）`,
        value: member.id,
      }))
  })

  const addMemberPick = ref('')

  async function addMember(): Promise<void> {
    const team = selected.value
    const memberId = addMemberPick.value
    if (team === null || memberId === '') return
    try {
      teamMembers.value = await addTeamMember(team.id, memberId)
      addMemberPick.value = ''
      await reload()
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    }
  }

  /** 直接把某个成员加进当前选中的子组织（手机端选择器用）。 */
  async function addMemberById(memberId: string): Promise<boolean> {
    const team = selected.value
    if (team === null || memberId === '') return false
    try {
      teamMembers.value = await addTeamMember(team.id, memberId)
      await reload()
      return true
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
      return false
    }
  }

  async function removeMember(member: Member): Promise<void> {
    const team = selected.value
    if (team === null) return
    try {
      teamMembers.value = await removeTeamMember(team.id, member.id)
      await reload()
      // 移除的可能正是负责人——服务端会一并清空，本地跟着刷新
      if (selected.value?.lead?.id === member.id) await reload()
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    }
  }

  // ─────────────────────────── 用户组 ───────────────────────────
  //
  // 与子组织那一侧刻意保持结构相似（左上列表 + 右侧详情），但语义完全不同：
  // 没有层级、没有负责人、名称全组织唯一、删除不级联。共用一套 UI 只是省了
  // 一点样式，逻辑上没有任何可复用的判断。

  const groups = ref<GroupView[]>([])
  const groupsLoading = ref(false)
  const groupsError = ref('')
  const selectedGroupId = ref<string | null>(null)
  const selectedGroup = computed<GroupView | null>(
    () => groups.value.find(group => group.id === selectedGroupId.value) ?? null,
  )

  async function reloadGroups(): Promise<void> {
    groupsLoading.value = true
    groupsError.value = ''
    try {
      groups.value = await listGroups()
      if (selectedGroupId.value !== null && !groups.value.some(g => g.id === selectedGroupId.value)) {
        selectedGroupId.value = null
      }
      if (selectedGroupId.value === null && groups.value.length > 0) {
        selectedGroupId.value = groups.value[0]!.id
      }
    } catch (cause) {
      groupsError.value = errorMessage(cause)
    } finally {
      groupsLoading.value = false
    }
  }

  // 新建
  const newGroupName = ref('')
  const creatingGroup = ref(false)
  const groupDraftError = ref('')

  async function submitCreateGroup(): Promise<void> {
    if (creatingGroup.value) return
    groupDraftError.value = ''
    const name = newGroupName.value.trim()
    if (name === '') {
      groupDraftError.value = '请输入用户组名'
      return
    }
    creatingGroup.value = true
    try {
      const created = await createGroup({ name })
      newGroupName.value = ''
      await reloadGroups()
      selectedGroupId.value = created.id
      toast.addToast({ message: `已创建「${created.name}」`, type: 'success' })
    } catch (cause) {
      groupDraftError.value = errorMessage(cause)
    } finally {
      creatingGroup.value = false
    }
  }

  // 编辑选中组
  const groupName = ref('')
  const groupDescription = ref('')
  const savingGroup = ref(false)
  const groupEditError = ref('')

  function resetGroupDraft(): void {
    groupName.value = selectedGroup.value?.name ?? ''
    groupDescription.value = selectedGroup.value?.description ?? ''
    groupEditError.value = ''
  }

  async function saveGroup(): Promise<void> {
    const group = selectedGroup.value
    if (group === null || savingGroup.value) return
    savingGroup.value = true
    groupEditError.value = ''
    try {
      const name = groupName.value.trim()
      await updateGroup(group.id, {
        ...(name !== group.name && name !== '' ? { name } : {}),
        ...(groupDescription.value !== group.description
          ? { description: groupDescription.value }
          : {}),
      })
      await reloadGroups()
      toast.addToast({ message: '已保存', type: 'success' })
    } catch (cause) {
      groupEditError.value = errorMessage(cause)
    } finally {
      savingGroup.value = false
    }
  }

  // 组成员
  const groupMembers = ref<Member[]>([])
  const groupMembersLoading = ref(false)
  const addGroupMemberPick = ref('')

  async function loadGroupMembers(): Promise<void> {
    const group = selectedGroup.value
    if (group === null) {
      groupMembers.value = []
      return
    }
    groupMembersLoading.value = true
    try {
      groupMembers.value = await listGroupMembers(group.id)
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
      groupMembers.value = []
    } finally {
      groupMembersLoading.value = false
    }
  }

  // 放在 `groupMembers` 等 ref 之后：`immediate: true` 会在 setup 期间同步执行，
  // 提前定义会让它访问到还没初始化的 `const`（TDZ，运行时报
  // "Cannot access '…' before initialization"，且只在打开弹窗时炸）。
  watch(selectedGroup, () => {
    resetGroupDraft()
    void loadGroupMembers()
  }, { immediate: true })

  const addableGroupMembers = computed(() => {
    const present = new Set(groupMembers.value.map(member => member.id))
    return allMembers.value
      .filter(member => !present.has(member.id))
      .map(member => ({
        label: `${member.display_name}（@${member.username}）`,
        value: member.id,
      }))
  })

  async function addToGroup(): Promise<void> {
    const group = selectedGroup.value
    const memberId = addGroupMemberPick.value
    if (group === null || memberId === '') return
    try {
      groupMembers.value = await addGroupMember(group.id, memberId)
      addGroupMemberPick.value = ''
      await reloadGroups()
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    }
  }

  /** 直接把某个成员加进当前选中的用户组（手机端选择器用）。 */
  async function addGroupMemberById(memberId: string): Promise<boolean> {
    const group = selectedGroup.value
    if (group === null || memberId === '') return false
    try {
      groupMembers.value = await addGroupMember(group.id, memberId)
      await reloadGroups()
      return true
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
      return false
    }
  }

  async function removeFromGroup(member: Member): Promise<void> {
    const group = selectedGroup.value
    if (group === null) return
    try {
      groupMembers.value = await removeGroupMember(group.id, member.id)
      await reloadGroups()
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    }
  }

  // 删除组
  const confirmingGroupDelete = ref(false)
  const deleteGroupBusy = ref(false)

  async function runDeleteGroup(): Promise<void> {
    const group = selectedGroup.value
    if (group === null || deleteGroupBusy.value) return
    deleteGroupBusy.value = true
    try {
      await deleteGroup(group.id)
      confirmingGroupDelete.value = false
      selectedGroupId.value = null
      await reloadGroups()
      toast.addToast({ message: `已删除「${group.name}」`, type: 'success' })
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    } finally {
      deleteGroupBusy.value = false
    }
  }

  // ─────────────────────────── 删除子组织 ───────────────────────────

  const confirmingDelete = ref(false)
  const deleteBusy = ref(false)
  const pendingDelete = ref<TeamView | null>(null)

  const deleteWarning = computed(() => {
    const team = pendingDelete.value
    if (team === null) return ''
    const sub = descendantsOf(team.id).length
    if (sub === 0) return `确定删除「${team.name}」？`
    return `确定删除「${team.name}」？这会**一并删除它下面的 ${sub} 个子组织**，且无法撤销。`
      .replace(/\*\*/g, '')
  })

  function askDelete(): void {
    const team = selected.value
    if (team === null) return
    if (!canDeleteTeam(team.id)) {
      toast.addToast({ message: '这是唯一的组织，不能删除', type: 'error' })
      return
    }
    pendingDelete.value = team
    confirmingDelete.value = true
  }

  async function runDelete(): Promise<void> {
    const team = pendingDelete.value
    if (team === null || deleteBusy.value) return
    deleteBusy.value = true
    try {
      const result = await deleteTeam(team.id)
      confirmingDelete.value = false
      pendingDelete.value = null
      selectedId.value = null
      await reload()
      toast.addToast({
        message:
          result.deleted > 1
            ? `已删除「${team.name}」及其 ${result.deleted - 1} 个子组织`
            : `已删除「${team.name}」`,
        type: 'success',
      })
    } catch (cause) {
      toast.addToast({ message: errorMessage(cause), type: 'error' })
    } finally {
      deleteBusy.value = false
    }
  }

  /** 某个子组织当前选中的子组织的子组织数（手机详情页的"删除"二次确认文案用）。 */
  function descendantCountOf(id: string): number {
    return descendantsOf(id).length
  }

  return {
    canManage,
    allMembers,
    // 子组织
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
    descendantsOf,
    descendantCountOf,
    depthOf,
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
    resetDraft,
    saveBasic,
    leadOptions,
    changeLead,
    moveOptions,
    moveTo,
    addableMembers,
    addMemberPick,
    addMember,
    addMemberById,
    removeMember,
    // 用户组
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
    loadGroupMembers,
    addableGroupMembers,
    addToGroup,
    addGroupMemberById,
    removeFromGroup,
    confirmingGroupDelete,
    deleteGroupBusy,
    runDeleteGroup,
    // 删除子组织
    confirmingDelete,
    deleteBusy,
    pendingDelete,
    deleteWarning,
    askDelete,
    runDelete,
  }
}
