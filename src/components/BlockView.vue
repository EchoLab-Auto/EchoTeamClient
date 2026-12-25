<script setup lang="ts">
/**
 * 单个 Block 的渲染器。
 *
 * EchoTeam 是「像 QQ 一样的输入 / 输出口」：只渲染用户看得到的内容——
 * 正文、系统提示、附件、密文块。思考过程（reasoning）与工具调用（tool）
 * 是 Agent 的内部过程，由 messages.ts 的 `visibleBlocks` 在进渲染前过滤掉，
 * 这里不再提供折叠视图（数据仍保留在消息里，协议不变）。
 */
import { onBeforeUnmount, ref, watch, watchEffect } from 'vue'
import { NeumorphismIcon } from '@echolab-auto/ui-frame'
import type { Block } from '../api/types'
import { formatBytes } from '../utils/format'
import { attachmentUrl } from '../api/http'
import { session } from '../stores/session'
import { cachedPlaintext, decryptFailure, primeDecrypt } from '../stores/e2ee'

const props = withDefaults(
  defineProps<{
    block: Block
    /** 加密块需要这三个上下文才能解出明文并命中缓存。 */
    channelId?: string
    messageId?: string
    blockIndex?: number
    /** 是否正在流式输出（密文块在流式时还没写全，不该尝试解密）。 */
    streaming?: boolean
  }>(),
  { channelId: '', messageId: '', blockIndex: 0, streaming: false },
)

/**
 * 密文块在渲染时按需解密。
 *
 * 为什么不在消息入库时批量解密：解密要 `channelId + messageId + 块下标` 三元组
 * 做缓存键，渲染点天然都有；而入库处要为每条消息拼上下文，且"没有信封时收到的
 * 历史消息"会在每次拉历史时重复尝试解密（必然失败，纯浪费）。
 */
watchEffect(() => {
  if (props.block.type !== 'encrypted') return
  const me = session.me
  if (me === null) return
  const channelId = props.channelId
  const messageId = props.messageId
  if (channelId === '' || messageId === '') return
  if (props.streaming) return
  void primeDecrypt(channelId, messageId, props.blockIndex, props.block, me.id)
})

function plaintextOfEncrypted(): string | undefined {
  if (props.block.type !== 'encrypted') return undefined
  return cachedPlaintext(props.channelId, props.messageId, props.blockIndex)
}

function failureOfEncrypted(): string | undefined {
  if (props.block.type !== 'encrypted') return undefined
  return decryptFailure(props.channelId, props.messageId, props.blockIndex)
}

/** 图片预览（应用内大图浮层）：点缩略图打开，点背景 / Esc / 关闭键收起。
 *
 * 为什么不用 `<a target="_blank">` 看原图：桌面壳（Tauri）与 APK 的 WebView 里
 * 新窗口不可靠（可能什么都打不开，或把用户带走）。预览留在应用内，一个浮层
 * 搞定；浮层底部仍给「下载原图」链接。 */
const previewOpen = ref(false)

function closePreview(): void {
  previewOpen.value = false
}

function onPreviewKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') closePreview()
}

watch(previewOpen, open => {
  if (open) window.addEventListener('keydown', onPreviewKeydown)
  else window.removeEventListener('keydown', onPreviewKeydown)
})

onBeforeUnmount(() => window.removeEventListener('keydown', onPreviewKeydown))
</script>

<template>
  <!-- 正文：保留换行；长消息整段展开（不设限高、块内不滚动，滚动交给整个消息流） -->
  <div v-if="block.type === 'text'" class="block block--text">{{ block.text }}</div>

  <!-- 系统提示：左侧细条 + 次要色，存在感弱于气泡正文 -->
  <div v-else-if="block.type === 'notice'" class="block block--notice">{{ block.text }}</div>

  <!-- 密文块（M4）：解出来就显示明文，解不出就说清原因 -->
  <div v-else-if="block.type === 'encrypted'" class="block block--encrypted">
    <template v-if="plaintextOfEncrypted() !== undefined">
      {{ plaintextOfEncrypted() }}
    </template>
    <span v-else-if="failureOfEncrypted() !== undefined" class="block--encrypted__error">
      <NeumorphismIcon name="warning" size="xs" />
      无法解密：{{ failureOfEncrypted() }}
    </span>
    <span v-else class="block--encrypted__pending">解密中…</span>
  </div>

  <!-- 图片附件：缩略图预览，点击在应用内看大图（Agent 发的图和用户发的图同一条路） -->
  <template v-else-if="block.type === 'attachment' && block.mime.startsWith('image/')">
    <button
      type="button"
      class="block block--image"
      :title="`${block.name}（${block.mime}）— 点击查看大图`"
      :aria-label="`查看图片 ${block.name}`"
      @click="previewOpen = true"
    >
      <img :src="attachmentUrl(block.url)" :alt="block.name" loading="lazy" />
    </button>
    <Teleport to="body">
      <div
        v-if="previewOpen"
        class="image-preview"
        role="dialog"
        aria-modal="true"
        :aria-label="block.name"
        @click.self="closePreview"
      >
        <figure class="image-preview__frame">
          <img class="image-preview__img" :src="attachmentUrl(block.url)" :alt="block.name" />
          <figcaption class="image-preview__bar">
            <span class="image-preview__name">{{ block.name }}</span>
            <a
              class="image-preview__download"
              :href="attachmentUrl(block.url)"
              :download="block.name"
              target="_blank"
              rel="noreferrer"
            >下载原图</a>
            <button type="button" class="image-preview__close" @click="closePreview">关闭</button>
          </figcaption>
        </figure>
      </div>
    </Teleport>
  </template>

  <!-- 其他附件：文件卡片（名字 + MIME + 体积，点击下载） -->
  <a
    v-else-if="block.type === 'attachment'"
    class="block block--attachment"
    :href="attachmentUrl(block.url)"
    target="_blank"
    rel="noreferrer"
  >
    <NeumorphismIcon name="file" size="sm" />
    <span class="attachment-name">{{ block.name }}</span>
    <span class="attachment-meta">{{ block.mime }}<template v-if="block.size > 0"> · {{ formatBytes(block.size) }}</template></span>
  </a>
</template>

<style scoped lang="scss">
.block {
  min-width: 0;
}

.block--encrypted {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.65;
}

.block--encrypted__error {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-inline);
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
}

.block--encrypted__pending {
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
  font-style: italic;
}

.block--text {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.65;
  // 不设 max-height / overflow：以前长消息在块内限高 420px 滚动，读一条长回复
  // 得先在气泡里滚一遍再滚消息流（两层滚动）。现在整段展开，只有消息流这一层滚动。
}

.block--notice {
  margin: var(--et-gap-tight) 0;
  padding-left: var(--et-pad-row);
  border-left: 2px solid var(--nm-neutral-300);
  color: var(--nm-text-secondary);
  font-size: var(--nm-font-sm);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.block--image {
  display: block;
  max-width: min(320px, 100%);
  padding: 0;
  // 扁平：与文件卡片同一根发丝边，不抢气泡正文
  border: 1px solid var(--nm-border-color);
  border-radius: var(--nm-border-radius-sm);
  background-color: transparent;
  overflow: hidden;
  line-height: 0;
  cursor: zoom-in;

  img {
    display: block;
    max-width: 100%;
    max-height: 360px;
    object-fit: contain;
  }
}

// 应用内大图预览：深色遮罩 + 居中图 + 一行工具条（文件名 / 下载原图 / 关闭）
.image-preview {
  position: fixed;
  inset: 0;
  z-index: var(--nm-z-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background-color: var(--nm-overlay-bg);
  cursor: zoom-out;
}

.image-preview__frame {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: min(960px, 100%);
  max-height: 100%;
  margin: 0;
  cursor: default;
}

.image-preview__img {
  display: block;
  max-width: 100%;
  max-height: calc(100vh - 140px);
  margin: 0 auto;
  object-fit: contain;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);
}

.image-preview__bar {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: 8px 12px;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-color);
  color: var(--nm-text-primary);
  font-size: var(--nm-font-sm);
}

.image-preview__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.image-preview__download,
.image-preview__close {
  flex: none;
  padding: 4px 10px;
  border: 1px solid var(--nm-border-color);
  border-radius: var(--nm-border-radius-full);
  background-color: transparent;
  color: var(--nm-text-primary);
  font-size: var(--nm-font-xs);
  text-decoration: none;
  cursor: pointer;

  &:hover {
    color: var(--nm-accent-text);
  }
}

.block--attachment {
  display: inline-flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row) var(--et-pad-panel);
  border-radius: var(--nm-border-radius-sm);
  // 扁平：淡底色 + 一根发丝边，不抢气泡正文
  background-color: color-mix(in srgb, var(--nm-text-primary) 6%, transparent);
  border: 1px solid var(--nm-border-color);
  color: var(--nm-text-primary);
  font-size: var(--nm-font-sm);
  text-decoration: none;
  max-width: 100%;

  &:hover {
    color: var(--nm-accent-text);
  }
}

.attachment-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-meta {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}
</style>
