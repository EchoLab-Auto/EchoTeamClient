<script setup lang="ts">
/**
 * 登录页。
 *
 * 预填 admin/admin123 并显式标注"开发默认账号"：这是 M0 的种子数据，
 * 界面上写清楚比藏在 README 里更不容易被误当成生产账号。
 * 错误直接展示服务端返回的 message（例如"用户名或密码错误"），不做二次包装。
 */
import { ref } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismCard,
  NeumorphismInput,
  NeumorphismStatusDot,
} from '@echolab-auto/ui-frame'
import { errorMessage } from '../api/http'
import { login } from '../stores/session'

const username = ref('admin')
const password = ref('admin123')
const error = ref('')
const submitting = ref(false)

async function submit(): Promise<void> {
  if (submitting.value) return
  error.value = ''
  if (username.value.trim() === '' || password.value === '') {
    error.value = '请输入用户名与密码'
    return
  }
  submitting.value = true
  try {
    await login(username.value.trim(), password.value)
  } catch (cause) {
    // HTTP 层已把 {code,message} 归一成 HttpError，这里拿到的就是服务端原文
    error.value = errorMessage(cause)
  } finally {
    submitting.value = false
  }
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

      <form class="login__form" @submit.prevent="submit">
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
