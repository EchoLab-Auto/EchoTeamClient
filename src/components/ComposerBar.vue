<script setup lang="ts">
/**
 * 输入区：ChatComposer（ui-frame 原子）+ @ 补全 + 附件上传 + 回复目标 + 乐观发送。
 *
 * Enter 发送 / Shift+Enter 换行 / IME 安全由 ChatComposer 内的 useChatInput 处理，
 * 这里不重复实现键盘协议。唯一需要"抢键"的场景是补全列表打开时：
 * 用 window 捕获阶段拦截 Arrow/Enter/Tab/Esc，否则 Enter 会先被
 * ChatComposer 当成"发送"。捕获阶段的 listener 比组件内部的冒泡 listener 更早执行，
 * 所以 stopPropagation 能可靠地阻止发送。
 *
 * 附件为什么"选完就上传、发送只带块"：
 * 上传是慢操作（要过配额、sha256、落盘），发送要快且原子（服务端要分配 seq）。
 * 两段式让用户可以在文件传输期间继续打字；发送时只把已上传成功的
 * `{type:'attachment'}` 块塞进 blocks，失败/未完成的上传不会把消息发成半成品。
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismSpinner,
  useToast,
} from '@echolab-auto/ui-frame'
import { ChatComposer } from '@echolab-auto/ui-frame/chat'
import { deleteAttachment, errorMessage, uploadAttachment } from '../api/http'
import type { AttachmentBlock, Block, Channel, Member } from '../api/types'
import { realtime } from '../api/ws'
import { currentChannel, membersOfChannel, channelState } from '../stores/channels'
import { e2eeAvailable, encryptBlocks } from '../stores/e2ee'
import {
  addLocalMessage,
  clearReplyTo,
  lastStreamingMessage,
  markSendFailed,
  messageUi,
  newClientMsgId,
} from '../stores/messages'
import { session } from '../stores/session'
import { formatBytes } from '../utils/format'
import MentionSuggest from './MentionSuggest.vue'

const props = defineProps<{ connected: boolean }>()

const emit = defineEmits<{
  /** 交给 AppShell 统一用顶部横幅展示（保持错误展示只有一个出口） */
  (e: 'error', message: string): void
}>()

const toast = useToast({ maxCount: 4 })

/**
 * 移动端判据：与 AppShell / app.scss 的 768px 断点保持一致。
 *
 * 只用来做两件与排布有关的事：把 textarea 初始行数从 3 降到 1（手机上
 * 一行就够高，内容多了 autoResize 自己会长），以及换一句更短的占位文案。
 * 视觉层的移动端覆盖全部在样式层的 `@media (max-width: 768px)` 里，桌面端
 * （>768px）isMobile 恒为 false，渲染与改造前完全一致。
 */
const MOBILE_BREAKPOINT = '(max-width: 768px)'
const mobileQuery = window.matchMedia(MOBILE_BREAKPOINT)
const isMobile = ref(mobileQuery.matches)

function syncMobile(event: MediaQueryListEvent): void {
  isMobile.value = event.matches
}

const input = ref('')
const rootRef = ref<HTMLElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)
const activeIndex = ref(0)
/** Esc 只关闭当前这次补全，不删除已输入的 `@`；再次输入会重新打开 */
const dismissed = ref(false)

/**
 * 取"光标前的 @ 查询词"。
 * 只要最后一个 `@` 之后没有空白，就认为是正在补全；一旦出现空白（说明
 * 要么已经选了人，要么是普通正文），列表自动收起。
 */
const mentionQuery = computed<string | null>(() => {
  const text = input.value
  const at = text.lastIndexOf('@')
  if (at < 0) return null
  const tail = text.slice(at + 1)
  if (tail.length > 24) return null
  if (/\s/.test(tail)) return null
  return tail
})

const mentionCandidates = computed<Member[]>(() => {
  const query = mentionQuery.value
  if (query === null) return []
  const lowered = query.toLowerCase()
  const channel: Channel | null = currentChannel.value
  const pool = channel === null ? channelState.members : membersOfChannel(channel)
  return pool
    .filter(
      member =>
        member.username.toLowerCase().includes(lowered) ||
        member.display_name.toLowerCase().includes(lowered)
    )
    .slice(0, 8)
})

const mentionVisible = computed(() => !dismissed.value && mentionCandidates.value.length > 0)

watch(mentionQuery, () => {
  activeIndex.value = 0
  dismissed.value = false
})

function focusComposer(): void {
  const textarea = rootRef.value?.querySelector('textarea')
  if (textarea instanceof HTMLTextAreaElement) textarea.focus()
}

function pickMember(member: Member): void {
  const at = input.value.lastIndexOf('@')
  if (at < 0) return
  // 用 username 而不是 display_name：服务端按 @username 解析唤醒，
  // 显示名里可能有空格，插入后协议无法识别。
  input.value = `${input.value.slice(0, at)}@${member.username} `
  dismissed.value = true
  focusComposer()
}

function onKeydownCapture(event: KeyboardEvent): void {
  if (!mentionVisible.value) return
  // 中文输入法组合中的 Enter 是"上屏"，不能用来选人/发送
  if (event.isComposing) return

  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      event.stopPropagation()
      activeIndex.value = (activeIndex.value + 1) % mentionCandidates.value.length
      break
    case 'ArrowUp':
      event.preventDefault()
      event.stopPropagation()
      activeIndex.value =
        (activeIndex.value - 1 + mentionCandidates.value.length) % mentionCandidates.value.length
      break
    case 'Enter':
    case 'Tab': {
      const member = mentionCandidates.value[activeIndex.value]
      if (member !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        pickMember(member)
      }
      break
    }
    case 'Escape':
      event.preventDefault()
      event.stopPropagation()
      dismissed.value = true
      break
    default:
      break
  }
}

onMounted(() => {
  // 捕获阶段：早于 ChatComposer 内部的 keydown 冒泡处理
  window.addEventListener('keydown', onKeydownCapture, true)
  mobileQuery.addEventListener('change', syncMobile)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydownCapture, true)
  mobileQuery.removeEventListener('change', syncMobile)
})

let lastTypingAt = 0

// 输入中提示：客户端节流到 3s 一次（协议 §2 的约定），避免每敲一个字都发帧
watch(input, value => {
  if (value === '') return
  const channel = currentChannel.value
  if (channel === null) return
  const now = Date.now()
  if (now - lastTypingAt < 3000) return
  lastTypingAt = now
  realtime.send({ type: 'typing', channel_id: channel.id })
})

// ─────────────────────────── 回复目标 ───────────────────────────

const replyTo = computed(() => messageUi.replyTo)

// 切频道时清掉回复目标：回复条指向的是"另一个频道里的那条消息"，
// 留着会让用户把回复错发到新频道（服务端也不会校验 reply_to 的频道）。
watch(
  () => channelState.currentChannelId,
  () => clearReplyTo()
)

// ─────────────────────────── 附件 ───────────────────────────

interface PendingAttachment {
  /** 本地 key：文件名会重复，不能拿来当 v-for key */
  key: string
  name: string
  uploading: boolean
  /** 上传成功后的块；null = 还没好 */
  block: AttachmentBlock | null
  /** 服务端附件 id：移除时要顺手删掉，不占配额 */
  attachmentId: string | null
  size: number
}

const pending = ref<PendingAttachment[]>([])
const totalSize = computed(() => pending.value.reduce((sum, item) => sum + item.size, 0))

function openFilePicker(): void {
  if (currentChannel.value === null) {
    emit('error', '请先选择一个频道')
    return
  }
  fileInputRef.value?.click()
}

function onFileChange(event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  const files = target.files
  if (files !== null) {
    for (const file of Array.from(files)) void uploadFile(file)
  }
  // 清空 value：连续选同一个文件也要能触发 change
  target.value = ''
}

/**
 * 单个文件的上传流程。
 *
 * 用 reactive 包一层再入数组：Vue 3 的 ref 数组只会代理"通过数组访问"的那次读取，
 * 直接改裸对象不会触发更新——上传完成的状态必须能驱动 UI 从 Spinner 变成附件块。
 */
async function uploadFile(file: File): Promise<void> {
  const channel = currentChannel.value
  if (channel === null) {
    emit('error', '请先选择一个频道')
    return
  }
  const item = reactive<PendingAttachment>({
    key: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name,
    uploading: true,
    block: null,
    attachmentId: null,
    size: file.size,
  })
  pending.value = [...pending.value, item]
  try {
    const result = await uploadAttachment(file, channel.id)
    item.block = {
      type: 'attachment',
      // 用服务端返回的文件名/URL：它会做重名消歧，本地名只是"我选的那个"
      name: result.attachment.filename,
      url: result.url,
      mime: result.attachment.mime,
      size: result.attachment.size,
    }
    item.attachmentId = result.attachment.id
    item.size = result.attachment.size
  } catch (cause) {
    // 失败即移除占位：留在列表里会让人以为"再点一次发送就行"
    pending.value = pending.value.filter(entry => entry.key !== item.key)
    // 服务端 {code,message} 的 message 原样展示
    toast.addToast({ message: errorMessage(cause), type: 'error' })
  } finally {
    item.uploading = false
  }
}

function removeAttachment(item: PendingAttachment): void {
  pending.value = pending.value.filter(entry => entry.key !== item.key)
  // 已上传但决定不发：删掉服务端副本（失败无所谓，配额会在清理任务里回收）
  if (item.attachmentId !== null) {
    void deleteAttachment(item.attachmentId).catch(() => {
      /* 附件清理不是关键路径，静默失败 */
    })
  }
}

/** 粘贴图片走与选文件同一条路径：剪贴板里的图片是 File 对象。 */
function handlePaste(event: ClipboardEvent): void {
  const files = event.clipboardData?.files
  if (files === undefined || files.length === 0) return
  const images = Array.from(files).filter(file => file.type.startsWith('image/'))
  if (images.length === 0) return
  // 阻止默认行为，否则浏览器会把图片以文件路径的形式塞进输入框
  event.preventDefault()
  for (const file of images) void uploadFile(file)
}

// ─────────────────────────── 发送 / 取消 ───────────────────────────

async function handleSend(text: string): Promise<void> {
  const channel = currentChannel.value
  const me = session.me
  if (channel === null) {
    emit('error', '请先选择一个频道')
    return
  }
  if (me === null) {
    emit('error', '登录状态已失效，请重新登录')
    return
  }
  if (pending.value.some(item => item.uploading)) {
    emit('error', '还有附件正在上传，请稍候再发送')
    return
  }

  const attachments = pending.value
    .map(item => item.block)
    .filter((block): block is AttachmentBlock => block !== null)
  const body = text.trim()
  if (body === '' && attachments.length === 0) return

  // blocks 是权威内容：正文在前、附件在后，和渲染顺序一致
  const blocks: Block[] = []
  if (body !== '') blocks.push({ type: 'text', text: body })
  blocks.push(...attachments)

  const replyTarget = messageUi.replyTo?.messageId ?? null
  const clientMsgId = newClientMsgId()

  // 加密频道：正文必须换成密文块再发，否则服务端会直接 400
  // （它拒绝在加密频道里出现明文——这是防"以为加密了其实没加"的硬约束）
  let outgoingBlocks = blocks
  let outgoingText: string | undefined = body === '' ? undefined : body
  if (channel.encrypted) {
    if (!e2eeAvailable()) {
      emit('error', '当前环境不支持端到端加密（需要 HTTPS 或 localhost）')
      return
    }
    try {
      outgoingBlocks = await encryptBlocks(channel, me.id, blocks)
      // 明文绝不能再带 text 字段
      outgoingText = undefined
    } catch (cause) {
      emit('error', cause instanceof Error ? cause.message : '加密失败，消息未发送')
      return
    }
  }

  // 乐观插入用**加密后**的块：本地显示必须与服务端收到的完全一致，
  // 否则"自己发的是明文、刷新后变密文"会让人以为消息坏了。
  addLocalMessage({
    channelId: channel.id,
    senderId: me.id,
    text: channel.encrypted ? '' : body,
    blocks: outgoingBlocks,
    clientMsgId,
    replyTo: replyTarget,
  })

  const sent = realtime.send({
    type: 'send',
    channel_id: channel.id,
    // 有块就以块为准（服务端 blocks_from_input 也是这个优先级）；只发纯文本时省掉空 blocks
    blocks: outgoingBlocks,
    text: outgoingText,
    reply_to: replyTarget,
    client_msg_id: clientMsgId,
  })
  if (!sent) {
    markSendFailed(clientMsgId)
    emit('error', '实时连接未建立，这条消息没有发出去')
  }

  input.value = ''
  dismissed.value = true
  pending.value = []
  clearReplyTo()
}

/** 停止：只取消当前频道最后一条还在流式生成的消息。 */
function handleCancel(): void {
  const channel = currentChannel.value
  if (channel === null) return
  const target = lastStreamingMessage(channel.id)
  if (target === undefined) {
    emit('error', '当前没有正在生成的消息可以取消')
    return
  }
  if (!realtime.send({ type: 'cancel', message_id: target.id })) {
    emit('error', '实时连接未建立，无法取消')
  }
}

/**
 * 当前频道是否有消息正在流式生成。
 *
 * 决定「停止」按钮存不存在：原来 `ChatComposer` 的 `cancelable` 让「取消任务」
 * 常驻在输入框上方，而没有生成任务时点它只会弹一句错误——一个 90% 时间都是
 * 噪音的按钮。改成按需出现，它就从"常驻占位"变成"生成中才有意义"的上下文操作。
 */
const hasStreaming = computed(() => {
  const channel = currentChannel.value
  if (channel === null) return false
  return lastStreamingMessage(channel.id) !== undefined
})

const placeholder = computed(() => {
  if (!props.connected) return '正在连接实时通道…'
  if (replyTo.value !== null) return `回复 ${replyTo.value.senderName}…`
  // 手机输入槽只有一行的宽度：原来的长提示（含键盘说明）会在第一行就被裁掉，
  // 换成系统输入框式的短占位；@ 提及、粘贴图片等能力不受影响。
  if (isMobile.value) return '输入消息…'
  return '输入消息，Enter 发送，Shift+Enter 换行；@ 可提及成员，可粘贴图片'
})
</script>

<template>
  <!--
    输入区不再是一张"浮起的卡片"：外层这层壳没有底色、圆角与阴影，背景直接
    透出主栏那口凹陷井的井底——与消息区是同一片（见 AppShell 的 .shell__main）。
    视觉上的"框"只有里面那块新拟物圆角矩形：文字槽本身（见样式层的桌面块）。
  -->
  <div class="composer-card">
    <div ref="rootRef" class="composer-bar" @paste="handlePaste">
      <MentionSuggest
        v-if="mentionVisible"
        class="composer-bar__mention"
        :members="mentionCandidates"
        :active-index="activeIndex"
        @pick="pickMember"
      />

      <!-- 回复目标：一条细条 + 取消按钮，明确"这条消息会挂在谁下面" -->
      <div v-if="replyTo" class="composer-bar__reply">
        <NeumorphismIcon name="arrow-left" size="xs" />
        <span class="composer-bar__reply-label">回复 {{ replyTo.senderName }}</span>
        <span class="composer-bar__reply-preview">{{ replyTo.preview }}</span>
        <NeumorphismButton
          class="composer-bar__reply-close"
          variant="ghost"
          shape="square"
          :size="20"
          title="取消回复"
          aria-label="取消回复"
          @click="clearReplyTo()"
        >
          <NeumorphismIcon name="close" size="xs" />
        </NeumorphismButton>
      </div>

      <!-- 待发送附件：上传中显示 Spinner，完成后显示大小，可单独移除 -->
      <div v-if="pending.length > 0" class="composer-bar__attachments">
        <span class="composer-bar__attachments-summary">
          附件 {{ pending.length }} 个<template v-if="totalSize > 0"> · {{ formatBytes(totalSize) }}</template>
        </span>
        <span v-for="item in pending" :key="item.key" class="attachment-chip">
          <NeumorphismSpinner v-if="item.uploading" :size="12" />
          <NeumorphismIcon v-else name="file" size="xs" />
          <span class="attachment-chip__name">{{ item.name }}</span>
          <NeumorphismButton
            class="attachment-chip__remove"
            variant="ghost"
            shape="square"
            :size="18"
            :title="`移除 ${item.name}`"
            :aria-label="`移除 ${item.name}`"
            @click="removeAttachment(item)"
          >
            <NeumorphismIcon name="close" size="xs" />
          </NeumorphismButton>
        </span>
      </div>

      <input ref="fileInputRef" type="file" class="composer-bar__file" multiple @change="onFileChange" />

      <!--
        附件 / 停止 / 发送三个按钮全部收进 `actions` 插槽：它们与输入槽同属
        一个 flex 行（`align-items: flex-end`），于是**底边严格在同一条线**上，
        高度也统一为 44px。

        这正是"对话框附近不整齐"的根因：改造前附件按钮在 ComposerBar 的外层
        row 里，发送按钮在 ChatComposer 的内层 padding 里，两者底边实测相差
        16px；而"取消任务"还常驻在输入框上方 35px 高处，谁也对不齐。现在前者
        合进同一行，后者改成生成中才出现的「停止」。
      -->
      <ChatComposer
        v-model="input"
        class="composer-bar__input"
        :disabled="!connected"
        :placeholder="placeholder"
        :rows="isMobile ? 1 : 3"
        @send="handleSend"
      >
        <template #actions="{ submit, canSubmit }">
          <NeumorphismButton
            v-if="hasStreaming"
            class="composer-bar__stop"
            variant="raised"
            shape="square"
            :size="44"
            title="停止生成"
            aria-label="停止生成"
            @click="handleCancel"
          >
            <NeumorphismIcon name="close" size="sm" />
          </NeumorphismButton>
          <NeumorphismButton
            class="composer-bar__attach"
            variant="raised"
            shape="square"
            :size="44"
            title="添加附件"
            aria-label="添加附件"
            :disabled="!connected"
            @click="openFilePicker"
          >
            <NeumorphismIcon name="file" size="sm" />
          </NeumorphismButton>
          <NeumorphismButton
            class="composer-bar__send"
            variant="primary"
            shape="pill"
            :disabled="!connected || !canSubmit"
            @click="submit"
          >
            发送
          </NeumorphismButton>
        </template>
      </ChatComposer>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../styles/mobile-relief' as relief;
// 输入区的外层：只是一个布局盒子，没有底、没有圆角、没有阴影——背景直接
// 透出主栏那口凹陷井（见 AppShell .shell__main），与消息区相连。
// 外边距：左右与消息列同一条竖线（12px）；上沿 8px 挨着消息流的井底、
// 下沿 12px 与消息列的内边距同档。
.composer-card {
  flex: none;
  margin: var(--et-gap-inline) var(--et-pad-panel) var(--et-pad-panel);
}

/*
 * 宽屏：输入卡片跟随消息列同宽居中（阈值与 AppShell 的宽屏块一致）。
 * 宽度上限取 --et-content-max，正好等于消息列的内容宽——两者的左右边
 * 会落在同一条竖线上。
 *
 * 必须写在 .composer-card 之后：同特异性下 `margin-inline: auto` 要压过
 * 上面简写里的左右 12px（写在前面会被覆盖，等于没写）。
 */
@media (min-width: 1584px) {
  .composer-card {
    /*
     * 必须同时给 width：`.shell__main` 是 flex 列容器（align-items: stretch），
     * 而 **任一侧 margin 为 auto 时 stretch 就不生效了**——只写 max-width 的话
     * 卡片会缩到内容宽（实测 348px），不是 1000。
     */
    width: var(--et-content-max);
    max-width: 100%;
    margin-inline: auto;
  }
}

// 输入区的内层：回复条 / 附件条 / 输入框自上而下，块间距与消息流同节奏。
// 不再有自己的 padding —— 输入框的内边距在文字槽自己身上（.nm-textarea__field
// 的 --nm-field-* 刻度），这样圆角矩形能顶到与消息气泡同一条竖线（12px）上。
.composer-bar {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  padding: 0;
}

// ChatComposer 自带 padding（10/16/16）→ 清零：桌面端输入框的内边距来自
// textarea 自身（.nm-textarea__field 的 --nm-field-* 刻度），手机端见文件末尾。
// 特异性 (0,2,0) 压过组件自身的 (0,1,0)。
.composer-bar .composer-bar__input {
  padding: 0;
}

/*
 * 桌面：输入框（写字的那个槽）= 一块凸起的新拟物圆角矩形。
 *
 * 底色取 surface-raised + 双向柔影 —— 与 0.3.12 的消息气泡同一套配方。
 * 它直接坐在主栏那口凹陷井上（背景与消息区同一片，见 AppShell .shell__main），
 * 外层不再有卡片：输入框以外的地方全是对话区的背景，读不出第二条边。
 * 只在 ≥769px 生效 —— 手机端是贴底的输入条（见文件末尾的 mobile 块）。
 */
@media (min-width: 769px) {
  // 静置 / 悬停 / 按下 / 聚焦 都保持同一块面：不再有内嵌的细描边与聚焦外环
  .composer-bar .composer-bar__input :deep(.nm-textarea),
  .composer-bar .composer-bar__input :deep(.nm-textarea:hover),
  .composer-bar .composer-bar__input :deep(.nm-textarea:active),
  .composer-bar .composer-bar__input :deep(.nm-textarea--focused) {
    background-color: var(--nm-surface-raised);
    border-radius: 22px;
    box-shadow:
      3px 4px 10px var(--nm-shadow-dark),
      -2px -2px 6px var(--nm-shadow-light);
  }

  // 聚焦：在双影之外补一圈很淡的主色（不打断两向柔影）
  .composer-bar .composer-bar__input :deep(.nm-textarea--focused) {
    box-shadow:
      3px 4px 10px var(--nm-shadow-dark),
      -2px -2px 6px var(--nm-shadow-light),
      0 0 0 1.5px color-mix(in srgb, var(--nm-primary-color) 38%, transparent);
  }

  // 附件 / 停止键：与输入框同一个表面色，靠双向柔影凸起（同一块面上的压键）
  .composer-bar .composer-bar__attach,
  .composer-bar .composer-bar__stop {
    background-color: var(--nm-surface-raised);
  }

  // 发送键禁用态：同色、不发光的灰字（可发时才是那枚主色胶囊）
  .composer-bar .composer-bar__send:disabled {
    background-color: var(--nm-surface-raised);
    box-shadow: none;
  }
}

// @ 补全弹层：浮在输入框上方一点（bottom 相对 composer-bar 的 100%）。
// 左右与输入框所在这一行同宽（composer-bar 不再有 padding）。
.composer-bar__mention {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + var(--et-pad-gutter));
  z-index: var(--nm-z-dropdown);
}

// 文件选择器只作为触发器存在，视觉上完全藏起来
.composer-bar__file {
  display: none;
}

// ---------------------------------------------------------------
//  回复条 / 附件条：输入框上方的两条"上下文行"
//  两者共用同一套几何（圆角、内边距、字号），因为它们语义同级。
// ---------------------------------------------------------------
.composer-bar__reply {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-gutter) var(--et-gap-inline);
  border-radius: var(--nm-border-radius-sm);
  background-color: color-mix(in srgb, var(--nm-accent-text) 10%, transparent);
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-xs);
  min-width: 0;
}

.composer-bar__reply-label {
  flex: none;
  font-weight: 600;
  color: var(--nm-accent-text);
}

.composer-bar__reply-preview {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--nm-text-placeholder);
}

.composer-bar__attachments {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--et-gap-inline);
}

.composer-bar__attachments-summary {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
}

// 附件 chip：与回复条同一套内边距与圆角，视觉上属于同一个"上下文行"家族
.attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-tight);
  padding: var(--et-gap-tight) var(--et-gap-inline);
  border-radius: var(--nm-border-radius-full);
  background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  max-width: 220px;
}

.attachment-chip__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

// ---------------------------------------------------------------
//  操作按钮：三个都是 44×44 / 44 高，靠 actions 插槽的 flex-end 底对齐。
//  这里只钉住"不许被压缩"，几何由组件的 :size="44" 决定——
//  在样式里再写一遍高度，就会出现"改了 prop 忘了改 CSS"的漂移。
// ---------------------------------------------------------------
.composer-bar__stop,
.composer-bar__attach {
  flex: none;
}

.composer-bar__send {
  flex: none;
}

// 移动端（≤ 768px）的整套覆盖在文件末尾：它必须写在 `max-width: 1150px`
// 的"按钮换行"规则之后才能压过它（同特异性下后者在前会赢）。

// ---------------------------------------------------------------
//  窄窗：操作按钮换到输入槽下面一行
//
//  三个按钮并排一共占 180px（44 + 8 + 44 + 8 + 76）。窗口收到 960px 时
//  中栏只剩 400px，输入槽被挤到 216px——中文一行十来个字，没法写。
//  换行之后输入槽拿到整行宽度（352px），按钮仍在第二行右对齐、底边依旧齐。
//
//  断点取 1150px 而不是更高：并排布局在 1150px 时输入槽还有 363px（约 25 个
//  汉字），是仍能正常写字的宽度；再往上就不该换行——换行会让卡片长高 52px，
//  而卡片高度直接吃消息流的高度。代价是跨越断点时输入槽宽度会跳 180px
//  （按钮行的宽度），这是"并排 / 换行"两套排布之间无法避免的台阶。
// ---------------------------------------------------------------
@media (max-width: 1150px) {
  .composer-bar :deep(.nm-chat-composer__row) {
    flex-wrap: wrap;
    justify-content: flex-end;
    row-gap: var(--et-gap-inline);
  }

  // basis 100% 独占一行 → 按钮自然被挤到下一行
  .composer-bar :deep(.nm-chat-composer__field) {
    flex: 0 0 100%;
  }
}

// 设计系统的禁用态是 `opacity: 0.6`——对主色（亮绿）来说，打完折仍然读作
// "可点"。而发送按钮的禁用必须一眼可辨（空输入时不能让人以为能发），
// 所以这里显式置灰，与改造前 ChatComposer 内的实现保持同一观感。
.composer-bar__send:disabled {
  background-image: none;
  background-color: var(--nm-surface-color);
  color: var(--nm-text-disabled);
  opacity: 1;
}
/* 手机端保持贴底单行，在控件内部表现高度，不占用额外空间。 */
@media (max-width: 768px) {
  /* ---------- 容器：去掉浮动卡片，整条贴底 ---------- */
  .composer-card.composer-card {
    width: 100%;
    max-width: 100%;
    margin: 0;
    border-radius: 0;
    border-top: 1px solid var(--nm-border-color);
    background-color: var(--nm-surface-color);
    box-shadow: 0 -3px 8px var(--nm-shadow-light);
  }

  /* 安全区放进 padding（不再是 margin）：底色才能铺到手势条下面 */
  .composer-bar.composer-bar {
    padding: var(--et-gap-inline)
      max(var(--et-pad-panel), env(safe-area-inset-right, 0px))
      calc(var(--et-gap-inline) + env(safe-area-inset-bottom, 0px))
      max(var(--et-pad-panel), env(safe-area-inset-left, 0px));
    gap: var(--et-gap-inline);
  }

  /* ---------- 单行：输入槽占满剩余宽度，按钮不再换行 ---------- */
  .composer-bar.composer-bar .composer-bar__input :deep(.nm-chat-composer__row) {
    flex-wrap: nowrap;
    justify-content: flex-start;
    align-items: flex-end;
    gap: var(--et-gap-inline);
    row-gap: 0;
  }

  .composer-bar.composer-bar .composer-bar__input :deep(.nm-chat-composer__field) {
    flex: 1 1 auto;
    min-width: 0;
  }

  /* ---------- 输入槽：轻量 1px 边框，16px 防 iOS 聚焦放大 ---------- */
  .composer-bar.composer-bar .composer-bar__input :deep(.nm-textarea) {
    background-color: var(--nm-surface-color);
    border: 1px solid var(--nm-border-color);
    border-radius: var(--nm-border-radius-md);
    box-shadow: relief.$well;
  }

  .composer-bar.composer-bar .composer-bar__input :deep(.nm-textarea:hover),
  .composer-bar.composer-bar
    .composer-bar__input
    :deep(.nm-textarea:active:not(.nm-textarea--disabled):not(.nm-textarea--focused)) {
    box-shadow: relief.$well;
  }

  .composer-bar.composer-bar .composer-bar__input :deep(.nm-textarea--focused) {
    border-color: var(--nm-primary-color);
    box-shadow: relief.$well;
  }

  .composer-bar.composer-bar .composer-bar__input :deep(.nm-textarea__wrapper) {
    gap: 0;
  }

  // ChatComposer 没传 error / showCount，footer 永远是空节点；移动端直接收掉它
  // 那 8px 的 wrapper gap。
  .composer-bar.composer-bar .composer-bar__input :deep(.nm-textarea__footer) {
    display: none;
  }

  .composer-bar.composer-bar .composer-bar__input :deep(.nm-textarea__field) {
    min-height: 44px;
    padding: var(--et-pad-row) var(--et-pad-panel);
    font-size: var(--nm-font-xl);
    line-height: 1.45;
  }

  /* ---------- 回复条 / 附件条：44px 命中区，小屏省略溢出 ---------- */
  .composer-bar .composer-bar__reply {
    min-height: 44px;
    padding: 0 var(--et-gap-tight) 0 var(--et-gap-inline);
  }

  .composer-bar .composer-bar__reply-label {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 50%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .composer-bar .composer-bar__reply-close {
    flex: none;
    min-width: 44px;
    min-height: 44px;
  }

  .composer-bar__attachments {
    gap: var(--et-gap-inline);
  }

  .attachment-chip {
    max-width: 100%;
    min-height: 44px;
    padding-block: 0;
    padding-right: 0;
  }

  .attachment-chip__name {
    flex: 1 1 auto;
    min-width: 0;
  }

  .composer-bar .attachment-chip__remove {
    flex: none;
    min-width: 44px;
    min-height: 44px;
  }

  /* ---------- @ 补全：贴安全区、限高、每项 44px ---------- */
  .composer-bar .composer-bar__mention {
    left: max(var(--et-pad-panel), env(safe-area-inset-left, 0px));
    right: max(var(--et-pad-panel), env(safe-area-inset-right, 0px));
    bottom: calc(100% - var(--et-gap-inline));
    max-height: min(260px, 45vh);
    overflow-x: hidden;
  }

  .composer-bar .composer-bar__mention :deep(.mention__item) {
    min-height: 44px;
  }

  .composer-bar .composer-bar__mention :deep(.mention__name) {
    flex: 0 1 auto;
    min-width: 0;
  }

  .composer-bar .composer-bar__mention :deep(.mention__username) {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .composer-bar .composer-bar__attach,
  .composer-bar .composer-bar__stop {
    background: var(--nm-surface-color);
    color: var(--nm-text-secondary);
    @include relief.key;
  }

  .composer-bar .composer-bar__send.nm-button {
    min-width: 64px;
    min-height: 44px;
    padding: 0 var(--et-gap-section);
    border-radius: var(--nm-border-radius-full);
    background: var(--nm-primary-color);
    color: var(--nm-text-on-primary);
    @include relief.key;
    font-size: var(--nm-font-base);
    font-weight: 600;
  }


  .composer-bar .composer-bar__send.nm-button:disabled {
    background: var(--nm-surface-color);
    color: var(--nm-text-disabled);
    box-shadow: relief.$well;
  }
}

</style>
