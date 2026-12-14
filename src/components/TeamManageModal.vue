<script setup lang="ts">
/**
 * 组织架构：团队（部门）树 + 团队详情。
 *
 * ## 模型对照（对齐飞书）
 *
 * | 飞书 | 这里 |
 * |---|---|
 * | 部门树 | 左侧树，可无限嵌套 |
 * | 部门负责人 | 「负责人」下拉（**不要求**是本团队成员，与飞书一致） |
 * | 部门成员 | 「成员」区，多归属：一个人可以同时在多个部门 |
 *
 * ## 三个交互上的取舍
 *
 * **一、移动团队用下拉，不做拖拽。**
 * 拖拽在树上要处理"拖到自己的后代"（非法）、"拖到滚动区域外自动滚动"、
 * "拖到折叠节点上要不要展开"——每一条都是独立的状态机，而收益只是少点两下。
 * 下拉把非法操作**从交互层面消除**（候选里根本不列自己的后代），比事后报错好。
 *
 * **二、删除前把级联后果说清楚。**
 * 删中间节点会带走整棵子树。确认框里点名"会一并删除 N 个子团队"，而不是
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
import type { NeumorphismSelectOption } from '@echolab-auto/ui-frame'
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
import { session } from '../stores/session'
import { initialsOf } from '../utils/format'

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const toast = useToast({ maxCount: 4 })

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

/**
 * 当前标签：团队（部门树）与用户组是两套东西——
 *
 * | | 团队 | 用户组 |
 * |---|---|---|
 * | 形状 | 树，有负责人 | 扁平，无层级 |
 * | 语义 | 组织归属 | 批量授权/通知的对象 |
 *
 * 放在同一个弹窗的两个标签里，是因为它们是同一件事的两面（"组织怎么分组"），
 * 而不是因为它们结构相似——后者并不成立。
 */
const tab = ref('teams')

const ORG_TABS = [
  { key: 'teams', label: '团队（部门）' },
  { key: 'groups', label: '用户组' },
]

const me = computed(() => session.me)
const canManage = computed(() => me.value?.role === 'owner' || me.value?.role === 'admin')
/** 组织里全部成员（团队成员的候选池）。 */
const allMembers = computed<Member[]>(() => channelState.members)

// ─────────────────────────── 数据 ───────────────────────────

const teams = ref<TeamView[]>([])
const loading = ref(false)
const loadError = ref('')

/** `id → 子团队`（已按 position 排好）。 */
const childrenOf = computed<Map<string | null, TeamView[]>>(() => {
  const map = new Map<string | null, TeamView[]>()
  for (const team of teams.value) {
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

/** 折叠的团队 id。默认全展开——组织树通常不大，藏着反而要点开。 */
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

/** 某团队的**全部**后代 id（含间接）。用于"移动"候选的排除与删除确认的计数。 */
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

async function reload(): Promise<void> {
  loading.value = true
  loadError.value = ''
  try {
    teams.value = await listTeams()
    // 选中的团队可能已被别处删掉
    if (selectedId.value !== null && !teams.value.some(t => t.id === selectedId.value)) {
      selectedId.value = teams.value[0]?.id ?? null
    }
    if (selectedId.value === null && teams.value.length > 0) {
      selectedId.value = teams.value[0]!.id
    }
  } catch (cause) {
    loadError.value = errorMessage(cause)
  } finally {
    loading.value = false
  }
}

watch(
  () => props.modelValue,
  isOpen => {
    if (isOpen) {
      draftError.value = ''
      newName.value = ''
      newParent.value = ''
      void reload()
      void loadSelectedMembers()
      void reloadGroups()
    }
  },
)

// ─────────────────────────── 选中团队的成员 ───────────────────────────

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

watch(selectedId, () => {
  resetDraft()
  void loadSelectedMembers()
})

// ─────────────────────────── 新建 ───────────────────────────

const newName = ref('')
const newParent = ref('')
const creating = ref(false)
const draftError = ref('')

/** 「建在哪个团队下面」的候选：全部团队（顶层用空字符串表示）。 */
const parentOptions = computed<NeumorphismSelectOption[]>(() => [
  { label: '（顶层团队）', value: '' },
  ...teams.value.map(team => ({
    label: `${'　'.repeat(depthOf(team.id))}${team.name}`,
    value: team.id,
  })),
])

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

async function submitCreate(): Promise<void> {
  if (creating.value) return
  draftError.value = ''
  const name = newName.value.trim()
  if (name === '') {
    draftError.value = '请输入团队名'
    return
  }
  creating.value = true
  try {
    const created = await createTeam({
      name,
      parent_id: newParent.value === '' ? null : newParent.value,
    })
    newName.value = ''
    await reload()
    selectedId.value = created.id
    // 建完把上级展开，否则新团队藏在折叠节点里看不见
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

// ─────────────────────────── 编辑选中团队 ───────────────────────────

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

watch(selected, () => resetDraft(), { immediate: true })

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

/** 负责人候选：全部成员（服务端允许负责人不在本团队，与飞书一致）。 */
const leadOptions = computed<NeumorphismSelectOption[]>(() => [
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

/** 移动候选：排除自己与自己的全部后代（那些落点必然成环）。 */
const moveOptions = computed<NeumorphismSelectOption[]>(() => {
  const team = selected.value
  if (team === null) return [{ label: '（顶层团队）', value: '' }]
  const banned = new Set<string>([team.id, ...descendantsOf(team.id)])
  return [
    { label: '（顶层团队）', value: '' },
    ...teams.value
      .filter(candidate => !banned.has(candidate.id))
      .map(candidate => ({
        label: `${'　'.repeat(depthOf(candidate.id))}${candidate.name}`,
        value: candidate.id,
      })),
  ]
})

async function moveTo(value: string | number | (string | number)[] | undefined): Promise<void> {
  const team = selected.value
  if (team === null) return
  const parentId = typeof value === 'string' ? value : ''
  if ((team.parent_id ?? '') === parentId) return
  try {
    await updateTeam(team.id, { parent_id: parentId === '' ? null : parentId })
    await reload()
    toast.addToast({ message: '已移动', type: 'success' })
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  }
}

// ─────────────────────────── 成员 ───────────────────────────

/** 还没在本团队里的人（候选）。 */
const addableMembers = computed<NeumorphismSelectOption[]>(() => {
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
// 与团队那一侧刻意保持结构相似（左上列表 + 右侧详情），但语义完全不同：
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

const addableGroupMembers = computed<NeumorphismSelectOption[]>(() => {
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

// ─────────────────────────── 删除 ───────────────────────────

const confirmingDelete = ref(false)
const deleteBusy = ref(false)
const pendingDelete = ref<TeamView | null>(null)

const deleteWarning = computed(() => {
  const team = pendingDelete.value
  if (team === null) return ''
  const sub = descendantsOf(team.id).length
  if (sub === 0) return `确定删除「${team.name}」？`
  return `确定删除「${team.name}」？这会**一并删除它下面的 ${sub} 个子团队**，且无法撤销。`
    .replace(/\*\*/g, '')
})

function askDelete(): void {
  const team = selected.value
  if (team === null) return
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
          ? `已删除「${team.name}」及其 ${result.deleted - 1} 个子团队`
          : `已删除「${team.name}」`,
      type: 'success',
    })
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    deleteBusy.value = false
  }
}
</script>

<template>
  <NeumorphismModal v-model="open" title="组织架构" :size="820" :footer="false">
    <div class="org-wrap">
      <NeumorphismTabs v-model="tab" :tabs="ORG_TABS" :size="13">
        <template #default>
          <span />
        </template>
      </NeumorphismTabs>

      <div v-if="tab === 'teams'" class="org">
      <!-- ─── 左：树 ─── -->
      <aside class="org__tree" aria-label="团队树">
        <div class="org__tree-head">
          <span class="org__tree-title">团队</span>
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
          还没有团队。用左下的输入框建第一个——团队是组织的基本单位，成员可以
          同时属于多个团队。
        </p>

        <ul v-else class="org__tree-list">
          <li
            v-for="node in flatTree"
            :key="node.team.id"
            class="org__node"
            :class="{ 'org__node--active': node.team.id === selectedId }"
            :style="{ paddingLeft: `${8 + node.depth * 16}px` }"
            @click="selectedId = node.team.id"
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
          </li>
        </ul>

        <div v-if="canManage" class="org__create">
          <NeumorphismInput
            v-model="newName"
            :size="34"
            placeholder="新团队名"
            @keydown.enter="submitCreate"
          />
          <NeumorphismSelect
            v-model="newParent"
            :size="34"
            :options="parentOptions"
            aria-label="建在哪个团队下面"
          />
          <NeumorphismButton
            variant="primary"
            :size="34"
            :loading="creating"
            :disabled="creating"
            @click="submitCreate"
          >
            创建
          </NeumorphismButton>
        </div>
        <p v-if="draftError" class="org__error">{{ draftError }}</p>
      </aside>

      <!-- ─── 右：详情 ─── -->
      <section class="org__detail" aria-label="团队详情">
        <p v-if="selected === null" class="org__hint">
          从左边选一个团队查看详情；或者直接建一个新的。
        </p>

        <template v-else>
          <header class="org__detail-head">
            <h3 class="org__detail-title">{{ selected.name }}</h3>
            <NeumorphismTag v-if="selected.parent_id === null" variant="primary" :size="10" rounded>
              顶层
            </NeumorphismTag>
            <NeumorphismButton
              v-if="canManage"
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
              <span class="org__label">名称</span>
              <NeumorphismInput v-model="editName" :size="34" :disabled="!canManage" />
            </div>
            <div class="org__field">
              <span class="org__label">描述</span>
              <NeumorphismInput
                v-model="editDescription"
                :size="34"
                :disabled="!canManage"
                placeholder="这个团队负责什么"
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
              <span class="org__label">上级团队</span>
              <NeumorphismSelect
                :model-value="selected.parent_id ?? ''"
                :size="34"
                :options="moveOptions"
                :disabled="!canManage"
                @update:model-value="moveTo"
              />
            </div>
            <p v-if="selected.parent_id !== null" class="org__note">
              移动的候选里不含它自己与它的子团队——那些落点会成环。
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
                一个人可以同时在多个团队
              </span>
            </div>

            <p v-if="membersLoading" class="org__hint">加载中…</p>
            <p v-else-if="teamMembers.length === 0" class="org__hint">这个团队还没有人。</p>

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
                  title="移出团队"
                  aria-label="移出团队"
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
              组织里所有人都在这个团队里了。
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
            与团队（部门）的层级无关。
          </p>

          <ul v-else class="org__tree-list">
            <li
              v-for="group in groups"
              :key="group.id"
              class="org__node"
              :class="{ 'org__node--active': group.id === selectedGroupId }"
              @click="selectedGroupId = group.id"
            >
              <span class="org__node-name">{{ group.name }}</span>
              <NeumorphismTag v-if="group.member_count > 0" variant="info" :size="10" rounded>
                {{ group.member_count }}
              </NeumorphismTag>
            </li>
          </ul>

          <div v-if="canManage" class="org__create">
            <NeumorphismInput
              v-model="newGroupName"
              :size="34"
              placeholder="新用户组名"
              @keydown.enter="submitCreateGroup"
            />
            <NeumorphismButton
              variant="primary"
              :size="34"
              :loading="creatingGroup"
              :disabled="creatingGroup"
              @click="submitCreateGroup"
            >
              创建
            </NeumorphismButton>
          </div>
          <p v-if="groupDraftError" class="org__error">{{ groupDraftError }}</p>
        </aside>

        <section class="org__detail" aria-label="用户组详情">
          <p v-if="selectedGroup === null" class="org__hint">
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
                <span class="org__note org__note--inline">可以来自任何团队</span>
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
    title="删除团队"
    :size="420"
    :footer="true"
    confirm-label="删除"
    cancel-label="取消"
    @confirm="runDelete"
  >
    <p class="org__confirm">{{ deleteWarning }}</p>
  </NeumorphismModal>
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

.org__create {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  padding-top: var(--et-gap-tight);
  border-top: 1px solid var(--nm-shadow-dark);
}

/* ─���─ 右：详情 ─── */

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

.org__error {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-color-error, #d1534b);
}

.org__confirm {
  margin: 0;
  font-size: var(--nm-font-sm);
  line-height: 1.65;
  color: var(--nm-text-primary);
}
</style>
