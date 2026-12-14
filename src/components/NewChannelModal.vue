<script setup lang="ts">
/**
 * 新建频道弹窗。
 *
 * 用 ui-frame 的 NeumorphismModal（遮罩/焦点陷阱/Esc 关闭都由组件负责），
 * 宿主只管表单内容。错误提示放在弹窗内而不是全局横幅：创建动作的上下文
 * 就在这个弹窗里，用户不需要在两个地方之间来回看。
 */
import { computed, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismAvatar,
  NeumorphismButton,
  NeumorphismCheckbox,
  NeumorphismInput,
  NeumorphismModal,
  useToast,
} from '@echolab-auto/ui-frame'
import type { Channel, ChannelKind, Member } from '../api/types'
import { createChannel } from '../api/http'
import { errorMessage } from '../api/http'
import { channelState } from '../stores/channels'
import { distributeChannelKey, e2eeState } from '../stores/e2ee'
import { session } from '../stores/session'
import { initialsOf } from '../utils/format'

const props = defineProps<{ modelValue: boolean }>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'created', channel: Channel): void
}>()

const toast = useToast({ maxCount: 4 })

const name = ref('')
const topic = ref('')
const kind = ref<ChannelKind>('public')
/** M4：加密频道（只允许私有/单聊；创建后要为每个成员分发密钥信封）。 */
const encrypted = ref(false)
const selectedMemberIds = ref<string[]>([])
const error = ref('')
const submitting = ref(false)

const open = computed({
  get: () => props.modelValue,
  set: value => emit('update:modelValue', value),
})

/** 可选成员 = 工作区里除自己以外的所有人（含 Agent）。 */
const candidates = computed<Member[]>(() =>
  channelState.members.filter(member => member.id !== session.me?.id)
)

watch(
  () => props.modelValue,
  isOpen => {
    if (!isOpen) return
    // 每次打开都是干净的表单：残留上一次的输入会让人误以为已经填过
    name.value = ''
    topic.value = ''
    kind.value = 'public'
    encrypted.value = false
    selectedMemberIds.value = []
    error.value = ''
    submitting.value = false
  }
)

function toggleMember(memberId: string, checked: boolean): void {
  if (checked) {
    if (!selectedMemberIds.value.includes(memberId)) {
      selectedMemberIds.value = [...selectedMemberIds.value, memberId]
    }
  } else {
    selectedMemberIds.value = selectedMemberIds.value.filter(id => id !== memberId)
  }
}

async function submit(): Promise<void> {
  if (submitting.value) return
  error.value = ''
  const channelName = name.value.trim()
  if (channelName === '') {
    error.value = '请输入频道名称'
    return
  }
  const me = session.me
  if (me === null) {
    error.value = '登录状态已失效，请重新登录'
    return
  }

  submitting.value = true
  try {
    const channel = await createChannel({
      name: channelName,
      topic: topic.value.trim(),
      kind: kind.value,
      encrypted: encrypted.value,
      // 服务端会自动补齐发起人，但显式带上自己更直观
      member_ids: [me.id, ...selectedMemberIds.value],
    })
    // 加密频道：创建后立刻生成频道密钥并给每个成员写入信封。
    // 这一步失败不算创建失败（频道已经存在），但要明确告知——否则用户以为
    // 加密生效了，实际没人拿得到密钥。
    if (channel.encrypted) {
      const entry = await distributeChannelKey(channel, me.id, channel.member_ids)
      if (entry === null) {
        error.value = e2eeState.error === '' ? '密钥分发失败' : `密钥分发失败：${e2eeState.error}`
        toast.addToast({ message: `频道已创建，但密钥分发失败`, type: 'error' })
      }
    }
    toast.addToast({ message: `频道「${channel.name}」已创建`, type: 'success' })
    emit('created', channel)
    open.value = false
  } catch (cause) {
    // 服务端 {code,message} 的 message 原样展示
    error.value = errorMessage(cause)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <NeumorphismModal
    v-model="open"
    title="新建频道"
    :size="480"
    :mask-closable="false"
    :footer="true"
  >
    <div class="new-channel">
      <NeumorphismInput
        v-model="name"
        label="频道名称"
        placeholder="例如 product-design"
        :size="40"
        :maxlength="48"
      />
      <NeumorphismInput
        v-model="topic"
        label="主题（可选）"
        placeholder="这个频道用来讨论什么？"
        :size="40"
        :maxlength="120"
      />

      <div class="new-channel__kind">
        <span class="new-channel__label">类型</span>
        <div class="new-channel__kind-buttons">
          <NeumorphismButton
            :pressed="kind === 'public'"
            :size="30"
            variant="ghost"
            @click="kind = 'public'"
          >
            公开频道
          </NeumorphismButton>
          <NeumorphismButton
            :pressed="kind === 'private'"
            :size="30"
            variant="ghost"
            @click="kind = 'private'"
          >
            私有频道
          </NeumorphismButton>
        </div>
        <span class="new-channel__hint">
          {{ kind === 'public' ? '工作区所有成员可见' : '仅被邀请的成员可见' }}
          <br />
          <span v-if="kind === 'private'" class="new-channel__encrypted">
            <NeumorphismSwitch v-model="encrypted" :size="12" />
            端到端加密（服务端读不到正文；Agent 无法加入）
          </span>
        </span>
      </div>

      <div class="new-channel__members">
        <span class="new-channel__label">邀请成员（可选 {{ candidates.length }} 人）</span>
        <div class="new-channel__member-list">
          <div
            v-for="member in candidates"
            :key="member.id"
            class="member-option"
            :class="{ 'member-option--checked': selectedMemberIds.includes(member.id) }"
            @click="toggleMember(member.id, !selectedMemberIds.includes(member.id))"
          >
            <!-- Checkbox 根节点是 label：套在可点击行里时用 click.stop 避免"行 + 控件"各触发一次 -->
            <span class="member-option__check" @click.stop>
              <NeumorphismCheckbox
                :model-value="selectedMemberIds.includes(member.id)"
                :size="14"
                @update:model-value="toggleMember(member.id, $event)"
              />
            </span>
            <NeumorphismAvatar :initials="initialsOf(member.display_name)" :size="22" shape="circle" />
            <span class="member-option__name">{{ member.display_name }}</span>
            <span class="member-option__username">@{{ member.username }}</span>
            <span v-if="member.kind === 'agent'" class="member-option__agent">Agent</span>
          </div>
          <p v-if="candidates.length === 0" class="new-channel__empty">工作区里还没有其他成员</p>
        </div>
      </div>

      <NeumorphismAlert v-if="error" type="error" title="创建失败" :message="error" :closable="false" />
    </div>

    <template #footer>
      <div class="new-channel__footer">
        <NeumorphismButton :size="34" variant="ghost" :disabled="submitting" @click="open = false">
          取消
        </NeumorphismButton>
        <NeumorphismButton
          :size="34"
          variant="primary"
          :loading="submitting"
          :disabled="submitting"
          @click="submit()"
        >
          创建
        </NeumorphismButton>
      </div>
    </template>
  </NeumorphismModal>
</template>

<style scoped lang="scss">
.new-channel {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
}

.new-channel__label {
  display: block;
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-secondary);
  margin-bottom: var(--et-gap-inline);
}

.new-channel__kind {
  display: flex;
  flex-direction: column;
}

.new-channel__kind-buttons {
  display: flex;
  gap: var(--et-gap-inline);
}

.new-channel__hint {
  margin-top: var(--et-gap-tight);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.new-channel__members {
  display: flex;
  flex-direction: column;
}

.new-channel__member-list {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  max-height: 220px;
  overflow-y: auto;
  padding: var(--et-pad-gutter);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-chat-sunk-bg);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
  scrollbar-width: thin;
}

.member-option {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row);
  border-radius: var(--nm-border-radius-sm);
  cursor: pointer;

  &--checked {
    background-color: var(--nm-chat-user-bg);
  }
}

.member-option__name {
  font-size: var(--nm-font-sm);
  color: var(--nm-text-primary);
}

.member-option__username {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-family: var(--nm-font-mono);
}

.member-option__agent {
  margin-left: auto;
  font-size: var(--nm-font-xs);
  padding: 1px var(--et-pad-row);
  border-radius: var(--nm-border-radius-full);
  color: var(--nm-accent-text);
  border: 1px solid var(--nm-accent-text);
}

.new-channel__empty {
  margin: 0;
  padding: var(--et-pad-row);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.new-channel__footer {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
  width: 100%;
}
</style>
