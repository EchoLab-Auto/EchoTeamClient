<script lang="ts">
/**
 * 消息搜索面板（M1）。
 *
 * 展示型组件：输入即 `update:query`，去抖与请求都在父组件——搜索请求的生命周期
 * （取消上一个、丢弃过期响应）属于数据层，塞进展示组件只会让两边都难测。
 *
 * 三种空态分得很细（初始 / 加载中 / 无结果）：搜索框是「输入中」的连续交互，
 * 把三者混成一个空面板，用户无法判断「是我还没输够字符」还是「真的没有」。
 *
 * 面板本身不带定位、也不带外框：父组件决定它挂在浮层、弹窗还是侧栏里。
 * 现在是「搜索消息」右侧抽屉（`NeumorphismDrawer`，和设置 / 线程抽屉同款）的 body：
 * 圆角 / 底色 / 阴影 / 标题 / 关闭按钮都由抽屉提供，这里只管输入 + 结果。
 *
 * 结构类型放在普通 script 块里导出（script setup 不允许 ES 导出），
 * 否则父组件写 handler 时只能自己再抄一遍这些字段。
 *
 * 刻意用 `api/types` 里的 `SearchHit` 而不是在本组件里再定义一份宽松结构：
 * 两套结构一旦漂移，父组件传进来的真实数据就会被 TS 判为不兼容（踩过）。
 */

export type ChannelLike = SearchHit['channel']

export type SearchHitLike = SearchHit
</script>

<script setup lang="ts">
import type { SearchHit } from '../api/types'

import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  NeumorphismEmpty,
  NeumorphismInput,
  NeumorphismSpinner,
} from '@echolab-auto/ui-frame'

const props = withDefaults(
  defineProps<{
    hits: SearchHitLike[]
    loading?: boolean
    query: string
    /** member_id → 展示名；没有时退回 sender_id */
    memberNames?: Record<string, string>
    /**
     * 搜索范围的频道名（当前频道）。给了就只搜这个频道——placeholder / 空态
     * 都写明范围，否则用户以为搜的是全工作区。
     */
    channelName?: string
  }>(),
  { loading: false, memberNames: () => ({}), channelName: '' }
)

const emit = defineEmits<{
  'update:query': [value: string]
  select: [hit: SearchHitLike]
  close: []
}>()

/** 少于 2 个字符不搜：一个字符的命中量在 IM 里几乎等于全库，只会拖慢输入 */
const MIN_QUERY_LENGTH = 2

// ── 文案 ──────────────────────────────────────────────────────────────────
const CHANNEL_KIND_LABEL: Record<ChannelLike['kind'], string> = {
  public: '公开频道',
  private: '私有频道',
  dm: '单聊',
}

function channelLabelOf(channel: ChannelLike): string {
  // 公开/私有频道给 # 前缀（和侧栏一致），单聊不加符号以免看起来像频道
  const prefix = channel.kind === 'dm' ? '' : '# '
  return `${prefix}${channel.name}`
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** 搜索结果是「越新越可能被找」，所以相对时间比绝对时间更有信息量。 */
function formatRelative(timestamp: number, now: number = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const diff = now - timestamp
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

// ── 高亮 ──────────────────────────────────────────────────────────────────
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** 把任意文本转成可安全放进 v-html 的片段。 */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, char => HTML_ESCAPES[char] ?? char)
}

/**
 * 用 `<mark>` 包住命中片段，返回可直接给 v-html 的 **已转义** HTML。
 *
 * 为什么不用「正则拼接未转义的输入」：
 * 1. HTML 注入——消息正文和 query 都是用户输入，直接拼进 v-html 意味着
 *    `<img src=x onerror=...>` 会被真的执行；
 * 2. 正则注入——query 里的 `(`、`c++`、`\` 会让 `new RegExp()` 直接抛错（搜索框输错
 *    一个字符就白屏），而 `$&`、`$1` 这类替换模式还会改写被高亮的文本。
 *
 * 这里的做法是「在**原文**上按小写做 indexOf 扫描，命中位置按字符切片，每段切片
 * 各自转义」：插入 HTML 的永远是原文内容，实体也不会被 `<mark>` 从中间切开
 * （例如原文 `&amp;` 的 `amp` 命中时不会变成 `&<mark>amp</mark>;`）。
 */
function highlight(text: string, query: string): string {
  const needle = query.trim().toLowerCase()
  if (needle === '') return escapeHtml(text)

  const haystack = text.toLowerCase()
  let cursor = 0
  let html = ''
  for (;;) {
    const hit = haystack.indexOf(needle, cursor)
    if (hit === -1) break
    html += escapeHtml(text.slice(cursor, hit))
    html += `<mark>${escapeHtml(text.slice(hit, hit + needle.length))}</mark>`
    cursor = hit + needle.length
    if (cursor >= text.length) break
  }
  return html + escapeHtml(text.slice(cursor))
}

// ── 命中片段 ────────────────────────────────────────────────────────────────
const SNIPPET_HEAD = 40
const SNIPPET_TAIL = 80

/**
 * 消息的纯文本（多个 block 拼起来，压缩空白——摘要里换行只会浪费行高）。
 *
 * 只有 text / reasoning / notice 三种块带 `text`；工具块、附件块、密文块都没有。
 * 用 `in` 收窄而不是 `block.text` 直接取——后者在联合类型上不合法（TS 会拦），
 * 而运行期硬取会得到 undefined 并被 join 成空串，看起来"搜索命中但摘要空白"。
 */
function plainTextOf(hit: SearchHitLike): string {
  return hit.message.blocks
    .map((block) => ('text' in block ? block.text : ''))
    .filter((text) => text.length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 只截命中附近的一段：全文可能几千字，结果列表需要的是「为什么这条命中」。
 * 找不到命中（例如服务端按语义命中）时退回开头，至少给出上下文。
 */
function snippetOf(hit: SearchHitLike, query: string): string {
  const full = plainTextOf(hit)
  if (full === '') return ''

  const needle = query.trim().toLowerCase()
  const index = needle === '' ? -1 : full.toLowerCase().indexOf(needle)
  if (index < 0) {
    return full.length > SNIPPET_HEAD + SNIPPET_TAIL ? `${full.slice(0, SNIPPET_HEAD + SNIPPET_TAIL)}…` : full
  }

  const start = Math.max(0, index - SNIPPET_HEAD)
  const end = Math.min(full.length, index + needle.length + SNIPPET_TAIL)
  return `${start > 0 ? '…' : ''}${full.slice(start, end)}${end < full.length ? '…' : ''}`
}

// ── 视图模型 ────────────────────────────────────────────────────────────────
interface HitRow {
  hit: SearchHitLike
  channel: string
  channelKind: string
  sender: string
  time: string
  /** 已转义并带 <mark> 的 HTML 片段 */
  snippetHtml: string
}

/**
 * 预先算好行数据：highlight 会跑 indexOf 与字符串拼接，
 * 放进模板函数里等于每次重渲染（父组件任何状态变化）都重算一遍。
 */
const rows = computed<HitRow[]>(() =>
  props.hits.map(hit => {
    const snippet = snippetOf(hit, props.query)
    const text =
      snippet === '' ? '（该消息没有文本内容：可能是附件或工具调用）' : snippet
    return {
      hit,
      channel: channelLabelOf(hit.channel),
      channelKind: CHANNEL_KIND_LABEL[hit.channel.kind],
      sender: props.memberNames[hit.message.sender_id] ?? hit.message.sender_id,
      time: formatRelative(hit.message.created_at),
      snippetHtml: highlight(text, props.query),
    }
  })
)

type ViewState = 'initial' | 'loading' | 'empty' | 'result'

const trimmedQuery = computed<string>(() => props.query.trim())

/**
 * 状态优先级：字符数不够时即使有旧结果也先显示「初始态」——
 * 上一轮查询的残留结果配着一个 1 字符的搜索框，只会让人误以为已经搜过了。
 */
const viewState = computed<ViewState>(() => {
  if (trimmedQuery.value.length < MIN_QUERY_LENGTH) return 'initial'
  if (props.loading && props.hits.length === 0) return 'loading'
  if (props.hits.length === 0) return 'empty'
  return 'result'
})

// ── 交互 ──────────────────────────────────────────────────────────────────
const searchHostRef = ref<HTMLElement | null>(null)

onMounted(async () => {
  // ui-frame 的 Input 没有 expose focus()，而动态挂载时 `autofocus` 属性并不可靠
  // （只在初始文档解析时被浏览器处理）。所以从宿主容器取原生 input 聚焦。
  await nextTick()
  searchHostRef.value?.querySelector('input')?.focus()
})

function onQueryChange(value: string): void {
  emit('update:query', value)
}

/**
 * Esc 用 window 监听而不是绑在面板上：用户点过某条结果后焦点可能落到 body，
 * 面板内的 keydown 就收不到了。层级（谁先关）由父组件负责，这里只负责「我在就响应」。
 */
function onWindowKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  emit('close')
}

onMounted(() => window.addEventListener('keydown', onWindowKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKeydown))
</script>

<template>
  <section class="search-panel" role="search" aria-label="搜索消息">
    <header class="search-panel__head">
      <div ref="searchHostRef" class="search-panel__field">
        <!-- placeholder 说「最少几个字符」是规则，不是占位文案：那个留在空态的说明里 -->
        <NeumorphismInput
          :model-value="query"
          :size="40"
          :placeholder="channelName === '' ? '搜索消息' : `在「${channelName}」里搜索`"
          :aria-label="channelName === '' ? '搜索消息' : `搜索「${channelName}」里的消息`"
          @update:model-value="onQueryChange"
        />
      </div>
      <span v-if="loading" class="search-panel__hint">搜索中…</span>
    </header>
    <p v-if="channelName !== ''" class="search-panel__scope">
      只搜当前频道 · {{ channelName }}
    </p>

    <div class="search-panel__body">
      <div v-if="viewState === 'initial'" class="search-panel__state">
        <NeumorphismEmpty
          :size="64"
          :description="channelName === ''
            ? '输入关键词搜索消息（至少 2 个字符）'
            : `输入关键词搜索「${channelName}」里的消息（至少 2 个字符）`"
        />
      </div>

      <div v-else-if="viewState === 'loading'" class="search-panel__state">
        <NeumorphismSpinner :size="22" label="搜索中" />
        <span class="search-panel__state-text">搜索中…</span>
      </div>

      <div v-else-if="viewState === 'empty'" class="search-panel__state">
        <NeumorphismEmpty :size="64" :description="`没有找到包含「${trimmedQuery}」的消息`" />
      </div>

      <template v-else>
        <p class="search-panel__count">找到 {{ rows.length }} 条消息</p>
        <ul class="search-panel__list">
          <li v-for="row in rows" :key="row.hit.message.id">
            <button type="button" class="hit" @click="emit('select', row.hit)">
              <span class="hit__head">
                <span class="hit__channel" :title="row.channel">{{ row.channel }}</span>
                <span class="hit__kind">{{ row.channelKind }}</span>
                <span class="hit__spacer" />
                <span class="hit__time">{{ row.time }}</span>
              </span>
              <span class="hit__sender">{{ row.sender }}</span>
              <!-- 内容是 highlight() 产出的已转义 HTML；用户输入不会以未转义形式进入这里 -->
              <span class="hit__snippet" v-html="row.snippetHtml" />
            </button>
          </li>
        </ul>
      </template>
    </div>
  </section>
</template>

<style scoped lang="scss">
/*
 * 抽屉 body 里的搜索面板：没有自己的底色 / 圆角 / 阴影（NeumorphismDrawer 已经给了）。
 * 撑满抽屉 body 的可用高度（height: 100%）：结果多时只有列表自己滚，输入框留在
 * 顶上不跟着滚。
 *
 * `overflow: visible`（以前是 hidden）：聚焦时 `NeumorphismInput` 的 ring 是
 * `box-shadow: … 0 0 0 3px var(--nm-primary-color)` —— 画在盒子**外面** 3px。
 * 输入框和面板同宽同顶，hidden 会把 ring 的上 / 左 / 右三边全裁掉（只剩底边一条
 * 绿线，看着像被截断）。滚动由里面的 `.search-panel__body` 自己管（overflow-y: auto），
 * 面板本身不需要裁。
 */
.search-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  overflow: visible;
  color: var(--nm-text-primary);
}

// 抽屉 body 自己已有 24（--nm-spacing-xl）的内边距：这里只留「输入 → 列表」之间的分隔
.search-panel__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: 0 0 var(--et-gap-block);
  border-bottom: 1px solid var(--nm-border-subtle);
}

.search-panel__field {
  flex: 1;
  min-width: 0;
}

/*
 * 搜索框要「看得见」：`NeumorphismInput` 平时只有 inset 阴影（无边框，底色 =
 * 表面色 `--nm-surface-color`，和搜索列/抽屉的底色同一档）——暗色下那条阴影
 * 淡到几乎看不出来，WebKit 里还会被 `overflow` + 圆角整块裁掉（macOS 实测：
 * 输入框区域是一片平的，只剩一行占位文字，看着不像输入框）。
 * 这里给它一条实线边 + 比底色亮一档的 `--nm-surface-raised`，一眼就是输入框；
 * 聚焦时组件自己的主色外圈照旧（`box-shadow: … 0 0 0 3px var(--nm-primary-color)`）。
 */
.search-panel__field :deep(.nm-input) {
  border: 1px solid var(--nm-border-medium);
  background-color: var(--nm-surface-raised);
}

.search-panel__scope {
  margin: 0;
  padding: 0 16px 8px;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.search-panel__hint {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.search-panel__body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}

/*
 * 空态贴着输入框下面放（不是飘在整列的垂直正中）：搜索列有 600+ 高，
 * 居中会让提示离输入框 300px 远，看起来像「下面全空」。
 */
.search-panel__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  gap: var(--et-gap-block);
  padding: var(--et-pad-state) var(--et-pad-state) var(--et-gap-block);
  color: var(--nm-text-placeholder);
}

// 结果计数：和成员栏的「成员 · N」同一个位置语义（列表头顶的小字）
.search-panel__count {
  margin: 0;
  padding: var(--et-gap-block) 0 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  font-variant-numeric: tabular-nums;
}

.search-panel__state-text {
  font-size: var(--nm-font-sm);
}

.search-panel__list {
  margin: 0;
  padding: var(--et-pad-gutter) 0 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
}

// 结果行是整块可点的按钮（键盘可达），不是 li 上的 click
.hit {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-tight);
  padding: var(--et-pad-row);
  border: none;
  border-radius: var(--nm-border-radius-sm);
  background: none;
  font: inherit;
  text-align: left;
  color: inherit;
  cursor: pointer;
  transition: background-color var(--nm-transition-fast);

  &:hover {
    // 主色薄涂：比表面色更醒目，又不至于像被选中
    background-color: color-mix(in srgb, var(--nm-primary-color) 12%, transparent);
  }

  &:focus-visible {
    outline: 2px solid var(--nm-accent-text);
    outline-offset: -2px;
  }
}

.hit__head {
  display: flex;
  align-items: baseline;
  gap: var(--et-gap-inline);
  min-width: 0;
}

.hit__channel {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-primary);
}

.hit__kind {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.hit__spacer {
  flex: 1;
  min-width: var(--et-gap-inline);
}

.hit__time {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
  font-variant-numeric: tabular-nums;
}

.hit__sender {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
}

.hit__snippet {
  font-size: var(--nm-font-sm);
  line-height: 1.55;
  color: var(--nm-text-secondary);
  // 两行够了：结果列表靠扫描，完整内容留给点开后的消息流
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

// v-html 生成的节点拿不到 scoped 的 data-v 属性，必须用 :deep 才能命中
.hit__snippet :deep(mark) {
  padding: 0 1px;
  border-radius: var(--nm-border-radius-xs);
  background-color: color-mix(in srgb, var(--nm-primary-color) 45%, transparent);
  color: inherit;
}
</style>
