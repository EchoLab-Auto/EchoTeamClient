<script setup lang="ts">
/**
 * 新建工作区弹窗（M3）。
 *
 * 与新建频道弹窗同一个套路：NeumorphismModal 负责遮罩/焦点/Esc，
 * 宿主只管表单与提交。错误留在弹窗内展示——创建动作的上下文在这里，
 * 用户不需要在弹窗和顶部横幅之间来回看。
 *
 * 两个出口刻意分开：
 * - 「仅创建」：只建，不切换（服务端建完不会自动签发新令牌）；
 * - 「创建并进入」：建完立刻 `workspace.switchTo()`，会整页刷新进入新工作区。
 *   把"要不要换世界"的决定权交给用户，而不是建完就把人踢走。
 */

import { computed, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismInput,
  NeumorphismModal,
  useToast,
} from '@echolab-auto/ui-frame'
import { errorMessage } from '../api/http'
import type { Workspace } from '../api/types'
import { create, switchTo } from '../stores/workspace'

const props = defineProps<{ modelValue: boolean }>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'created', workspace: Workspace): void
}>()

const toast = useToast({ maxCount: 4 })

const name = ref('')
const error = ref('')
const submitting = ref(false)
/** 'create' | 'enter'：两个按钮共用一套提交逻辑，只差最后一步 */
const pendingMode = ref<'create' | 'enter'>('create')

const open = computed({
  get: () => props.modelValue,
  set: value => emit('update:modelValue', value),
})

watch(
  () => props.modelValue,
  isOpen => {
    if (!isOpen) return
    // 每次打开都是干净表单：残留上一次的名字会让人以为已经填过
    name.value = ''
    error.value = ''
    submitting.value = false
    pendingMode.value = 'create'
  }
)

async function submit(mode: 'create' | 'enter'): Promise<void> {
  if (submitting.value) return
  error.value = ''
  const workspaceName = name.value.trim()
  if (workspaceName === '') {
    error.value = '请输入工作区名称'
    return
  }

  submitting.value = true
  pendingMode.value = mode
  try {
    const workspace = await create(workspaceName)
    emit('created', workspace)
    toast.addToast({ message: `工作区「${workspace.name}」已创建`, type: 'success' })
    if (mode === 'enter') {
      // 切过去会整页刷新（取舍见 stores/workspace.ts 文件头）
      await switchTo(workspace.id)
      return
    }
    open.value = false
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <NeumorphismModal
    v-model="open"
    title="新建工作区"
    :size="440"
    :mask-closable="false"
    :footer="true"
  >
    <div class="new-workspace">
      <p class="new-workspace__hint">
        新工作区是一个独立的世界：频道、成员、消息、Agent 都与当前工作区无关。
        创建后你会成为它的所有者。
      </p>

      <NeumorphismInput
        v-model="name"
        label="工作区名称"
        placeholder="例如 星环设计组"
        :size="40"
        :maxlength="64"
        @enter="submit('create')"
      />

      <NeumorphismAlert
        v-if="error"
        type="error"
        title="创建失败"
        :message="error"
        :closable="false"
      />
    </div>

    <template #footer>
      <div class="new-workspace__footer">
        <NeumorphismButton :size="34" variant="ghost" :disabled="submitting" @click="open = false">
          取消
        </NeumorphismButton>
        <NeumorphismButton
          :size="34"
          variant="raised"
          :loading="submitting && pendingMode === 'create'"
          :disabled="submitting"
          @click="submit('create')"
        >
          仅创建
        </NeumorphismButton>
        <NeumorphismButton
          :size="34"
          variant="primary"
          :loading="submitting && pendingMode === 'enter'"
          :disabled="submitting"
          @click="submit('enter')"
        >
          创建并进入
        </NeumorphismButton>
      </div>
    </template>
  </NeumorphismModal>
</template>

<style scoped lang="scss">
.new-workspace {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
}

.new-workspace__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-secondary);
}

.new-workspace__footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
}
</style>
