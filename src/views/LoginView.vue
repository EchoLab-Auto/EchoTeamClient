<script setup lang="ts">
/**
 * 登录页。
 *
 * 预填 admin/admin123：这是 M0 的种子数据，开发期一键就能进。
 * 错误直接展示服务端返回的 message（例如"用户名或密码错误"），不做二次包装。
 *
 * ## 多工作区为什么要在登录页做选择
 *
 * 同一个用户名可以在多个工作区里各有一份独立身份（不同 member_id / 角色），
 * 而令牌是**绑定到某一个身份**的。服务端登录响应带回 `workspaces` 列表时，
 * 如果直接进第一个，用户会发现"我明明在另一个工作区是管理员，进来却什么都不能点"。
 * 因此：
 * - 只有一个身份 → 直接进（绝大多数情况，不打扰人）；
 * - 多于一个 → 列出身份让用户选，选中第二个及以后再调 `/api/auth/switch` 换令牌。
 *
 * 进入主界面的最后一步走 session store 的 `enter()`：它已经封装好
 * "拿当前令牌拉 bootstrap + 置 authenticated"，在这里重写一遍只会多一份真相。
 * 不用 `restore()` 是因为它中途会把 status 置成 `restoring`（启动屏），
 * 而登录成功时我们要留在本页把这 520ms 的退场动画播完。
 */
import { onBeforeUnmount, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismCard,
  NeumorphismInput,
} from '@echolab-auto/ui-frame'
import { errorCode, errorMessage, login as apiLogin, setToken, switchWorkspace } from '../api/http'
import { apiBase, setApiBase } from '../api/base'
import type { Role, WorkspaceMembership } from '../api/types'
import { enter } from '../stores/session'
import { isMacOverlayTitlebar } from '../utils/tauri'

/*
 * macOS 的 Overlay 标题栏下没有原生标题栏可拖（见 tauri.conf.json）：登录页
 * 让"空白背景"当拖动区——只有点在 .login 自身（卡片外的那圈）才拖窗口，卡片里
 * 的文字照常可以选中（区别于顶栏的 "deep"）。
 */
const macOverlayTitlebar = isMacOverlayTitlebar()

/*
 * 退场交接（登录成功 → 主界面）。
 *
 * App.vue 在登录成功时不立刻换页：它把 `leaving` 置 true 交给本页把
 * 「卡片沉回背景平面」演完，收到 `leave-end` 再挂主界面。
 * 时长归本页管——CSS 里的过渡与脚本里的 LEAVE_MS 是同一件事的两半。
 */
const props = defineProps<{
  /** 登录成功、正在退场 */
  leaving?: boolean
}>()
const emit = defineEmits<{ (e: 'leave-end'): void }>()

/** 退场总时长（ms）：必须与样式里最长的过渡（卡片 transform 520ms）一致 */
const LEAVE_MS = 520

let leaveTimer: number | undefined

watch(
  () => props.leaving,
  leaving => {
    if (!leaving) return
    window.clearTimeout(leaveTimer)
    // 系统开了「减弱动效」：样式里过渡已关掉，这里也别让人干等
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    leaveTimer = window.setTimeout(() => emit('leave-end'), reduced ? 0 : LEAVE_MS)
  }
)

onBeforeUnmount(() => window.clearTimeout(leaveTimer))

const username = ref('admin')
const password = ref('admin123')
const error = ref('')
const submitting = ref(false)

/** 登录成功后待选的工作区身份（长度 > 1 时才展示选择列表） */
const workspaces = ref<WorkspaceMembership[]>([])
/** 当前令牌实际对应的身份：选它时不需要走 switch */
const currentWorkspaceId = ref('')
const choosing = ref(false)
const enteringId = ref('')
const ROLE_LABEL: Record<Role, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
  guest: '访客',
}

// ─────────────────────────── 服务端地址 ───────────────────────────

/**
 * 为什么登录页要有这一项。
 *
 * 浏览器形态下服务端同源托管前端，地址永远是对的，这一项毫无意义；
 * 但桌面壳里页面来自 `tauri://localhost`，请求必须打到某个**绝对地址**，
 * 而这个地址是打包时写进产物的。一旦装到别的机器、换了端口、或者那台机器
 * 不在同一个网段，用户看到的就是"无法连接服务端：Load failed"——
 * 除了重新打包没有任何自救手段。
 *
 * 所以这里给一个输入框：改完写进 localStorage（优先级高于编译期值，
 * 见 `api/base.ts`），刷新即生效。浏览器形态留空表示"就用当前 origin"。
 */
const showServer = ref(false)
const serverDraft = ref(displayBase())
const probing = ref(false)
const probeResult = ref<{ ok: boolean; text: string } | null>(null)

/** 当前生效的地址；同源形态下 apiBase() 是空串，用页面 origin 展示更直观。 */
function displayBase(): string {
  const base = apiBase()
  if (base !== '') return base
  return typeof window === 'undefined' ? '' : window.location.origin
}

/** 去掉尾部斜杠，与 base.ts 的 normalize 同规则。 */
function normalizedDraft(): string {
  return serverDraft.value.trim().replace(/\/+$/, '')
}

/** 草稿与生效值不同 → 需要保存（提交时用旧地址会让人以为改错了）。 */
const serverDirty = ref(false)

function markServerDirty(): void {
  serverDirty.value = normalizedDraft() !== displayBase()
  probeResult.value = null
}

/**
 * 保存并重载。
 *
 * 必须整页刷新：`apiBase()` 在首个请求之后就被缓存，热改只会得到
 * "一半请求打新地址、一半打旧地址"的错乱状态。
 */
function applyServer(): void {
  const value = normalizedDraft()
  setApiBase(value === '' ? null : value)
  window.location.reload()
}

/**
 * 探活。
 *
 * 直接 fetch 而不是走 `http.ts`：后者用的是**已缓存**的基点，测不到草稿里
 * 还没保存的地址——而用户点这个按钮，恰恰是想在保存之前确认地址对不对。
 */
async function probeServer(): Promise<void> {
  if (probing.value) return
  probing.value = true
  probeResult.value = null
  const base = normalizedDraft()
  try {
    const startedAt = Date.now()
    const response = await fetch(`${base}/api/health`, { headers: { accept: 'application/json' } })
    const elapsed = Date.now() - startedAt
    if (!response.ok) {
      probeResult.value = { ok: false, text: `服务端返回 HTTP ${response.status}` }
      return
    }
    const body: unknown = await response.json().catch(() => null)
    const ok =
      typeof body === 'object' && body !== null && (body as { ok?: unknown }).ok === true
    probeResult.value = ok
      ? { ok: true, text: `连接正常（${elapsed} ms）` }
      : { ok: false, text: '响应不是 EchoTeam 的 health 结构，地址可能指向了别的服务' }
  } catch (cause) {
    // WebKit 对跨源失败只说 "Load failed"，所以把「可能原因」也写出来，
    // 否则用户只会反复点登录按钮。
    const detail = cause instanceof Error ? cause.message : String(cause)
    probeResult.value = {
      ok: false,
      text: `连不上：${detail}（检查地址、端口、是否同一网段；http 还需系统允许明文连接）`,
    }
  } finally {
    probing.value = false
  }
}

async function submit(): Promise<void> {
  if (submitting.value) return
  error.value = ''
  if (username.value.trim() === '' || password.value === '') {
    error.value = '请输入用户名与密码'
    return
  }
  submitting.value = true
  try {
    // 直接调 HTTP 登录而不是 session.login()：后者会立刻 bootstrap 并进入主界面，
    // 而多工作区场景下必须先让用户选身份，选完才知道该进哪个工作区。
    const result = await apiLogin(username.value.trim(), password.value)
    setToken(result.token)
    currentWorkspaceId.value = result.me.workspace_id
    const list = result.workspaces ?? []
    if (list.length > 1) {
      workspaces.value = list
      choosing.value = true
      return
    }
    await enterWorkspace(result.me.workspace_id)
  } catch (cause) {
    // HTTP 层已把 {code,message} 归一成 HttpError，这里拿到的就是服务端原文
    error.value = errorMessage(cause)
    // 连不上就别让人对着"登录失败"猜：直接把地址设置摊开。
    // 判断依据是 http.ts 在 fetch 抛错时统一包装的 'network' code，
    // 而不是去匹配文案（文案会改，code 是契约）。
    if (errorCode(cause) === 'network') {
      showServer.value = true
      serverDraft.value = displayBase()
      markServerDirty()
    }
  } finally {
    submitting.value = false
  }
}

/** 切到目标身份并进入主界面。 */
async function enterWorkspace(workspaceId: string): Promise<void> {
  enteringId.value = workspaceId
  error.value = ''
  try {
    if (workspaceId !== currentWorkspaceId.value) {
      const switched = await switchWorkspace(workspaceId)
      setToken(switched.token)
      currentWorkspaceId.value = switched.me.workspace_id
    }
    await enter()
    // 成功时**不复位** enteringId：退场动画期间被点的那个身份按钮保持 loading，
    // 不该在卡片消散途中弹回可点状态；整页很快会被主界面换掉。
  } catch (cause) {
    // enter() 失败会 logout 并把原始异常抛出来——这里直接显示真实原因
    error.value = errorMessage(cause)
    enteringId.value = ''
  }
}

/** 放弃选择：清掉刚拿到的令牌，回到表单重新登录。 */
function backToForm(): void {
  choosing.value = false
  workspaces.value = []
  currentWorkspaceId.value = ''
  setToken(null)
}
</script>

<template>
  <div
    class="login"
    :class="{ 'login--leaving': leaving }"
    :data-tauri-drag-region="macOverlayTitlebar ? '' : undefined"
  >
    <NeumorphismCard class="login__card" :elevation="3" :radius="24">
      <div class="login__head">
        <span class="login__logo" aria-hidden="true">E</span>
        <h1 class="login__title">EchoTeam</h1>
      </div>

      <!-- 多工作区选择：登录成功但身份不唯一时先问一句"你要以谁的身份进来" -->
      <div v-if="choosing" class="workspace-picker">
        <p class="workspace-picker__intro">
          这个账号在多个工作区里都有身份，请选择要进入的那一个：
        </p>

        <NeumorphismAlert
          v-if="error"
          type="error"
          title="无法进入该工作区"
          :message="error"
          :closable="false"
        />

        <ul class="workspace-picker__list">
          <li v-for="item in workspaces" :key="item.workspace.id">
            <NeumorphismButton
              class="workspace-picker__item"
              variant="raised"
              :size="44"
              :loading="enteringId === item.workspace.id"
              :disabled="enteringId !== ''"
              @click="enterWorkspace(item.workspace.id)"
            >
              <span class="workspace-picker__name">{{ item.workspace.name }}</span>
              <span class="workspace-picker__meta">
                {{ ROLE_LABEL[item.role] }}
                <template v-if="item.workspace.id === currentWorkspaceId"> · 当前令牌</template>
              </span>
            </NeumorphismButton>
          </li>
        </ul>

        <NeumorphismButton variant="ghost" :size="32" @click="backToForm">返回重新登录</NeumorphismButton>
      </div>

      <form v-else class="login__form" @submit.prevent="submit">
        <NeumorphismInput
          v-model="username"
          label="用户名"
          placeholder="admin"
          autocomplete="username"
          :size="42"
        />
        <NeumorphismInput
          v-model="password"
          type="password"
          label="密码"
          placeholder="admin123"
          autocomplete="current-password"
          :size="42"
        />

        <NeumorphismAlert
          v-if="error"
          type="error"
          title="登录失败"
          :message="error"
          :closable="false"
        />

        <NeumorphismButton
          class="login__submit"
          type="submit"
          variant="primary"
          :size="44"
          :loading="submitting || leaving"
          :disabled="submitting || leaving"
        >
          {{ submitting || leaving ? '正在登录…' : '登录' }}
        </NeumorphismButton>
      </form>

      <!--
        服务端地址。
        浏览器形态下是同源、地址天然正确，这一栏折叠着不打扰人；
        桌面壳/手机壳里页面来自 tauri://，请求必须打到绝对地址，
        地址错了就只会看到"无法连接服务端"，这里给一条自救路径。
      -->
      <div class="server">
        <button
          type="button"
          class="server__toggle"
          :aria-expanded="showServer"
          @click="showServer = !showServer"
        >
          <span>服务器</span>
          <code class="server__current">{{ displayBase() || '同源' }}</code>
          <span class="server__chevron" :class="{ 'server__chevron--open': showServer }">▾</span>
        </button>

        <div v-if="showServer" class="server__body">
          <NeumorphismInput
            v-model="serverDraft"
            label="服务端地址"
            placeholder="http://192.168.31.151:8788"
            :size="38"
            @update:model-value="markServerDirty"
          />
          <p class="server__hint">
            浏览器直开时留空即同源；桌面/手机客户端必须填写完整地址（含端口）。
          </p>

          <NeumorphismAlert
            v-if="probeResult"
            :type="probeResult.ok ? 'success' : 'error'"
            :title="probeResult.ok ? '连接正常' : '连接失败'"
            :message="probeResult.text"
            :closable="false"
          />

          <div class="server__actions">
            <NeumorphismButton
              variant="raised"
              :size="34"
              :loading="probing"
              :disabled="probing || normalizedDraft() === ''"
              @click="probeServer"
            >
              测试连接
            </NeumorphismButton>
            <NeumorphismButton
              variant="primary"
              :size="34"
              :disabled="!serverDirty"
              @click="applyServer"
            >
              {{ serverDirty ? '保存并重新加载' : '已是当前地址' }}
            </NeumorphismButton>
          </div>
        </div>
      </div>
    </NeumorphismCard>
  </div>
</template>

<style scoped lang="scss">
.login {
  height: 100%;
  display: grid;
  place-items: center;
  padding: var(--et-pad-state);
  box-sizing: border-box;
  background-color: var(--nm-bg-color);
}

.login__card {
  width: min(440px, 100%);
  padding: var(--et-pad-state);
  box-sizing: border-box;
}

/* ============================================================
 * 退场：登录成功 → 元素回归背景平面
 *
 * 新拟态里「离平面多高」全靠阴影画出来——把阴影收掉，卡片、输入井、
 * 凸起按钮、Logo 块就一并贴回背景平面。所以退场不是飞走/缩小消失，
 * 而是「收光」：
 *   1. `.login--leaving` 把整棵卡片子树的 --nm-shadow-* 退成透明：
 *      各组件自己的 box-shadow 过渡会把这些阴影平顺地抹掉；
 *   2. 卡片轻微内缩（scale 1 → .985，与 ui-frame 的 hover-sink 同一手法）；
 *   3. 内容自上而下错峰淡出（标题 → 输入框 → 登录按钮 → 服务器行）。
 * 总长 520ms，末了 App.vue 收到 leave-end 才挂主界面（见脚本 LEAVE_MS）。
 * ============================================================ */
.login--leaving {
  --nm-shadow-dark: transparent;
  --nm-shadow-light: transparent;
  --nm-shadow-dark-strong: transparent;
  --nm-shadow-light-strong: transparent;
  --nm-shadow-dark-deep: transparent;
  --nm-shadow-light-deep: transparent;
  --nm-shadow-ambient-subtle: transparent;
  --nm-shadow-ambient-sm: transparent;
  --nm-shadow-ambient-md: transparent;
  --nm-shadow-ambient-lg: transparent;
  --nm-shadow-ambient-xl: transparent;
  --nm-shadow-ambient-2xl: transparent;
  --nm-shadow-ambient-3xl: transparent;
  --nm-shadow-light-ambient-sm: transparent;
  --nm-shadow-light-ambient-md: transparent;
  --nm-shadow-light-ambient-lg: transparent;
  --nm-shadow-light-ambient-xl: transparent;
}

/* 卡片的三层阴影来自 .nm-card--elevation-3（ui-frame）：用更高特异性把它的
   过渡收紧到与退场同一拍，并带上卡片的内缩 */
.login .login__card {
  transition:
    box-shadow 440ms cubic-bezier(0.4, 0, 0.2, 1),
    background-color 440ms cubic-bezier(0.4, 0, 0.2, 1),
    transform 520ms cubic-bezier(0.4, 0, 0.2, 1);
  will-change: transform;
}

.login--leaving .login__card {
  transform: scale(0.985);
  pointer-events: none;
}

/* 本页自绘的阴影（Logo 块、服务器托盘）没有自己的过渡，得补上，
   否则阴影会在退场第一帧直接跳成透明 */
.login__logo,
.server {
  transition: box-shadow 400ms cubic-bezier(0.4, 0, 0.2, 1);
}

/* 内容逐块错峰淡出。子组件的根节点带着本组件的 scoped 标记，
   但子组件内部（表单 / 选择列表）要用 :deep 才够得着 */
.login--leaving .login__card :deep(.login__head),
.login--leaving .login__card :deep(.server),
.login--leaving .login__card :deep(.login__form) > *,
.login--leaving .login__card :deep(.workspace-picker) > * {
  opacity: 0;
  transition: opacity 280ms cubic-bezier(0.4, 0, 0.2, 1);
}

.login--leaving .login__card :deep(.server) {
  transition-delay: 150ms;
}

@for $i from 1 through 5 {
  .login--leaving .login__card :deep(.login__form) > *:nth-child(#{$i}),
  .login--leaving .login__card :deep(.workspace-picker) > *:nth-child(#{$i}) {
    transition-delay: #{40 + ($i - 1) * 24}ms;
  }
}

/* 系统开了「减弱动效」：不演了（脚本那侧同样不等 LEAVE_MS，直接报 leave-end） */
@media (prefers-reduced-motion: reduce) {
  .login .login__card,
  .login__logo,
  .server,
  .login--leaving .login__card :deep(.login__head),
  .login--leaving .login__card :deep(.server),
  .login--leaving .login__card :deep(.login__form) > *,
  .login--leaving .login__card :deep(.workspace-picker) > * {
    transition: none;
  }
}

.login__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-section);
  margin-bottom: var(--et-gap-section);
}

.login__logo {
  flex: none;
  width: 48px;
  height: 48px;
  border-radius: var(--nm-border-radius-md);
  display: grid;
  place-items: center;
  font-size: var(--nm-font-2xl);
  font-weight: 700;
  color: var(--nm-text-on-primary);
  background-color: var(--nm-primary-color);
  box-shadow:
    4px 4px 12px var(--nm-shadow-dark),
    -3px -3px 10px var(--nm-shadow-light);
}

.login__title {
  min-width: 0;
  margin: 0;
  font-size: var(--nm-heading-h3-size);
  font-weight: 700;
  color: var(--nm-text-primary);
  letter-spacing: -0.02em;
}

.workspace-picker {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
}

.workspace-picker__intro {
  margin: 0;
  font-size: var(--nm-font-sm);
  color: var(--nm-text-secondary);
}

.workspace-picker__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
  max-height: 260px;
  overflow-y: auto;
  scrollbar-width: thin;
}

.workspace-picker__item {
  width: 100%;
  justify-content: space-between;
  gap: var(--et-gap-inline);
}

.workspace-picker__name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-picker__meta {
  flex: none;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.login__form {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-section);
}

.login__submit {
  width: 100%;
  justify-content: center;
}

.server {
  margin-top: var(--et-gap-section);
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-chat-tray-bg);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);
  overflow: hidden;
}

.server__toggle {
  width: 100%;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  padding: var(--et-pad-row) var(--et-pad-panel);
  border: 0;
  background: none;
  cursor: pointer;
  font: inherit;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-secondary);
  text-align: left;

  &:hover {
    color: var(--nm-text-primary);
  }
}

/* 地址经常比容器宽（含端口与路径前缀），必须允许中间截断，
   否则会把整行撑开、把"服务器"两个字挤变形。 */
.server__current {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--nm-font-mono);
  color: var(--nm-text-placeholder);
}

.server__chevron {
  flex: none;
  transition: transform 0.16s ease;

  &--open {
    transform: rotate(180deg);
  }
}

.server__body {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-stack);
  padding: 0 var(--et-pad-panel);
}

.server__hint {
  margin: 0;
  font-size: var(--nm-font-xs);
  line-height: 1.5;
  color: var(--nm-text-placeholder);
}

.server__actions {
  display: flex;
  gap: var(--et-gap-inline);
  justify-content: flex-end;
}

/*
 * 移动端。
 *
 * 桌面用 `place-items: center` 把卡片放在正中是对的——640px 高以上的屏幕
 * 里，卡片永远比视口矮。手机上则相反：软键盘弹起后可视高度可能只剩 300px，
 * 居中布局会让卡片**上下同时溢出**，而顶部那部分滚不到（grid 居中时
 * 溢出的方向是双向的，浏览器只保证"居中"，不保证"可达"）。
 *
 * 所以窄屏改成从顶部开始排列 + 允许纵向滚动。键盘弹起时用户能一路滚到
 * 输入框和登录按钮。
 */
@media (max-width: 768px) {
  .login {
    height: auto;
    min-height: 100dvh;
    place-items: start center;
    overflow-y: auto;
    padding-top: max(var(--et-pad-panel), env(safe-area-inset-top, 0px));
    padding-right: max(var(--et-pad-panel), env(safe-area-inset-right, 0px));
    padding-bottom: max(var(--et-pad-panel), env(safe-area-inset-bottom, 0px));
    padding-left: max(var(--et-pad-panel), env(safe-area-inset-left, 0px));
  }

  /* 卡片的内边距在窄屏再收一档：24 + 24 两层把可用宽度压掉 96px */
  .login__card {
    padding: var(--et-pad-panel);
  }
}

</style>
