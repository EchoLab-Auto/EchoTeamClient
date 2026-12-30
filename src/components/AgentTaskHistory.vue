<script setup lang="ts">
import { ref } from 'vue'
import { resolveUrl } from '../api/base'
import { getToken } from '../api/http'
import { statusLabels, useAgentTaskHistory } from './agentTaskHistory'

const props = defineProps<{ channelId: string }>()
const open = ref(false)
const { tasks, loading, error, refresh } = useAgentTaskHistory(
  () => open.value ? props.channelId : null, resolveUrl, getToken,
)
const time = (ms: number) => new Date(ms).toLocaleString('zh-CN', { hour12: false })
</script>

<template>
  <div class="history">
    <div class="actions">
      <button type="button" :aria-expanded="open" @click="open = !open">
        {{ open ? '▾' : '▸' }} Agent 任务记录
      </button>
      <button v-if="open" type="button" :disabled="loading" @click="refresh">刷新</button>
    </div>
    <div v-if="open" :key="channelId" class="records" :aria-busy="loading">
      <div v-if="loading" role="status">正在加载任务记录…</div>
      <div v-else-if="error" role="alert">加载失败：{{ error }}。请刷新记录。</div>
      <div v-else-if="!tasks.length" role="status">本频道暂无 Agent 任务记录</div>
      <template v-else>
        <span>最近 {{ tasks.length }} 条 · 只读</span>
        <article v-for="task in tasks" :key="task.task_id">
          <strong>{{ statusLabels[task.status] ?? task.status }}</strong> · Agent {{ task.agent_id }}
          <div>任务：{{ task.task_id }}</div>
          <div>触发消息：{{ task.trigger_message_id }}</div>
          <div>创建：{{ time(task.created_at) }}</div>
          <div>更新：{{ time(task.updated_at) }}</div>
        </article>
      </template>
    </div>
  </div>
</template>

<style scoped>
.history { min-width: 0; font-size: var(--nm-font-sm); color: var(--nm-text-secondary); }
.actions { display: flex; justify-content: space-between; }
button { background: none; border: 0; padding: 8px 0; cursor: pointer; font: inherit; color: var(--nm-text-primary); }
button:hover { text-decoration: underline; }
button:disabled { opacity: .5; cursor: wait; }
.records { max-height: 42vh; overflow: auto; overflow-wrap: anywhere; line-height: 1.6; }
article { margin-top: 6px; padding: 8px 0; border-top: 1px solid var(--nm-shadow-dark); }
strong { color: var(--nm-text-primary); }
</style>
