import { ref, watch } from 'vue'

export const statusLabels = {
  pending: '等待中', dispatching: '派发中', accepted: '已接收', running: '执行中',
  completed: '已完成', failed: '失败', interrupted: '已中断',
}

interface AgentTask {
  task_id: string
  trigger_message_id: string
  agent_id: string
  status: keyof typeof statusLabels
  created_at: number
  updated_at: number
}

// 折叠时传 null。刷新、切频道、卸载都会使上一轮请求失效。
export function useAgentTaskHistory(channel: () => string | null, resolveUrl: (path: string) => string,
  getToken: () => string | null) {
  const tasks = ref<AgentTask[]>([])
  const loading = ref(false)
  const error = ref('')
  const revision = ref(0)
  watch([channel, revision], async ([id], _, onCleanup) => {
    tasks.value = []
    error.value = ''
    loading.value = !!id
    if (!id) return
    const controller = new AbortController()
    const { signal } = controller
    onCleanup(() => controller.abort())
    try {
      const token = getToken()
      if (!token) throw new Error('请先登录')
      const path = `/api/channels/${encodeURIComponent(id)}/agent-tasks?limit=50`
      const response = await fetch(resolveUrl(path), {
        method: 'GET', signal, cache: 'no-store',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(typeof body?.message === 'string' && body.message || `HTTP ${response.status}`)
      }
      if (!Array.isArray(body?.tasks)) throw new Error('任务记录格式不正确')
      if (!signal.aborted) tasks.value = body.tasks
    } catch (cause) {
      if (!signal.aborted) error.value = cause instanceof Error ? cause.message : '请求失败'
    } finally {
      if (!signal.aborted) loading.value = false
    }
  }, { immediate: true })
  return { tasks, loading, error, refresh: () => revision.value++ }
}
