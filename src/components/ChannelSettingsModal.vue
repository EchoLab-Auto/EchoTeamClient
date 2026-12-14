<script setup lang="ts">
/**
 * 频道设置：改名 / 改主题 / 归属团队 / 按团队同步成员。
 *
 * ## 为什么需要这个弹窗
 *
 * 在此之前客户端**没有任何频道编辑入口**——用户改不了频道名，也看不到频道
 * 属于哪个团队。而"频道归属团队"这件事只有在频道这一侧设置才自然：用户是在
 * "这个频道该怎么归置"的语境里做决定，不是在"这个团队有哪些频道"里。
 *
 * ## 归属团队只是标签
 *
 * 选了团队**不会**改变谁能看这个频道：私有频道仍然是"谁在成员列表里谁能看"。
 * 唯一的影响是一个**手动触发**的动作——「把团队成员加进来」，只加不删、只跑
 * 一次。这样：
 *
 * - 不会因为"把他拉进团队"就让他读到三个月前的讨论（那是权限扩大）；
 * - 不会因为"把他移出团队"就让他失去这个频道（那是权限缩小）；
 * - 也不存在"团队成员变了、频道成员该跟着变多少"这种没有正确答案的同步。
 */
import { computed, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismSelect,
  NeumorphismTag,
  useToast,
} from '@echolab-auto/ui-frame'
import type { NeumorphismSelectOption } from '@echolab-auto/ui-frame'
import { errorMessage, listTeams, syncChannelTeam, updateChannel } from '../api/http'
import type { Channel, TeamView } from '../api/types'
import { upsertChannel } from '../stores/channels'
import { session } from '../stores/session'

const props = defineProps<{ modelValue: boolean; channel: Channel | null }>()
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const toast = useToast({ maxCount: 3 })

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const canManage = computed(() => {
  const role = session.me?.role
  return role === 'owner' || role === 'admin'
})

/**
 * 本地副本。
 *
 * `props.channel` 是父组件传给我们的那次快照。`updateChannel` 成功后
 * `upsertChannel` 会**替换 store 数组里的元素**，而 props 里那份引用还指着
 * 旧对象——不换成本地副本的话，选完团队弹窗里仍显示"不归属任何团队"，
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

// ─────────────────────────── 归属团队 ───────────────────────────

const teams = ref<TeamView[]>([])
const teamsError = ref('')

async function reloadTeams(): Promise<void> {
  teamsError.value = ''
  try {
    teams.value = await listTeams()
  } catch (cause) {
    teamsError.value = errorMessage(cause)
  }
}

const teamOptions = computed<NeumorphismSelectOption[]>(() => [
  { label: '（不归属任何团队）', value: '' },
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

// ─────────────────────────── 同步成员 ───────────────────────────

const syncing = ref(false)
const syncMessage = ref('')

/**
 * 「把团队成员加进来」是否可用。
 *
 * 三种情况下服务端会明确拒绝，界面上先灰掉并说明原因——省一次必然失败的
 * 往返，也让用户知道**为什么**不行（而不是点了才看到一个错误）。
 */
const syncBlockedReason = computed<string | null>(() => {
  const channel = current.value
  if (channel === null) return null
  if (channel.team_id == null || channel.team_id === '') return '先选一个归属团队'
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
        ? '团队成员已经都在这个频道里了。'
        : `已加入 ${result.added} 人。之后团队与频道的成员各自演化，不会自动同步。`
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
        <p v-else-if="!canManage" class="ch-set__note">改名与改主题需要管理员权限。</p>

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

      <!-- 归属团队 -->
      <section class="ch-set__section">
        <div class="ch-set__section-head">
          <span class="ch-set__section-title">归属团队</span>
        </div>

        <NeumorphismSelect
          :model-value="current.team_id ?? ''"
          :size="34"
          :options="teamOptions"
          :disabled="!canManage || tagging"
          aria-label="频道归属的团队"
          @update:model-value="changeTeam"
        />

        <NeumorphismAlert
          v-if="teamsError"
          type="error"
          title="团队列表加载失败"
          :message="teamsError"
          :closable="false"
        />

        <p class="ch-set__note">
          归属团队只是<strong>标签</strong>：选了它<strong>不会</strong>改变谁能看这个频道。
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
            把团队成员加进来
          </NeumorphismButton>
        </div>
        <p class="ch-set__note">
          <template v-if="syncBlockedReason">{{ syncBlockedReason }}</template>
          <template v-else>
            一次性动作：只加不删，跑完就结束——之后团队与频道的成员各自演化。
          </template>
        </p>
        <p v-if="syncMessage" class="ch-set__result">{{ syncMessage }}</p>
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

.ch-set__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}
</style>
