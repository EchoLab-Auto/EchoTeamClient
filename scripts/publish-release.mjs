#!/usr/bin/env node
/**
 * 把一个构建产物登记成「客户端发行」，让装了旧版的机器能收到更新。
 *
 * ## 为什么是「先传文件，再登记」两步
 *
 * 安装包几十到上百 MB。走 HTTP 上传意味着服务端要实现流式落盘、断点续传、
 * 磁盘配额——而收益只是省一条 `scp`。反过来，服务端在**登记时自己算**
 * SHA-256 和字节数，就没有"人在两个地方抄同一个校验值"的机会。
 *
 * 所以流程是：
 *
 * ```bash
 * # 1. 把安装包放到服务端（任意方式：scp / sftp / 挂载目录）
 * scp EchoTeam_0.2.0_x64-setup.exe me@server:/srv/echoteam/data/releases/files/
 *
 * # 2. 登记（这个脚本：算校验值 → 调接口）
 * node scripts/publish-release.mjs \
 *   --server http://192.168.31.151:8788 \
 *   --token  <管理员令牌> \
 *   --file   ./EchoTeam_0.2.0_x64-setup.exe \
 *   --version 0.2.0 \
 *   --platform windows --arch x86_64 --kind nsis
 * ```
 *
 * ## 登记完之后会发生什么
 *
 * 服务端立刻遍历在线客户端，所有版本低于 `--version` 的连接会当场收到
 * `update_available` 帧。桌面端弹提示条，用户点一下就开始下载安装。
 *
 * ## 版本号规则
 *
 * 只接受 `X.Y.Z` 三段数字。要发测试版用降级版本号（`0.1.99`），不要用
 * `-beta` 后缀——那会让每个客户端都得实现一遍 semver 优先级规则才判断得出
 * 「谁更新」。
 *
 * ## 用法示例
 *
 * ```bash
 * # 只算校验值、打印要执行的命令（不联网，用来检查文件对不对）
 * node scripts/publish-release.mjs --file ./pkg.exe --dry-run
 *
 * # 撤销一个发错的版本
 * node scripts/publish-release.mjs --server … --token … \
 *   --delete --version 0.2.0 --platform windows --arch x86_64
 * ```
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'

// ─────────────────────────── 参数解析 ───────────────────────────

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    if (key === 'dry-run' || key === 'delete' || key === 'help') {
      out[key] = true
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`参数 --${key} 缺少值`)
    }
    out[key] = value
    i += 1
  }
  return out
}

const USAGE = `用法：
  node scripts/publish-release.mjs --file <安装包> --version <X.Y.Z> \\
    --platform <windows|macos|linux|android|web> --arch <x86_64|aarch64|armv7|any> \\
    [--kind <nsis|app|appimage|deb|apk|web>] [--notes <说明>] \\
    [--server <http://host:port>] [--token <管理员令牌>]

  --dry-run        只算校验值并打印，不发请求
  --delete         撤销指定版本（需要 --version/--platform/--arch）
  --token-env <名> 从环境变量读令牌（默认 ECHOTEAM_TOKEN），避免令牌进 shell 历史
`

// ─────────────────────────── 校验 ───────────────────────────

const PLATFORMS = new Set(['windows', 'macos', 'linux', 'android', 'web'])
const ARCHES = new Set(['x86_64', 'aarch64', 'armv7', 'any'])
const KINDS = new Set(['nsis', 'app', 'appimage', 'deb', 'apk', 'web'])

/** 与 `releases::validate_version` 完全一致：三段十进制数字。 */
function isVersion(value) {
  return /^\d+\.\d+\.\d+$/.test(value)
}

/** 按平台推默认安装方式（Linux 优先 AppImage：deb 装不了自动更新）。 */
function defaultKind(platform) {
  switch (platform) {
    case 'windows':
      return 'nsis'
    case 'macos':
      return 'app'
    case 'android':
      return 'apk'
    case 'linux':
      return 'appimage'
    default:
      return 'web'
  }
}

// 0.3.9 正式包证书的公开指纹。校验失败时不向服务端发请求。
function verifyAndroid(path, version) {
  const fingerprint = '86f6183bf009427804fcd183eea7ddea33c4e0f30fa7bd72556a9ef7ecb320fa'
  const report = execFileSync('docker', [
    'run', '--rm', '--network', 'none', '--mount', `type=bind,src=${path},dst=/release.apk,readonly`,
    'echoteam-android-builder', 'bash', '-ec', `
      cd "$ANDROID_HOME/build-tools/36.0.0"
      ./apksigner verify --print-certs /release.apk
      ./zipalign -c 4 /release.apk
      ./aapt dump badging /release.apk
    `,
  ], { encoding: 'utf8' })
  const signers = [...report.matchAll(/^Signer #\d+ certificate SHA-256 digest: (\w+)$/gm)]
  if (signers.length !== 1 || signers[0][1] !== fingerprint) throw new Error('Android 签名证书不匹配')
  const pkg = report.match(/^package: name='com\.echolab\.echoteam' versionCode='(\d+)' versionName='([^']+)'/m)
  if (!pkg || pkg[2] !== version || !/^native-code: .*'arm64-v8a'/m.test(report)) {
    throw new Error('APK 包名、版本或架构不匹配')
  }
  console.log(`Android 验签通过，versionCode=${pkg[1]}`)
}

async function sha256Of(path) {
  const hash = createHash('sha256')
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', resolvePromise)
    stream.on('error', reject)
  })
  return hash.digest('hex')
}

// ─────────────────────────── 主流程 ───────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return
  }

  const server = (args.server ?? process.env.ECHOTEAM_SERVER ?? '').replace(/\/+$/, '')
  const tokenEnv = args['token-env'] ?? 'ECHOTEAM_TOKEN'
  const token = args.token ?? process.env[tokenEnv] ?? ''
  const platform = (args.platform ?? '').trim()
  const arch = (args.arch ?? 'any').trim()
  const version = (args.version ?? '').trim()

  if (!PLATFORMS.has(platform)) {
    throw new Error(`--platform 只能是 ${[...PLATFORMS].join(' / ')}，收到 ${platform || '(空)'}`)
  }
  if (!ARCHES.has(arch)) {
    throw new Error(`--arch 只能是 ${[...ARCHES].join(' / ')}，收到 ${arch}`)
  }
  if (!isVersion(version)) {
    throw new Error(`--version 必须是 X.Y.Z 三段数字，收到 ${version || '(空)'}`)
  }
  if (!server) throw new Error('缺少 --server（或环境变量 ECHOTEAM_SERVER）')

  // ── 撤销 ──
  if (args.delete) {
    requireToken(token, tokenEnv)
    const url = `${server}/api/updates/releases/${encodeURIComponent(version)}/${encodeURIComponent(platform)}/${encodeURIComponent(arch)}`
    const response = await fetch(url, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    })
    if (response.status === 204) {
      console.log(`已撤销 ${version} / ${platform} / ${arch}`)
      return
    }
    throw new Error(`撤销失败：${response.status} ${await response.text()}`)
  }

  // ── 登记 ──
  let file = ''
  let size = 0
  let sha256 = ''
  if (platform !== 'web') {
    if (!args.file) throw new Error('缺少 --file（web 形态才不需要文件）')
    const path = resolve(args.file)
    const info = statSync(path)
    if (!info.isFile()) throw new Error(`${path} 不是文件`)
    size = info.size
    file = basename(path)
    sha256 = await sha256Of(path)
  }

  const kind = (args.kind ?? defaultKind(platform)).trim()
  if (!KINDS.has(kind)) {
    throw new Error(`--kind 只能是 ${[...KINDS].join(' / ')}，收到 ${kind}`)
  }

  if (platform === 'android' || kind === 'apk') {
    if (platform !== 'android' || kind !== 'apk' || arch !== 'aarch64' || !file.endsWith('.apk')) {
      throw new Error('当前 Android 发行仅支持 android / aarch64 / apk')
    }
    verifyAndroid(resolve(args.file), version)
  }

  const payload = {
    version,
    notes: args.notes ?? '',
    platform,
    arch,
    kind,
    file,
  }

  console.log('待登记：')
  console.log(JSON.stringify(payload, null, 2))
  if (file !== '') {
    console.log(`\n本地文件：${file}（${(size / 1024 / 1024).toFixed(1)} MB）`)
    console.log(`SHA-256 ：${sha256}（仅用于核对；服务端会自己重算）`)
    console.log(
      `\n确认这个文件已经在服务端的 files/ 目录里（否则登记会报"文件不存在"）：\n` +
        `  scp '${args.file}' <用户>@<服务器>:<data_dir>/releases/files/`
    )
  }

  if (args['dry-run']) {
    console.log('\n--dry-run：没有发请求。')
    return
  }

  requireToken(token, tokenEnv)
  const response = await fetch(`${server}/api/updates/releases`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`登记失败：${response.status} ${text}`)
  }
  const result = JSON.parse(text)
  console.log(`\n登记成功：${result.release.version} / ${result.release.platform} / ${result.release.arch}`)
  // `notified` 是"这次立刻被通知到的在线连接数"。0 不代表失败——只是此刻没有
  // 落后的客户端在线，它们下次连上来时会收到。
  console.log(`本次通知到 ${result.notified} 条在线连接（其余客户端下次连接时会收到）`)
}

function requireToken(token, tokenEnv) {
  if (token === '') {
    throw new Error(
      `缺少管理员令牌：用 --token，或 export ${tokenEnv}=<令牌>。\n` +
        `令牌来自管理员账号的登录响应（POST /api/auth/login）。`
    )
  }
}

main().catch(error => {
  console.error(`\n${error.message}`)
  process.exitCode = 1
})
