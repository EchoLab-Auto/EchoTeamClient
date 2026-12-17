<script setup lang="ts">
/**
 * 编辑消息正文。
 *
 * ## 为什么提交时要"原样带回非 text 块"
 *
 * 服务端 `PATCH /api/messages/{id}` 的语义是**整份 blocks 替换**
 * （`store.replace_blocks` 直接覆盖整个块数组，不是"改第 i 块"）。
 * 如果这里只提交 `[{type:'text', text:新正文}]`，一条 Agent 消息里原本的
 * `reasoning`（思考过程）与 `tool`（工具调用及输出）块就会被永久抹掉——
 * 这些块虽然不在聊天界面展示（见 messages.ts 的 visibleBlocks），仍是消息数据
 * 的一部分，不能因为一次编辑就丢掉。
 *
 * 所以保存时的做法是：
 * 1. 把新正文写进**第一个 text 块的位置**（保持正文在块序列里的原始位置，
 *    这样"正文 → 思考 → 工具"的阅读顺序不会被打乱）；
 * 2. 其余非 text 块逐字节原样保留（同一个对象引用即可，不做任何加工）；
 * 3. 额外的 text 块（理论上一条消息只有一个）合并进新正文，因为它们无法在
 *    单个 textarea 里分别编辑；
 * 4. 原本就没有 text 块（例如只有 reasoning/tool 的 Agent 消息）时，
 *    把新正文插到最前面。
 */
import { computed, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismModal,
  NeumorphismTextarea,
  useToast,
} from '@echolab-auto/ui-frame'
import { editMessage, errorMessage } from '../api/http'
import type { Block, Message } from '../api/types'
import { upsertMessage } from '../stores/messages'

const props = defineProps<{
  modelValue: boolean
  /** 正在编辑的消息；关闭时可能为 null */
  message: Message | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'saved', message: Message): void
}>()

const toast = useToast({ maxCount: 4 })

const draft = ref('')
const error = ref('')
const saving = ref(false)

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

/** 把消息里的所有 text 块拼成一段可编辑文本（多块时用空行分隔，保留可读性）。 */
function editableTextOf(message: Message | null): string {
  if (message === null) return ''
  return message.blocks
    .filter((block): block is Extract<Block, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n\n')
}

/** 消息里非 text 块的数量：给用户一句"这些东西会保留"的提示。 */
const preservedCount = computed(() => {
  const message = props.message
  if (message === null) return 0
  return message.blocks.filter(block => block.type !== 'text').length
})

watch(
  () => props.modelValue,
  isOpen => {
    if (!isOpen) return
    // 每次打开都用消息当前内容重置草稿：上一次编辑中途取消的残留不能带进来
    draft.value = editableTextOf(props.message)
    error.value = ''
    saving.value = false
  }
)

/**
 * 组装提交用的块数组（见文件头注释：服务端是整份替换）。
 */
function buildBlocks(message: Message, text: string): Block[] {
  const blocks: Block[] = []
  let placed = false
  for (const block of message.blocks) {
    if (block.type !== 'text') {
      // 非 text 块：原样保留（reasoning / tool / notice / attachment / encrypted）
      blocks.push(block)
      continue
    }
    if (!placed) {
      blocks.push({ type: 'text', text })
      placed = true
    }
    // 其余 text 块被合并进上面这一块，跳过
  }
  if (!placed) blocks.unshift({ type: 'text', text })
  return blocks
}

async function submit(): Promise<void> {
  const message = props.message
  if (message === null || saving.value) return
  const text = draft.value.trim()
  error.value = ''
  if (text === '') {
    error.value = '消息正文不能为空'
    return
  }
  saving.value = true
  try {
    const updated = await editMessage(message.id, buildBlocks(message, text))
    // 服务端会广播 message_updated；先落一份让编辑结果立刻可见
    upsertMessage(updated)
    toast.addToast({ message: '消息已更新', type: 'success' })
    emit('saved', updated)
    open.value = false
  } catch (cause) {
    // 服务端 {code,message}：弹窗内展示（上下文就在这个弹窗里）
    error.value = errorMessage(cause)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <NeumorphismModal
    v-model="open"
    title="编辑消息"
    :size="520"
    :mask-closable="false"
    :footer="false"
  >
    <div class="edit-message">
      <NeumorphismTextarea
        v-model="draft"
        label="正文"
        :rows="6"
        :auto-resize="true"
        :maxlength="8000"
        show-count
        placeholder="修改这条消息的正文…"
      />

      <p v-if="preservedCount > 0" class="edit-message__hint">
        这条消息里还有 {{ preservedCount }} 个非文本块（附件 / 系统提示 / Agent 内部过程记录），
        保存时会原样保留，不会被这次编辑覆盖。
      </p>

      <NeumorphismAlert
        v-if="error"
        type="error"
        title="保存失败"
        :message="error"
        :closable="false"
      />

      <div class="edit-message__actions">
        <NeumorphismButton variant="ghost" :size="36" @click="open = false">取消</NeumorphismButton>
        <NeumorphismButton variant="primary" :size="36" :loading="saving" :disabled="saving" @click="submit">
          保存
        </NeumorphismButton>
      </div>
    </div>
  </NeumorphismModal>
</template>

<style scoped lang="scss">
.edit-message {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.edit-message__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  color: var(--nm-text-placeholder);
}

.edit-message__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--et-gap-inline);
  margin-top: var(--et-gap-inline);
}
</style>
