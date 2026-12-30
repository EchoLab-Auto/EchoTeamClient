<script setup lang="ts">
/**
 * 组织文档空间：一个团队（组织 / 子组织）自己的文档。
 *
 * ## 是什么
 *
 * 主区页面或弹窗共用列表 → 编辑视图。每篇文档 = 标题 +
 * Markdown 正文，存服务端 `team_docs` 表（`/api/teams/{id}/docs`、`/api/docs/{id}`）。
 *
 * ## 权限（与服务端一致）
 *
 * - 读 / 写：工作区成员都能看、都能编辑（访客只读，编辑控件禁用）；
 * - 删：创建者本人，或管理员 / 所有者；
 * - 标题必填（≤120 字），正文上限 512KB（服务端校验，前端只做空标题提示）。
 *
 * ## 草稿保存
 *
 * 点「保存」才发请求（不做自动保存——把半句话写进别人的文档比丢改动更糟）。
 * Ctrl/Cmd+S 等同于点保存；「预览」按钮在正文与渲染后的 Markdown 之间切换。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  NeumorphismAlert,
  NeumorphismButton,
  NeumorphismIcon,
  NeumorphismInput,
  NeumorphismModal,
  NeumorphismTextarea,
  useToast,
} from '@echolab-auto/ui-frame'
import {
  createTeamDoc,
  deleteTeamDoc,
  errorMessage,
  getTeamDoc,
  listTeamDocs,
  updateTeamDoc,
} from '../api/http'
import type { TeamDoc, TeamDocSummary } from '../api/types'
import { channelState } from '../stores/channels'
import { isAdminRole, session } from '../stores/session'
import { formatRelativeTime } from '../utils/format'
import { renderMarkdown } from '../utils/markdown'

const props = defineProps<{
  modelValue: boolean
  /** 侧栏入口直接占用主区，其他入口默认仍为弹窗。 */
  inline?: boolean
  /** 文档空间属于哪个团队（组织 / 子组织） */
  teamId: string | null
  /** 显示用的团队名（标题 / 面包屑） */
  teamName?: string
}>()
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()
const toast = useToast({ maxCount: 3 })
const me = computed(() => session.me)
/** 访客只读（服务端 `Capability::EditDocs`）；普通成员都能建 / 改 */
const canEdit = computed<boolean>(() => me.value?.role !== 'guest')
const title = computed(() => (props.teamName !== undefined && props.teamName !== '' ? props.teamName : '文档空间'))

// ─────────────────────────── 列表 ───────────────────────────

const docs = ref<TeamDocSummary[]>([])
const loading = ref(false)
const listError = ref('')

async function loadDocs(): Promise<void> {
  const teamId = props.teamId
  if (teamId === null || teamId === '') {
    docs.value = []
    return
  }
  loading.value = true
  listError.value = ''
  try {
    docs.value = await listTeamDocs(teamId)
  } catch (cause) {
    listError.value = errorMessage(cause)
  } finally {
    loading.value = false
  }
}

/** 成员 id → 显示名（文档的创建者 / 最后编辑者） */
function memberName(id: string): string {
  return channelState.members.find(member => member.id === id)?.display_name ?? '某人'
}

// ─────────────────────────── 编辑 ───────────────────────────

/**
 * 正在编辑的文档；`null` = 列表视图。`id === null` 表示还没保存过的新文档。
 */
const editing = ref<{ id: string | null; title: string; body: string } | null>(null)
const original = ref({ title: '', body: '' })
const saving = ref(false)
const saveError = ref('')
const loadingDoc = ref(false)
const preview = ref(false)
const confirmDelete = ref(false)
const deleting = ref(false)

const dirty = computed<boolean>(
  () =>
    editing.value !== null &&
    (editing.value.title !== original.value.title || editing.value.body !== original.value.body),
)

const renderedHtml = computed<string>(() =>
  editing.value === null ? '' : renderMarkdown(editing.value.body),
)

/** 删：创建者本人，或管理员 / 所有者（服务端还会再校验） */
const canDelete = computed<boolean>(() => {
  const current = editing.value
  if (current === null || current.id === null) return false
  if (isAdminRole(me.value?.role)) return true
  return docs.value.find(doc => doc.id === current.id)?.created_by === me.value?.id
})

async function openDoc(summary: TeamDocSummary): Promise<void> {
  if (loadingDoc.value) return
  loadingDoc.value = true
  listError.value = ''
  try {
    const full: TeamDoc = await getTeamDoc(summary.id)
    editing.value = { id: full.id, title: full.title, body: full.body }
    original.value = { title: full.title, body: full.body }
    preview.value = false
    saveError.value = ''
    confirmDelete.value = false
  } catch (cause) {
    listError.value = errorMessage(cause)
  } finally {
    loadingDoc.value = false
  }
}

function startNew(): void {
  editing.value = { id: null, title: '', body: '' }
  original.value = { title: '', body: '' }
  preview.value = false
  saveError.value = ''
  confirmDelete.value = false
}

function canLeave(): boolean {
  return !dirty.value || window.confirm('文档有未保存的改动，确定放弃吗？')
}

defineExpose({ canLeave })

function setOpen(value: boolean): void {
  if (!value && !canLeave()) return
  emit('update:modelValue', value)
}

function backToList(): void {
  if (!canLeave()) return
  editing.value = null
  preview.value = false
  confirmDelete.value = false
  saveError.value = ''
  void loadDocs()
}

async function save(): Promise<void> {
  const current = editing.value
  const teamId = props.teamId
  if (current === null || saving.value || teamId === null || teamId === '' || !canEdit.value) return
  const nextTitle = current.title.trim()
  if (nextTitle === '') {
    saveError.value = '请输入文档标题'
    return
  }
  saving.value = true
  saveError.value = ''
  try {
    let saved: TeamDoc
    if (current.id === null) {
      saved = await createTeamDoc(teamId, { title: nextTitle, body: current.body })
      toast.addToast({ message: `已创建「${saved.title}」`, type: 'success' })
    } else {
      saved = await updateTeamDoc(current.id, { title: nextTitle, body: current.body })
      toast.addToast({ message: '已保存', type: 'success' })
    }
    editing.value = { id: saved.id, title: saved.title, body: saved.body }
    original.value = { title: saved.title, body: saved.body }
    void loadDocs()
  } catch (cause) {
    saveError.value = errorMessage(cause)
  } finally {
    saving.value = false
  }
}

async function doDelete(): Promise<void> {
  const current = editing.value
  if (current === null || current.id === null || deleting.value) return
  deleting.value = true
  saveError.value = ''
  try {
    await deleteTeamDoc(current.id)
    toast.addToast({ message: '已删除文档', type: 'success' })
    editing.value = null
    confirmDelete.value = false
    void loadDocs()
  } catch (cause) {
    saveError.value = errorMessage(cause)
  } finally {
    deleting.value = false
    confirmDelete.value = false
  }
}

// ─────────────────────────── 开关 / 快捷键 ───────────────────────────

watch(
  [() => props.modelValue, () => props.teamId],
  ([isOpen]) => {
    if (!isOpen) return
    editing.value = null
    preview.value = false
    saveError.value = ''
    listError.value = ''
    confirmDelete.value = false
    void loadDocs()
  },
  { immediate: true },
)

function onKeydown(event: KeyboardEvent): void {
  if (!props.modelValue) return
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    if (editing.value !== null && canEdit.value) void save()
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <component
    :is="inline ? 'section' : NeumorphismModal"
    v-if="!inline || modelValue"
    v-bind="inline ? { class: 'doc-page' } : {
      modelValue,
      'onUpdate:modelValue': setOpen,
      title: `文档空间 · ${title}`,
      size: 820,
      footer: false,
    }"
  >
    <div class="doc-space">
      <header v-if="inline" class="doc-space__head">
        <h2 class="doc-page__title">文档中心</h2>
        <NeumorphismButton variant="ghost" :size="34" @click="setOpen(false)">
          <NeumorphismIcon name="arrow-left" size="xs" />
          返回聊天
        </NeumorphismButton>
      </header>
      <!-- ═══════════ 列表视图 ═══════════ -->
      <template v-if="editing === null">
        <div class="doc-space__head">
          <div class="doc-space__head-text">
            <span class="doc-space__name">{{ title }}</span>
            <span class="doc-space__sub">文档空间 · {{ docs.length }} 篇</span>
          </div>
          <NeumorphismButton v-if="canEdit" variant="primary" :size="34" @click="startNew">
            <NeumorphismIcon name="plus" size="xs" />
            新建文档
          </NeumorphismButton>
        </div>

        <NeumorphismAlert
          v-if="listError"
          type="error"
          title="加载失败"
          :message="listError"
          :closable="false"
        />

        <p v-if="loading" class="doc-space__hint">加载中…</p>
        <p v-else-if="docs.length === 0" class="doc-space__empty">
          这个文档空间还没有文档。{{ canEdit ? '点「新建文档」写第一篇。' : '' }}
        </p>
        <ul v-else class="doc-space__list">
          <li v-for="doc in docs" :key="doc.id">
            <button type="button" class="doc-row" @click="openDoc(doc)">
              <span class="doc-row__icon">
                <NeumorphismIcon name="file-text" size="sm" tone="muted" />
              </span>
              <span class="doc-row__body">
                <span class="doc-row__title">{{ doc.title }}</span>
                <span class="doc-row__meta">
                  {{ memberName(doc.updated_by) }} 编辑 · {{ formatRelativeTime(doc.updated_at) }}
                </span>
              </span>
              <NeumorphismIcon name="chevron-right" size="xs" tone="muted" />
            </button>
          </li>
        </ul>
      </template>

      <!-- ═══════════ 关注 / 编辑视图 ═══════════ -->
      <template v-else>
        <div class="doc-space__editor-head">
          <NeumorphismButton
            variant="ghost"
            :size="32"
            title="返回文档列表"
            aria-label="返回文档列表"
            @click="backToList"
          >
            <NeumorphismIcon name="arrow-left" size="xs" />
            文档列表
          </NeumorphismButton>
          <span class="doc-space__crumb">{{ editing.id === null ? '新文档' : editing.title || '未命名' }}</span>
          <span class="doc-space__spacer" />
          <NeumorphismButton
            variant="ghost"
            :size="32"
            :pressed="preview"
            :title="preview ? '回到编辑' : '预览渲染效果'"
            @click="preview = !preview"
          >
            <NeumorphismIcon name="eye" size="xs" />
            {{ preview ? '编辑' : '预览' }}
          </NeumorphismButton>
          <NeumorphismButton
            v-if="canEdit"
            variant="primary"
            :size="32"
            :loading="saving"
            :disabled="saving || !dirty"
            title="保存（Ctrl / Cmd + S）"
            @click="save"
          >
            保存
          </NeumorphismButton>
          <NeumorphismButton
            v-if="canDelete && !confirmDelete"
            variant="ghost"
            :size="32"
            title="删除这篇文档"
            @click="confirmDelete = true"
          >
            <NeumorphismIcon name="trash" size="xs" />
            删除
          </NeumorphismButton>
        </div>

        <div v-if="confirmDelete" class="doc-space__confirm">
          <span class="doc-space__confirm-text">确定删除「{{ editing.title || '未命名' }}」？删除后不可恢复。</span>
          <NeumorphismButton variant="ghost" :size="32" :disabled="deleting" @click="confirmDelete = false">
            取消
          </NeumorphismButton>
          <NeumorphismButton variant="primary" :size="32" :loading="deleting" @click="doDelete">
            删除
          </NeumorphismButton>
        </div>

        <NeumorphismInput
          v-model="editing.title"
          :size="40"
          placeholder="文档标题"
          aria-label="文档标题"
          :maxlength="120"
          :disabled="!canEdit || saving"
        />

        <p v-if="!canEdit" class="doc-space__hint">访客只能查看文档，不能编辑。</p>

        <NeumorphismTextarea
          v-if="!preview"
          v-model="editing.body"
          class="doc-space__body"
          :size="inline ? 36 : 380"
          placeholder="用 Markdown 写文档……（# 标题、**粗体**、`代码`、- 列表、> 引用）"
          aria-label="文档正文"
          :disabled="!canEdit || saving"
        />
        <!-- 正文渲染结果：renderMarkdown 已把全部用户输入转义，只输出白名单标签 -->
        <div v-else class="doc-space__preview md-body" v-html="renderedHtml" />

        <NeumorphismAlert
          v-if="saveError"
          type="error"
          title="保存失败"
          :message="saveError"
          :closable="false"
        />

        <p v-if="editing.id !== null" class="doc-space__meta">
          {{ dirty ? '有未保存的改动' : '已保存' }} · 最后编辑：{{ memberName(
            docs.find(doc => doc.id === editing?.id)?.updated_by ?? me?.id ?? '',
          ) }}
        </p>
      </template>
    </div>
  </component>
</template>

<style scoped lang="scss">
.doc-space {
  display: flex;
  flex-direction: column;
  gap: var(--et-gap-block);
  min-height: 320px;
}
.doc-page {
  box-sizing: border-box;
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  padding: var(--et-gap-block);
  overflow: auto;

  .doc-space {
    flex: 1;
    min-height: 0;
  }

  .doc-space > * {
    flex-shrink: 0;
  }

  .doc-space__list,
  .doc-space__preview,
  .doc-space__body {
    flex: 1 1 0;
    min-height: 10rem;
    max-height: none;
  }

  .doc-space__body,
  .doc-space__body :deep(.nm-textarea) {
    display: flex;
    flex-direction: column;
  }

  .doc-space__body :deep(.nm-textarea),
  .doc-space__body :deep(textarea) {
    flex: 1;
    min-height: 0;
    resize: none;
  }
}

.doc-page__title {
  margin: 0;
  flex: 1;
  font-size: var(--nm-font-lg);
  color: var(--nm-text-primary);
}
.doc-space__head {
  display: flex;
  align-items: center;
  gap: var(--et-gap-block);
}

.doc-space__head-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.doc-space__name {
  font-size: var(--nm-font-lg);
  font-weight: 700;
  color: var(--nm-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-space__sub,
.doc-space__hint,
.doc-space__meta {
  margin: 0;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.doc-space__empty {
  margin: 0;
  padding: 24px 0;
  text-align: center;
  font-size: var(--nm-font-sm);
  color: var(--nm-text-placeholder);
}

.doc-space__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 52vh;
  overflow-y: auto;
  scrollbar-width: thin;
}

.doc-row {
  appearance: none;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  gap: var(--et-gap-inline);
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--nm-border-radius-sm);
  text-align: left;
  cursor: pointer;
  color: var(--nm-text-primary);

  &:hover {
    background-color: color-mix(in srgb, var(--nm-shadow-ambient-md) 60%, transparent);
  }
}

.doc-row__icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-raised);
}

.doc-row__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.doc-row__title {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-row__meta {
  font-size: var(--nm-font-xs);
  color: var(--nm-text-placeholder);
}

.doc-space__editor-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--et-gap-inline);
}

.doc-space__crumb {
  font-size: var(--nm-font-sm);
  font-weight: 600;
  color: var(--nm-text-secondary);
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-space__spacer {
  flex: 1;
}

.doc-space__confirm {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--et-gap-inline);
  padding: 8px 10px;
  border-radius: var(--nm-border-radius-sm);
  background-color: color-mix(in srgb, var(--nm-color-error) 12%, transparent);
}

.doc-space__confirm-text {
  flex: 1;
  min-width: 160px;
  font-size: var(--nm-font-xs);
  color: var(--nm-text-primary);
}

.doc-space__preview {
  min-height: 380px;
  max-height: 52vh;
  overflow-y: auto;
  padding: 12px 14px;
  border-radius: var(--nm-border-radius-md);
  background-color: var(--nm-surface-color);
  box-shadow:
    inset 2px 2px 6px var(--nm-shadow-dark),
    inset -2px -2px 6px var(--nm-shadow-light);
  color: var(--nm-text-primary);
  font-size: var(--nm-font-base);
  line-height: 1.7;
  scrollbar-width: thin;
}

/* 渲染后的 Markdown 排版 */
.doc-space__preview :deep(.md-h) {
  margin: 14px 0 6px;
  font-weight: 700;
  line-height: 1.35;
}

.doc-space__preview :deep(.md-h1) { font-size: 22px; }
.doc-space__preview :deep(.md-h2) { font-size: 18px; }
.doc-space__preview :deep(.md-h3) { font-size: 16px; }
.doc-space__preview :deep(.md-h4),
.doc-space__preview :deep(.md-h5),
.doc-space__preview :deep(.md-h6) { font-size: 14px; }

.doc-space__preview :deep(.md-p) {
  margin: 6px 0;
}

.doc-space__preview :deep(.md-list) {
  margin: 6px 0;
  padding-left: 22px;
}

.doc-space__preview :deep(.md-quote) {
  margin: 8px 0;
  padding: 2px 12px;
  border-left: 3px solid var(--nm-accent-text);
  color: var(--nm-text-secondary);
}

.doc-space__preview :deep(.md-code) {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: var(--nm-border-radius-sm);
  background-color: var(--nm-surface-raised);
  overflow-x: auto;
  font-family: var(--nm-font-mono);
  font-size: var(--nm-font-xs);
  line-height: 1.6;
  white-space: pre;
}

.doc-space__preview :deep(.md-code-inline) {
  padding: 1px 5px;
  border-radius: 4px;
  background-color: var(--nm-surface-raised);
  font-family: var(--nm-font-mono);
  font-size: 0.92em;
}

.doc-space__preview :deep(.md-hr) {
  margin: 12px 0;
  border: 0;
  border-top: 1px solid var(--nm-shadow-dark);
}

.doc-space__preview :deep(a) {
  color: var(--nm-accent-text);
}

@media (max-width: 520px) {
  .doc-space__crumb {
    max-width: 100%;
  }
}
</style>
