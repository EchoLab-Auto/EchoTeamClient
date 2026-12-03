/**
 * 展示层的时间/文本格式化。
 *
 * 为什么不用 dayjs：项目禁止新增依赖，而这里只需要"列表相对时间 + 气泡时刻"
 * 两种格式；手写 40 行比引入一个库更容易控制时区与中文措辞。
 */

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** HH:mm（气泡内的时间，24 小时制，不依赖 locale 的"24:00"怪癖）。 */
export function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function formatFullTime(timestamp: number): string {
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${formatClock(
    timestamp
  )}`
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * 侧栏"最近消息时间"：今天显示时刻，昨天显示"昨天"，一周内显示星期，
 * 更早显示日期。IM 里这一列的信息量来自"多久以前"，绝对日期反而难扫读。
 */
export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const date = new Date(timestamp)
  const today = startOfDay(new Date(now))
  const day = startOfDay(date)
  const dayDiff = Math.round((today - day) / 86_400_000)

  if (dayDiff <= 0) return formatClock(timestamp)
  if (dayDiff === 1) return '昨天'
  if (dayDiff < 7) return WEEKDAYS[date.getDay()] ?? ''
  if (date.getFullYear() === new Date(now).getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

/** 头像缩写：中文取前 2 字，英文取首字母（最多 2 个）。 */
export function initialsOf(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return '?'
  if (/^[\x20-\x7e]+$/.test(trimmed)) {
    const words = trimmed.split(/\s+/).filter(Boolean)
    const letters = words.slice(0, 2).map(word => word.charAt(0))
    return letters.join('').toUpperCase()
  }
  return Array.from(trimmed).slice(0, 2).join('')
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}
