// lib/routes.js — 设置页路由 /api-vps/*（设计第三节「界面 ↔ host 通信」）
//
// 界面没有 Session 绑定，调 host 只能走 HTTP。而 dsh-host-webserver 不替插件的路由做任何
// 鉴权 —— 所以这里必须自己做这几件事：
//   0. Host 围栏（防 DNS 重绑定）：DSH 有自己的浏览器校验就过它（和 DSH 自己的 /api 一样），
//      老版本 DSH 没有时 Host 必须是本机名或 IP 地址，域名要在设置里放开「其他设备」
//   1. 每次启动生成随机 token，经 tapIndex 注入页面；所有路由校验 x-dsh-vps-token
//      （跨站网页读不到它）
//   2. 只收 application/json（强制浏览器预检）+ 同源校验（Origin 的 host 必须等于
//      请求的 Host）
//   3. **路由永远不提供自由命令执行**；Web 服务绑在局域网地址上时，会改东西的路由
//      默认关闭（页面降级为只读），设置里可以手动打开
//   4. 文件管理器（files/*）能改服务器上的文件，所以再加两道：只能操作「这个对话绑定的
//      那台机器」（服务端按对话查，不信界面传来的机器名）；和终端一样默认只允许本机打开
//
// 用户在设置页里按下「保存」本身就是同意，所以走 preApproved（界面弹不出审批框：
// 审批要求处于未结束的轮次中）。

import { randomBytes } from 'node:crypto'
import { L, LANG_HEADER, withLang } from './i18n.js'
import { hostsAction, probeHost, probeIfUnknown, recipeAction, taskAction } from './actions.js'
import {
  importCandidates,
  paths,
  readHosts,
  readState,
  removeDropinHost,
  writeHosts,
} from './config.js'
import {
  authorizedKeysCommand,
  autoAlias,
  ensureKey,
  installKeyWithPassword,
  openInTerminal,
  resetHostKey,
  saveHost,
  scanFingerprint,
  sshCopyIdCommand,
} from './onboarding.js'
import { loadRecipes } from './recipes.js'
import { sshCloseMaster, sshResolve } from './ssh.js'
import { appendAudit } from './audit.js'
import { runRemote } from './engine.js'
import * as files from './filemgr.js'
import { hostFence, isLoopbackRequest } from './terminal-server.js'

const MAX_BODY = 2 * 1024 * 1024
const LAN_WRITE_OFF = () => L('DSH 的 Web 服务绑定在局域网地址上（别的设备也连得上），会改东西的面板操作已默认关闭。要打开请到设置页勾选。', 'DSH\'s web server is bound to a local-network address (other devices can reach it), so panel actions that change things are off by default. Turn them on in the settings page.')

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error(L('请求体过大', 'Request body too large')))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error(L('请求体不是合法 JSON', 'Request body is not valid JSON')))
      }
    })
    req.on('error', reject)
  })
}

/** 同源校验：Origin 的 host 必须等于请求自己的 Host */
export function sameOrigin(req) {
  const origin = req.headers?.origin
  if (!origin) return true // 非浏览器发起（没有 Origin 头）
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

export function checkRequest(req, token, { needToken = true } = {}) {
  if (req.method !== 'POST') return { ok: false, code: 405, error: L('只接受 POST', 'Only POST is accepted') }
  const ctype = String(req.headers['content-type'] ?? '')
  // 只收 JSON：跨站页面要发 JSON 得先过浏览器的预检，预检在这里过不去
  if (!ctype.includes('application/json')) return { ok: false, code: 415, error: L('只接受 application/json', 'Only application/json is accepted') }
  if (!sameOrigin(req)) return { ok: false, code: 403, error: L('跨站请求被拒绝', 'Cross-site request refused') }
  if (needToken && String(req.headers['x-dsh-vps-token'] ?? '') !== token) return { ok: false, code: 403, error: L('token 不对', 'Wrong token') }
  return { ok: true }
}

function json(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

export function registerRoutes(ctx, deps = {}) {
  const ws = ctx.webServer
  if (!ws || typeof ws.register !== 'function') throw new Error('webServer 服务不可用')
  const env = deps.env ?? process.env
  const runner = deps.runner
  const token = deps.token ?? randomBytes(24).toString('hex')
  // 绑定地址不是本机（老版本 DSH 的 0.0.0.0，或新版本绑的一个局域网 IP）：局域网里别的设备连得上
  const bindHost = String(ws.config?.host ?? '127.0.0.1')
  const lanBound = !/^(127\.|localhost$|::1$|\[::1\]$|::ffff:127\.)/i.test(bindHost)
  const disposers = []
  // 注册到一半失败（多半是同一个 DSH 里还跑着一份旧版插件，占着这些路径）：已经注册的全部撤掉再报错。
  // 页面令牌放在最后注入也是这个原因：失败的这一份要是留下了令牌，页面拿到的是它的令牌，
  // 接口却由另一份处理，永远「令牌对不上」（用户实测：市场热装新版、旧版还在跑时）
  const register = (add) => {
    try {
      disposers.push(add())
    } catch (error) {
      for (const d of disposers.splice(0).reverse()) {
        try {
          d?.()
        } catch {
          // 撤不掉的就算了
        }
      }
      throw error
    }
  }

  // connection 服务可能比我们晚挂载，每次现取
  const connection = () => {
    try {
      return ctx.get?.('connection')
    } catch {
      return undefined
    }
  }
  // 每个接口最先过的一道：Host 围栏（见文件头第 0 条）
  async function admit(req) {
    const fence = hostFence(req, connection())
    if (!fence.ok) return { ok: false, code: fence.code, error: L('请求没有通过 DSH 的浏览器校验，刷新页面再试', 'The request did not pass DSH\'s browser check. Reload the page and try again') }
    if (fence.domain && (await readHosts(env)).settings.allowTerminalRemote !== true) {
      return { ok: false, code: 403, error: L('用域名打开的页面默认不能调用 VPS 管理（防 DNS 重绑定）。在运行 DSH 的电脑上用 127.0.0.1 打开；要经反向代理用，到 DSH 设置 → VPS 管理 → 界面 里勾选「允许从其他设备打开 VPS 终端」', 'Pages opened through a domain name cannot call VPS Manager by default (DNS rebinding protection). Open it at 127.0.0.1 on the computer running DSH; to use it through a reverse proxy, tick "Allow opening the VPS terminal from other devices" under DSH Settings → VPS Manager → Interface') }
    }
    return { ok: true }
  }

  // 会改东西的路由在局域网暴露时默认关闭
  async function writeAllowed() {
    if (!lanBound) return true
    const doc = await readHosts(env)
    return doc.settings.allowPanelExecOnLan === true
  }

  const route = (path, handler, { write = false } = {}) => {
    register(() => ws.register({
      kind: 'exact',
      path: `/api-vps/${path}`,
      // 界面带来的语言：这个请求里的报错、提示都照它说（见 i18n.js）
      handler: (req, res) => withLang(req.headers?.[LANG_HEADER], async () => {
        const admitted = await admit(req)
        if (!admitted.ok) return json(res, admitted.code, { ok: false, error: admitted.error })
        const check = checkRequest(req, token)
        if (!check.ok) return json(res, check.code, { ok: false, error: check.error })
        if (write && !(await writeAllowed())) {
          return json(res, 403, {
            ok: false,
            error: LAN_WRITE_OFF(),
          })
        }
        try {
          const body = await readBody(req)
          const data = await handler(body, req)
          return json(res, 200, { ok: true, ...data })
        } catch (error) {
          // 记进本地错误记录（先打码）：反馈时附上，/vps-doctor 能看到
          import('./health.js').then(({ recordError }) => recordError(`接口 ${path}`, error, env)).catch(() => {})
          return json(res, 200, { ok: false, error: error.message ?? String(error) })
        }
      }),
    }))
  }

  // —— 总览 ——
  route('overview', async () => {
    const [hosts, { list, errors, conflicts }] = await Promise.all([
      hostsAction({ env }),
      loadRecipes({ env }),
    ])
    return {
      ...hosts,
      lanBound,
      recipes: list.map((r) => ({
        id: r.id, kind: r.kind, name: r.name, desc: r.desc, tags: r.tags,
        source: r.source, tier: r.tier, requires: r.requires,
        params: r.params, incomplete: r.incomplete,
      })),
      recipeErrors: errors,
      recipeConflicts: conflicts,
      paths: paths(env),
      sister: { installed: sisterInstalled() },
    }
  })

  // 姊妹插件 dsh-vps（把 DSH 部署到 VPS 上）装没装：设置页据此决定是介绍它，还是指去「VPS 部署」。
  // 只读 DSH 插件管理器的清单；没有插件管理器（老版本 DSH）就是不知道（null）
  function sisterInstalled() {
    try {
      const list = deps.pluginManager?.listBundles?.()
      if (!Array.isArray(list)) return null
      return list.some((b) => b?.name === 'dsh-vps' && b.enabled !== false && b.installed !== false)
    } catch {
      return null
    }
  }

  // —— 机器 ——
  route('host/detail', async ({ alias }) => {
    const doc = await readHosts(env)
    const host = doc.hosts[alias]
    if (!host) throw new Error(L(`没有登记过这台机器：${alias}`, `This machine is not registered: ${alias}`))
    const state = await readState(env)
    let resolved = null
    try {
      resolved = await sshResolve(alias)
    } catch {
      resolved = null
    }
    const p = paths(env)
    const jump = await import('./jump.js')
    const { legacyProxyJumps } = await import('./config.js')
    const legacy = await legacyProxyJumps(env)
    let route = [alias]
    try {
      route = jump.routeOf(doc, alias, { legacy })
    } catch {
      // 成环之类：界面照 via 显示，保存时会报
    }
    return {
      alias,
      host,
      resolved,
      state: state.hosts?.[alias] ?? {},
      managed: host.managed !== false,
      dropinPath: p.sshDropin,
      sshConfigPath: p.sshConfig,
      // 跳板机与代理
      via: host.via ?? jump.viaFromProxyJump(legacy[alias]),
      manualHops: (host.via ?? jump.viaFromProxyJump(legacy[alias])).filter((hop) => !doc.hosts[hop]),
      route,
      dependents: jump.dependentsOf(doc, alias),
      nextHops: jump.nextHopsOf(doc, alias, legacy),
      proxy: { mode: host.proxy ?? 'default', global: doc.settings.proxy, effective: jump.effectiveProxy(doc, alias, { proxyJump: (host.via ?? []).join(',') || legacy[alias] || '' }) },
      machines: Object.entries(doc.hosts).filter(([a]) => a !== alias).map(([a, h]) => ({ alias: a, note: h.note, jumpOnly: h.jumpOnly === true, locked: Boolean(h.lock) })),
    }
  })

  // 一段一段试链条：本机 →（代理）→ 跳板机1 → … → 这台。每段带上协商到的密钥交换、是不是抗量子
  route('host/route-check', async ({ alias }) => {
    const doc = await readHosts(env)
    if (!doc.hosts[alias]) throw new Error(L(`没有登记过这台机器：${alias}`, `This machine is not registered: ${alias}`))
    const jump = await import('./jump.js')
    const { legacyProxyJumps } = await import('./config.js')
    const res = await (deps.diagnoseRoute ?? jump.diagnoseRoute)({ doc, alias, legacy: await legacyProxyJumps(env) })
    return { ...res, proxy: jump.effectiveProxy(doc, res.route[0]) }
  })

  // —— 锁定跳板机：插件钥匙在它上面只能转发到经过它的那几台，开不了 shell ——
  // 只给「只当跳板机」的机器。改之前服务器上设好自动恢复：2 分钟内插件没用锁定后的钥匙报到，就还原
  route('jump/lock', async ({ alias }, req) => {
    await assertLocal(req)
    const doc = await readHosts(env)
    const host = doc.hosts[alias]
    if (!host) throw new Error(L(`没有登记过这台机器：${alias}`, `This machine is not registered: ${alias}`))
    if (!host.jumpOnly) throw new Error(L('先把它设成「只当跳板机」：锁定后插件就进不了它的命令行了', 'Mark it "jump host only" first: once locked, the plugin can no longer open a shell on it'))
    if (host.lock) throw new Error(L('已经锁定了', 'Already locked'))
    const jump = await import('./jump.js')
    const { legacyProxyJumps } = await import('./config.js')
    const legacy = await legacyProxyJumps(env)
    const hops = jump.nextHopsOf(doc, alias, legacy)
    if (!hops.length) throw new Error(L('还没有机器经过它：先在要连的机器上把它加成跳板机，再锁定', 'No machine goes through it yet: add it as a jump host on the machines you want to reach, then lock it'))
    const resolve = deps.resolve ?? sshResolve
    const targets = []
    for (const hop of hops) {
      const r = doc.hosts[hop] ? await resolve(hop) : (() => {
        const m = /^(?:[^@]+@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hop)
        return { hostname: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2] ?? 22) }
      })()
      targets.push(jump.permitOf(r))
    }
    const key = await ensureKey({ env })
    if (!key.pubkey) throw new Error(L('找不到插件的钥匙', 'The plugin key was not found'))
    const nonce = randomBytes(12).toString('hex')
    const res = await runRemote({
      alias, body: jump.lockScript({ pubkey: key.pubkey, targets, nonce }), mode: 'task', waitSeconds: 60, env, runner,
      meta: { source: 'panel', action: 'lock-jump', reason: L(`锁定跳板机：钥匙只能转发到 ${targets.join('、')}`, `Lock the jump host: the key may only forward to ${targets.join(', ')}`) },
    })
    const outcome = /lock=(\w+)/.exec(res.stdout ?? '')?.[1] ?? 'failed'
    if (outcome !== 'armed') {
      await appendAudit({ source: 'panel', host: alias, action: 'lock-jump', note: outcome, status: 'failed' }, env).catch(() => {})
      throw new Error(outcome === 'nokey'
        ? L('跳板机的 authorized_keys 里没找到插件的钥匙（可能是用别的钥匙连的），没有改动', 'The plugin key is not in the jump host\'s authorized_keys (it may connect with another key); nothing was changed')
        : L(`没锁上（${outcome}${res.hint ? `：${res.hint}` : ''}），没有改动`, `Not locked (${outcome}${res.hint ? `: ${res.hint}` : ''}); nothing was changed`))
    }
    // 报到：用锁定后的钥匙连一次、只发暗号。连得上说明锁定没把自己锁在外面，服务器就不还原
    const { sshArgs, sshCloseMaster } = await import('./ssh.js')
    await sshCloseMaster(alias).catch(() => {})
    const { runProcess } = await import('./spawn.js')
    const ack = await (deps.runProcess ?? runProcess)('ssh', sshArgs(alias, { controlMaster: false, command: `dsh-lock-ok-${nonce}` }), { timeoutMs: 30_000 }).catch((e) => ({ exitCode: 255, stdout: '', stderr: e.message }))
    const confirmed = /dsh-vps: jump only/.test(String(ack.stdout ?? ''))
    if (!confirmed) {
      await appendAudit({ source: 'panel', host: alias, action: 'lock-jump', note: L('锁定后连不上，2 分钟内服务器自动还原', 'unreachable after locking; the server restores it within 2 minutes'), status: 'failed' }, env).catch(() => {})
      throw new Error(L('锁定后用新钥匙连不上，服务器会在 2 分钟内自动还原成原来的样子。过 2 分钟再试一次「测连通」', 'After locking, the key could not connect; the server restores the old setup within 2 minutes. Wait 2 minutes, then use "Test connection"'))
    }
    const fresh = await readHosts(env)
    fresh.hosts[alias] = { ...fresh.hosts[alias], lock: { targets, at: new Date().toISOString() } }
    await writeHosts(fresh, env)
    await appendAudit({ source: 'panel', host: alias, action: 'lock-jump', note: targets.join(', '), status: 'done' }, env).catch(() => {})
    const check = await (deps.diagnoseRoute ?? jump.diagnoseRoute)({ doc: fresh, alias: hops.find((h) => fresh.hosts[h]) ?? hops[0], legacy }).catch(() => null)
    return { targets, unlock: jump.unlockCommand(key.pubkey), check }
  }, { write: true })

  // 解锁要用户自己在跳板机上执行一行命令（锁定后插件进不了 shell）。执行完点「我已经解锁了」：插件试一下真的能进 shell 才清掉记录
  route('jump/unlock-info', async ({ alias }) => {
    const key = await ensureKey({ env })
    const doc = await readHosts(env)
    return { locked: Boolean(doc.hosts[alias]?.lock), targets: doc.hosts[alias]?.lock?.targets ?? [], command: key.pubkey ? (await import('./jump.js')).unlockCommand(key.pubkey) : '' }
  })
  route('jump/unlocked', async ({ alias }) => {
    const doc = await readHosts(env)
    if (!doc.hosts[alias]?.lock) return { unlocked: true }
    const { sshArgs } = await import('./ssh.js')
    const { runProcess } = await import('./spawn.js')
    const res = await (deps.runProcess ?? runProcess)('ssh', sshArgs(alias, { controlMaster: false, command: 'echo dsh-unlock-check' }), { timeoutMs: 30_000 }).catch((e) => ({ exitCode: 255, stdout: '', stderr: e.message }))
    if (!/^dsh-unlock-check/m.test(String(res.stdout ?? ''))) {
      return { unlocked: false, hint: /jump only/.test(String(res.stdout ?? '')) ? L('还是锁着的：那条命令在跳板机上执行了吗？', 'Still locked: did the command run on the jump host?') : L('连不上这台', 'Cannot reach it') }
    }
    const { lock, ...rest } = doc.hosts[alias]
    doc.hosts[alias] = rest
    await writeHosts(doc, env)
    await appendAudit({ source: 'panel', host: alias, action: 'unlock-jump', status: 'done' }, env).catch(() => {})
    return { unlocked: true }
  }, { write: true })

  route('host/save', async (body) => {
    const saved = await saveHost({ ...body, env, runner })
    await sshCloseMaster(body.previousAlias ?? body.alias).catch(() => {})
    return saved
  }, { write: true })

  route('host/remove', async ({ alias, removeSshBlock = false, removeKnownHost = false }) => {
    const doc = await readHosts(env)
    if (!doc.hosts[alias]) throw new Error(L(`没有登记过这台机器：${alias}`, `This machine is not registered: ${alias}`))
    const users = (await import('./jump.js')).dependentsOf(doc, alias)
    if (users.length) throw new Error(L(`${users.join('、')} 经过 ${alias} 连接，先在它们的设置页里把 ${alias} 从跳板机里去掉`, `${users.join(', ')} connect through ${alias}. Remove ${alias} from their jump hosts first`))
    let resolved = null
    try {
      resolved = await sshResolve(alias)
    } catch {
      resolved = null
    }
    const hosts = { ...doc.hosts }
    delete hosts[alias]
    const current = doc.current === alias ? (Object.keys(hosts)[0] ?? '') : doc.current
    await writeHosts({ ...doc, hosts, current }, env)
    if (removeSshBlock) await removeDropinHost(alias, env)
    if (removeKnownHost && resolved) await resetHostKey({ hostname: resolved.hostname, port: resolved.port })
    const state = await readState(env)
    if (state.hosts?.[alias]) {
      delete state.hosts[alias]
      const { writeState } = await import('./config.js')
      await writeState(state, env)
    }
    return { alias, removedSshBlock: removeSshBlock, removedKnownHost: removeKnownHost }
  }, { write: true })

  route('host/test', async ({ alias }) => probeHost({ alias, env, runner }))

  route('host/fingerprint', async ({ hostname, port }) => scanFingerprint({ hostname, port }))

  route('host/reset-key', async ({ hostname, port }) => resetHostKey({ hostname, port }), { write: true })

  // —— 导入已有的 ~/.ssh/config 条目 ——
  route('import/candidates', async () => {
    const candidates = await importCandidates(env)
    const out = []
    for (const c of candidates) {
      let resolved = null
      try {
        resolved = await sshResolve(c.alias)
      } catch {
        resolved = null
      }
      out.push({ ...c, hostname: resolved?.hostname ?? '', port: resolved?.port ?? 22, user: resolved?.user ?? '' })
    }
    return { candidates: out }
  })

  route('import/adopt', async ({ aliases = [], group = '' }) => {
    const doc = await readHosts(env)
    const hosts = { ...doc.hosts }
    for (const alias of aliases) {
      hosts[alias] = { note: hosts[alias]?.note ?? '', group, managed: false }
    }
    await writeHosts({ ...doc, hosts, current: doc.current || aliases[0] || '' }, env)
    return { imported: aliases }
  }, { write: true })

  // —— 添加向导 ——
  // 钥匙一律是插件自己那把（~/.ssh/dsh_vps_ed25519）：不收界面传来的路径，免得在任意位置生成钥匙、
  // 或把路径拼进下面那条要在终端里执行的命令
  route('onboarding/key', async ({ create = false, passphrase }) =>
    ensureKey({ env, create, passphrase }), { write: true })

  // 地址、端口、用户名会拼进一条命令（open-terminal 还会在终端里执行它）：先按添加机器的规则校验
  const copyIdTarget = async ({ hostname, port, user }) => {
    const { validateConnection } = await import('./config.js')
    return validateConnection({ hostname: String(hostname ?? '').trim(), port: port ?? 22, user: String(user ?? '').trim() || 'root' })
  }

  route('onboarding/commands', async ({ hostname, port, user }) => {
    const key = await ensureKey({ env })
    const target = await copyIdTarget({ hostname, port, user })
    return {
      pubkey: key.pubkey,
      fingerprint: key.fingerprint,
      authorizedKeys: key.pubkey ? authorizedKeysCommand(key.pubkey) : '',
      sshCopyId: sshCopyIdCommand({ identityFile: key.path, ...target }),
    }
  })

  route('onboarding/open-terminal', async ({ hostname, port, user }) => {
    const key = await ensureKey({ env })
    const target = await copyIdTarget({ hostname, port, user })
    return openInTerminal({ command: sshCopyIdCommand({ identityFile: key.path, ...target }) })
  }, { write: true })

  // 添加机器（一页表单）：填了密码就用它放一次公钥，然后保存、用钥匙连一次。
  // 密码只在这个请求里用一次：不保存、不写日志和审计；带密码的请求只收本机发来的
  // （从局域网发，密码会明文走一段网络），设置里放开「其他设备」后例外
  route('onboarding/connect', async ({ hostname, port = 22, user = 'root', password = '', alias, note = '', group = '', via = [], jumpOnly = false, proxy = 'default' }, req) => {
    const { validateConnection } = await import('./config.js')
    if (password && !isLoopbackRequest(req)) {
      const doc = await readHosts(env)
      if (doc.settings.allowTerminalRemote !== true) {
        throw new Error(L('带密码添加机器只能在运行 DSH 的这台电脑上操作（从别的设备发，密码会经过网络）。要放开，到 DSH 设置 → VPS 管理 → 界面 里勾选「允许从其他设备打开 VPS 终端」', 'Adding a machine with a password only works on the computer running DSH (from another device the password would cross the network). To allow it, tick "Allow opening the VPS terminal from other devices" under DSH Settings → VPS Manager → Interface'))
      }
    }
    const name = String(alias ?? '').trim() || autoAlias(hostname)
    const target = validateConnection({ alias: name, hostname: String(hostname ?? '').trim(), port, user: String(user ?? '').trim() || 'root' })
    const doc = await readHosts(env)
    if (doc.hosts[name]) throw new Error(L(`别名「${name}」已经有一台机器在用了，换一个别名`, `The alias "${name}" is already used by another machine. Pick a different one`))

    // 经过的跳板机必须先登记好、能用钥匙连上（密码只给最后这一台）
    const jump = await import('./jump.js')
    const hops = jump.normalizeVia(via) ?? []
    for (const hop of hops) {
      if (!doc.hosts[hop]) throw new Error(L(`跳板机「${hop}」还没登记：先把它作为一台机器添加进来`, `The jump host "${hop}" is not registered yet: add it as a machine first`))
    }
    const proxyMode = ['on', 'off'].includes(proxy) ? proxy : 'default'
    const draft = { ...doc, hosts: { ...doc.hosts, [name]: { via: hops, proxy: proxyMode === 'default' ? undefined : proxyMode } } }
    jump.checkRoutes(draft)
    const proxyUrl = jump.effectiveProxy(draft, name)
    if (proxyUrl) await jump.writeLauncher({ env }).catch(() => {})

    const key = await ensureKey({ env, create: true })
    let keyInstalled = false
    if (password) {
      const install = deps.installKey ?? installKeyWithPassword
      const res = await install({
        hostname: target.hostname, port: target.port, user: target.user, password, pubkey: key.pubkey, env,
        proxyJump: hops.join(','), proxyCommand: proxyUrl ? jump.proxyCommandOf(proxyUrl, env) : '',
      })
      if (!res.ok) return { connected: false, stage: 'password', reason: res.reason, hint: res.hint }
      keyInstalled = true
    }
    const saved = await saveHost({
      alias: name, hostname: target.hostname, port: target.port, user: target.user, identityFile: key.path,
      note: String(note ?? ''), group: String(group ?? ''), managed: true, env, runner,
      via: hops, jumpOnly: jumpOnly === true, proxy: proxyMode,
    })
    const fp = await (deps.scanFingerprint ?? scanFingerprint)({ hostname: target.hostname, port: target.port, preferKnown: true }).catch(() => null)
    await appendAudit({
      source: 'panel', alias: name, address: `${target.hostname}:${target.port}`, action: 'add_host',
      note: keyInstalled ? '用密码登录一次放了插件公钥（密码没有保存）' : '没填密码，直接用钥匙连',
      status: saved.probe?.ok ? 'done' : 'failed',
    }, env).catch(() => {})
    return {
      connected: Boolean(saved.probe?.ok),
      alias: name,
      keyInstalled,
      probe: saved.probe,
      hint: saved.probe?.ok ? '' : saved.probe?.hint ?? '',
      fingerprints: fp?.fingerprints ?? [],
      keyPath: key.path,
    }
  }, { write: true })

  route('recipes/run', async ({ id, alias, params, force, waitSeconds = 8 }) =>
    recipeAction({
      ctx,
      action: 'run',
      id,
      alias,
      params,
      force,
      waitSeconds,
      env,
      runner,
      source: 'panel',
      preApproved: true, // 机器设置页「基础配置」里按的保存就是同意
    }), { write: true })

  route('recipes/verify', async ({ id, alias }) =>
    recipeAction({ ctx, action: 'verify', id, alias, env, runner, source: 'panel' }))



  // —— 任务 ——
  route('tasks/list', async ({ alias }) => taskAction({ ctx, alias, action: 'list', env, runner, source: 'panel' }))

  route('tasks/status', async ({ alias, taskId, tailBytes }) =>
    taskAction({ ctx, alias, action: 'log', taskId, tailBytes, env, runner, source: 'panel' }))


  // —— 会话绑定：对话头部的 VPS 开关 ——
  route('session/bind', async ({ sessionId, alias }) => {
    const { bindSession } = await import('./config.js')
    if (alias) {
      const doc = await readHosts(env)
      if (!doc.hosts[alias]) throw new Error(L(`没有登记过这台机器：${alias}`, `This machine is not registered: ${alias}`))
      if (doc.hosts[alias].lock) throw new Error(L(`${alias} 已锁定成只当跳板机，插件进不了它的命令行`, `${alias} is locked as a jump host only; the plugin cannot open a shell on it`))
    }
    const bound = await bindSession(String(sessionId ?? ''), alias || null, env)
    deps.terminals?.endFor(String(sessionId ?? ''), bound || '') // 换机器或关开关：连着旧机器的终端结束
    if (bound) probeIfUnknown(bound, { env, runner }) // 没体检过就后台体检，给模型的说明里才有系统信息
    return { sessionId, alias: bound }
  })

  // 所有对话的绑定：界面在页面打开时读一次，本地没有记录的对话以服务器为准
  route('session/bindings', async () => {
    const { allSessionBindings } = await import('./config.js')
    return { bindings: await allSessionBindings(env) }
  })

  // —— 卸载 ——
  // 模块先加载好再开始：卸载最后一步会把插件文件从磁盘上删掉，之后再 import 会失败
  route('uninstall/preview', async () => {
    const { uninstallPreview } = await import('./uninstall.js')
    return uninstallPreview({ env, desktop: deps.desktop, pluginManager: deps.pluginManager, profile: deps.profile })
  })

  route('uninstall/run', async ({ choices }) => {
    const { runUninstall } = await import('./uninstall.js')
    // 结果里的 ok 是「每一步都成功」，不能直接铺开：会盖掉回复本身的 ok，有一步没成功界面就只看到
    // 「请求失败（HTTP 200）」，每一步的结果都看不到（用户实测）
    const { ok: allOk, ...result } = await runUninstall({ choices: choices ?? {}, env, runner, desktop: deps.desktop, pluginManager: deps.pluginManager, profile: deps.profile })
    return { ...result, allOk }
  }, { write: true })

  // 卸载的最后一步（DSH 官方桌面版等）：交给 DSH 的插件管理器移除插件本身。它会当场卸下插件，
  // 所以单独一个请求、放在其他各项之后；回复写在 removed 里（外层的 ok 只表示请求成功）
  route('uninstall/remove-plugin', async () => {
    const { removePluginViaManager } = await import('./uninstall.js')
    const { ok: removed, text } = await removePluginViaManager({ pluginManager: deps.pluginManager, profile: deps.profile })
    appendAudit({ source: 'panel', action: 'uninstall_plugin', note: text, status: removed ? 'done' : 'failed' }, env).catch(() => {})
    return { removed, text }
  }, { write: true })

  // —— 插件自己的更新 ——
  // check：GitHub 上最新发布 + npm 上能装的版本（存本机 6 小时，force 时马上重查）；
  // run：交给 DSH 的插件管理器装那个版本，装好重启 DSH 生效
  route('update/check', async ({ force }) => {
    const { checkUpdate } = await import('./update.js')
    const info = await checkUpdate({ env, force: force === true, profile: deps.profile, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })
    return { ...info, canInstall: typeof deps.pluginManager?.installBundle === 'function', canRestart: Boolean(deps.desktop?.actions) }
  })
  route('update/run', async ({ version }) => {
    const { runUpdate } = await import('./update.js')
    const result = await runUpdate({ pluginManager: deps.pluginManager, version, profile: deps.profile })
    appendAudit({ source: 'panel', action: 'update_plugin', note: `v${version}${result.ok ? '' : `：${result.code}`}`, status: result.ok ? 'done' : 'failed' }, env).catch(() => {})
    // 用 updated 而不是 ok：接口外层的 ok 表示「请求成功」，没装成也要把原因和命令交给界面
    const { ok: updated, ...rest } = result
    return { updated, ...rest, canRestart: Boolean(deps.desktop?.actions) }
  }, { write: true })

  // DSH Desktop 的 desktopActions：卸载完一键重启
  route('desktop/restart', async () => {
    const actions = deps.desktop?.actions
    if (!actions) throw new Error(L('这里没法自动重启，请手动重启 DSH', 'DSH cannot be restarted from here. Please restart it yourself'))
    await actions.requestRestart()
    return { restarting: true }
  }, { write: true })

  // check：顺带测一下连不连得上（true = 30 秒内测过就用上次的；'force' = 一定现测）
  route('session/status', async ({ sessionId, check }) => {
    const { sessionBinding } = await import('./config.js')
    const alias = await sessionBinding(String(sessionId ?? ''), env)
    if (!alias) return { alias: '' }
    let reach = null
    if (check) {
      const { checkReach } = await import('./reach.js')
      reach = await checkReach(alias, { env, force: check === 'force', ...(deps.reachRun ? { run: deps.reachRun } : {}) })
    }
    const state = await readState(env)
    const st = state.hosts?.[alias] ?? {}
    return {
      alias,
      address: st.address ?? '',
      reachable: reach ? reach.reachable : st.reachable ?? null,
      hint: reach ? reach.hint : st.lastError ?? '',
      checkedAt: reach ? reach.checkedAt : st.lastCheck ?? st.lastSeen ?? null,
      facts: st.facts ?? {},
    }
  })

  // —— 终端的显示设置：界面第一次打开终端时读一次，之后用本地缓存 ——
  route('terminal/prefs', async () => {
    const doc = await readHosts(env)
    return { terminal: doc.settings.terminal }
  })

  // —— 插件体检与反馈 ——
  // 汇总：版本、DSH 验证状态、各部分注册结果、最近错误、预填好的反馈链接
  route('diag/status', async () => {
    const { diagnostics } = await import('./health.js')
    return await diagnostics(env)
  })

  // 界面自己出的错（插槽注册失败之类）也记下来。一次最多收 1 KB，只记不回显
  route('diag/client-error', async ({ where, message }) => {
    const { recordError } = await import('./health.js')
    await recordError(`界面 ${String(where ?? '').slice(0, 40)}`, String(message ?? '').slice(0, 1000), env)
    return {}
  })

  // —— 文件管理器（终端面板的「文件」页）——
  // 机器由对话的绑定决定；从别的设备打开要先在设置里放开（和终端同一个开关）
  const REMOTE_HINT = L('文件管理和终端一样，默认只能在运行 DSH 的这台电脑上打开。要从局域网或反向代理使用，到 DSH 设置 → VPS 管理 → 界面 里勾选「允许从其他设备打开 VPS 终端」', 'Like the terminal, the Files page only opens on the computer running DSH by default. To use it over the local network or a reverse proxy, tick "Allow opening the VPS terminal from other devices" under DSH Settings → VPS Manager → Interface')
  async function assertLocal(req) {
    if (isLoopbackRequest(req)) return
    const doc = await readHosts(env)
    if (doc.settings.allowTerminalRemote !== true) throw new Error(REMOTE_HINT)
  }
  async function boundAlias(sessionId) {
    const { sessionBinding } = await import('./config.js')
    const alias = await sessionBinding(String(sessionId ?? ''), env)
    if (!alias) throw new Error(L('这个对话还没打开 VPS 开关', 'This conversation has not turned on the VPS switch yet'))
    return alias
  }
  const spawnSsh = deps.spawnSsh // 测试用：换成本机 sh
  const audit = (entry) => appendAudit({ source: 'files', ...entry }, env).catch(() => {})

  const filesRoute = (path, handler, opts) => route(`files/${path}`, async (body, req) => {
    await assertLocal(req)
    const alias = await boundAlias(body.sessionId)
    try {
      return await handler({ ...body, alias }, req)
    } catch (error) {
      // 服务器上的「没权限」「不存在」之类是给用户看的提示，不是插件的错，不记错误日志
      if (error instanceof files.FileError) return { ok: false, error: error.message, code: error.code }
      throw error
    }
  }, opts)

  filesRoute('places', async ({ alias }) => ({ alias, ...(await files.places({ alias, env, spawnSsh })) }))

  filesRoute('list', async ({ alias, path }) => files.listDir({ alias, path, env, spawnSsh }))

  filesRoute('mkdir', async ({ alias, dir, name }) => {
    const res = await files.makeDir({ alias, dir, name, env, spawnSsh })
    await audit({ alias, action: 'mkdir', path: res.path, status: 'done' })
    return res
  }, { write: true })

  filesRoute('rename', async ({ alias, dir, from, to }) => {
    const res = await files.renameEntry({ alias, dir, from, to, env, spawnSsh })
    await audit({ alias, action: 'rename', path: files.joinPath(dir, from), note: `→ ${res.path}`, status: 'done' })
    return res
  }, { write: true })

  filesRoute('trash', async ({ alias, paths: list }) => {
    const res = await files.trashEntries({ alias, paths: list, env, spawnSsh })
    for (const m of res.moved) await audit({ alias, action: 'trash', path: m.path, note: `回收站 ${m.id}`, status: 'done' })
    return res
  }, { write: true })

  filesRoute('trash-list', async ({ alias }) => files.listTrash({ alias, env, spawnSsh }))

  filesRoute('restore', async ({ alias, ids }) => {
    const res = await files.restoreTrash({ alias, ids, env, spawnSsh })
    for (const r of res.restored) await audit({ alias, action: 'restore', path: r.path, note: `回收站 ${r.id}`, status: 'done' })
    return res
  }, { write: true })

  filesRoute('purge', async ({ alias, ids, all }) => {
    const res = await files.purgeTrash({ alias, ids, all: all === true, env, spawnSsh })
    await audit({ alias, action: 'purge', note: all === true ? '清空回收站' : `彻底删除 ${ids?.length ?? 0} 项`, status: 'done' })
    return res
  }, { write: true })

  // 编辑：打开（整个文件，1 MB 以内）和保存（先对指纹，再走 vps_write_file 同一套：备份、保留权限、原子替换）
  filesRoute('read', async ({ alias, path }) => files.readText({ alias, path, env, spawnSsh }))

  filesRoute('save', async ({ alias, path, content, expectSha, force }) => {
    const p = files.normalizePath(path)
    if (typeof content !== 'string') throw new files.FileError('content_invalid', L('内容不对', 'Invalid content'))
    if (Buffer.byteLength(content) > files.EDIT_LIMIT) throw new files.FileError('too_large', L('内容超过 1 MB，不能在这里保存', 'The content is over 1 MB and cannot be saved here'))
    if (!force && expectSha) {
      const now = await files.currentSha({ alias, path: p, env, spawnSsh })
      if (now && now !== expectSha) {
        return { conflict: true, error: L('这个文件在你打开之后被改过（可能是 AI 或别人改的）。可以重新加载看最新内容，或者仍然用你的版本覆盖', 'This file changed after you opened it (perhaps by the AI or someone else). Reload to see the latest content, or overwrite it with your version anyway') }
      }
    }
    const { writeRemoteFile } = await import('./files.js')
    const res = await writeRemoteFile({
      alias, path: p, content, taskId: files.newTaskId(), env, runner, meta: { source: 'files', reason: '文件管理器里编辑' },
    })
    await audit({ alias, action: 'edit', path: p, status: res.status, exitCode: res.exitCode, taskId: res.taskId })
    if (res.status !== 'done') throw new files.FileError('save_failed', res.hint || L('保存没成功', 'Saving failed'))
    const after = await files.currentSha({ alias, path: p, env, spawnSsh }).catch(() => '')
    return { path: p, backupPath: res.backupPath ?? null, sha: after }
  }, { write: true })

  // 让 AI 看看这个文件：读出来（大文件取结尾）、打码，等用户下次跟 AI 说话时附上
  filesRoute('share', async ({ alias, path, sessionId }) => {
    const res = await files.readText({ alias, path, limit: files.SHARE_LIMIT, mode: 'tail', env, spawnSsh })
    const { shareFile } = await import('./terminal.js')
    const queued = shareFile(String(sessionId), { alias, path: res.path, content: res.content, size: res.size, truncated: res.truncated })
    await audit({ alias, action: 'share', path: res.path, note: `${Buffer.byteLength(res.content)} 字节交给 AI`, status: 'done' })
    return { path: res.path, size: res.size, bytes: Buffer.byteLength(res.content), truncated: res.truncated, queued }
  })

  // 下载：先查一下、发一张 2 分钟内有效的票。页面拿票把文件取回来再存；特别大的文件浏览器拿票直接下。
  // 票在 2 分钟内可以重复用：浏览器的下载被下载工具截走时，下载工具会自己再请求一次
  const tickets = new Map()
  filesRoute('download', async ({ alias, path }) => {
    const info = await files.statPath({ alias, path, env, spawnSsh })
    for (const [t, v] of tickets) if (v.expires < Date.now()) tickets.delete(t)
    const ticket = randomBytes(24).toString('hex')
    tickets.set(ticket, { alias, ...info, expires: Date.now() + 120_000 })
    const name = info.type === 'dir' ? `${info.name}.tar.gz` : info.name
    return { url: `/api-vps/files/fetch?t=${ticket}`, name, type: info.type, size: info.size }
  })

  const plain = (res, code, text) => {
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(text)
  }

  register(() => ws.register({
    kind: 'exact',
    path: '/api-vps/files/fetch',
    handler: (req, res) => withLang(req.headers?.[LANG_HEADER], async () => {
      const admitted = await admit(req)
      if (!admitted.ok) return plain(res, admitted.code, admitted.error)
      if (req.method !== 'GET') return plain(res, 405, '')
      const t = new URL(req.url ?? '/', 'http://dsh.invalid').searchParams.get('t') ?? ''
      const ticket = tickets.get(t)
      if (!ticket || ticket.expires < Date.now()) {
        tickets.delete(t)
        return plain(res, 403, L('下载链接过期了，回到文件列表再点一次下载', 'This download link has expired. Go back to the file list and click Download again'))
      }
      try {
        await assertLocal(req)
      } catch (error) {
        return plain(res, 403, error.message)
      }
      const name = ticket.type === 'dir' ? `${ticket.name}.tar.gz` : ticket.name
      const child = (spawnSsh ?? files.defaultSpawnSsh)(ticket.alias, files.downloadScript(ticket))
      child.stdin.end()
      res.writeHead(200, {
        'content-type': ticket.type === 'dir' ? 'application/gzip' : 'application/octet-stream',
        'content-disposition': files.attachmentHeader(name),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(ticket.type === 'file' ? { 'content-length': ticket.size } : {}),
      })
      child.stdout.pipe(res)
      res.on('close', () => {
        if (!res.writableFinished) child.kill('SIGTERM') // 浏览器取消了下载
      })
      child.on('close', (code) => {
        audit({ alias: ticket.alias, action: 'download', path: ticket.path, status: code === 0 ? 'done' : 'failed', exitCode: code })
      })
    }),
  }))

  // 上传：请求体就是文件本身（不是 JSON）。和其他路由一样校验 token 与同源，外加本机限制和写开关
  register(() => ws.register({
    kind: 'exact',
    path: '/api-vps/files/upload',
    handler: (req, res) => withLang(req.headers?.[LANG_HEADER], async () => {
      const admitted = await admit(req)
      if (!admitted.ok) {
        req.resume()
        return json(res, admitted.code, { ok: false, error: admitted.error })
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: L('只接受 POST', 'Only POST is accepted') })
      if (!String(req.headers['content-type'] ?? '').includes('application/octet-stream')) {
        return json(res, 415, { ok: false, error: L('只接受 application/octet-stream', 'Only application/octet-stream is accepted') })
      }
      if (!sameOrigin(req)) return json(res, 403, { ok: false, error: L('跨站请求被拒绝', 'Cross-site request refused') })
      if (String(req.headers['x-dsh-vps-token'] ?? '') !== token) return json(res, 403, { ok: false, error: L('token 不对', 'Wrong token') })
      try {
        await assertLocal(req)
        if (!(await writeAllowed())) throw new Error(LAN_WRITE_OFF())
        const q = new URL(req.url ?? '/', 'http://dsh.invalid').searchParams
        const alias = await boundAlias(q.get('sessionId'))
        const size = Number(q.get('size'))
        const result = await files.uploadFile({ alias, path: q.get('path'), size, stream: req, env, spawnSsh })
        await audit({ alias, action: 'upload', path: result.path, note: `${size} 字节${result.backupPath ? '，原文件已备份' : ''}`, status: 'done', taskId: result.taskId })
        return json(res, 200, { ok: true, ...result })
      } catch (error) {
        if (!req.complete) req.resume() // 没读完的请求体要读掉，连接才能正常结束
        return json(res, 200, { ok: false, error: error.message ?? String(error) })
      }
    }),
  }))

  // —— 终端面板的「状态」页签：看一遍这台机器（只读），点了才让 AI 解读 ——
  // 默认看这个对话绑定的那台；右侧栏可以指定别的机器来「看」（只读，不改对话绑定）。
  // 指定的必须是登记过的机器；采集是只读的，不弹审批
  const statusRoute = (path, handler) => route(`status/${path}`, async (body, req) => {
    let alias
    if (body.alias) {
      const doc = await readHosts(env)
      if (!doc.hosts?.[body.alias]) throw new Error(L(`没有登记过这台机器：${body.alias}`, `No such machine: ${body.alias}`))
      alias = String(body.alias)
    } else {
      alias = await boundAlias(body.sessionId)
    }
    if ((await readHosts(env)).hosts?.[alias]?.lock) {
      throw new Error(L(`${alias} 已锁定成只当跳板机，插件进不了它的命令行，看不了状态`, `${alias} is locked as a jump host only; the plugin cannot open a shell on it, so there is no status`))
    }
    return handler({ ...body, alias }, req)
  })
  const canInterpret = () => Boolean(deps.llm?.stream && deps.defaultModel?.currentSelection)
  const statusView = async (alias, fresh) => {
    const status = await import('./status.js')
    const cache = await status.readStatusCache(alias, env)
    const collectedAt = fresh?.collectedAt ?? cache?.collectedAt
    const data = fresh?.data ?? cache?.data
    if (!data) return { alias, status: null, interpretation: cache?.interpretation ?? null, canInterpret: canInterpret() }
    const known = await (await import('./intrusion.js')).readKnown(alias, env).catch(() => null)
    const traffic = (await (await import('./traffic.js')).readTrafficSettings(env).catch(() => ({})))[alias] ?? null
    const judged = status.judge(data, Date.parse(collectedAt), { known, traffic })
    return {
      alias,
      status: { collectedAt, data, judged, brief: status.statusBrief(alias, data, judged) },
      trafficSettings: traffic,
      interpretation: cache?.interpretation ?? null,
      canInterpret: canInterpret(),
    }
  }

  // 打开页签先给上次的结果（存在本机），马上有东西看；再由界面发起一次新的采集
  statusRoute('get', async ({ alias }) => statusView(alias))

  statusRoute('collect', async ({ alias }) => {
    const { collectStatus } = await import('./status.js')
    const res = await collectStatus({ alias, env, runner })
    if (!res.ok) return { ...(await statusView(alias)), failed: { status: res.status, hint: res.hint } }
    return statusView(alias, res)
  })

  // 右侧栏顶上的机器编号：每台上次看的结果里有没有要注意的（只读本机缓存，不连服务器）
  route('status/overview', async () => {
    const status = await import('./status.js')
    const doc = await readHosts(env)
    const hosts = await Promise.all(Object.keys(doc.hosts ?? {}).map(async (alias) => {
      const cache = await status.readStatusCache(alias, env).catch(() => null)
      if (!cache?.data) return { alias, collectedAt: null, worst: null, attention: 0 }
      const known = await (await import('./intrusion.js')).readKnown(alias, env).catch(() => null)
      const traffic = (await (await import('./traffic.js')).readTrafficSettings(env).catch(() => ({})))[alias] ?? null
      const { attention } = status.judge(cache.data, Date.parse(cache.collectedAt), { known, traffic })
      return { alias, collectedAt: cache.collectedAt, worst: attention.some((i) => i.level === 'danger') ? 'danger' : attention.length ? 'warn' : 'ok', attention: attention.length }
    }))
    return { hosts }
  })

  statusRoute('interpret', async ({ alias }) => {
    const { interpretStatus } = await import('./status.js')
    try {
      const { interpretation } = await interpretStatus({ alias, env, llm: deps.llm, defaultModel: deps.defaultModel })
      return { interpretation }
    } catch (error) {
      return { interpretation: null, error: error.message, code: error.code ?? 'failed' }
    }
  })

  // —— 状态页的「网络」卡片：国内连不连得上、AI 和流媒体能不能用、IP 干不干净（只读，零 token）——
  // 存本机的是原始结果，每次读都按这次请求的界面语言现拼结论。
  // 同一台机器同时只跑一次：底部面板和右侧栏一起点，用的是同一次的结果
  const netRuns = new Map()
  const netView = async (alias, record) => {
    const net = await import('./netcheck.js')
    const saved = record ?? (await net.readNetCache(alias, env))
    if (!saved) return { alias, net: null }
    return { alias, net: { checkedAt: saved.checkedAt, ...net.judgeNet(saved.data, saved.china) } }
  }
  statusRoute('net/get', async ({ alias }) => netView(alias))
  statusRoute('net/check', async ({ alias }) => {
    if (!netRuns.has(alias)) {
      netRuns.set(alias, (async () => {
        const { runNetCheck } = await import('./netcheck.js')
        return runNetCheck({
          alias, env, runner,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.netSleep ? { sleep: deps.netSleep } : {}),
          ...(deps.resolve ? { resolve: deps.resolve } : {}),
        })
      })().finally(() => netRuns.delete(alias)))
    }
    return netView(alias, await netRuns.get(alias))
  })

  // —— 状态页的「IP 归属地」卡片：你这台电脑、这台 VPS 的 IP 在哪（只读，零 token）——
  // 归属地在这台电脑上查；存本机的是原始结果，每次读都按界面语言现拼。同一台同时只跑一次
  const ipRuns = new Map()
  const ipExec = () => (deps.speedExec ? { exec: deps.speedExec } : {})
  const ipNet = () => (deps.speedNet ? { net: deps.speedNet } : {})
  const ipView = async (alias, record) => {
    const ipl = await import('./iplookup.js')
    const saved = record ?? (await ipl.readIpCache(alias, env))
    if (!saved) return { alias, ip: null }
    return { alias, ip: { checkedAt: saved.checkedAt, ...ipl.judgeIp(saved) } }
  }
  statusRoute('ip/get', async ({ alias }) => ipView(alias))
  statusRoute('ip/check', async ({ alias }) => {
    if (!ipRuns.has(alias)) {
      ipRuns.set(alias, (async () => {
        const { runIpCheck } = await import('./iplookup.js')
        return runIpCheck({ alias, env, runner, ...ipExec(), ...ipNet() })
      })().finally(() => ipRuns.delete(alias)))
    }
    return ipView(alias, await ipRuns.get(alias))
  })
  // —— 状态页的「分流检查」：这台电脑上，常用网站各走哪条路（只在本机发请求，零 token）——
  // 结果是这台电脑的（存一份），看哪台机器的状态页都一样；alias 只用来标「这台」
  let routeRun = null
  const routeView = async (current, record) => {
    const rc = await import('./routecheck.js')
    const rec = record ?? (await rc.readRouteCache(env))
    const mine = await rc.readRouteSites(env)
    const hidden = await rc.readHiddenSites(env)
    return { route: rec ? rc.judgeRoute(rec, { current, mine, hidden }) : null, mine: mine.map((e) => e.input), hidden, maxMine: rc.MAX_MINE }
  }
  route('route/get', async ({ alias }) => routeView(String(alias ?? '')))
  // 网站列表：「我加的」整张、删掉的常用网站（会让这台电脑去访问填的地址，所以局域网上默认不许改）
  route('route/sites', async ({ alias, entries, hidden }) => {
    const rc = await import('./routecheck.js')
    await rc.saveRouteSites({ entries, hidden }, env)
    return routeView(String(alias ?? ''))
  }, { write: true })
  route('route/check', async ({ alias }) => {
    if (!routeRun) {
      routeRun = (async () => {
        const rc = await import('./routecheck.js')
        const { readIpCache } = await import('./iplookup.js')
        const doc = await readHosts(env)
        const resolve = deps.resolve ?? sshResolve
        const vpsIps = await rc.collectVpsIps({ aliases: Object.keys(doc.hosts), resolve, readIpCache, env })
        // 你的服务器：地址和是不是经跳板机，按 ssh 实际用的配置
        const servers = await Promise.all(Object.keys(doc.hosts).map(async (a) => {
          const r = await resolve(a).catch(() => null)
          return { alias: a, host: r?.hostname ?? null, jumped: Boolean(r?.proxyJump) }
        }))
        const mine = await rc.readRouteSites(env)
        const hidden = await rc.readHiddenSites(env)
        // Windows 上要从注册表读系统代理，才和浏览器走同一条路
        const systemProxy = process.platform === 'win32' ? ((await (await import('./jump.js')).detectSystemProxy()).url || null) : null
        const rec = await rc.runRouteCheck({ vpsIps, mine, hidden, servers, systemProxy, ...(deps.routeExec ? { exec: deps.routeExec, net: deps.routeNet } : {}), ...(deps.routeDns ? { dnsLookup: deps.routeDns } : {}) })
        await rc.writeRouteCache(rec, env)
        return rec
      })().finally(() => { routeRun = null })
    }
    return routeView(String(alias ?? ''), await routeRun)
  })

  // 「查 IP」：和是哪台机器无关，只查不存
  route('ip/lookup', async ({ query }) => {
    const { lookupOne } = await import('./iplookup.js')
    return { row: await lookupOne(query, { ...ipExec(), ...ipNet() }) }
  })

  // —— 状态页的「入侵排查」卡片：这台有没有被人控制（只读，零 token）——
  // 存本机的是原始结果和「认得的」（用户点过「是我的」的钥匙、IP、定时任务……），每次读都按这次
  // 请求的界面语言现拼结论。同一台机器同时只跑一次
  const intrusionRuns = new Map()
  const intrusionView = async (alias, record) => {
    const intr = await import('./intrusion.js')
    const saved = record ?? (await intr.readIntrusionCache(alias, env))
    if (!saved) return { alias, intrusion: null }
    const known = await intr.readKnown(alias, env)
    return { alias, intrusion: { checkedAt: saved.checkedAt, ...intr.judgeIntrusion(saved.data, known) } }
  }
  statusRoute('intrusion/get', async ({ alias }) => intrusionView(alias))
  statusRoute('intrusion/check', async ({ alias }) => {
    if (!intrusionRuns.has(alias)) {
      intrusionRuns.set(alias, (async () => {
        const { runIntrusion } = await import('./intrusion.js')
        return runIntrusion({ alias, env, runner })
      })().finally(() => intrusionRuns.delete(alias)))
    }
    return intrusionView(alias, await intrusionRuns.get(alias))
  })
  // 「是我的」/「是我加的」：只改本机记的「认得的」，不碰服务器
  statusRoute('intrusion/ack', async ({ alias, kind, value }) => {
    // 「是我的」会让这一项以后不再报：局域网里别人点了，就能把自己的后门藏起来。和会改东西的操作同一个开关
    if (!(await writeAllowed())) throw new Error(LAN_WRITE_OFF())
    const { ackIntrusion } = await import('./intrusion.js')
    await ackIntrusion({ alias, kind, value, env })
    return intrusionView(alias)
  })

  // —— 状态页的「网速」卡片：走代理、直连这台、VPS 自己上外网（在这台电脑上测）——
  // 直连测带宽要在 VPS 上临时开一个端口（只对用户家的 IP 放行，测完就关）：用户同意过才开，
  // 会改动服务器，所以走远端任务（排队、记审计）；局域网暴露、改动被关掉时不开，只测别的
  const speedRuns = new Map()
  const speedView = async (alias, record) => {
    const sp = await import('./speedtest.js')
    const settings = await sp.readSpeedSettings(env)
    const saved = record ?? (await sp.readSpeedCache(alias, env))
    const base = { alias, broadband: settings.broadband ?? null, consent: Boolean(settings.portConsent?.[alias]) }
    if (!saved) return { ...base, speed: null }
    const history = await sp.readSpeedHistory(alias, env)
    return { ...base, speed: { at: saved.at, ...sp.judgeSpeed(saved, { broadband: settings.broadband ?? null, history }) } }
  }
  // —— 流量和到期：额度、重置日、计费方式、到期日存本机；用量来自服务器上的 vnstat ——
  statusRoute('traffic/settings', async ({ alias, quota, resetDay, mode, expires }) => {
    const { writeTrafficSettings } = await import('./traffic.js')
    await writeTrafficSettings(alias, { quota, resetDay, mode, expires }, env)
    return statusView(alias)
  })
  // 装 vnstat：会改服务器（装一个软件包、开一个服务），界面上先问过；走远端任务，记审计
  statusRoute('traffic/install', async ({ alias }) => {
    if (!(await writeAllowed())) throw new Error(LAN_WRITE_OFF())
    const { VNSTAT_INSTALL_SCRIPT } = await import('./traffic.js')
    const res = await runRemote({
      alias, body: VNSTAT_INSTALL_SCRIPT, mode: 'task', waitSeconds: 240, env, runner,
      meta: { source: 'panel', action: 'install-vnstat', reason: L('安装 vnstat，按月记流量', 'Install vnstat to count monthly traffic') },
    })
    const outcome = /vnstat_install=(\w+)/.exec(res.stdout ?? '')?.[1] ?? (res.status === 'locked' ? 'locked' : 'failed')
    appendAudit({ source: 'panel', host: alias, action: 'install-vnstat', note: `vnstat ${outcome}`, status: outcome === 'ok' ? 'done' : 'failed' }, env).catch(() => {})
    if (outcome === 'locked') throw new Error(L('这台机器上正在跑别的任务，等它结束再装', 'Another task is running on this machine; try again when it finishes'))
    if (outcome === 'failed') throw new Error(L(`没装上 vnstat${res.hint ? `：${res.hint}` : ''}（RHEL 系要先开 EPEL 源）`, `Could not install vnstat${res.hint ? `: ${res.hint}` : ''} (RHEL-family systems need the EPEL repository first)`))
    return { outcome }
  })

  // —— 「过去 24 小时」：服务器上 sysstat 记的（10 分钟内不重复读）+ 这台电脑每次看状态时记的点 ——
  const sarCache = new Map()
  statusRoute('trend/get', async ({ alias, refresh }) => {
    const tr = await import('./trend.js')
    let cached = sarCache.get(alias)
    if (refresh || !cached || Date.now() - cached.at > 10 * 60_000) {
      const res = await runRemote({ alias, body: tr.TREND_SCRIPT, mode: 'read', withPrelude: true, timeoutMs: 30_000, head: 512_000, env, runner })
      const reached = res.ok || res.status === 'failed'
      cached = { at: Date.now(), sar: reached ? tr.parseTrend(res.stdout) : null, error: reached ? '' : (res.hint || res.status) }
      if (reached) sarCache.set(alias, cached)
    }
    const local = await tr.readSamples(alias, env, Date.now() - 86_400_000)
    return { alias, trend: tr.buildTrend({ sar: cached.sar, local }), sar: cached.sar ? { installed: cached.sar.sar, off: cached.sar.off } : null, error: cached.error }
  })
  // 装 sysstat：会改服务器（装一个软件包、打开记录、开一个服务），界面上先问过；走远端任务，记审计
  statusRoute('trend/install', async ({ alias }) => {
    if (!(await writeAllowed())) throw new Error(LAN_WRITE_OFF())
    const { SYSSTAT_INSTALL_SCRIPT } = await import('./trend.js')
    const res = await runRemote({
      alias, body: SYSSTAT_INSTALL_SCRIPT, mode: 'task', waitSeconds: 240, env, runner,
      meta: { source: 'panel', action: 'install-sysstat', reason: L('安装 sysstat，记 CPU、内存、网速的历史', 'Install sysstat to record CPU, memory and network history') },
    })
    const outcome = /sysstat_install=(\w+)/.exec(res.stdout ?? '')?.[1] ?? (res.status === 'locked' ? 'locked' : 'failed')
    appendAudit({ source: 'panel', host: alias, action: 'install-sysstat', note: `sysstat ${outcome}`, status: outcome === 'ok' ? 'done' : 'failed' }, env).catch(() => {})
    sarCache.delete(alias)
    if (outcome === 'locked') throw new Error(L('这台机器上正在跑别的任务，等它结束再装', 'Another task is running on this machine; try again when it finishes'))
    if (outcome === 'failed') throw new Error(L(`没装上 sysstat${res.hint ? `：${res.hint}` : ''}`, `Could not install sysstat${res.hint ? `: ${res.hint}` : ''}`))
    return { outcome }
  })

  statusRoute('speed/get', async ({ alias }) => speedView(alias))
  statusRoute('speed/run', async ({ alias, allowPort, broadband }) => {
    const sp = await import('./speedtest.js')
    const patch = {}
    if (Number.isFinite(Number(broadband)) && Number(broadband) > 0) patch.broadband = Math.round(Number(broadband))
    if (allowPort === true) patch.portConsent = { ...((await sp.readSpeedSettings(env)).portConsent ?? {}), [alias]: true }
    if (Object.keys(patch).length) await sp.writeSpeedSettings(patch, env)
    const consent = Boolean((await sp.readSpeedSettings(env)).portConsent?.[alias]) && (await writeAllowed())
    if (!speedRuns.has(alias)) {
      speedRuns.set(alias, (async () => {
        let vpsHost = null
        let jumped = false
        try {
          const r = await (deps.resolve ?? sshResolve)(alias)
          vpsHost = r.hostname
          jumped = Boolean(r.proxyJump)
        } catch {
          vpsHost = null
        }
        return sp.runSpeed({
          alias, vpsHost, jumped, allowPort: consent && !jumped, env,
          ...(deps.speedExec ? { exec: deps.speedExec } : {}),
          ...(deps.speedNet ? { net: deps.speedNet } : {}),
          startServer: async (params) => {
            const res = await runRemote({
              alias, body: sp.SPEED_SERVER_SCRIPT, mode: 'task', specs: sp.SPEED_SERVER_SPECS, params, waitSeconds: 30, env, runner,
              meta: { source: 'panel', action: 'speedtest', reason: L('临时测速服务（只对你家的 IP 放行，测完就关）', 'Temporary speed-test service (open only to your home IP, closed afterwards)') },
            })
            const started = sp.parseServerStart(res.stdout)
            appendAudit({ source: 'panel', host: alias, action: 'speedtest', note: L(`临时端口 ${params.port}，只对 ${params.home} 放行，防火墙 ${started.fw ?? '?'}，最多 ${params.secs} 秒`, `temporary port ${params.port}, open only to ${params.home}, firewall ${started.fw ?? '?'}, at most ${params.secs} s`), status: started.ready ? 'done' : 'failed' }, env).catch(() => {})
            return res.status === 'locked' ? { error: 'locked', fw: null, ready: false } : started
          },
          sshStream: deps.sshStream ?? ((seconds, conns) => sp.sshStreamSpeed(alias, seconds, conns)),
          vpsEgress: async () => {
            const res = await runRemote({ alias, body: sp.VPS_EGRESS_SCRIPT, mode: 'read', withPrelude: true, timeoutMs: 30_000, env, runner })
            const m = /egress_mbps=(\d+)/.exec(res.stdout ?? '')
            return m ? Number(m[1]) : null
          },
        })
      })().finally(() => speedRuns.delete(alias)))
    }
    return speedView(alias, await speedRuns.get(alias))
  }, { write: false })

  // —— 「挑机器」卡片：几个地址放一起比（只在这台电脑上测，不碰服务器）——
  route('speed/candidates/get', async () => {
    const sp = await import('./speedtest.js')
    const doc = await sp.readCandidates(env)
    return { entries: doc.entries ?? [], view: doc.results ? sp.judgeCandidates(doc.results) : null }
  })
  const cleanEntries = (entries) => (Array.isArray(entries) ? entries : []).map((e) => String(e ?? '').trim().slice(0, 300)).filter(Boolean).slice(0, 10)
  route('speed/candidates/save', async ({ entries }) => {
    const sp = await import('./speedtest.js')
    const doc = await sp.readCandidates(env)
    await sp.writeCandidates({ ...doc, entries: cleanEntries(entries) }, env)
    return { entries: cleanEntries(entries) }
  })
  let candidatesRun = null
  route('speed/candidates/run', async ({ entries, alias }) => {
    const sp = await import('./speedtest.js')
    const list = cleanEntries(entries)
    if (!list.length) throw new Error(L('先填一个 IP、域名或 Looking Glass 地址', 'Enter an IP, a domain or a Looking Glass address first'))
    let reference = null
    if (alias) {
      const doc = await readHosts(env)
      if (doc.hosts?.[alias]) {
        try {
          reference = { label: L(`${alias}（现在用的）`, `${alias} (current)`), host: (await (deps.resolve ?? sshResolve)(alias)).hostname }
        } catch {
          reference = null
        }
      }
    }
    if (!candidatesRun) {
      candidatesRun = sp.runCandidates({ entries: list, reference, ...(deps.speedExec ? { exec: deps.speedExec } : {}), ...(deps.speedNet ? { net: deps.speedNet } : {}) })
        .finally(() => { candidatesRun = null })
    }
    const results = await candidatesRun
    await sp.writeCandidates({ entries: list, results }, env)
    return { entries: list, view: sp.judgeCandidates(results) }
  })

  // —— 设置与审计 ——
  route('settings/save', async ({ settings, groups, proxyAuth }) => {
    const doc = await readHosts(env)
    const s = settings ?? {}
    if (s.proxy?.url && !(await import('./proxy-connect.js')).parseProxyUrl(s.proxy.url)) {
      throw new Error(L(`代理地址写法不对：${s.proxy.url}（例：socks5h://127.0.0.1:7890 或 http://127.0.0.1:7890）`, `Invalid proxy address: ${s.proxy.url} (e.g. socks5h://127.0.0.1:7890 or http://127.0.0.1:7890)`))
    }
    const next = await writeHosts({
      ...doc,
      settings: { ...doc.settings, ...s },
      groups: groups ?? doc.groups,
    }, env)
    if (proxyAuth !== undefined) await writeProxyAuth(proxyAuth)
    // 代理变了：SSH 配置里直连机器的 ProxyCommand 跟着变
    if (s.proxy !== undefined) {
      const { syncDropin } = await import('./config.js')
      await syncDropin(env)
    }
    return { settings: next.settings, groups: next.groups, proxyAuthSet: await hasProxyAuth() }
  }, { write: true })

  // 代理的用户名密码：单独存（0600），不进 hosts.yml、SSH 配置、诊断和审计；界面只知道「填过没有」
  async function writeProxyAuth(auth) {
    const { proxyFiles } = await import('./jump.js')
    const { atomicWrite } = await import('./config.js')
    const { unlink } = await import('node:fs/promises')
    const file = proxyFiles(env).auth
    const username = String(auth?.username ?? '').slice(0, 255)
    const password = String(auth?.password ?? '').slice(0, 255)
    if (!username && !password) return unlink(file).catch(() => {})
    return atomicWrite(file, `${JSON.stringify({ username, password })}\n`, 0o600)
  }
  async function hasProxyAuth() {
    const { proxyFiles } = await import('./jump.js')
    const { readProxyAuth } = await import('./proxy-connect.js')
    return Boolean(readProxyAuth(proxyFiles(env).auth))
  }

  route('proxy/get', async () => ({ proxy: (await readHosts(env)).settings.proxy, proxyAuthSet: await hasProxyAuth() }))

  // 「测一下」：经这个代理连 github.com 的 22 端口，看得通不通（插件进程里直接连，不经 ssh）
  route('proxy/test', async ({ url, target = 'github.com:22' }) => {
    const { openThroughProxy, readProxyAuth } = await import('./proxy-connect.js')
    const { proxyFiles, proxyErrorText } = await import('./jump.js')
    const [host, port] = String(target).split(':')
    const started = Date.now()
    try {
      const { socket, rest } = await (deps.openThroughProxy ?? openThroughProxy)({ url, host, port: Number(port) || 22, auth: readProxyAuth(proxyFiles(env).auth), timeoutMs: 10_000 })
      // 读一下服务器的开场白，确认真的接通了
      const banner = rest.length ? rest : await new Promise((resolve) => {
        const t = setTimeout(() => resolve(Buffer.alloc(0)), 5000)
        socket.once('data', (d) => { clearTimeout(t); resolve(d) })
      })
      socket.destroy()
      return { ok: /^SSH-/.test(banner.toString('latin1')), ms: Date.now() - started, banner: banner.toString('latin1').split('\r')[0].slice(0, 60) }
    } catch (error) {
      return { ok: false, hint: proxyErrorText(error.code, error.detail) }
    }
  })

  // 「从系统读取」：只是帮着填，不自动打开
  route('proxy/detect', async () => (await import('./jump.js')).detectSystemProxy())


  // 页面自己来换令牌：令牌对不上时（DSH 重启过、插件热更新过、DSH 官方桌面版的首页不经过这里）
  // 界面悄悄来取一次再重试，用户什么都不用做。和从首页读令牌一样安全：只认同源、只收 JSON
  // （跨站页面发不过来，也读不到回应），并且和其他接口一样先过 DSH 自己的登录校验
  register(() => ws.register({
    kind: 'exact',
    path: '/api-vps/token',
    handler: (req, res) => withLang(req.headers?.[LANG_HEADER], async () => {
      const admitted = await admit(req)
      if (!admitted.ok) return json(res, admitted.code, { ok: false, error: admitted.error })
      const check = checkRequest(req, token, { needToken: false })
      if (!check.ok) return json(res, check.code, { ok: false, error: check.error })
      return json(res, 200, { ok: true, token })
    }),
  }))

  // 所有接口都注册成功了，才把令牌交给页面。两条路都给：
  // - 结构化的注入行（DSH 0.2 起）：官方桌面版的页面从本地打开，只认这种行（经 IPC 交给页面），不跑下面的 HTML 转换
  // - tapIndex 的 HTML 转换：老版本 DSH 只有这条；网页版两条都会生效，写的是同一个值
  if (typeof ctx.on === 'function') {
    register(() => ctx.on('webserver/index-inject', (table) => {
      if (Array.isArray(table)) table.push({ kind: 'global', name: '__DSH_VPS_TOKEN__', value: token })
    }))
  }
  if (typeof ws.tapIndex === 'function') {
    register(() => ws.tapIndex((html) =>
      html.replace('</head>', `<script>window.__DSH_VPS_TOKEN__=${JSON.stringify(token)}</script></head>`)))
  }

  return {
    token,
    dispose: () => {
      for (const d of disposers) {
        try {
          d?.()
        } catch {
          // 反注册失败不影响卸载
        }
      }
    },
  }
}
