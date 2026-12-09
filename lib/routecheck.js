// lib/routecheck.js — 状态页的「分流检查」：这台电脑上，常用网站各走哪条路
//
// 思路（借鉴网上的连通性测试页，网站和代码都自己写）：从这台电脑按「平时上网的路」去访问十几个常用网站，
// 量延迟；能看到出口的网站（挂在 Cloudflare 后面的有 /cdn-cgi/trace，会回「它看到的你的 IP 和国家」），
// 再对上你登记的 VPS 和你家宽带，说清楚「ChatGPT 是从 la 出去的」「国内网站直连」。
// 国内这边用国内的 IP 回显服务看「国内网站看到的你是谁」。
//
// 「平时上网的路」：开了隧道（TUN）就照常发；只设了系统代理就经系统代理，由代理软件按它的规则分流
// （speedtest.js 的 pathArgs('proxy')）。Windows 的系统代理从注册表读（jump.js 的 detectSystemProxy）。
// 用户还能加自己的网站或 IP（「我加的」，存 route-sites.json）；「你的服务器」一组从这台电脑直连 ping 登记的机器。
// 只在这台电脑上发请求，每次几十 KB，不登录服务器，不花 token。结果存 $DSH_HOME/vps-manager/route.json（这台电脑一份）。

import { lookup } from 'node:dns/promises'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { L } from './i18n.js'
import { atomicWrite, dshHome } from './config.js'
import { detectPaths, egressOf, execCommand, pathArgs, pathEnv, pingStats, realResolve } from './speedtest.js'

// —————————————————————— 测哪些网站 ——————————————————————
// 少而精：每组挑用户真正关心的。trace = 有 /cdn-cgi/trace，能看出口；其余只量延迟
export const GROUPS = [
  { id: 'cn', title: () => L('国内', 'China') },
  { id: 'ai', title: () => 'AI' },
  { id: 'web', title: () => L('外网常用', 'Popular abroad') },
  { id: 'dev', title: () => L('开发', 'Developer') },
]
export const SITES = [
  { id: 'baidu', group: 'cn', name: () => L('百度', 'Baidu'), url: 'https://www.baidu.com/favicon.ico' },
  { id: 'bilibili', group: 'cn', name: () => L('哔哩哔哩', 'Bilibili'), url: 'https://www.bilibili.com/favicon.ico' },
  { id: 'chatgpt', group: 'ai', name: () => 'ChatGPT', url: 'https://chatgpt.com/cdn-cgi/trace', trace: true },
  { id: 'claude', group: 'ai', name: () => 'Claude', url: 'https://claude.ai/cdn-cgi/trace', trace: true },
  { id: 'gemini', group: 'ai', name: () => 'Gemini', url: 'https://gemini.google.com/favicon.ico' },
  { id: 'grok', group: 'ai', name: () => 'Grok', url: 'https://grok.com/cdn-cgi/trace', trace: true },
  { id: 'google', group: 'web', name: () => 'Google', url: 'https://www.google.com/generate_204' },
  { id: 'youtube', group: 'web', name: () => 'YouTube', url: 'https://www.youtube.com/generate_204' },
  { id: 'x', group: 'web', name: () => 'X', url: 'https://x.com/cdn-cgi/trace', trace: true },
  { id: 'netflix', group: 'web', name: () => 'Netflix', url: 'https://www.netflix.com/favicon.ico' },
  { id: 'github', group: 'dev', name: () => 'GitHub', url: 'https://github.com/favicon.ico' },
  { id: 'npm', group: 'dev', name: () => 'npm', url: 'https://registry.npmjs.org/cdn-cgi/trace', trace: true },
  { id: 'docker', group: 'dev', name: () => 'Docker Hub', url: 'https://registry-1.docker.io/v2/' },
]
// 你的服务器：ping 几下；丢包到这个比例才提醒（10 个里丢 1 个常是偶然）
const PING_COUNT = 10
const LOSSY = 20

// 用户自己加的网站或 IP（「我加的」一组），最多几个
export const MAX_MINE = 8
const isIpLiteral = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || (h.includes(':') && /^[0-9a-f:.]+$/i.test(h))
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/

/**
 * 用户填的一行 → 要访问的地址。可以是 example.com、1.2.3.4、1.2.3.4:8080、[2001:db8::1]:443、https://example.com/path。
 * 只认 http、https；不收带账号密码的地址。没写 http(s):// 的先试 https，不通再试 http
 * @returns {{ input, url, httpUrl?, label, ip: boolean } | null}
 */
export function parseSiteEntry(text) {
  const raw = String(text ?? '').trim()
  if (!raw || raw.length > 200 || /[\s\x00-\x1f\x7f]/.test(raw)) return null
  const bare = !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
  if (!bare && !/^https?:\/\//i.test(raw)) return null
  let u
  try {
    u = new URL(bare ? `https://${raw}` : raw)
  } catch {
    return null
  }
  if (u.username || u.password || raw.includes('@')) return null
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const ip = isIpLiteral(host)
  if (!ip && !HOST_RE.test(host)) return null
  const tail = `${u.port ? `:${u.port}` : ''}${u.pathname === '/' ? '' : u.pathname}${u.search}`
  const label = `${host.includes(':') ? `[${host}]` : host}${tail}`.slice(0, 60)
  const out = { input: raw, url: u.href, label, ip }
  if (bare) out.httpUrl = u.href.replace(/^https:/, 'http:')
  return out
}

// 国内网站看到的你：先问 ipip（带地名），不行再问 3322
const CN_ECHO = ['https://myip.ipip.net', 'https://ip.3322.net']

// AI 服务不对这些地区提供（OpenAI、Anthropic 的支持地区名单都不含它们）：从这里出去会被拒或要验证
export const AI_BLOCKED = ['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'SY', 'CU']

// 毫秒（复用连接后一来一回）：超过就标「慢」。从国内经美国节点 200～450 是常态，不算慢
const SLOW = { cn: 150, other: 800 }
const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null
}

/**
 * 量一个网站：同一个 curl 里连发 3 次，后两次复用第一次的连接，取它们的首字节时间 = 一来一回要多久
 * （和浏览器里打开网站时的感受一致）；第一次含建连接、握手，单独记成 connectMs。trace 网站顺便读出口
 */
async function probe(site, net, { exec, devnull }) {
  const args = ['-s', '-m', '8', ...(site.extra ?? []), ...pathArgs('proxy', net), '-w', '\n__DSH__ %{http_code} %{time_starttransfer} %{num_connects}\n']
  for (let i = 0; i < 3; i += 1) {
    if (!site.trace) args.push('-o', devnull)
    args.push(site.url)
  }
  const res = await exec('curl', args, { timeoutMs: 30_000, env: pathEnv('proxy') }).catch(() => ({ stdout: '' }))
  const out = String(res.stdout ?? '')
  const runs = [...out.matchAll(/__DSH__ (\d{3}) ([\d.]+) (\d+)/g)].map((m) => ({ code: Number(m[1]), ms: Math.round(Number(m[2]) * 1000), connects: Number(m[3]) }))
  const ok = runs.filter((r) => r.code > 0)
  if (!ok.length) return { id: site.id, ok: false, code: 0, ms: null, connectMs: null, egress: null }
  const reused = ok.slice(1).filter((r) => r.connects === 0)
  let egress = null
  if (site.trace) {
    const ip = /^ip=(.+)$/m.exec(out)?.[1]?.trim()
    if (ip) egress = { ip, loc: /^loc=([A-Z]{2})$/m.exec(out)?.[1] ?? null, colo: /^colo=([A-Z]{3})$/m.exec(out)?.[1] ?? null }
  }
  return { id: site.id, ok: true, code: ok[0].code, ms: reused.length ? median(reused.map((r) => r.ms)) : ok[0].ms, connectMs: ok[0].ms, egress }
}

/**
 * 用户加的网站：和常用网站一样走「平时上网的路」。只许 http/https（--proto），不跟跳转；
 * 填的是 IP 时不验证书（只量通不通、多快，不发任何东西）。没写 http(s):// 的 https 不通再试 http
 */
async function probeMine(entry, net, ctx) {
  const extra = ['--proto', '=http,https', ...(entry.ip ? ['-k'] : [])]
  let r = await probe({ id: entry.input, url: entry.url, extra }, net, ctx)
  if (!r.ok && entry.httpUrl) r = await probe({ id: entry.input, url: entry.httpUrl, extra }, net, ctx)
  return { input: entry.input, ok: r.ok, code: r.code, ms: r.ms }
}

/**
 * 本机到你的服务器：直连 ping 几下（绑物理网卡，绕开代理软件），不登录、不碰 SSH。
 * 经跳板机的从这台电脑直连不到，不测。地址是域名时：开着隧道就绕开代理软件的 DNS 查真实 IP
 */
async function pingServer(server, net, { exec, dnsLookup }) {
  const base = { alias: server.alias }
  if (server.jumped) return { ...base, jumped: true }
  const host = server.host
  if (!host) return { ...base, ok: false, error: 'noaddr' }
  let ip = isIpLiteral(host) ? host : null
  if (!ip) {
    ip = net.tun
      ? await realResolve(host, net, { exec }).catch(() => null)
      : (await dnsLookup(host).catch(() => null))?.address ?? null
  }
  if (!ip) return { ...base, ok: false, error: 'dns' }
  const p = await pingStats(ip, net, { exec, count: PING_COUNT }).catch(() => null)
  return { ...base, ok: p?.avg !== null && p?.avg !== undefined, ms: p?.avg ?? null, loss: p?.loss ?? null }
}

/** 国内网站看到的你（出口 IP） */
async function cnEgress(net, { exec }) {
  for (const url of CN_ECHO) {
    const res = await exec('curl', ['-s', '-m', '6', ...pathArgs('proxy', net), url], { timeoutMs: 8000, env: pathEnv('proxy') }).catch(() => ({ stdout: '' }))
    const text = String(res.stdout ?? '')
    const ip = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(text)?.[1]
    // ipip 会带地名：「当前 IP：x.x.x.x  来自于：中国 山西 太原  移动」
    if (ip) return { ip, place: /来自于[：:]\s*(.+)$/m.exec(text)?.[1]?.trim().replace(/\s+/g, ' ') ?? '' }
  }
  return null
}

/** 几个一组地跑，别一下子开几十个 curl */
async function pool(items, size, fn) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next
      next += 1
      out[i] = await fn(items[i])
    }
  }))
  return out
}

/**
 * 跑一次。vpsIps：{ ip: 别名 }（登记的机器的地址和出口，routes.js 收集）
 * @returns 原始记录（不含给人看的句子：那些按界面语言在 judgeRoute 里现拼）
 */
export async function runRouteCheck({ vpsIps = {}, mine = [], hidden = [], servers = [], exec = execCommand, net: givenNet = null, platform = process.platform, now = Date.now, systemProxy = null, dnsLookup = lookup } = {}) {
  const net = givenNet ?? (await detectPaths({ exec }))
  // Windows 上 detectPaths 读不到系统代理：从注册表读（只是为了和浏览器走同一条路）
  if (!net.tun && !net.proxy && systemProxy) net.proxy = systemProxy
  const devnull = platform === 'win32' ? 'NUL' : '/dev/null'
  const [sites, cn, home, mineRes, serverRes] = await Promise.all([
    pool(SITES.filter((s) => !hidden.includes(s.id)), 5, (s) => probe(s, net, { exec, devnull })),
    cnEgress(net, { exec }),
    egressOf('direct', net, { exec }).catch(() => null),
    pool(mine, 4, (e) => probeMine(e, net, { exec, devnull })),
    pool(servers, 4, (sv) => pingServer(sv, net, { exec, dnsLookup })),
  ])
  return {
    checkedAt: new Date(now()).toISOString(),
    mode: net.tun ? 'tun' : net.proxy ? 'proxy' : 'plain',
    home: home?.ip ?? null,
    cn,
    sites,
    mine: mineRes,
    servers: serverRes,
    vpsIps,
  }
}

// —————————————————————— 判断（按界面语言现拼） ——————————————————————

// Intl 给的港澳台名字太长（「中国香港特别行政区」「Hong Kong SAR China」）：用短的
const SHORT = { HK: ['香港', 'Hong Kong'], MO: ['澳门', 'Macao'], TW: ['台湾', 'Taiwan'] }
const countryName = (code) => {
  if (!code) return ''
  if (SHORT[code]) return L(...SHORT[code])
  try {
    return new Intl.DisplayNames([L('zh-CN', 'en')], { type: 'region' }).of(code) ?? code
  } catch {
    return code
  }
}

/** 出口 IP → 走哪条路：{ kind: 'vps' | 'direct' | 'other', alias?, loc? } */
export function pathOf(ip, record) {
  if (!ip) return null
  const alias = record.vpsIps?.[ip]
  if (alias) return { kind: 'vps', alias }
  if (record.home && ip === record.home) return { kind: 'direct' }
  return { kind: 'other' }
}

/**
 * 国内网站看到的你算不算直连：和家里宽带同一个 IP，或者国内服务说你在中国大陆（不含港澳台）。
 * 手机网络、运营商 NAT 每个连接的出口 IP 可能不一样，只比 IP 会误报「走了代理」（2026-12 实测：同是移动的两个 IP）
 */
export function cnPathOf(record) {
  const cn = record.cn
  if (!cn?.ip) return null
  const p = pathOf(cn.ip, record)
  if (p.kind !== 'other') return p
  if (/^中国/.test(cn.place ?? '') && !/香港|澳门|台湾/.test(cn.place)) return { kind: 'direct' }
  return { kind: 'other', place: cn.place ?? '' }
}

/**
 * 记录 → 给人看的：一句结论、分组的网站（延迟、走哪条路）、需要注意的几条
 * @param current 状态页正在看的机器：它是出口时标「这台」
 */
export function judgeRoute(record, { current = '', mine = [], hidden = [] } = {}) {
  if (!record) return null
  const byId = Object.fromEntries((record.sites ?? []).map((s) => [s.id, s]))
  const pathText = (p, loc) => {
    if (!p) return ''
    if (p.kind === 'vps') return p.alias === current ? L(`${p.alias}（这台）`, `${p.alias} (this one)`) : p.alias
    if (p.place) return p.place
    if (p.kind === 'direct') return L('直连', 'direct')
    return loc ? L(`其他节点·${countryName(loc)}`, `other exit · ${countryName(loc)}`) : L('其他节点', 'other exit')
  }
  // 用户删掉的常用网站不显示；一组删光了整组不显示。上次没测的（刚恢复的）标「没测」
  const groups = GROUPS.map((g) => ({
    id: g.id,
    title: g.title(),
    sites: SITES.filter((s) => s.group === g.id && !hidden.includes(s.id)).map((s) => {
      const r = byId[s.id]
      if (!r) return { id: s.id, builtin: true, name: s.name(), ok: false, ms: null, level: 'na', text: L('没测', 'not yet'), path: '', via: null, loc: null }
      const p = r.egress ? pathOf(r.egress.ip, record) : null
      const slow = r.ok && r.ms !== null && r.ms > (g.id === 'cn' ? SLOW.cn : SLOW.other)
      return {
        id: s.id,
        builtin: true,
        name: s.name(),
        ok: r.ok,
        ms: r.ms,
        level: !r.ok ? (g.id === 'ai' || g.id === 'cn' ? 'danger' : 'warn') : slow ? 'slow' : 'ok',
        path: p ? pathText(p, r.egress.loc) : '',
        via: p?.kind === 'vps' ? p.alias : null,
        loc: r.egress?.loc ?? null,
      }
    }),
  })).filter((g) => g.sites.length)
  // 我加的：只量通不通、多快（看不到出口）。列表以现在存的为准，新加的还没测就标「没测」
  if (mine.length) {
    const res = Object.fromEntries((record.mine ?? []).map((r) => [r.input, r]))
    groups.push({
      id: 'mine',
      title: L('我加的', 'Mine'),
      sites: mine.map((e) => {
        const r = res[e.input]
        if (!r) return { id: `mine:${e.input}`, input: e.input, name: e.label, ip: e.ip, ok: false, ms: null, level: 'na', text: L('没测', 'not yet'), path: '', via: null, loc: null }
        const slow = r.ok && r.ms !== null && r.ms > SLOW.other
        return { id: `mine:${e.input}`, input: e.input, name: e.label, ip: e.ip, ok: r.ok, ms: r.ms, level: !r.ok ? 'warn' : slow ? 'slow' : 'ok', path: '', via: null, loc: null }
      }),
    })
  }
  // 你的服务器：本机直连 ping。ICMP 常被挡，不回 ping 不算问题
  const servers = record.servers ?? []
  if (servers.length) {
    groups.push({
      id: 'servers',
      title: L('你的服务器', 'Your servers'),
      path: L('直连 ping', 'direct ping'),
      sites: servers.map((r) => {
        const name = r.alias === current ? L(`${r.alias}（这台）`, `${r.alias} (this one)`) : r.alias
        const base = { id: `server:${r.alias}`, name, alias: r.alias, ms: r.ms ?? null, path: '', via: null, loc: null }
        if (r.jumped) return { ...base, ok: false, level: 'na', text: L('经跳板机，不直连', 'via jump host') }
        if (!r.ok) return { ...base, ok: false, level: 'na', text: r.error === 'dns' ? L('查不到地址', 'no address') : L('不回 ping', 'no ping reply') }
        return { ...base, ok: true, loss: r.loss, level: r.loss >= LOSSY ? 'slow' : 'ok', text: `${r.ms} ms${r.loss > 0 ? L(` · 丢 ${r.loss}%`, ` · ${r.loss}% loss`) : ''}` }
      }),
    })
  }
  // 国内这一组：国内网站看到的你
  const cnPath = cnPathOf(record)
  const cnGroup = groups.find((g) => g.id === 'cn')
  if (cnPath && cnGroup) cnGroup.path = pathText(cnPath)

  const items = []
  // 分流的判断只看网站；服务器一组另外说
  const flat = groups.filter((g) => g.id !== 'servers').flatMap((g) => g.sites.map((s) => ({ ...s, group: g.id })))
  const down = (gid) => flat.filter((s) => s.group === gid && !s.ok && s.level !== 'na')
  // 国内都打不开：网断了，别的就不用看了（国内一组删光了：测了的网站全打不开也算）
  const probed = (gid) => flat.filter((s) => s.level !== 'na' && (!gid || s.group === gid))
  const offline = cnGroup && probed('cn').length
    ? down('cn').length === probed('cn').length
    : probed().length > 0 && probed().every((s) => !s.ok)
  if (offline) {
    items.push({ level: 'danger', text: L('国内网站都打不开：这台电脑可能没网，或者代理软件出了问题', 'Even sites in China cannot be reached: this computer may be offline, or the proxy app has a problem') })
  } else {
    // 国内网站从 VPS 或境外出去：就是走了代理（cnPathOf 已经按地区判过，手机网络换出口不算）
    if (cnPath && cnPath.kind !== 'direct') {
      items.push({ level: 'warn', text: L(`国内网站走了代理（从 ${pathText(cnPath)} 出去）：会变慢，银行、支付、视频版权类网站可能拦你。在代理软件里给国内网站设直连（比如规则 GEOIP,CN,DIRECT）`, `Sites in China go through the proxy (out via ${pathText(cnPath)}): slower, and banks, payments and licensed video may block you. Set sites in China to direct in your proxy app (e.g. the rule GEOIP,CN,DIRECT)`) })
    }
    const ai = flat.filter((s) => s.group === 'ai')
    for (const s of ai.filter((x) => x.ok && x.loc && AI_BLOCKED.includes(x.loc))) {
      items.push({ level: 'danger', text: L(`${s.name} 从${countryName(s.loc)}出去：这个地区不在它的服务范围，会被拒绝或反复要验证。把 AI 网站分到别的地区的节点`, `${s.name} goes out via ${countryName(s.loc)}: that region is not served, so expect refusals or repeated checks. Route AI sites through a node in another region`) })
    }
    const aiDown = down('ai')
    if (aiDown.length) items.push({ level: 'danger', text: L(`打不开：${aiDown.map((s) => s.name).join('、')}。代理没开，或者分流规则没把它们分到代理`, `Unreachable: ${aiDown.map((s) => s.name).join(', ')}. The proxy is off, or the rules do not send them through it`) })
    const otherDown = [...down('web'), ...down('dev'), ...down('mine')]
    if (otherDown.length) items.push({ level: 'warn', text: L(`打不开：${otherDown.map((s) => s.name).join('、')}`, `Unreachable: ${otherDown.map((s) => s.name).join(', ')}`) })
    const slow = flat.filter((s) => s.ok && s.level === 'slow')
    const lossy = servers.filter((r) => r.ok && r.loss >= LOSSY)
    if (lossy.length) items.push({ level: 'info', text: L(`到服务器丢包：${lossy.map((r) => `${r.alias} ${r.loss}%`).join('、')}。这台电脑直连过去的线路不稳，SSH 打字会卡；常卡的话考虑经代理或跳板机连`, `Packet loss to servers: ${lossy.map((r) => `${r.alias} ${r.loss}%`).join(', ')}. The direct line from this computer is unstable and SSH typing may lag; if it keeps happening, connect through the proxy or a jump host`) })
    // 慢只是提示，和分流对不对是两回事
    if (slow.length) items.push({ level: 'info', text: L(`偏慢：${slow.map((s) => `${s.name} ${s.ms} ms`).join('、')}`, `Slow: ${slow.map((s) => `${s.name} ${s.ms} ms`).join(', ')}`) })
    // AI 出口分散在几个地方：不一定是错，说一声（同一个账号换着地区登录，容易被风控）
    const aiExits = [...new Set(ai.filter((s) => s.ok && s.path).map((s) => s.path))]
    if (aiExits.length > 1) items.push({ level: 'info', text: L(`AI 网站从不同地方出去（${aiExits.join('、')}）：同一个账号换着地区用，容易触发风控`, `AI sites go out via different places (${aiExits.join(', ')}): using one account from changing regions can trigger risk checks`) })
  }

  // 一句话结论
  const bad = items.some((i) => i.level === 'danger' || i.level === 'warn')
  const aiVia = [...new Set(flat.filter((s) => s.group === 'ai' && s.ok && s.path).map((s) => s.path))]
  const parts = []
  if (cnPath) parts.push(cnPath.kind === 'direct' ? L('国内直连', 'China direct') : L(`国内经 ${pathText(cnPath)}`, `China via ${pathText(cnPath)}`))
  if (aiVia.length === 1) {
    const s = flat.find((x) => x.group === 'ai' && x.path === aiVia[0])
    const where = s?.loc && !aiVia[0].includes('·') ? countryName(s.loc) : ''
    parts.push(L(`AI 从 ${aiVia[0]}${where ? ` · ${where}` : ''} 出去`, `AI goes out via ${aiVia[0]}${where ? ` · ${where}` : ''}`))
  }
  const tested = probed()
  const reach = tested.filter((s) => s.ok).length
  const headline = {
    level: items.some((i) => i.level === 'danger') ? 'danger' : bad ? 'warn' : 'ok',
    text: `${bad ? L('分流有问题', 'Routing needs attention') : L('分流正常', 'Routing looks right')}${parts.length ? L('：', ': ') + parts.join(L('；', '; ')) : ''}`,
  }
  return { checkedAt: record.checkedAt, mode: record.mode, headline, groups, items, reach, total: tested.length, viaCurrent: flat.some((s) => s.via && s.via === current) }
}

// —————————————————————— 本机缓存 ——————————————————————

const file = (env) => join(dshHome(env), 'vps-manager', 'route.json')
export async function readRouteCache(env = process.env) {
  try {
    return JSON.parse(await readFile(file(env), 'utf8'))
  } catch {
    return null
  }
}
export const writeRouteCache = (record, env = process.env) => atomicWrite(file(env), `${JSON.stringify(record)}\n`)

// 用户自己的网站列表：route-sites.json。entries = 加的（只存填的原文，每次读都重新检查），
// hidden = 删掉的常用网站（SITES 的 id）
const sitesFile = (env) => join(dshHome(env), 'vps-manager', 'route-sites.json')
async function readSitesDoc(env) {
  try {
    return JSON.parse(await readFile(sitesFile(env), 'utf8')) ?? {}
  } catch {
    return {}
  }
}
const cleanHidden = (list) => [...new Set((Array.isArray(list) ? list : []).map(String))].filter((id) => SITES.some((s) => s.id === id))
export async function readRouteSites(env = process.env) {
  const doc = await readSitesDoc(env)
  return (Array.isArray(doc.entries) ? doc.entries : []).map(parseSiteEntry).filter(Boolean).slice(0, MAX_MINE)
}
export async function readHiddenSites(env = process.env) {
  return cleanHidden((await readSitesDoc(env)).hidden)
}
/**
 * 存：entries 是整张「我加的」列表，有一行认不出就整个不存、说清是哪一行；hidden 是删掉的常用网站。
 * 哪个没给就保留原来的
 */
export async function saveRouteSites({ entries, hidden } = {}, env = process.env) {
  const doc = await readSitesDoc(env)
  const parsed = entries === undefined ? await readRouteSites(env) : parseEntries(entries)
  const out = { entries: parsed.map((p) => p.input), hidden: hidden === undefined ? cleanHidden(doc.hidden) : cleanHidden(hidden) }
  await atomicWrite(sitesFile(env), `${JSON.stringify(out, null, 2)}\n`)
  return { mine: parsed, hidden: out.hidden }
}
export const writeRouteSites = async (entries, env = process.env) => (await saveRouteSites({ entries }, env)).mine
function parseEntries(entries) {
  const list = (Array.isArray(entries) ? entries : []).map((e) => String(e ?? '').trim()).filter(Boolean)
  if (list.length > MAX_MINE) throw new Error(L(`最多加 ${MAX_MINE} 个`, `At most ${MAX_MINE}`))
  const parsed = []
  for (const text of list) {
    const p = parseSiteEntry(text)
    if (!p) throw new Error(L(`认不出「${text.slice(0, 60)}」：填域名、IP（可带端口）或 http(s):// 开头的网址`, `Not recognized: "${text.slice(0, 60)}". Enter a domain, an IP (port optional) or an http(s):// address`))
    if (!parsed.some((x) => x.url === p.url)) parsed.push(p)
  }
  return parsed
}

/** 登记的机器 → { ip: 别名 }：地址（域名就查一下）+ 「IP 归属地」里查到的 VPS 出口 */
export async function collectVpsIps({ aliases, resolve, readIpCache, env = process.env, dnsLookup = lookup }) {
  const out = {}
  await Promise.all(aliases.map(async (alias) => {
    try {
      const host = (await resolve(alias))?.hostname
      if (host) {
        const ips = /^[\d.]+$|:/.test(host) ? [host] : (await dnsLookup(host, { all: true }).catch(() => [])).map((a) => a.address)
        for (const ip of ips) out[ip] ??= alias
      }
    } catch {
      // 解析不了就算了
    }
    const cache = await readIpCache(alias, env).catch(() => null)
    for (const ip of [cache?.vps?.v4, cache?.vps?.v6]) if (ip) out[ip] ??= alias
  }))
  return out
}
