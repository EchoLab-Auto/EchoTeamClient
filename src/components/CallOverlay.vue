<script lang="ts">
/**
 * 通话浮层（M4）。
 *
 * 展示型组件：不建 PeerConnection、不碰媒体设备，只负责「把这个通话画出来」。
 * 时间由父组件的定时器推进（`elapsedSeconds`），流由父组件协商好后传进来——
 * 这样通话状态机只有一份（在数据层），浮层随时可以卸载重挂而不中断通话。
 *
 * 覆盖三种状态：
 * - ringing：被叫方看到「接听 / 拒绝」，主叫方看到「等待对方接听…」+「取消」；
 * - active：video 走 remote 全屏 + local 右上角画中画，audio 走头像 + 呼吸动画；
 * - ended：显示结束文案与最终时长。
 *
 * 通话结构放在普通 script 块里导出（script setup 不允许 ES 导出），父组件（call store 的消费方）可直接复用。
 */

/** 与 api/types.ts 的 CallView 结构兼容 */
export interface CallLike {
  id: string
  channel_id: string
  initiator_id: string
  kind: 'audio' | 'video' | string
  state: 'ringing' | 'active' | 'ended' | string
  started_at: number
  ended_at?: number | null
  participants: string[]
}
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch, watchEffect } from 'vue'
import { NeumorphismAvatar, NeumorphismButton } from '@echolab-auto/ui-frame'

const props = withDefaults(
  defineProps<{
    call: CallLike
    meId: string
    peerName?: string
    /** 本地媒体流（video 时用于 <video> 预览） */
    localStream?: MediaStream | null
    /** 远端媒体流 */
    remoteStream?: MediaStream | null
    /** 通话已进行的秒数（父组件用定时器推进，组件只负责显示） */
    elapsedSeconds?: number
    micMuted?: boolean
    cameraOff?: boolean
  }>(),
  {
    peerName: '',
    localStream: null,
    remoteStream: null,
    micMuted: false,
    cameraOff: false,
  }
)

const emit = defineEmits<{
  accept: []
  reject: []
  hangup: []
  'toggle-mic': []
  'toggle-camera': []
}>()

// ── 角色与状态 ──────────────────────────────────────────────────────────────
const isVideo = computed<boolean>(() => props.call.kind === 'video')
/** 发起人不是我就是被叫方：同一份 call 在两端渲染出不同的按钮组 */
const isCallee = computed<boolean>(() => props.call.initiator_id !== props.meId)
const isEnded = computed<boolean>(() => props.call.state === 'ended')

const kindLabel = computed<string>(() => {
  switch (props.call.kind) {
    case 'audio':
      return '语音通话'
    case 'video':
      return '视频通话'
    default:
      return `通话（${props.call.kind}）`
  }
})

const peerLabel = computed<string>(() => props.peerName || '对方')

/** 头像缩写：与其它组件一致的规则（中文取前 2 字，英文取首字母） */
function initialsOf(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return '?'
  if (/^[\x20-\x7e]+$/.test(trimmed)) {
    return trimmed
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(word => word.charAt(0))
      .join('')
      .toUpperCase()
  }
  return Array.from(trimmed).slice(0, 2).join('')
}

const peerInitials = computed<string>(() => initialsOf(props.peerName))

const statusText = computed<string>(() => {
  switch (props.call.state) {
    case 'ringing':
      return isCallee.value ? '来电邀请你加入通话' : '等待对方接听…'
    case 'active':
      return '通话中'
    case 'ended':
      return '通话已结束'
    default:
      return `状态：${props.call.state}`
  }
})

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * 计时来源的优先级：
 * 1. `elapsedSeconds`——父组件定时器推进的权威值（active 时必须用它，否则不会走字）；
 * 2. ended 时退回 `ended_at - started_at`——服务端给了真实结束时间，
 *    父组件即使没传 elapsedSeconds 也能显示准确时长；
 * 3. 其余情况 0（组件不自己读 Date.now() 造一个不会更新的假时间）。
 */
const durationSeconds = computed<number>(() => {
  const elapsed = props.elapsedSeconds
  if (typeof elapsed === 'number' && Number.isFinite(elapsed)) {
    return Math.max(0, Math.floor(elapsed))
  }
  const { started_at: startedAt, ended_at: endedAt, state } = props.call
  if (state === 'ended' && typeof endedAt === 'number' && endedAt > startedAt) {
    return Math.max(0, Math.floor((endedAt - startedAt) / 1000))
  }
  return 0
})

/** mm:ss（分钟不截断到两位：长会议显示 100:05 也比回绕成 40:05 诚实） */
const timerText = computed<string>(() => {
  const total = durationSeconds.value
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`
})

// ── 收起 ──────────────────────────────────────────────────────────────────
const AUTO_CLOSE_DELAY_MS = 3000
let autoCloseTimer: ReturnType<typeof setTimeout> | null = null

/** 自动收起与手动关闭可能同时到达，重复 emit 会让父组件收起两次 */
const hungUp = ref(false)

function hangUpOnce(): void {
  if (hungUp.value) return
  hungUp.value = true
  emit('hangup')
}

function disarmAutoClose(): void {
  if (autoCloseTimer === null) return
  clearTimeout(autoCloseTimer)
  autoCloseTimer = null
}

function armAutoClose(): void {
  if (autoCloseTimer !== null) return
  autoCloseTimer = setTimeout(() => {
    autoCloseTimer = null
    hangUpOnce()
  }, AUTO_CLOSE_DELAY_MS)
}

/**
 * ended 的处理方式选了「组件自己 3 秒后 emit hangup」，而不是「只显示文案、等父组件卸载」：
 * 父组件可能因为重连、帧重放或一次渲染异常而忘记收起，通话浮层常驻会遮住整个界面。
 * 3 秒够用户读完结束文案，又比无限期停留安全；手动点「关闭」会立刻走同一条路径
 * （hangUpOnce 保证只发一次）。
 */
watch(
  () => props.call.state,
  state => {
    disarmAutoClose()
    if (state === 'ended') armAutoClose()
  },
  { immediate: true }
)

// 换一通电话（id 变化）时重置「已挂断」并在需要时重新计时
watch(
  () => props.call.id,
  () => {
    hungUp.value = false
    disarmAutoClose()
    if (props.call.state === 'ended') armAutoClose()
  }
)

onBeforeUnmount(disarmAutoClose)

// ── 媒体流绑定 ──────────────────────────────────────────────────────────────
const remoteVideoRef = ref<HTMLVideoElement | null>(null)
const localVideoRef = ref<HTMLVideoElement | null>(null)

function bindStream(element: HTMLVideoElement, stream: MediaStream | null): void {
  if (element.srcObject === stream) return
  element.srcObject = stream
  if (stream === null) return
  // autoplay 会被浏览器「有声音的自动播放」策略拦下：显式 play() 并吞掉 rejection，
  // 否则控制台会冒出未处理的 Promise 错误，画面还停在第一帧。
  // `instanceof Promise` 的判断给「play() 不返回 Promise」的环境（旧浏览器 / jsdom 桩）兜底，
  // 否则 `.catch` 会抛 TypeError，把一次「自动播放被拦」升级成渲染期崩溃。
  const played: unknown = element.play()
  if (played instanceof Promise) void played.catch(() => undefined)
}

/**
 * `srcObject` 是 DOM 属性，不是 HTML attribute——模板里写 `:srcObject` 只会生成一个
 * 无人识别的 attribute（且 Vue 不会把它当 property 赋给元素），媒体流根本绑不上。
 * 所以必须 ref 拿到真实 <video> 后直接赋值；watchEffect 保证「流变化」和
 * 「元素被 v-if/v-show 重建」两种情况都会重新绑定（ref 本身是响应式的）。
 */
watchEffect(() => {
  const element = remoteVideoRef.value
  if (element !== null) bindStream(element, props.remoteStream)
})

watchEffect(() => {
  const element = localVideoRef.value
  if (element !== null) bindStream(element, props.localStream)
})
</script>

<template>
  <div class="call-overlay" role="dialog" aria-modal="true" :aria-label="`${kindLabel} · ${peerLabel}`">
    <div class="call-overlay__card" :class="{ 'call-overlay__card--video': isVideo }">
      <header class="call-overlay__head">
        <span class="call-overlay__kind">{{ kindLabel }}</span>
        <span class="call-overlay__peer" :title="peerLabel">{{ peerLabel }}</span>
        <span class="call-overlay__spacer" />
        <span v-if="call.state === 'active' || isEnded" class="call-overlay__timer">
          {{ timerText }}
        </span>
      </header>

      <div class="call-overlay__stage">
        <template v-if="isVideo">
          <video ref="remoteVideoRef" class="call-overlay__remote" autoplay playsinline />
          <!-- 远端还没画面时给一句解释，否则用户面对一块空洞的凹陷区 -->
          <p v-if="remoteStream === null" class="call-overlay__placeholder">
            {{ isEnded ? '通话已结束' : '对方未开启摄像头' }}
          </p>
          <!-- 画中画：CSS 定位在右上角；镜像预览更符合照镜子的直觉 -->
          <video
            v-show="!cameraOff"
            ref="localVideoRef"
            class="call-overlay__local"
            autoplay
            playsinline
            muted
          />
        </template>

        <div v-else class="call-overlay__audio">
          <div
            class="call-overlay__avatar"
            :class="{
              'call-overlay__avatar--ringing': call.state === 'ringing',
              'call-overlay__avatar--active': call.state === 'active',
            }"
          >
            <NeumorphismAvatar :initials="peerInitials" :size="72" shape="circle" />
          </div>
        </div>
      </div>

      <p class="call-overlay__status">{{ statusText }}</p>
      <!-- 秒数直接取自计时常量，改延迟不会让文案和实际行为对不上 -->
      <p v-if="isEnded" class="call-overlay__hint">
        浮层将在 {{ AUTO_CLOSE_DELAY_MS / 1000 }} 秒后自动收起
      </p>

      <div class="call-overlay__actions">
        <!-- 被叫方：接听 / 拒绝 -->
        <template v-if="call.state === 'ringing' && isCallee">
          <NeumorphismButton variant="primary" :size="40" @click="emit('accept')">接听</NeumorphismButton>
          <NeumorphismButton
            variant="raised"
            :size="40"
            class="call-overlay__danger"
            @click="emit('reject')"
          >
            拒绝
          </NeumorphismButton>
        </template>

        <!-- 主叫方：只能取消（语义上是挂断，不是拒绝对方） -->
        <NeumorphismButton
          v-else-if="call.state === 'ringing'"
          variant="raised"
          :size="40"
          class="call-overlay__danger"
          @click="hangUpOnce"
        >
          取消
        </NeumorphismButton>

        <template v-else-if="call.state === 'active'">
          <NeumorphismButton
            variant="raised"
            :size="40"
            :pressed="micMuted"
            @click="emit('toggle-mic')"
          >
            {{ micMuted ? '取消静音' : '静音' }}
          </NeumorphismButton>
          <NeumorphismButton
            v-if="isVideo"
            variant="raised"
            :size="40"
            :pressed="cameraOff"
            @click="emit('toggle-camera')"
          >
            {{ cameraOff ? '开摄像头' : '关摄像头' }}
          </NeumorphismButton>
          <NeumorphismButton
            variant="raised"
            :size="40"
            class="call-overlay__danger"
            @click="hangUpOnce"
          >
            挂断
          </NeumorphismButton>
        </template>

        <NeumorphismButton v-else variant="raised" :size="40" @click="hangUpOnce">
          关闭
        </NeumorphismButton>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
// 浮层自身不承担层级管理：z-index 取 ui-frame 的 overlay 层，和弹窗/抽屉同一梯队
.call-overlay {
  position: fixed;
  inset: 0;
  z-index: var(--nm-z-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--nm-spacing-lg);
  background-color: var(--nm-overlay-bg);
}

.call-overlay__card {
  width: min(420px, 100%);
  display: flex;
  flex-direction: column;
  gap: var(--nm-spacing-md);
  padding: var(--nm-spacing-20);
  border-radius: var(--nm-border-radius-lg);
  background-color: var(--nm-surface-color);
  box-shadow:
    8px 8px 24px var(--nm-shadow-ambient-3xl),
    -4px -4px 16px var(--nm-shadow-light);
  color: var(--nm-text-primary);

  &--video {
    width: min(560px, 100%);
  }
}

.call-overlay__head {
  display: flex;
  align-items: baseline;
  gap: var(--nm-spacing-sm);
  min-width: 0;
}

.call-overlay__kind {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  letter-spacing: 0.06em;
}

.call-overlay__peer {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
}

.call-overlay__spacer {
  flex: 1;
  min-width: var(--nm-spacing-xs);
}

.call-overlay__timer {
  flex: none;
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-base);
  color: var(--nm-text-secondary);
  font-variant-numeric: tabular-nums;
}

// 视频舞台：凹陷井 + 固定比例，避免远端分辨率变化时浮层跳动
.call-overlay__stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-chat-sunk-bg);
  box-shadow:
    inset 2px 2px 6px var(--nm-shadow-dark),
    inset -2px -2px 6px var(--nm-shadow-light);
}

.call-overlay__remote {
  width: 100%;
  height: 100%;
  object-fit: cover;
  background-color: var(--nm-chat-sunk-bg);
}

.call-overlay__placeholder {
  position: absolute;
  margin: 0;
  font-size: var(--nm-font-sm);
  color: var(--nm-text-placeholder);
}

// 画中画：绝对定位压住视频右上角，尺寸固定不随远端画面变化
.call-overlay__local {
  position: absolute;
  top: var(--nm-spacing-sm);
  right: var(--nm-spacing-sm);
  width: 104px;
  aspect-ratio: 4 / 3;
  object-fit: cover;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-raised);
  box-shadow: 0 4px 12px var(--nm-shadow-ambient-3xl);
  transform: scaleX(-1);
}

.call-overlay__audio {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
}

// 呼吸圈：audio 场景没有画面，用它表达「这条通话是活的」
.call-overlay__avatar {
  position: relative;
  display: grid;
  place-items: center;
  border-radius: 50%;

  &--ringing::after,
  &--active::after {
    content: '';
    position: absolute;
    inset: -10px;
    border: 2px solid var(--nm-accent-text);
    border-radius: 50%;
    animation: call-breath 1.8s ease-in-out infinite;
  }

  // 通话中放慢节奏：已经建立的连接不需要像来电那样催人
  &--active::after {
    animation-duration: 2.6s;
  }
}

@keyframes call-breath {
  0% {
    transform: scale(0.92);
    opacity: 0.55;
  }
  70% {
    transform: scale(1.16);
    opacity: 0;
  }
  100% {
    transform: scale(1.16);
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .call-overlay__avatar--ringing::after,
  .call-overlay__avatar--active::after {
    animation: none;
    opacity: 0.35;
  }
}

.call-overlay__status {
  margin: 0;
  text-align: center;
  font-size: var(--nm-font-base);
  color: var(--nm-text-secondary);
}

.call-overlay__hint {
  margin: 0;
  text-align: center;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-disabled);
}

.call-overlay__actions {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: var(--nm-spacing-sm);
}

// 挂断/拒绝是破坏性动作：文字用错误色（scoped 选择器特异性高于 .nm-button 的 color）
.call-overlay__danger {
  color: var(--nm-color-error);
}
</style>
