<script setup lang="ts">
/**
 * 登录页。
 *
 * 预填 admin/admin123 并显式标注"开发默认账号"：这是 M0 的种子数据，
 * 界面上写清楚比藏在 README 里更不容易被误当成生产账号。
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
 * 进入主界面的最后一步复用 session store 的 `restore()`：它已经封装好
 * "拿当前令牌拉 bootstrap + 置 authenticated"，在这里重写一遍只会多一份真相。
 */
import { ref } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismCard,
  NeumorphismInput,
  NeumorphismStatusDot,
} from '@echolab-auto/ui-frame'
import { errorMessage, login as apiLogin, setToken, switchWorkspace } from '../api/http'
import type { Role, WorkspaceMembership } from '../api/types'
import { restore, session } from '../stores/session'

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
    await restore()
    if (session.status !== 'authenticated') {
      // restore() 失败会自行 logout，这里只补一句可读的原因（它把原始异常吞了）
      throw new Error('无法进入该工作区，请重试或换一个身份')
    }
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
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
  <div class="login">
    <NeumorphismCard class="login__card" :elevation="3" :radius="24">
      <div class="login__head">
        <span class="login__logo" aria-hidden="true">E</span>
        <div class="login__head-text">
          <h1 class="login__title">EchoTeam</h1>
          <p class="login__subtitle">把 Agent 当作一等成员的即时通讯</p>
        </div>
      </div>

      <ul class="login__points">
        <li><NeumorphismStatusDot status="online" :size="7" :pulse="false" />Agent 与人类在同一张成员表，可被 @、有在线状态</li>
        <li><NeumorphismStatusDot status="busy" :size="7" :pulse="false" />消息可含推理块与工具调用块，折叠展示而非压成文本</li>
        <li><NeumorphismStatusDot status="connecting" :size="7" :pulse="false" />WebSocket 实时链路，流式增量逐字到达</li>
      </ul>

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
          :loading="submitting"
          :disabled="submitting"
        >
          {{ submitting ? '正在登录…' : '登录' }}
        </NeumorphismButton>
      </form>

      <p class="login__hint">
        <strong>开发默认账号</strong>：<code>admin</code> / <code>admin123</code>
        （服务端首次启动的种子数据）
      </p>
    </NeumorphismCard>
  </div>
</template>

<style scoped lang="scss">
.login {
  height: 100%;
  display: grid;
  place-items: center;
  padding: var(--nm-spacing-lg);
  box-sizing: border-box;
  background:
    radial-gradient(
      62% 48% at 50% 0%,
      color-mix(in srgb, var(--nm-shadow-light) 55%, transparent),
      transparent 72%
    ),
    var(--nm-bg-color);
}

.login__card {
  width: min(440px, 100%);
  padding: var(--nm-spacing-lg);
  box-sizing: border-box;
}

.login__head {
  display: flex;
  align-items: center;
  gap: var(--nm-spacing-md);
  margin-bottom: var(--nm-spacing-md);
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

.login__head-text {
  min-width: 0;
}

.login__title {
  margin: 0;
  font-size: var(--nm-heading-h3-size);
  font-weight: 700;
  color: var(--nm-text-primary);
  letter-spacing: -0.02em;
}

.login__subtitle {
  margin: 2px 0 0;
  font-size: var(--nm-font-sm);
  color: var(--nm-text-secondary);
}

.login__points {
  list-style: none;
  margin: 0 0 var(--nm-spacing-lg);
  padding: var(--nm-spacing-sm) var(--nm-spacing-12);
  display: flex;
  flex-direction: column;
  gap: 6px;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-chat-tray-bg);
  box-shadow:
    inset 1px 1px 4px var(--nm-shadow-dark),
    inset -1px -1px 3px var(--nm-shadow-light);

  li {
    display: flex;
    align-items: flex-start;
    gap: var(--nm-spacing-xs);
    font-size: var(--nm-font-xs);
    line-height: 1.6;
    color: var(--nm-text-secondary);
  }
}

.workspace-picker {
  display: flex;
  flex-direction: column;
  gap: var(--nm-spacing-sm);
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
  gap: var(--nm-spacing-xs);
  max-height: 260px;
  overflow-y: auto;
  scrollbar-width: thin;
}

.workspace-picker__item {
  width: 100%;
  justify-content: space-between;
  gap: var(--nm-spacing-sm);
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
  gap: var(--nm-spacing-md);
}

.login__submit {
  width: 100%;
  justify-content: center;
}

.login__hint {
  margin: var(--nm-spacing-md) 0 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
  text-align: center;

  code {
    font-family: var(--nm-font-mono);
    padding: 1px 4px;
    border-radius: 4px;
    background-color: var(--nm-chat-sunk-bg);
    color: var(--nm-text-secondary);
  }

  strong {
    color: var(--nm-text-secondary);
  }
}
</style>
