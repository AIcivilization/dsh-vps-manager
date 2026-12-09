// 「分流检查」：这台电脑上常用网站各走哪条路
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { withLang } from '../lib/i18n.js'
import { writeHosts } from '../lib/config.js'
import { AI_BLOCKED, MAX_MINE, SITES, collectVpsIps, judgeRoute, parseSiteEntry, readHiddenSites, readRouteSites, runRouteCheck, saveRouteSites, writeRouteSites } from '../lib/routecheck.js'
import { registerRoutes } from '../lib/routes.js'

const HOME = '111.0.0.7' // 家里宽带
const VPS = '45.1.2.3' // 登记的 la

/**
 * 假 curl：按网址回答。opts.down 里的网站不通；opts.exit 指定 trace 网站的出口 { ip, loc }；
 * opts.cn 是国内回显服务看到的你；连发三次时第一次新建连接、后两次复用
 */
function fakeCurl(opts = {}) {
  const calls = []
  const exec = async (cmd, args) => {
    calls.push(args)
    const urls = args.filter((a) => /^https:\/\//.test(a))
    if (urls.some((u) => u.includes('ipip.net'))) return { stdout: opts.cn ?? `当前 IP：${HOME}  来自于：中国 山西 太原  移动\n` }
    if (urls.some((u) => u.includes('3322'))) return { stdout: '' }
    if (urls[0]?.includes('www.cloudflare.com')) return { stdout: `ip=${HOME}\nloc=CN\n` } // egressOf('direct')
    const site = SITES.find((s) => s.url === urls[0])
    if (!site || opts.down?.includes(site.id)) return { stdout: '' }
    const ms = opts.ms?.[site.id] ?? (site.group === 'cn' ? 20 : 200)
    const exit = opts.exit?.[site.id] ?? opts.exit?.all ?? { ip: VPS, loc: 'US' }
    const body = site.trace ? `fl=1\nip=${exit.ip}\nloc=${exit.loc}\ncolo=LAX\n` : ''
    return { stdout: [0, 1, 2].map((i) => `${body}\n__DSH__ 200 ${(i ? ms : ms * 5) / 1000} ${i ? 0 : 1}\n`).join('') }
  }
  return { exec, calls }
}
const net = { tun: true, iface: 'en0', proxy: null }
const run = (opts) => runRouteCheck({ vpsIps: { [VPS]: 'la' }, net, ...fakeCurl(opts), now: () => Date.parse('2026-12-09T08:00:00Z') })
const judge = (rec, current = 'la') => withLang('zh', () => judgeRoute(rec, { current }))

test('正常：国内直连（国内服务说你在中国大陆，哪怕 IP 和宽带不同：手机网络的 NAT 会换出口）；AI 从登记的 VPS 出去；延迟取复用连接后的那几次', async () => {
  const rec = await run({ cn: '当前 IP：111.0.9.9  来自于：中国 山西 太原  移动' })
  const v = judge(rec)
  assert.equal(v.headline.level, 'ok')
  assert.equal(v.headline.text, '分流正常：国内直连；AI 从 la（这台） · 美国 出去')
  assert.equal(v.groups[0].path, '直连')
  const chatgpt = v.groups[1].sites.find((s) => s.id === 'chatgpt')
  assert.deepEqual([chatgpt.ms, chatgpt.path, chatgpt.via], [200, 'la（这台）', 'la'], '200 不是第一次连接的 1000')
  assert.equal(v.groups[1].sites.find((s) => s.id === 'gemini').path, '', '没有 trace 的只量延迟')
  assert.equal(v.reach, SITES.length)
  assert.deepEqual(v.items, [])
  assert.equal(judge(rec, 'hk').headline.text, '分流正常：国内直连；AI 从 la · 美国 出去', '看别的机器的状态页时不标「这台」')
})

test('国内网站走了代理：提醒设直连；AI 从香港出去：说清会被拒；AI 打不开、出口分散都说出来', async () => {
  const viaProxy = judge(await run({ cn: `当前 IP：${VPS}  来自于：美国 加利福尼亚` }))
  assert.equal(viaProxy.headline.level, 'warn')
  assert.match(viaProxy.items[0].text, /国内网站走了代理（从 la（这台） 出去）.*GEOIP,CN,DIRECT/)

  const hk = judge(await run({ exit: { chatgpt: { ip: '103.9.9.9', loc: 'HK' }, claude: { ip: '103.9.9.9', loc: 'HK' } } }))
  assert.equal(hk.headline.level, 'danger')
  assert.ok(hk.items.some((i) => i.level === 'danger' && /ChatGPT 从香港出去：这个地区不在它的服务范围/.test(i.text)))
  assert.ok(hk.items.some((i) => i.level === 'info' && /AI 网站从不同地方出去/.test(i.text)), 'ChatGPT 在香港、Grok 在 la')
  assert.ok(AI_BLOCKED.includes('CN') && AI_BLOCKED.includes('HK'))

  const down = judge(await run({ down: ['claude', 'github'] }))
  assert.ok(down.items.some((i) => i.level === 'danger' && /打不开：Claude/.test(i.text)))
  assert.ok(down.items.some((i) => i.level === 'warn' && /打不开：GitHub/.test(i.text)))
  assert.equal(down.groups[1].sites.find((s) => s.id === 'claude').level, 'danger')

  const slow = judge(await run({ ms: { google: 1200, baidu: 300 } }))
  assert.equal(slow.headline.level, 'ok', '慢只是提示，不算分流有问题')
  assert.ok(slow.items.some((i) => i.level === 'info' && /偏慢：百度 300 ms、Google 1200 ms/.test(i.text)))

  const offline = judge(await run({ down: SITES.map((s) => s.id), cn: '' }))
  assert.equal(offline.items.length, 1)
  assert.match(offline.items[0].text, /国内网站都打不开/)
})

test('怎么发请求：走「平时上网的路」（只设了系统代理时用 -x）；一个网站一次 curl 连发三次；不通的不白等', async () => {
  const f = fakeCurl()
  await runRouteCheck({ net: { tun: false, iface: null, proxy: 'http://127.0.0.1:7890' }, exec: f.exec })
  const site = f.calls.find((a) => a.includes('https://chatgpt.com/cdn-cgi/trace'))
  assert.deepEqual(site.slice(site.indexOf('-x'), site.indexOf('-x') + 2), ['-x', 'http://127.0.0.1:7890'])
  assert.equal(site.filter((a) => a === 'https://chatgpt.com/cdn-cgi/trace').length, 3)
  const fav = f.calls.find((a) => a.includes('https://www.baidu.com/favicon.ico'))
  assert.equal(fav.filter((a) => a === '-o').length, 3, '没有 trace 的不要正文')
  const win = fakeCurl()
  await runRouteCheck({ net: { tun: false, iface: null, proxy: null }, exec: win.exec, systemProxy: 'socks5h://127.0.0.1:10808', platform: 'win32' })
  const w = win.calls.find((a) => a.includes('https://x.com/cdn-cgi/trace'))
  assert.ok(w.includes('socks5h://127.0.0.1:10808'), 'Windows：系统代理从注册表来')
  assert.ok(win.calls.find((a) => a.includes('https://github.com/favicon.ico')).includes('NUL'))
})

test('登记的机器 → IP：地址是域名就解析；「IP 归属地」里查到的出口也算', async () => {
  const ips = await collectVpsIps({
    aliases: ['la', 'hk'],
    resolve: async (a) => ({ hostname: a === 'la' ? '45.1.2.3' : 'hk.example.com' }),
    readIpCache: async (a) => (a === 'hk' ? { vps: { v4: '9.9.9.9', v6: '2001:db8::1' } } : null),
    dnsLookup: async () => [{ address: '8.8.4.4' }],
  })
  assert.deepEqual(ips, { '45.1.2.3': 'la', '8.8.4.4': 'hk', '9.9.9.9': 'hk', '2001:db8::1': 'hk' })
})

test('接口：测一次存本机；再读给上次的；看哪台机器就标哪台', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-vps-route-'))
  const env = { HOME: home, DSH_HOME: join(home, '.dsh') }
  await writeHosts({ hosts: { la: {}, hk: {} } }, env)
  const exact = new Map()
  const ws = { config: { host: '127.0.0.1', port: 3000 }, register({ path, handler }) { exact.set(path, handler); return () => exact.delete(path) } }
  const f = fakeCurl()
  const reg = registerRoutes({ webServer: ws }, { env, resolve: async (a) => ({ hostname: a === 'la' ? VPS : '9.9.9.9' }), routeExec: f.exec, routeNet: net })
  const call = async (path, body) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json', host: '127.0.0.1:3000', 'x-dsh-vps-token': reg.token, 'x-dsh-vps-lang': 'zh' }
    req.socket = { remoteAddress: '127.0.0.1' }
    const out = {}
    await exact.get(`/api-vps/${path}`)(req, { writeHead: (c) => { out.code = c }, end: (t) => { out.body = JSON.parse(t) } })
    return out.body
  }
  assert.equal((await call('route/get', { alias: 'la' })).route, null, '还没测过')
  const first = await call('route/check', { alias: 'la' })
  assert.equal(first.ok, true, first.error)
  assert.match(first.route.headline.text, /AI 从 la（这台）/)
  const n = f.calls.length
  const again = await call('route/get', { alias: 'hk' })
  assert.match(again.route.headline.text, /AI 从 la · 美国/, '看 hk 时 la 不标「这台」')
  assert.equal(f.calls.length, n, '读缓存不发请求')
})

test('界面：「分流检查」排在状态页最上面，前 7 天标「新」；一句结论、分组的网站（延迟、走哪条路）；+AI 不带 IP', async () => {
  let spec = null
  const store = {}
  globalThis.window = {
    __ModuleLoader__: { load: (s) => { spec = s } }, __DSH_VPS_TOKEN__: 't', confirm: () => true, innerHeight: 800,
    location: { origin: 'http://127.0.0.1:3000' }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v }, removeItem: (k) => { delete store[k] } },
  }
  delete globalThis.document
  globalThis.fetch = async () => ({ status: 200, json: async () => ({ ok: true }) })
  await import(`../lib/client.js?${Math.random()}`)
  const ui = spec.factory((n) => {
    if (n === 'react') return React
    throw new Error(n)
  }).__test
  const { parseStatus, judge: judgeStatus, statusBrief } = await import('../lib/status.js')
  const view = judge(await run({ exit: { chatgpt: { ip: '103.9.9.9', loc: 'HK' } } }))
  Object.assign(ui.routeStore.of('all'), { loaded: true, alias: 'la', view })
  const data = parseStatus('priv=root\nhost=la\nvnstat=1\nvn_today=2026,12,9\nvn_day=2026,12,9,100,200')
  const judged = judgeStatus(data)
  const sv = withLang('zh', () => ({ alias: 'la', status: { collectedAt: new Date().toISOString(), data, judged, brief: statusBrief('la', data, judged) }, interpretation: null, canInterpret: true }))
  const html = withLang('zh', () => renderToStaticMarkup(React.createElement(ui.StatusView, { entry: { sessionId: 's1', alias: 'la', statusState: { view: sv, loading: false, error: '' } }, c: ui.termChrome('light'), maximized: true, visible: false })))
  assert.ok(html.indexOf('>分流检查<') > 0 && html.indexOf('>分流检查<') < html.indexOf('>流量和到期<'), '在「流量和到期」前面')
  assert.match(html, />分流检查<\/span><span data-vps-badge=""[^>]*>新</)
  assert.match(html, /data-vps-route-headline=""[^>]*>.*分流有问题/)
  assert.match(html, /data-vps-site="chatgpt"[^>]*title="ChatGPT · 200 ms · 其他节点·香港"/)
  assert.match(html, /ChatGPT 从香港出去/)
  store['dsh-vps:route-first-seen'] = String(Date.now() - 8 * 86_400_000)
  const later = withLang('zh', () => renderToStaticMarkup(React.createElement(ui.StatusView, { entry: { sessionId: 's1', alias: 'la', statusState: { view: sv, loading: false, error: '' } }, c: ui.termChrome('light'), maximized: true, visible: false })))
  assert.doesNotMatch(later, /data-vps-badge/, '7 天后不再标「新」')
  const ask = withLang('zh', () => ui.askRoute(view))
  assert.match(ask, /ChatGPT 200 ms · 其他节点·香港/)
  assert.doesNotMatch(ask, /\d+\.\d+\.\d+\.\d+/, '不带 IP')

  // 我加的、你的服务器
  const rec = await run()
  const mine = ['example.com', '1.2.3.4:8080'].map(parseSiteEntry)
  const v2 = withLang('zh', () => judgeRoute({ ...rec, mine: [{ input: 'example.com', ok: true, ms: 90 }, { input: '1.2.3.4:8080', ok: true, ms: 50 }], servers: [{ alias: 'la', ok: true, ms: 35, loss: 0 }, { alias: 'deep', jumped: true }] }, { current: 'la', mine }))
  Object.assign(ui.routeStore.of('all'), { view: v2, mine: mine.map((e) => e.input) })
  const html2 = withLang('zh', () => renderToStaticMarkup(React.createElement(ui.StatusView, { entry: { sessionId: 's1', alias: 'la', statusState: { view: sv, loading: false, error: '' } }, c: ui.termChrome('light'), maximized: true, visible: false })))
  assert.match(html2, />我加的</)
  assert.doesNotMatch(html2, /aria-label="删掉 /, '平时不显示 ×')
  assert.match(html2, />你的服务器</)
  assert.match(html2, /data-vps-site="server:la"[^>]*title="la（这台） · 35 ms"/)
  assert.match(html2, /经跳板机，不直连/)
  assert.match(html2, />增删网站</)
  Object.assign(ui.routeStore.of('all'), { editing: true, hidden: ['netflix'] })
  const html3 = withLang('zh', () => renderToStaticMarkup(React.createElement(ui.StatusView, { entry: { sessionId: 's1', alias: 'la', statusState: { view: sv, loading: false, error: '' } }, c: ui.termChrome('light'), maximized: true, visible: false })))
  assert.match(html3, /data-vps-route-add=""/)
  assert.match(html3, />加上并测</)
  assert.match(html3, /data-vps-site="mine:example.com"[^>]*>.*?aria-label="删掉 example.com"/, '我加的可以删')
  assert.match(html3, /data-vps-site="chatgpt"[^>]*>.*?aria-label="删掉 ChatGPT"/, '常用网站也可以删')
  assert.doesNotMatch(html3, /aria-label="删掉 la/, '服务器不在这里删')
  assert.match(html3, /删掉了 1 个常用网站.*?>恢复默认</)
  assert.match(html3, />完成</)
  const ask2 = withLang('zh', () => ui.askRoute(v2))
  assert.match(ask2, /我加的：example\.com 90 ms，IP 1 50 ms/)
  assert.match(ask2, /你的服务器（直连 ping）：la（这台） 35 ms，deep 经跳板机，不直连/)
  assert.doesNotMatch(ask2, /\d+\.\d+\.\d+\.\d+/, '我加的 IP 也不发')
})

test('我加的网站：认得域名、IP（可带端口）、IPv6、http(s) 网址；别的协议、带账号密码、乱填的都不收', () => {
  assert.deepEqual(parseSiteEntry('example.com'), { input: 'example.com', url: 'https://example.com/', httpUrl: 'http://example.com/', label: 'example.com', ip: false })
  assert.deepEqual(parseSiteEntry(' 1.2.3.4:8080 '), { input: '1.2.3.4:8080', url: 'https://1.2.3.4:8080/', httpUrl: 'http://1.2.3.4:8080/', label: '1.2.3.4:8080', ip: true })
  assert.equal(parseSiteEntry('[2001:db8::1]:443').ip, true)
  assert.equal(parseSiteEntry('[2001:db8::1]').label, '[2001:db8::1]')
  const u = parseSiteEntry('https://shop.example.com/a?b=1')
  assert.deepEqual([u.url, u.label, u.httpUrl], ['https://shop.example.com/a?b=1', 'shop.example.com/a?b=1', undefined], '写了 https:// 就不退回 http')
  for (const bad of ['', 'file:///etc/passwd', 'ftp://x.com', 'gopher://x.com', 'http://user:pw@x.com', 'a@b.com', 'exa mple.com', '-x.com', 'x..com', 'a'.repeat(201), 'http://', '--proxy=x']) {
    assert.equal(parseSiteEntry(bad), null, bad)
  }
})

test('我加的网站、你的服务器：网站走平时上网的路、只许 http(s)、IP 不验证书、https 不通再试 http；服务器直连 ping，经跳板机的不测', async () => {
  const calls = []
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd === 'ping') {
      const ip = args.at(-1)
      if (ip === '45.1.2.3') return { stdout: '4 packets transmitted, 4 packets received, 0.0% packet loss\nround-trip min/avg/max/stddev = 30.1/35.2/40.3/3.3 ms\n' }
      if (ip === '9.9.9.9') return { stdout: '10 packets transmitted, 7 packets received, 30.0% packet loss\nround-trip min/avg/max/stddev = 180/190/200/5 ms\n' }
      return { stdout: '4 packets transmitted, 0 packets received, 100.0% packet loss\n' }
    }
    const url = args.at(-1)
    if (url === 'https://example.com/') return { stdout: [0, 1, 2].map((i) => `\n__DSH__ 200 ${i ? 0.09 : 0.4} ${i ? 0 : 1}\n`).join('') }
    if (url === 'http://1.2.3.4:8080/') return { stdout: [0, 1, 2].map((i) => `\n__DSH__ 404 ${i ? 0.05 : 0.2} ${i ? 0 : 1}\n`).join('') }
    return { stdout: '' }
  }
  const mine = ['example.com', '1.2.3.4:8080', 'down.example.net'].map(parseSiteEntry)
  const servers = [{ alias: 'la', host: VPS }, { alias: 'hk', host: 'hk.example.com' }, { alias: 'deep', host: '10.0.0.5', jumped: true }, { alias: 'quiet', host: '7.7.7.7' }]
  const rec = await runRouteCheck({ mine, servers, net: { tun: false, iface: null, proxy: 'http://127.0.0.1:7890' }, exec, dnsLookup: async () => ({ address: '9.9.9.9' }) })
  const ex = calls.find((c) => c.includes('https://example.com/'))
  assert.ok(ex.includes('--proto') && ex.includes('=http,https') && ex.includes('-x') && !ex.includes('-k'), '域名：验证书，走代理')
  assert.ok(calls.find((c) => c.includes('https://1.2.3.4:8080/')).includes('-k'), 'IP：不验证书')
  assert.ok(calls.some((c) => c.includes('http://1.2.3.4:8080/')), 'https 不通再试 http')
  assert.deepEqual(rec.mine.map((r) => [r.input, r.ok, r.ms]), [['example.com', true, 90], ['1.2.3.4:8080', true, 50], ['down.example.net', false, null]])
  assert.ok(!calls.some((c) => c[0] === 'ping' && c.includes('10.0.0.5')), '经跳板机的不 ping')
  assert.ok(!calls.some((c) => c[0] === 'ssh'), '不登录服务器')
  assert.deepEqual(rec.servers, [
    { alias: 'la', ok: true, ms: 35, loss: 0 },
    { alias: 'hk', ok: true, ms: 190, loss: 30 },
    { alias: 'deep', jumped: true },
    { alias: 'quiet', ok: false, ms: null, loss: 100 },
  ])

  const normal = (await run()).sites
  const v = withLang('zh', () => judgeRoute({ ...rec, sites: normal, cn: null }, { current: 'la', mine: [...mine, parseSiteEntry('new.example.org')] }))
  const g = Object.fromEntries(v.groups.map((x) => [x.id, x]))
  assert.deepEqual(g.mine.sites.map((s) => [s.name, s.level, s.text ?? `${s.ms}`]), [['example.com', 'ok', '90'], ['1.2.3.4:8080', 'ok', '50'], ['down.example.net', 'warn', 'null'], ['new.example.org', 'na', '没测']])
  assert.deepEqual(g.servers.sites.map((s) => [s.name, s.text]), [['la（这台）', '35 ms'], ['hk', '190 ms · 丢 30%'], ['deep', '经跳板机，不直连'], ['quiet', '不回 ping']])
  assert.ok(v.items.some((i) => i.level === 'warn' && /打不开：.*down\.example\.net/.test(i.text)))
  assert.ok(v.items.some((i) => i.level === 'info' && /到服务器丢包：hk 30%/.test(i.text)), '丢包只提示')
  assert.ok(!v.items.some((i) => /quiet/.test(i.text)), '不回 ping 不算问题（ICMP 常被挡）')
  const one = withLang('zh', () => judgeRoute({ ...rec, sites: normal, cn: null, servers: [{ alias: 'hk', ok: true, ms: 190, loss: 10 }] }, { current: 'la' }))
  assert.equal(one.groups.at(-1).sites[0].text, '190 ms · 丢 10%', '丢得少只标在标签上')
  assert.ok(!one.items.some((i) => /丢包/.test(i.text)), '10 个丢 1 个不提醒')
  assert.equal(v.total, SITES.length + 3, '没测的不算进总数；服务器不算')
})

test('我加的网站：存本机，最多几个；有一行认不出就不存；接口在局域网上默认不许改', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-vps-route-sites-'))
  const env = { HOME: home, DSH_HOME: join(home, '.dsh') }
  assert.deepEqual(await readRouteSites(env), [])
  await writeRouteSites(['example.com', 'https://example.com/', '1.2.3.4'], env)
  assert.deepEqual((await readRouteSites(env)).map((e) => e.input), ['example.com', '1.2.3.4'], '同一个地址只留一个')
  await assert.rejects(writeRouteSites(['ok.com', 'file:///etc/passwd'], env), /认不出|Not recognized/)
  assert.equal((await readRouteSites(env)).length, 2, '出错不动原来的')
  await assert.rejects(writeRouteSites(Array.from({ length: MAX_MINE + 1 }, (_, i) => `s${i}.com`), env), /最多|At most/)
})

test('常用网站也能删：删掉的不测、不显示，一组删光整组不显示；恢复后没测的标「没测」；国内一组删光了也能判断断网', async () => {
  const f = fakeCurl()
  const rec = await runRouteCheck({ vpsIps: { [VPS]: 'la' }, net, exec: f.exec, hidden: ['netflix', 'baidu', 'bilibili'] })
  assert.ok(!f.calls.some((a) => a.includes('https://www.netflix.com/favicon.ico')), '删掉的不测')
  assert.ok(f.calls.some((a) => a.some((x) => String(x).includes('ipip.net'))), '国内出口照样看')
  const v = withLang('zh', () => judgeRoute(rec, { current: 'la', hidden: ['netflix', 'baidu', 'bilibili'] }))
  assert.ok(!v.groups.some((g) => g.id === 'cn'), '国内删光了整组不显示')
  assert.ok(!v.groups.find((g) => g.id === 'web').sites.some((s) => s.id === 'netflix'))
  assert.equal(v.headline.text, '分流正常：国内直连；AI 从 la（这台） · 美国 出去', '国内出口还是说')
  assert.equal(v.total, SITES.length - 3)
  const back = withLang('zh', () => judgeRoute(rec, { current: 'la' }))
  const nf = back.groups.find((g) => g.id === 'web').sites.find((s) => s.id === 'netflix')
  assert.deepEqual([nf.level, nf.text], ['na', '没测'], '恢复了还没测：不算打不开')
  assert.ok(!back.items.some((i) => /打不开/.test(i.text)))
  assert.equal(back.headline.level, 'ok')
  const off = await runRouteCheck({ net, ...fakeCurl({ down: SITES.map((s) => s.id), cn: '' }), hidden: ['baidu', 'bilibili'] })
  assert.match(withLang('zh', () => judgeRoute(off, { hidden: ['baidu', 'bilibili'] })).items[0].text, /国内网站都打不开/, '国内删光了：测了的全打不开也算断网')
})

test('网站列表存本机：加的、删的分开存，只给一样就保留另一样；不认识的 id 丢掉', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-vps-route-hidden-'))
  const env = { HOME: home, DSH_HOME: join(home, '.dsh') }
  await saveRouteSites({ entries: ['example.com'], hidden: ['netflix', 'nope', 'netflix'] }, env)
  assert.deepEqual(await readHiddenSites(env), ['netflix'])
  await saveRouteSites({ hidden: ['netflix', 'docker'] }, env)
  assert.deepEqual((await readRouteSites(env)).map((e) => e.input), ['example.com'], '只改删的，加的不动')
  await saveRouteSites({ entries: [] }, env)
  assert.deepEqual(await readHiddenSites(env), ['netflix', 'docker'], '只改加的，删的不动')
  await saveRouteSites({ hidden: [] }, env)
  assert.deepEqual(await readHiddenSites(env), [])
})
