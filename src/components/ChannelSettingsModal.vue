<script setup lang="ts">
/**
 * 频道设置：改名 / 改主题 / 归属子组织 / 按子组织同步成员。
 *
 * ## 为什么需要这个弹窗
 *
 * 在此之前客户端**没有任何频道编辑入口**——用户改不了频道名，也看不到频道
 * 属于哪个子组织。而"频道归属子组织"这件事只有在频道这一侧设置才自然：用户是在
 * "这个频道该怎么归置"的语境里做决定，不是在"这个子组织有哪些频道"里。
 *
 * ## 归属子组织只是标签
 *
 * 选了子组织**不会**改变谁能看这个频道：私有频道仍然是"谁在成员列表里谁能看"。
 * 唯一的影响是一个**手动触发**的动作——「把子组织成员加进来」，只加不删、只跑
 * 一次。这样：
 *
 * - 不会因为"把他拉进子组织"就让他读到三个月前的讨论（那是权限扩大）；
 * - 不会因为"把他移出子组织"就让他失去这个频道（那是权限缩小）；
 * - 也不存在"子组织成员变了、频道成员该跟着变多少"这种没有正确答案的同步。
 */
import { computed, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismSelect,
  NeumorphismSwitch,
  NeumorphismTag,
  useToast,
} from '@echolab-auto/ui-frame'
import type { NeumorphismSelectOption } from '@echolab-auto/ui-frame'
import {
  addChannelGrant,
  errorMessage,
  listChannelGrants,
  listGroups,
  listTeams,
  removeChannelGrant,
  syncChannelTeam,
  updateChannel,
} from '../api/http'
import type { Channel, ChannelGrantView, GroupView, TeamView } from '../api/types'
import { channelState } from '../stores/channels'
import { upsertChannel } from '../stores/channels'
import { isAdminRole, session } from '../stores/session'
import { setTeams } from '../stores/teams'

const props = defineProps<{ modelValue: boolean; channel: Channel | null }>()
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const toast = useToast({ maxCount: 3 })

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

/**
 * 能不能管这个频道：管理员 / 所有者，**或者**在该频道上被授予了 `manage` 的成员。
 *
 * 授权名单接口（`GET /api/channels/{id}/grants`）的权限判定就是服务端那条
 * `allow_manage_channel`（管理员或 manage 授权）：拉得到 = 能管，403 = 不能管。
 * 以前这里只认 `isAdminRole`——于是被授权 manage 的频道管理者打开设置满屏都是灰的。
 */
const canManageByGrant = ref(false)
const canManage = computed(() => isAdminRole(session.me?.role) || canManageByGrant.value)

/**
 * 本地副本。
 *
 * `props.channel` 是父组件传给我们的那次快照。`updateChannel` 成功后
 * `upsertChannel` 会**替换 store 数组里的元素**，而 props 里那份引用还指着
 * 旧对象——不换成本地副本的话，选完子组织弹窗里仍显示"不归属任何子组织"，
 * 用户会以为操作没生效。
 */
const current = ref<Channel | null>(null)
watch(
  () => props.channel,
  value => {
    current.value = value
  },
  { immediate: true },
)

const isPublic = computed(() => current.value?.kind === 'public')
const isDm = computed(() => current.value?.kind === 'dm')

// ─────────────────────────── 表单 ───────────────────────────

const name = ref('')
const topic = ref('')

function resetDraft(): void {
  name.value = current.value?.name ?? ''
  topic.value = current.value?.topic ?? ''
  saveError.value = ''
  syncMessage.value = ''
}

watch(
  () => props.modelValue,
  isOpen => {
    if (!isOpen) return
    resetDraft()
    void reloadTeams()
    void reloadGrants()
  },
)

const saving = ref(false)
const saveError = ref('')

async function save(): Promise<void> {
  const channel = current.value
  if (channel === null || saving.value) return
  saving.value = true
  saveError.value = ''
  try {
    const nextName = name.value.trim()
    const updated = await updateChannel(channel.id, {
      // 只在真改了的时候发（省一次无意义的写，也避开"没改名却撞重名"）
      ...(nextName !== channel.name && nextName !== '' ? { name: nextName } : {}),
      ...(topic.value !== channel.topic ? { topic: topic.value } : {}),
    })
    upsertChannel(updated)
    current.value = updated
    toast.addToast({ message: '已保存', type: 'success' })
  } catch (cause) {
    saveError.value = errorMessage(cause)
  } finally {
    saving.value = false
  }
}

// ─────────────────────────── 归属子组织 ───────────────────────────

const teams = ref<TeamView[]>([])
const teamsError = ref('')

async function reloadTeams(): Promise<void> {
  teamsError.value = ''
  try {
    teams.value = await listTeams()
    setTeams(teams.value)
  } catch (cause) {
    teamsError.value = errorMessage(cause)
  }
}

const teamOptions = computed<NeumorphismSelectOption[]>(() => [
  { label: '（不归属任何子组织）', value: '' },
  ...teams.value.map(team => ({ label: team.name, value: team.id })),
])

const tagging = ref(false)

async function changeTeam(value: string | number | (string | number)[] | undefined): Promise<void> {
  const channel = current.value
  if (channel === null || tagging.value) return
  const teamId = typeof value === 'string' ? value : ''
  if ((channel.team_id ?? '') === teamId) return

  tagging.value = true
  try {
    // 空字符串 → null，表示"取消归属"（服务端用 Option<Option<T>> 区分）
    const updated = await updateChannel(channel.id, {
      team_id: teamId === '' ? null : teamId,
    })
    upsertChannel(updated)
    current.value = updated
    syncMessage.value = ''
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    tagging.value = false
  }
}

// ─────────────────────────── 只读开关 ───────────────────────────

const togglingReadonly = ref(false)

async function toggleReadonly(value: boolean): Promise<void> {
  const channel = current.value
  if (channel === null || togglingReadonly.value) return
  togglingReadonly.value = true
  try {
    const updated = await updateChannel(channel.id, { readonly: value })
    upsertChannel(updated)
    current.value = updated
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    togglingReadonly.value = false
  }
}

// ─────────────────────────── 授权 ───────────────────────────
//
// 三种主体共用一套 UI：成员 / 子组织 / 用户组。判定逻辑完全一样（"这个人是否
// 属于该主体"），所以界面上也没有必要做成三块。
//
// 授权是**并集**：加了授权只是额外放行，"频道成员"那条老路一点没变。

const grants = ref<ChannelGrantView[]>([])
const grantsError = ref('')

async function reloadGrants(): Promise<void> {
  const channel = current.value
  grantsError.value = ''
  canManageByGrant.value = false
  if (channel === null) {
    grants.value = []
    return
  }
  try {
    grants.value = await listChannelGrants(channel.id)
    // 服务端放行（管理员 或 manage 授权）→ 我也能管这个频道
    canManageByGrant.value = true
  } catch (cause) {
    // 普通成员看不到授权名单（服务端 403）——这不是错误，是设计
    grantsError.value = errorMessage(cause)
    grants.value = []
  }
}

const groups = ref<GroupView[]>([])

async function reloadGroups(): Promise<void> {
  try {
    groups.value = await listGroups()
  } catch {
    groups.value = []
  }
}

watch(
  () => props.modelValue,
  isOpen => {
    if (isOpen) void reloadGroups()
  },
)

/** 主体候选：`成员 / 子组织 / 用户组` 三组拼成一个扁平列表。 */
const subjectOptions = computed<NeumorphismSelectOption[]>(() => [
  ...channelState.members.map(member => ({
    label: `成员 · ${member.display_name}（@${member.username}）`,
    value: `member:${member.id}`,
  })),
  ...teams.value.map(team => ({
    label: `子组织 · ${team.name}`,
    value: `team:${team.id}`,
  })),
  ...groups.value.map(group => ({
    label: `用户组 · ${group.name}`,
    value: `group:${group.id}`,
  })),
])

const PERMISSION_OPTIONS: NeumorphismSelectOption[] = [
  { label: '可查看（只读）', value: 'read' },
  { label: '可发言', value: 'write' },
  { label: '可管理（改设置 + 管授权）', value: 'manage' },
]

const grantSubjectPick = ref('')
const grantPermissionPick = ref('read')
const granting = ref(false)

async function submitGrant(): Promise<void> {
  const channel = current.value
  const pick = grantSubjectPick.value
  if (channel === null || pick === '' || granting.value) return
  const [subject, subjectId] = pick.split(':')
  if (!subject || !subjectId) return
  granting.value = true
  try {
    grants.value = await addChannelGrant(channel.id, {
      subject,
      subject_id: subjectId,
      permission: grantPermissionPick.value,
    })
    grantSubjectPick.value = ''
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    granting.value = false
  }
}

async function revoke(grant: ChannelGrantView): Promise<void> {
  const channel = current.value
  if (channel === null) return
  try {
    grants.value = await removeChannelGrant(channel.id, {
      subject: grant.subject,
      subject_id: grant.subject_id,
      permission: grant.permission,
    })
  } catch (cause) {
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  }
}

const SUBJECT_LABEL: Record<string, string> = {
  member: '成员',
  team: '子组织',
  group: '用户组',
}

const PERMISSION_LABEL: Record<string, string> = {
  read: '只读',
  write: '可发言',
  manage: '可管理',
}

// ─────────────────────────── 同步成员 ───────────────────────────

const syncing = ref(false)
const syncMessage = ref('')

/**
 * 「把子组织成员加进来」是否可用。
 *
 * 三种情况下服务端会明确拒绝，界面上先灰掉并说明原因——省一次必然失败的
 * 往返，也让用户知道**为什么**不行（而不是点了才看到一个错误）。
 */
const syncBlockedReason = computed<string | null>(() => {
  const channel = current.value
  if (channel === null) return null
  if (channel.team_id == null || channel.team_id === '') return '先选一个归属子组织'
  if (isPublic.value) return '公开频道本来就全员可见，不需要同步'
  if (channel.encrypted) return '加密频道的成员要逐人确认，不支持批量同步'
  return null
})

async function syncMembers(): Promise<void> {
  const channel = current.value
  if (channel === null || syncing.value) return
  syncing.value = true
  syncMessage.value = ''
  try {
    const result = await syncChannelTeam(channel.id)
    // 成员数要跟着变：服务端只回"新增了谁"，不重发整个频道。不合并的话
    // 弹窗上方还写着同步前的"N 名成员"，用户会怀疑到底加没加进去。
    if (result.added > 0) {
      const merged = { ...channel, member_ids: [...channel.member_ids, ...result.member_ids] }
      current.value = merged
      upsertChannel(merged)
    }
    syncMessage.value =
      result.added === 0
        ? '子组织成员已经都在这个频道里了。'
        : `已加入 ${result.added} 人。之后子组织与频道的成员各自演化，不会自动同步。`
  } catch (cause) {
    syncMessage.value = `同步失败：${errorMessage(cause)}`
  } finally {
    syncing.value = false
  }
}
</script>

<template>
  <NeumorphismModal v-model="open" title="频道设置" :size="520" :footer="false">
    <div v-if="current === null" class="ch-set__hint">没有选中的频道。</div>

    <div v-else class="ch-set">
      <div class="ch-set__meta">
        <NeumorphismTag variant="info" :size="10" rounded>
          {{ isPublic ? '公开' : isDm ? '单聊' : '私有' }}
        </NeumorphismTag>
        <NeumorphismTag v-if="current.encrypted" variant="warning" :size="10" rounded>加密</NeumorphismTag>
        <NeumorphismTag v-if="current.archived" variant="error" :size="10" rounded>已归档</NeumorphismTag>
        <span class="ch-set__count">{{ current.member_ids.length }} 名成员</span>
      </div>

      <!-- 基本信息 -->
      <section class="ch-set__section">
        <label class="ch-set__field">
          <span class="ch-set__label">名称</span>
          <NeumorphismInput v-model="name" :size="34" :disabled="!canManage || isDm" />
        </label>
        <label class="ch-set__field">
          <span class="ch-set__label">主题</span>
          <NeumorphismInput
            v-model="topic"
            :size="34"
            :disabled="!canManage"
            placeholder="这个频道讨论什么"
          />
        </label>
        <p v-if="isDm" class="ch-set__note">单聊的名字由双方决定，不在这里改。</p>
        <p v-else-if="!canManage" class="ch-set__note">改名与改主题需要管理员、或该频道的管理者权限。</p>

        <NeumorphismAlert
          v-if="saveError"
          type="error"
          title="保存失败"
          :message="saveError"
          :closable="false"
        />
        <div v-if="canManage && !isDm" class="ch-set__actions">
          <NeumorphismButton
            variant="primary"
            :size="34"
            :loading="saving"
            :disabled="saving"
            @click="save"
          >
            保存
          </NeumorphismButton>
        </div>
      </section>

      <!-- 归属子组织 -->
      <section class="ch-set__section">
        <div class="ch-set__section-head">
          <span class="ch-set__section-title">归属子组织</span>
        </div>

        <NeumorphismSelect
          :model-value="current.team_id ?? ''"
          :size="34"
          :options="teamOptions"
          :disabled="!canManage || tagging"
          aria-label="频道归属的子组织"
          @update:model-value="changeTeam"
        />

        <NeumorphismAlert
          v-if="teamsError"
          type="error"
          title="子组织列表加载失败"
          :message="teamsError"
          :closable="false"
        />

        <p class="ch-set__note">
          归属子组织只是<strong>标签</strong>：选了它<strong>不会</strong>改变谁能看这个频道。
          私有频道仍然是「谁在成员列表里谁能看」。
        </p>

        <div class="ch-set__actions">
          <NeumorphismButton
            variant="primary"
            :size="34"
            :loading="syncing"
            :disabled="!canManage || syncing || syncBlockedReason !== null"
            @click="syncMembers"
          >
            把子组织成员加进来
          </NeumorphismButton>
        </div>
        <p class="ch-set__note">
          <template v-if="syncBlockedReason">{{ syncBlockedReason }}</template>
          <template v-else>
            一次性动作：只加不删，跑完就结束——之后子组织与频道的成员各自演化。
          </template>
        </p>
        <p v-if="syncMessage" class="ch-set__result">{{ syncMessage }}</p>
      </section>

      <!-- 只读 -->
      <section class="ch-set__section">
        <div class="ch-set__section-head">
          <span class="ch-set__section-title">只读频道</span>
        </div>
        <label class="ch-set__toggle">
          <NeumorphismSwitch
            :model-value="current.readonly === true"
            :size="22"
            :disabled="!canManage || togglingReadonly || isDm"
            @update:model-value="toggleReadonly"
          />
          <span class="ch-set__toggle-text">成员能读、不能发言</span>
        </label>
        <p class="ch-set__note">
          适合公告 / 发布说明这类频道。<strong>管理员不受它约束</strong>——否则
          公告发错一条就再也改不掉，只能删消息重发。
        </p>
        <p v-if="isDm" class="ch-set__note">单聊没有只读概念。</p>
      </section>

      <!-- 授权：谁还能看 -->
      <section class="ch-set__section">
        <div class="ch-set__section-head">
          <span class="ch-set__section-title">谁还能看</span>
          <NeumorphismTag v-if="grants.length > 0" variant="info" :size="10" rounded>
            {{ grants.length }}
          </NeumorphismTag>
        </div>

        <p class="ch-set__note">
          除了频道成员，这些主体也被允许访问。授权是<strong>并集</strong>——
          不会减少任何人的权限；撤销时立即生效。
        </p>

        <NeumorphismAlert
          v-if="grantsError"
          type="warning"
          title="看不到授权名单"
          :message="grantsError"
          :closable="false"
        />

        <ul v-else-if="grants.length > 0" class="ch-set__grants">
          <li v-for="grant in grants" :key="`${grant.subject}:${grant.subject_id}:${grant.permission}`" class="ch-set__grant">
            <NeumorphismTag :variant="grant.missing ? 'error' : 'primary'" :size="10" rounded>
              {{ SUBJECT_LABEL[grant.subject] ?? grant.subject }}
            </NeumorphismTag>
            <span class="ch-set__grant-name">{{ grant.subject_name }}</span>
            <NeumorphismTag variant="info" :size="10" rounded>
              {{ PERMISSION_LABEL[grant.permission] ?? grant.permission }}
            </NeumorphismTag>
            <span v-if="grant.missing" class="ch-set__grant-missing">主体已不存在，建议撤销</span>
            <NeumorphismButton
              v-if="canManage"
              variant="ghost"
              shape="square"
              :size="22"
              title="撤销这条授权"
              aria-label="撤销授权"
              @click="revoke(grant)"
            >
              <NeumorphismIcon name="close" size="xs" />
            </NeumorphismButton>
          </li>
        </ul>
        <p v-else-if="!grantsError" class="ch-set__hint">还没有额外授权。</p>

        <div v-if="canManage" class="ch-set__grant-add">
          <NeumorphismSelect
            v-model="grantSubjectPick"
            :size="34"
            :options="subjectOptions"
            placeholder="选择成员 / 子组织 / 用户组"
            aria-label="授权对象"
          />
          <NeumorphismSelect
            v-model="grantPermissionPick"
            :size="34"
            :options="PERMISSION_OPTIONS"
            aria-label="权限档位"
          />
          <NeumorphismButton
            variant="primary"
            :size="34"
            :loading="granting"
            :disabled="grantSubjectPick === '' || granting"
            @click="submitGrant"
          >
            授权
          </NeumorphismButton>
        </div>
      </section>
    </div>
  </NeumorphismModal>
</template>

<style scoped lang="scss">
.ch-set {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
}

.ch-set__meta {
  display: flex;
  align-items: center;
  gap: var(--et-gap-tight);
}

.ch-set__count {
  margin-left: auto;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.ch-set__section {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  padding-top: var(--et-gap-tight);
  border-top: 1px solid var(--nm-shadow-dark);
}

.ch-set__section-head {
  display: flex;
  align-items: baseline;
  gap: var(--et-gap-inline);
}

.ch-set__section-title {
  font-size: var(--nm-font-sm);
  font-weight: 700;
  color: var(--nm-text-secondary);
}

.ch-set__field {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
}

.ch-set__label {
  flex: 0 0 56px;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.ch-set__actions {
  display: flex;
  gap: var(--et-gap-inline);
  margin-top: var(--et-gap-tight);
}

.ch-set__note {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-placeholder);
}

.ch-set__result {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-color-primary, #6b8afd);
}

.ch-set__toggle {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  cursor: pointer;
}

.ch-set__toggle-text {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  user-select: none;
}

.ch-set__grants {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ch-set__grant {
  display: flex;
  align-items: center;
  gap: var(--et-gap-tight);
  padding: 4px 6px;
  border-radius: var(--nm-border-radius-sm);

  &:hover {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }
}

.ch-set__grant-name {
  flex: 1;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ch-set__grant-missing {
  font-size: var(--nm-font-xs);
  color: var(--nm-color-error, #d1534b);
}

.ch-set__grant-add {
  display: flex;
  gap: var(--et-gap-tight);
  margin-top: var(--et-gap-tight);
}

.ch-set__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}
</style>
