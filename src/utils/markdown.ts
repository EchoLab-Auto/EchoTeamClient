/**
 * 组织文档的 Markdown 渲染（够用就好，不引第三方依赖）。
 *
 * ## 为什么自己写而不是上 marked / markdown-it
 *
 * 客户端目前一个第三方渲染库都没有（依赖只有 vue + ui-frame），为了一份「文档空间」
 * 引一个包体不小的解析器 + 它的 CSS，不划算。这里只支持文档里真正会用到的语法：
 * 标题、段落、换行、粗体 / 斜体 / 删除线、行内代码、代码块、有序 / 无序列表、
 * 引用、分隔线、http(s) 链接。
 *
 * ## 安全
 *
 * **先把所有用户输入转义，再做任何替换**：产出的 HTML 里只会有本文件写死的标签，
 * 链接只认 `http(s)://`（`javascript:` 之类直接当普通文字）。这样 `v-html` 可以放心用。
 */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** 任意文本 → 可安全放进 v-html 的片段。 */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, char => HTML_ESCAPES[char] ?? char)
}

/** 行内格式：**粗体**、*斜体*、~~删除线~~、`代码`、[文字](http 链接) */
function renderInline(raw: string): string {
  // 先切出行内代码（里面的 * / [ ] 不该被当成格式）
  const parts = raw.split(/(`[^`]+`)/g)
  const out: string[] = []
  for (const part of parts) {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      out.push(`<code class="md-code-inline">${escapeHtml(part.slice(1, -1))}</code>`)
      continue
    }
    let html = escapeHtml(part)
    // 链接：只认 http(s)，其余原样当文字
    html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, text, url) => {
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`
    })
    // 粗体先于斜体（避免 ** 被单个 * 规则吃掉）
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    html = html.replace(/__([^_]+)__/g, '<strong>$1</strong>')
    html = html.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    out.push(html)
  }
  return out.join('')
}

/**
 * Markdown → HTML（已转义，可直接 v-html）。
 *
 * 块级语法按行扫描：代码块 → 标题 → 分隔线 → 引用 → 列表 → 段落。
 * 遇到不认识的块就当段落文字（不会丢内容）。
 */
export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const html: string[] = []
  let i = 0

  const isBlockStart = (line: string): boolean =>
    /^\s*```/.test(line) ||
    /^#{1,6}\s+/.test(line) ||
    /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
    /^\s*>\s?/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line)

  while (i < lines.length) {
    const line = lines[i]

    // 代码块
    const fence = /^\s*```(.*)$/.exec(line)
    if (fence !== null) {
      const lang = fence[1].trim()
      const body: string[] = []
      i += 1
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        body.push(lines[i])
        i += 1
      }
      i += 1 // 跳掉收尾的 ```
      const langAttr = lang !== '' ? ` data-lang="${escapeHtml(lang)}"` : ''
      html.push(`<pre class="md-code"${langAttr}><code>${escapeHtml(body.join('\n'))}</code></pre>`)
      continue
    }

    // 空行
    if (line.trim() === '') {
      i += 1
      continue
    }

    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      const level = heading[1].length
      html.push(`<h${level} class="md-h md-h${level}">${renderInline(heading[2].trim())}</h${level}>`)
      i += 1
      continue
    }

    // 分隔线
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      html.push('<hr class="md-hr" />')
      i += 1
      continue
    }

    // 引用（连续的 > 行合成一块）
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      html.push(`<blockquote class="md-quote">${renderMarkdown(quote.join('\n'))}</blockquote>`)
      continue
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''))
        i += 1
      }
      html.push(`<ul class="md-list">${items.map(item => `<li>${renderInline(item)}</li>`).join('')}</ul>`)
      continue
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i += 1
      }
      html.push(`<ol class="md-list md-list--ordered">${items.map(item => `<li>${renderInline(item)}</li>`).join('')}</ol>`)
      continue
    }

    // 段落：连续的非块起始行，行内换行保留成 <br>
    const para: string[] = []
    while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i])) {
      para.push(lines[i].trim())
      i += 1
    }
    // 防御：若当前行是块起始却没被上面任何分支吃掉（理论上不会），至少前进一行
    if (para.length === 0) {
      para.push(lines[i].trim())
      i += 1
    }
    html.push(`<p class="md-p">${para.map(renderInline).join('<br />')}</p>`)
  }

  return html.join('\n')
}
