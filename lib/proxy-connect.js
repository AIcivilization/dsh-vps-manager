// lib/proxy-connect.js — ssh 的 ProxyCommand：经 SOCKS5 / HTTP 代理连到服务器
//
// ssh 不走「系统代理」（issue #9：RackNerd 在移动网络下连不上，开着 Clash 也没用）。
// 插件在 SSH 配置里给直连的机器写一行
//   ProxyCommand "<启动脚本>" socks5h://127.0.0.1:7890 %h %p
// 启动脚本（jump.js 的 writeLauncher）带上 DSH 自带的 Node 运行这个文件：连上代理、让代理去连 %h:%p，
// 然后把 ssh 的标准输入输出和这条 TCP 连接对接。代理只看得到 SSH 加密后的字节。
//
// 不用 nc / connect.exe：macOS、各家 Linux 的 nc 参数不一样，Windows 根本没有。
// 支持：socks5h（域名交给代理解析，推荐：本机 DNS 被污染也不怕）、socks5（本机解析）、http（CONNECT）。
// 代理的用户名密码不放进 SSH 配置：放在 proxy.json（0600），路径由启动脚本经环境变量 DSH_VPS_PROXY_AUTH 给。

import { readFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isIP, connect as tcpConnect } from 'node:net'
import { pathToFileURL } from 'node:url'

export const PROXY_SCHEMES = ['socks5h', 'socks5', 'http']

/** socks5h://127.0.0.1:7890 → { scheme, host, port }；不合法返回 null。不收带用户名密码的写法（密码另存） */
export function parseProxyUrl(url) {
  const m = /^(socks5h|socks5|http):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]{0,252}):(\d{1,5})\/?$/.exec(String(url ?? '').trim())
  if (!m) return null
  const port = Number(m[3])
  if (port < 1 || port > 65535) return null
  return { scheme: m[1], host: m[2].replace(/^\[|\]$/g, ''), port }
}

/**
 * 出错时用代码说，不用整句话：这个程序在 DSH 外面由 ssh 启动，不知道界面是什么语言。
 * 插件读 ssh 的报错时认出「dsh-vps-proxy: 代码」，按界面语言翻成句子（proxyErrorText）
 */
export class ProxyError extends Error {
  constructor(code, detail = '') {
    super(`${code}${detail ? ` ${detail}` : ''}`)
    this.code = code
    this.detail = detail
  }
}

/** 从 socket 上读满 n 个字节（握手阶段用）；多读到的退回缓冲 */
function reader(socket) {
  let buf = Buffer.alloc(0)
  let waiting = null
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk])
    if (waiting) waiting()
  }
  const onEnd = () => waiting?.(true)
  socket.on('data', onData)
  socket.on('end', onEnd)
  socket.on('close', onEnd)
  const take = (n) => new Promise((resolve, reject) => {
    const check = (ended) => {
      if (buf.length >= n) {
        const out = buf.subarray(0, n)
        buf = buf.subarray(n)
        waiting = null
        resolve(out)
      } else if (ended === true) {
        waiting = null
        reject(new ProxyError('closed'))
      }
    }
    waiting = check
    check()
  })
  /** 读到 \r\n\r\n 为止（HTTP 回应头） */
  const until = (marker, limit = 16_384) => new Promise((resolve, reject) => {
    const check = (ended) => {
      const i = buf.indexOf(marker)
      if (i >= 0) {
        const out = buf.subarray(0, i + marker.length)
        buf = buf.subarray(i + marker.length)
        waiting = null
        resolve(out)
      } else if (buf.length > limit) {
        waiting = null
        reject(new ProxyError('not_http'))
      } else if (ended === true) {
        waiting = null
        reject(new ProxyError('closed'))
      }
    }
    waiting = check
    check()
  })
  const release = () => {
    socket.off('data', onData)
    socket.off('end', onEnd)
    socket.off('close', onEnd)
    const rest = buf
    buf = Buffer.alloc(0)
    return rest
  }
  return { take, until, release }
}

async function socks5(socket, r, { host, port, remoteDns, auth }) {
  socket.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]))
  const [ver, method] = await r.take(2)
  if (ver !== 5) throw new ProxyError('not_socks')
  if (method === 2) {
    if (!auth) throw new ProxyError('auth_required')
    const u = Buffer.from(auth.username ?? '', 'utf8')
    const p = Buffer.from(auth.password ?? '', 'utf8')
    if (u.length > 255 || p.length > 255) throw new ProxyError('auth_too_long')
    socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]))
    const [, status] = await r.take(2)
    if (status !== 0) throw new ProxyError('auth_failed')
  } else if (method !== 0) {
    throw new ProxyError('auth_method')
  }
  let addr
  const kind = isIP(host)
  if (kind === 4) addr = Buffer.from([1, ...host.split('.').map(Number)])
  else if (kind === 6) addr = Buffer.concat([Buffer.from([4]), ipv6Bytes(host)])
  else if (remoteDns) {
    const name = Buffer.from(host, 'utf8')
    if (name.length > 255) throw new ProxyError('bad_target')
    addr = Buffer.concat([Buffer.from([3, name.length]), name])
  } else {
    const { address, family } = await lookup(host)
    addr = family === 6 ? Buffer.concat([Buffer.from([4]), ipv6Bytes(address)]) : Buffer.from([1, ...address.split('.').map(Number)])
  }
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 255])]))
  const [v, rep, , atyp] = await r.take(4)
  if (v !== 5) throw new ProxyError('not_socks')
  if (rep !== 0) throw new ProxyError(`socks_${rep}`)
  const len = atyp === 1 ? 4 : atyp === 4 ? 16 : (await r.take(1))[0]
  await r.take(len + 2)
}

function ipv6Bytes(address) {
  const [head, tail = ''] = address.split('::')
  const parts = (s) => (s ? s.split(':') : [])
  const h = parts(head)
  const t = parts(tail)
  const groups = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  const out = Buffer.alloc(16)
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16) || 0, i * 2))
  return out
}

async function httpConnect(socket, r, { host, port, auth }) {
  const target = isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`
  const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`]
  if (auth) lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${auth.username ?? ''}:${auth.password ?? ''}`).toString('base64')}`)
  socket.write(`${lines.join('\r\n')}\r\n\r\n`)
  const head = (await r.until(Buffer.from('\r\n\r\n'))).toString('latin1')
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1])
  if (status === 407) throw new ProxyError('auth_required')
  if (status !== 200) throw new ProxyError('http_status', Number.isFinite(status) ? String(status) : '?')
}

/**
 * 连上代理并让它接通 host:port。成功时返回 { socket, rest }：rest 是握手时多读到的服务器字节，要先交给 ssh
 * @param {{ url: string, host: string, port: number, auth?: { username, password }, timeoutMs?: number }} opts
 */
export async function openThroughProxy({ url, host, port, auth = null, timeoutMs = 15_000 }) {
  const proxy = parseProxyUrl(url)
  if (!proxy) throw new ProxyError('bad_url', String(url ?? ''))
  const target = { host: String(host).replace(/^\[|\]$/g, ''), port: Number(port) }
  if (!target.host || !(target.port > 0 && target.port < 65536)) throw new ProxyError('bad_target')
  const socket = tcpConnect({ host: proxy.host, port: proxy.port })
  socket.setNoDelay(true)
  const timer = setTimeout(() => socket.destroy(new ProxyError('timeout', String(Math.round(timeoutMs / 1000)))), timeoutMs)
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', (e) => reject(e.code === 'ECONNREFUSED' ? new ProxyError('refused') : e))
    })
    const r = reader(socket)
    const failed = new Promise((_, reject) => socket.once('error', reject))
    const handshake = proxy.scheme === 'http'
      ? httpConnect(socket, r, { ...target, auth })
      : socks5(socket, r, { ...target, remoteDns: proxy.scheme === 'socks5h', auth })
    await Promise.race([handshake, failed])
    clearTimeout(timer)
    return { socket, rest: r.release() }
  } catch (error) {
    clearTimeout(timer)
    socket.destroy()
    throw error instanceof ProxyError ? error : new ProxyError('other', error.message ?? String(error))
  }
}

/** 代理的用户名密码：proxy.json 里 { username, password }，没有就不认证 */
export function readProxyAuth(file) {
  if (!file) return null
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    return j && (j.username || j.password) ? { username: String(j.username ?? ''), password: String(j.password ?? '') } : null
  } catch {
    return null
  }
}

/** 命令行入口：proxy-connect.js <代理地址> <主机> <端口>，标准输入输出就是 ssh 那头 */
export async function main(argv = process.argv.slice(2), { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const [url, host, port] = argv
  try {
    const { socket, rest } = await openThroughProxy({ url, host, port: Number(port), auth: readProxyAuth(env.DSH_VPS_PROXY_AUTH) })
    if (rest.length) stdout.write(rest)
    socket.pipe(stdout)
    stdin.pipe(socket)
    socket.on('close', () => process.exit(0))
    socket.on('error', () => process.exit(1))
    stdin.on('end', () => socket.end())
  } catch (error) {
    // 「dsh-vps-proxy:」开头：ssh 把它原样印在报错里，插件据此认出是代理这一段出的问题
    stderr.write(`dsh-vps-proxy: ${error instanceof ProxyError ? error.message : `other ${error.message ?? String(error)}`}\n`)
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
