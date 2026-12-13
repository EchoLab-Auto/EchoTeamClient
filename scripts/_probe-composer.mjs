/**
 * 输入区（对话框）精查：量出每个子元素的边界，找出"看起来不齐"的数值证据。
 */
import { readFileSync, mkdirSync } from 'node:fs'
import { chromium } from 'playwright-core'

const TOKEN = readFileSync('/tmp/token.txt', 'utf8').trim()
const EXE = `${process.env.HOME}/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome`
const tag = process.argv[2] ?? 'probe'
mkdirSync('/tmp/ui-shots3', { recursive: true })

const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] })
const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 })
await ctx.addInitScript((t) => localStorage.setItem('echoteam.token', t), TOKEN)
const page = await ctx.newPage()
await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle' })
await page.waitForSelector('.composer-bar', { timeout: 20000 })
await page.waitForTimeout(1500)

const data = await page.evaluate(() => {
  const box = (sel, name) => {
    const el = document.querySelector(sel)
    if (!el) return { name, missing: true }
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return {
      name,
      x: +r.left.toFixed(1),
      y: +r.top.toFixed(1),
      w: +r.width.toFixed(1),
      h: +r.height.toFixed(1),
      right: +r.right.toFixed(1),
      bottom: +r.bottom.toFixed(1),
      pad: cs.padding,
      radius: cs.borderRadius,
      bg: cs.backgroundColor,
      shadow: cs.boxShadow === 'none' ? 'none' : '有阴影',
      border: cs.borderTopWidth + ' ' + cs.borderTopColor,
    }
  }
  return [
    box('.composer-bar', 'composer-bar 外壳'),
    box('.composer-bar__row', 'row 行'),
    box('.composer-bar__attach', '附件按钮 40px'),
    box('.nm-chat-composer', 'ChatComposer 外壳'),
    box('.nm-chat-composer__meta', 'meta 行（取消任务）'),
    box('.nm-chat-composer__row', 'ChatComposer row'),
    box('.nm-chat-composer__field', '输入槽 textarea'),
    box('.nm-chat-composer__send', '发送按钮'),
    box('.nm-chat-composer__cancel', '取消任务按钮'),
    box('.message-list__scroll', '（对照）消息流'),
  ]
})

console.log(JSON.stringify(data, null, 2))

// 只要输入区那一块，放大看清
const bar = await page.locator('.composer-bar').boundingBox()
await page.screenshot({
  path: `/tmp/ui-shots3/${tag}-composer.png`,
  clip: { x: 264, y: Math.max(0, bar.y - 24), width: 720, height: Math.min(820 - bar.y + 24, bar.height + 48) },
})
console.log(`\n截图: /tmp/ui-shots3/${tag}-composer.png`)

await browser.close()
