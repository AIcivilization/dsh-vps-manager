// lib/jump.js — 跳板机链与代理
//
// 设计见 工作流/dsh-vps-manager-跳板机与代理设计.md。要点：
//   - 跳板机就是一台登记过的机器。每台机器在 hosts.yml 里有 via（按顺序经过的跳板机），
//     写进 SSH 配置成 `ProxyJump 跳板机1,跳板机2`。引用的是别名，所以每一跳都用它自己那一段的
//     钥匙、超时、指纹策略（命令行给 ssh 的选项不会传给跳板机，man ssh 的 -J 一节）
//   - 只用 ProxyJump：本机和每一跳各自握手，跳板机只转发加密字节；ForwardAgent 写死 no
//   - 代理只加在链条的第一段（直连的机器）：ProxyCommand 调 proxy-connect.js。后面的跳转都在 SSH 隧道里
//   - 「锁定」：把插件钥匙在跳板机上的那一行改成只能转发到列出的目标、不能开 shell
//
// ssh 自己处理嵌套：hk 经过 b2、b2 又经过 b1，`ProxyJump b2` 连 b2 时会按 b2 的配置再经过 b1。
// 显式写多跳（via: [b1, b2]）时，中间那几跳自己的 via 被命令行的 -J 盖掉，只有第一跳按它自己的配置连。
// routeOf 照这个规则展开，给界面画链条、查成环。

import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { L } from './i18n.js'
import { ConfigError, paths, sshConfigPath } from './config.js'
import { parseProxyUrl } from './proxy-connect.js'
import { classifySshFailure } from './ssh.js'
import { runProcess } from './spawn.js'

export const MAX_HOPS = 6
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
// 老配置里手填的一跳：[user@]host[:port]
const LEGACY_HOP_RE = /^(?:[a-z_][a-z0-9_.-]{0,31}@)?(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]{0,252})(?::\d{1,5})?$/

/** hosts.yml 里的 via：只留合法的、去重、最多 MAX_HOPS 跳 */
export function normalizeVia(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const hop of raw) {
    const s = String(hop ?? '').trim()
    if (!s || out.includes(s)) continue
    if (ALIAS_RE.test(s) || LEGACY_HOP_RE.test(s)) out.push(s)
    if (out.length >= MAX_HOPS) break
  }
  return out
}

/** 老配置里的 ProxyJump 字符串 → via 列表 */
export function viaFromProxyJump(text) {
  if (!text || text === 'none') return []
  return normalizeVia(String(text).split(',')) ?? []
}

/** 一跳是不是登记过的机器（不是就是老配置手填的） */
export const isRegistered = (doc, hop) => Boolean(doc?.hosts?.[hop])

/**
 * 从这台电脑到 alias 实际经过哪些机器（含 alias 自己，在最后）。成环、太长都报错
 * @param legacy 机器没有 via、但 SSH 配置里有手填 ProxyJump 时，用它（alias → 字符串）
 */
export function routeOf(doc, alias, { legacy = {}, seen = [] } = {}) {
  if (seen.includes(alias)) {
    throw new ConfigError('jump_cycle', L(`跳板机绕成了圈：${[...seen, alias].join(' → ')}`, `The jump hosts form a loop: ${[...seen, alias].join(' → ')}`))
  }
  const via = doc.hosts?.[alias]?.via ?? viaFromProxyJump(legacy[alias])
  let route
  if (!via.length) route = [alias]
  else {
    const [first, ...rest] = via
    const head = isRegistered(doc, first) ? routeOf(doc, first, { legacy, seen: [...seen, alias] }) : [first]
    route = [...head, ...rest, alias]
  }
  const dup = route.find((hop, i) => route.indexOf(hop) !== i)
  if (dup) throw new ConfigError('jump_cycle', L(`链条里 ${dup} 出现了两次：${route.join(' → ')}`, `${dup} appears twice in the chain: ${route.join(' → ')}`))
  if (route.length - 1 > MAX_HOPS) throw new ConfigError('jump_too_long', L(`跳板机太多了（最多 ${MAX_HOPS} 台）`, `Too many jump hosts (at most ${MAX_HOPS})`))
  return route
}

/** 检查整份清单：每台机器的链条都展得开（保存前调用） */
export function checkRoutes(doc, legacy = {}) {
  for (const alias of Object.keys(doc.hosts ?? {})) routeOf(doc, alias, { legacy })
  for (const [alias, host] of Object.entries(doc.hosts ?? {})) {
    for (const hop of host.via ?? []) {
      if (hop === alias) throw new ConfigError('jump_self', L(`${alias} 不能经过它自己`, `${alias} cannot go through itself`))
    }
  }
}

/** 哪些机器（直接）经过 alias：删除、改名、锁定时要用 */
export function dependentsOf(doc, alias) {
  return Object.entries(doc.hosts ?? {}).filter(([, h]) => (h.via ?? []).includes(alias)).map(([a]) => a)
}

/** 写进 SSH 配置的 ProxyJump；没有 via 的机器返回 null（表示「照原来的，不动」） */
export function proxyJumpOf(doc, alias) {
  const via = doc.hosts?.[alias]?.via
  if (via === undefined) return null
  return via.join(',')
}

/** 这台机器第一段走不走代理、走哪个：只给直连的机器（有跳板机的，第一段是第一台跳板机的事） */
export function effectiveProxy(doc, alias, { proxyJump = '' } = {}) {
  const host = doc.hosts?.[alias]
  const url = doc.settings?.proxy?.url ?? ''
  if (!host || !url || proxyJump || (host.via ?? []).length) return ''
  const mode = host.proxy ?? 'default'
  if (mode === 'on') return url
  if (mode === 'off') return ''
  return doc.settings?.proxy?.scope === 'marked' ? '' : url
}

// —————————————————————— 代理：启动脚本 ——————————————————————

const RELAY = fileURLToPath(new URL('./proxy-connect.js', import.meta.url))

export function proxyFiles(env = process.env, platform = process.platform) {
  const p = paths(env)
  const bin = join(p.base, 'bin')
  return { bin, launcher: join(bin, platform === 'win32' ? 'dsh-vps-proxy.cmd' : 'dsh-vps-proxy'), auth: join(p.base, 'proxy.json') }
}

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`

/**
 * 写启动脚本：带上 DSH 自带的 Node（桌面版是 Electron，要 ELECTRON_RUN_AS_NODE=1）运行 proxy-connect.js。
 * DSH 升级后程序路径会变（Windows 的安装目录带版本号），所以插件每次启动都重写
 */
export async function writeLauncher({ env = process.env, platform = process.platform, execPath = process.execPath, relay = RELAY } = {}) {
  const f = proxyFiles(env, platform)
  await mkdir(f.bin, { recursive: true, mode: 0o700 })
  if (platform === 'win32') {
    const body = [
      '@echo off',
      'rem 由 dsh-vps-manager 生成：SSH 配置里的 ProxyCommand 调用它，经代理连服务器',
      'set ELECTRON_RUN_AS_NODE=1',
      `set "DSH_VPS_PROXY_AUTH=${f.auth}"`,
      `"${execPath}" "${relay}" %*`,
    ]
    await writeFile(f.launcher, `${body.join('\r\n')}\r\n`)
  } else {
    const body = [
      '#!/bin/sh',
      '# 由 dsh-vps-manager 生成：SSH 配置里的 ProxyCommand 调用它，经代理连服务器',
      `ELECTRON_RUN_AS_NODE=1 DSH_VPS_PROXY_AUTH=${shq(f.auth)} exec ${shq(execPath)} ${shq(relay)} "$@"`,
    ]
    await writeFile(f.launcher, `${body.join('\n')}\n`, { mode: 0o700 })
    await chmod(f.launcher, 0o700).catch(() => {})
  }
  return f.launcher
}

/** SSH 配置里的那一行 ProxyCommand（不含关键字）。代理地址先校验过，不会带空格、引号 */
export function proxyCommandOf(url, env = process.env, platform = process.platform) {
  if (!parseProxyUrl(url)) throw new ConfigError('invalid_proxy', L(`代理地址写法不对：${url}（例：socks5h://127.0.0.1:7890）`, `Invalid proxy address: ${url} (e.g. socks5h://127.0.0.1:7890)`))
  const launcher = sshConfigPath(proxyFiles(env, platform).launcher)
  return `${launcher.startsWith('"') ? launcher : `"${launcher}"`} ${url} %h %p`
}

// —————————————————————— 逐段检测 ——————————————————————

/** 抗量子的密钥交换（OpenSSH 9.0 起 sntrup761x25519，10.0 起默认 mlkem768x25519） */
export const isPqKex = (name) => /mlkem|sntrup/i.test(String(name ?? ''))

/** 老配置手填的一跳 → ssh 认的目标写法 */
function destOf(doc, hop) {
  if (isRegistered(doc, hop)) return hop
  return `ssh://${hop}`
}

/**
 * 沿着链条一段一段试：第 i 段 = 经过前面 i 台（-o ProxyJump=…）连第 i 台。哪一段坏了就停在哪。
 * 每一段顺便读出协商到的密钥交换算法（ssh -v 的「kex: algorithm:」），看是不是抗量子的
 * @returns {{ route: string[], hops: Array<{ alias, ok, kex, pq, reason?, hint? }> }}
 */
export async function diagnoseRoute({ doc, alias, legacy = {}, run = runProcess, timeoutMs = 25_000 }) {
  const route = routeOf(doc, alias, { legacy })
  const hops = []
  for (let i = 0; i < route.length; i += 1) {
    const hop = route[i]
    const args = [
      '-v', '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    ]
    // 第一段不写 ProxyJump：命令行上哪怕写 none，也会让配置里的 ProxyCommand（代理）失效
    if (i > 0) args.push('-o', `ProxyJump=${route.slice(0, i).join(',')}`)
    args.push('--', destOf(doc, hop), 'true')
    const res = await run('ssh', args, { timeoutMs }).catch((e) => ({ exitCode: 255, stderr: e.message ?? String(e) }))
    const stderr = String(res.stderr ?? '')
    const kex = [...stderr.matchAll(/kex: algorithm: (\S+)/g)].at(-1)?.[1] ?? ''
    if (res.exitCode === 0) {
      hops.push({ alias: hop, ok: true, kex, pq: kex ? isPqKex(kex) : null })
      continue
    }
    const quiet = stderr.split('\n').filter((l) => !l.startsWith('debug')).join('\n')
    hops.push({ alias: hop, ok: false, kex, pq: kex ? isPqKex(kex) : null, ...classifySshFailure(quiet, res.exitCode) })
    break
  }
  return { route, hops }
}

// —————————————————————— 锁定：跳板机上的钥匙只能转发 ——————————————————————
//
// 在跳板机的 authorized_keys 里，把插件钥匙那一行换成
//   restrict,port-forwarding,permitopen="目标:端口",…,command="…" ssh-ed25519 AAAA… 备注
// restrict 关掉 pty、agent / X11 转发等一切；port-forwarding 只把转发加回来；permitopen 只许去列出的目标；
// command= 让这把钥匙执行不了任何命令（ProxyJump 用的是 direct-tcpip 通道，不受 command 影响）。
// 锁定后插件就进不了这台的 shell 了：解锁要用户用别的办法登录跳板机执行一行命令（unlockCommand）。
// 所以改之前在服务器上设好自动恢复：2 分钟内插件没用新的那一行报到（证明锁定后还连得上），就还原。

/** permitopen 里的一项：IPv6 要加方括号 */
export const permitOf = ({ hostname, port }) => `${String(hostname).includes(':') ? `[${hostname}]` : hostname}:${Number(port) || 22}`

/** 经过这台跳板机时，下一跳是谁（锁定时要放行的目标） */
export function nextHopsOf(doc, jump, legacy = {}) {
  const out = new Set()
  for (const alias of Object.keys(doc.hosts ?? {})) {
    let route
    try {
      route = routeOf(doc, alias, { legacy })
    } catch {
      continue
    }
    const i = route.indexOf(jump)
    if (i >= 0 && i + 1 < route.length) out.add(route[i + 1])
  }
  return [...out]
}

/** 公钥行 → 中间那段 base64（认行用） */
export const keyBlob = (pubkey) => String(pubkey ?? '').trim().split(/\s+/)[1] ?? ''

/** 锁定后这把钥匙执行的命令：只认一个暗号（报到用），别的一律只回一句话 */
const FORCED = 'case "$SSH_ORIGINAL_COMMAND" in *[!a-z0-9-]*) ;; dsh-lock-ok-*) touch "$HOME/.ssh/.$SSH_ORIGINAL_COMMAND";; esac; echo dsh-vps: jump only'

export function lockedLine(pubkey, targets) {
  const permits = targets.map((t) => `permitopen="${t}"`).join(',')
  return `restrict,port-forwarding,${permits},command="${FORCED.replace(/"/g, '\\"')}" ${String(pubkey).trim()}`
}

/**
 * 在跳板机上执行：备份 authorized_keys，把插件钥匙那一行换成锁定的，并在后台设好自动恢复
 * （2 分钟内没收到报到暗号就还原）。不需要 root：改的是登录用户自己的 authorized_keys
 */
export function lockScript({ pubkey, targets, nonce, restoreAfter = 120 }) {
  const blob = keyBlob(pubkey)
  if (!/^[A-Za-z0-9+/=]{40,}$/.test(blob)) throw new Error('bad key')
  if (!/^[0-9a-f]{16,}$/.test(nonce)) throw new Error('bad nonce')
  for (const t of targets) if (!/^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):\d{1,5}$/.test(t)) throw new Error(`bad target ${t}`)
  const line = lockedLine(pubkey, targets)
  return [
    'F="$HOME/.ssh/authorized_keys"',
    '[ -f "$F" ] || { echo "lock=nofile"; exit 1; }',
    `B=${shq(blob)}`,
    'grep -qF "$B" "$F" || { echo "lock=nokey"; exit 1; }',
    `BAK="$F.dsh-lock-${nonce}"`,
    'cp -p "$F" "$BAK" || { echo "lock=backup_failed"; exit 1; }',
    `L=${shq(line)}`,
    // 换掉含这把钥匙的那一行（其他钥匙一行不动）；写到同目录临时文件再改名，权限照旧
    'T="$F.dsh-tmp-$$"',
    // 经环境变量交给 awk：-v 会把反斜杠当转义符吃掉，command=\"…\" 里的 \" 就坏了
    'export B L',
    'awk \'index($0, ENVIRON["B"]) { if (!done) print ENVIRON["L"]; done = 1; next } { print }\' "$F" > "$T" && chmod 600 "$T" && mv -f "$T" "$F" || { rm -f "$T"; echo "lock=write_failed"; exit 1; }',
    // 自动恢复：2 分钟内没报到（锁定后连不上了），还原成锁定前的样子
    `OK="$HOME/.ssh/.dsh-lock-ok-${nonce}"`,
    `nohup sh -c "sleep ${Math.max(1, Math.floor(Number(restoreAfter)) || 120)}; if [ -f \\"$OK\\" ]; then rm -f \\"$OK\\" \\"$BAK\\"; else cp -p \\"$BAK\\" \\"$F\\" && rm -f \\"$BAK\\"; fi" >/dev/null 2>&1 &`,
    'echo "lock=armed"',
  ].join('\n')
}

/** 给用户在跳板机上自己执行的解锁命令（锁定后插件进不了 shell） */
export function unlockCommand(pubkey) {
  const blob = keyBlob(pubkey)
  // grep -v 一行都没留下（只有这一把钥匙）时返回 1：放进括号里，整组的结果看最后的 echo
  return `(grep -vF ${shq(blob)} ~/.ssh/authorized_keys; echo ${shq(String(pubkey).trim())}) > ~/.ssh/ak.tmp && chmod 600 ~/.ssh/ak.tmp && mv -f ~/.ssh/ak.tmp ~/.ssh/authorized_keys`
}

export { proxyErrorText } from './ssh.js'

// —————————————————————— 从系统设置读代理（只是帮着填） ——————————————————————

/**
 * macOS：scutil --proxy；Windows：注册表 Internet Settings；Linux：环境变量 all_proxy / https_proxy。
 * 优先 SOCKS（ssh 走 SOCKS 最自然），其次 HTTP/HTTPS 代理。读不到返回 { url: '' }
 */
export async function detectSystemProxy({ platform = process.platform, env = process.env, run = runProcess } = {}) {
  const url = (scheme, host, port) => (host && Number(port) > 0 ? `${scheme}://${host}:${Number(port)}` : '')
  try {
    if (platform === 'darwin') {
      const out = String((await run('scutil', ['--proxy'], { timeoutMs: 5000 })).stdout ?? '')
      const v = (k) => new RegExp(`\\b${k} : (\\S+)`).exec(out)?.[1]
      if (v('SOCKSEnable') === '1') return { url: url('socks5h', v('SOCKSProxy'), v('SOCKSPort')), source: 'macOS' }
      if (v('HTTPSEnable') === '1') return { url: url('http', v('HTTPSProxy'), v('HTTPSPort')), source: 'macOS' }
      if (v('HTTPEnable') === '1') return { url: url('http', v('HTTPProxy'), v('HTTPPort')), source: 'macOS' }
      return { url: '' }
    }
    if (platform === 'win32') {
      const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
      const out = String((await run('reg', ['query', key], { timeoutMs: 5000 })).stdout ?? '')
      if (!/ProxyEnable\s+REG_DWORD\s+0x1/.test(out)) return { url: '' }
      const server = /ProxyServer\s+REG_SZ\s+(\S+)/.exec(out)?.[1] ?? ''
      // 「socks=127.0.0.1:7890;http=…」或单个「127.0.0.1:7890」
      const socks = /socks=([^;:]+):(\d+)/i.exec(server)
      if (socks) return { url: url('socks5h', socks[1], socks[2]), source: 'Windows' }
      const plain = /^(?:https?=)?([^;:=]+):(\d+)/i.exec(server)
      return plain ? { url: url('http', plain[1], plain[2]), source: 'Windows' } : { url: '' }
    }
    for (const k of ['all_proxy', 'ALL_PROXY', 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY']) {
      const m = /^(socks5h?|socks|http)s?:\/\/(?:[^@/]*@)?([^:/]+):(\d+)/i.exec(String(env[k] ?? ''))
      if (m) return { url: url(m[1].toLowerCase().startsWith('socks') ? 'socks5h' : 'http', m[2], m[3]), source: k }
    }
  } catch {
    // 读不到就算了
  }
  return { url: '' }
}

/**
 * 内网 / 本机 / 组网地址（公共探测点连不到）：10/8、172.16/12、192.168/16、127/8、169.254/16、
 * 100.64/10（运营商 NAT、Tailscale）、IPv6 的 fc00::/7、fe80::/10、::1；不是 IP 的名字只认 .local / .internal / .lan
 */
export function isPrivateAddress(host) {
  const h = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
  }
  if (h.includes(':')) return h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h)
  return /\.(local|internal|lan|home\.arpa)$/.test(h) || !h.includes('.')
}
