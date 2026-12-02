// 跳板机与代理：链条展开、SSH 配置生成、代理转发程序、逐段检测、锁定脚本、askpass 只回答目标
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { paths, readDropin, readHosts, syncDropin, upsertDropinHost, writeHosts, hostBlock } from '../lib/config.js'
import * as jump from '../lib/jump.js'
import { openThroughProxy, parseProxyUrl } from '../lib/proxy-connect.js'
import { classifySshFailure } from '../lib/ssh.js'
import { registerRoutes } from '../lib/routes.js'

const doc = (hosts, proxy = {}) => ({ settings: { proxy: { url: '', scope: 'all', ...proxy } }, hosts })

test('链条：按顺序展开；第一跳自己的 via 也展开（ssh 连它时按它的配置），中间几跳的 via 被 -J 盖掉', () => {
  const d = doc({
    b1: {},
    b2: { via: ['b1'] },
    hk: { via: ['b2'] },
    jp: { via: ['b1', 'b2'] },
    sg: { via: ['root@10.0.0.9:2222'] },
  })
  assert.deepEqual(jump.routeOf(d, 'b1'), ['b1'])
  assert.deepEqual(jump.routeOf(d, 'hk'), ['b1', 'b2', 'hk'], '嵌套：hk 经过 b2，b2 又经过 b1')
  assert.deepEqual(jump.routeOf(d, 'jp'), ['b1', 'b2', 'jp'])
  assert.deepEqual(jump.routeOf(d, 'sg'), ['root@10.0.0.9:2222', 'sg'], '老配置手填的一跳照认')
  assert.deepEqual(jump.routeOf(doc({ old: {} }), 'old', { legacy: { old: 'a@1.2.3.4,b1' } }), ['a@1.2.3.4', 'b1', 'old'])
  assert.deepEqual(jump.dependentsOf(d, 'b1').sort(), ['b2', 'jp'])
  assert.deepEqual(jump.nextHopsOf(d, 'b2').sort(), ['hk', 'jp'])
  assert.deepEqual(jump.nextHopsOf(d, 'b1').sort(), ['b2'])
})

test('链条：绕圈、同一台出现两次、太长、经过自己都拒绝', () => {
  assert.throws(() => jump.routeOf(doc({ a: { via: ['b'] }, b: { via: ['a'] } }), 'a'), /绕成了圈/)
  assert.throws(() => jump.routeOf(doc({ a: {}, b: { via: ['a'] }, c: { via: ['b', 'a'] } }), 'c'), /出现了两次/)
  const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`h${i}`, i ? { via: [`h${i - 1}`] } : {}]))
  assert.throws(() => jump.routeOf(doc(many), 'h8'), /太多/)
  assert.throws(() => jump.checkRoutes(doc({ a: { via: ['a'] } })), /经过它自己|两次|绕成了圈/)
  assert.deepEqual(jump.normalizeVia(['b1', 'b1', 'bad host;rm', '-oProxyCommand=x', 'u@1.2.3.4:22']), ['b1', 'u@1.2.3.4:22'])
})

test('代理只给直连的机器：跟全局 / 走 / 不走；有跳板机的第一段归第一台跳板机', () => {
  const g = { url: 'socks5h://127.0.0.1:7890' }
  assert.equal(jump.effectiveProxy(doc({ a: {} }, g), 'a'), g.url)
  assert.equal(jump.effectiveProxy(doc({ a: { proxy: 'off' } }, g), 'a'), '')
  assert.equal(jump.effectiveProxy(doc({ a: {} }, { ...g, scope: 'marked' }), 'a'), '')
  assert.equal(jump.effectiveProxy(doc({ a: { proxy: 'on' } }, { ...g, scope: 'marked' }), 'a'), g.url)
  assert.equal(jump.effectiveProxy(doc({ b: {}, a: { via: ['b'], proxy: 'on' } }, g), 'a'), '', '经过跳板机：自己不加代理')
  assert.equal(jump.effectiveProxy(doc({ a: {} }, g), 'a', { proxyJump: 'x@1.2.3.4' }), '', '老配置手填了 ProxyJump：不和它抢')
  assert.equal(jump.effectiveProxy(doc({ a: { proxy: 'on' } }), 'a'), '', '没设代理地址')
})

test('SSH 配置：每段带齐连接选项（跳板机用得上），ForwardAgent 写死 no；via 写成 ProxyJump，直连走代理写 ProxyCommand', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-vps-jump-'))
  const env = { HOME: home, DSH_HOME: join(home, '.dsh') }
  await writeHosts({ hosts: { b1: {}, hk: { via: ['b1'] }, us: {} }, settings: { proxy: { url: 'socks5h://127.0.0.1:7890' } } }, env)
  await upsertDropinHost({ alias: 'b1', hostname: '1.2.3.4', port: 22, user: 'root', identityFile: '/k/id' }, env)
  await upsertDropinHost({ alias: 'hk', hostname: '10.0.0.5', port: 2222, user: 'root', identityFile: '/k/id' }, env)
  await upsertDropinHost({ alias: 'us', hostname: '5.6.7.8', port: 22, user: 'root', identityFile: '/k/id', note: '美国' }, env)
  const text = await readDropin(env)
  const block = (a) => text.split(/\n(?=Host )/).find((b) => b.startsWith(`Host ${a}\n`))
  assert.match(block('hk'), /\n {2}ProxyJump b1\n/)
  assert.doesNotMatch(block('hk'), /ProxyCommand/, '经过跳板机：第一段归 b1')
  assert.match(block('b1'), /ProxyCommand ".*dsh-vps-proxy" socks5h:\/\/127\.0\.0\.1:7890 %h %p/)
  for (const a of ['b1', 'hk', 'us']) {
    for (const opt of ['ForwardAgent no', 'ConnectTimeout 10', 'ServerAliveInterval 15', 'StrictHostKeyChecking accept-new', 'IdentitiesOnly yes']) {
      assert.match(block(a), new RegExp(`\n {2}${opt}\n`), `${a} 缺 ${opt}`)
    }
  }
  // ssh 自己认这份配置
  const g = execFileSync('ssh', ['-G', '-F', paths(env).sshDropin, 'hk']).toString()
  assert.match(g, /^proxyjump b1$/m)
  assert.match(g, /^forwardagent no$/m)
  // 关掉全局代理：整份重新生成，ProxyCommand 没了，地址照旧
  await writeHosts({ ...(await readHosts(env)), settings: { proxy: { url: '' } } }, env)
  assert.equal(await syncDropin(env), true)
  const after = await readDropin(env)
  assert.doesNotMatch(after, /ProxyCommand/)
  assert.match(after, /Host us\n {2}# 美国\n {2}HostName 5\.6\.7\.8/)
  assert.equal(await syncDropin(env), false, '没变化就不重写')
  assert.throws(() => hostBlock({ alias: 'x', hostname: '1.2.3.4', proxyCommand: 'a\nb' }))
})

// —— 代理转发程序 ——

/** 一个只回一句 SSH 开场白、然后原样回显的「服务器」 */
async function echoServer() {
  const srv = createServer((s) => {
    s.write('SSH-2.0-Fake\r\n')
    s.on('data', (d) => s.write(d))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { srv, port: srv.address().port }
}

/** 最小的 SOCKS5 代理：可要求用户名密码；记下请求的地址类型和目标 */
async function socksProxy({ auth = null } = {}) {
  const seen = []
  const srv = createServer((c) => {
    let stage = 'greet'
    let buf = Buffer.alloc(0)
    const onData = (d) => {
      buf = Buffer.concat([buf, d])
      if (stage === 'greet' && buf.length >= 2 && buf.length >= 2 + buf[1]) {
        const methods = [...buf.subarray(2, 2 + buf[1])]
        buf = buf.subarray(2 + buf[1])
        if (auth) {
          if (!methods.includes(2)) return c.end(Buffer.from([5, 0xff]))
          c.write(Buffer.from([5, 2]))
          stage = 'auth'
        } else {
          c.write(Buffer.from([5, 0]))
          stage = 'req'
        }
      }
      if (stage === 'auth' && buf.length >= 2) {
        const ul = buf[1]
        if (buf.length < 3 + ul) return
        const pl = buf[2 + ul]
        if (buf.length < 3 + ul + pl) return
        const u = buf.subarray(2, 2 + ul).toString()
        const p = buf.subarray(3 + ul, 3 + ul + pl).toString()
        buf = buf.subarray(3 + ul + pl)
        const ok = u === auth.username && p === auth.password
        c.write(Buffer.from([1, ok ? 0 : 1]))
        if (!ok) return c.end()
        stage = 'req'
      }
      if (stage === 'req' && buf.length >= 5) {
        const atyp = buf[3]
        const alen = atyp === 1 ? 4 : atyp === 4 ? 16 : 1 + buf[4]
        if (buf.length < 4 + alen + 2) return
        const host = atyp === 1 ? [...buf.subarray(4, 8)].join('.') : atyp === 3 ? buf.subarray(5, 5 + buf[4]).toString() : 'v6'
        const port = buf.readUInt16BE(4 + alen)
        seen.push({ atyp, host, port })
        buf = buf.subarray(4 + alen + 2)
        stage = 'pipe'
        c.off('data', onData)
        if (host === 'refuse.example') return c.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]))
        const up = (globalThis.__echoPort__ && createConnectionTo(globalThis.__echoPort__))
        up.on('connect', () => {
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
          if (buf.length) up.write(buf)
          c.pipe(up)
          up.pipe(c)
        })
      }
    }
    c.on('data', onData)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { srv, port: srv.address().port, seen }
}
import { connect as tcpConnect } from 'node:net'
const createConnectionTo = (port) => tcpConnect({ host: '127.0.0.1', port })

/** 最小的 HTTP CONNECT 代理：可要求 Basic 认证 */
async function httpProxy({ auth = null } = {}) {
  const srv = createServer((c) => {
    let buf = ''
    const onData = (d) => {
      buf += d.toString('latin1')
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) return
      c.off('data', onData)
      const head = buf.slice(0, end)
      if (auth && !head.includes(`Proxy-Authorization: Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`)) {
        return c.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      }
      const up = createConnectionTo(globalThis.__echoPort__)
      up.on('connect', () => {
        c.write('HTTP/1.1 200 Connection established\r\n\r\n')
        c.pipe(up)
        up.pipe(c)
      })
    }
    c.on('data', onData)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { srv, port: srv.address().port }
}

const roundTrip = async (conn) => {
  const { socket, rest } = conn
  let got = rest.toString('latin1')
  socket.on('data', (d) => { got += d.toString('latin1') })
  socket.write('ping\n')
  for (let i = 0; i < 50 && !got.includes('ping'); i += 1) await new Promise((r) => setTimeout(r, 10))
  socket.destroy()
  return got
}

test('代理转发：SOCKS5（socks5h 把域名交给代理）、带用户名密码、HTTP CONNECT；各种失败给出代码', async () => {
  const echo = await echoServer()
  globalThis.__echoPort__ = echo.port
  const socks = await socksProxy()
  try {
    assert.match(await roundTrip(await openThroughProxy({ url: `socks5h://127.0.0.1:${socks.port}`, host: 'vps.example.com', port: 22 })), /^SSH-2\.0-Fake\r\nping/)
    assert.deepEqual(socks.seen[0], { atyp: 3, host: 'vps.example.com', port: 22 }, 'socks5h：域名原样交给代理')
    await roundTrip(await openThroughProxy({ url: `socks5://127.0.0.1:${socks.port}`, host: '1.2.3.4', port: 2222 }))
    assert.deepEqual(socks.seen[1], { atyp: 1, host: '1.2.3.4', port: 2222 })
    await assert.rejects(openThroughProxy({ url: `socks5h://127.0.0.1:${socks.port}`, host: 'refuse.example', port: 22 }), (e) => e.code === 'socks_5')

    const locked = await socksProxy({ auth: { username: 'u', password: 'p' } })
    await assert.rejects(openThroughProxy({ url: `socks5h://127.0.0.1:${locked.port}`, host: 'a.example', port: 22 }), (e) => e.code === 'auth_required' || e.code === 'not_socks' || e.code === 'auth_method')
    await assert.rejects(openThroughProxy({ url: `socks5h://127.0.0.1:${locked.port}`, host: 'a.example', port: 22, auth: { username: 'u', password: 'x' } }), (e) => e.code === 'auth_failed')
    assert.match(await roundTrip(await openThroughProxy({ url: `socks5h://127.0.0.1:${locked.port}`, host: 'a.example', port: 22, auth: { username: 'u', password: 'p' } })), /ping/)
    locked.srv.close()

    const hp = await httpProxy({ auth: { username: 'u', password: 'p' } })
    assert.match(await roundTrip(await openThroughProxy({ url: `http://127.0.0.1:${hp.port}`, host: 'vps.example.com', port: 22, auth: { username: 'u', password: 'p' } })), /^SSH-2\.0-Fake/)
    await assert.rejects(openThroughProxy({ url: `http://127.0.0.1:${hp.port}`, host: 'vps.example.com', port: 22 }), (e) => e.code === 'auth_required')
    hp.srv.close()

    const dead = createServer()
    await new Promise((r) => dead.listen(0, '127.0.0.1', r))
    const deadPort = dead.address().port
    dead.close()
    await assert.rejects(openThroughProxy({ url: `socks5h://127.0.0.1:${deadPort}`, host: 'a', port: 22 }), (e) => e.code === 'refused')
    await assert.rejects(openThroughProxy({ url: 'ftp://x:1', host: 'a', port: 22 }), (e) => e.code === 'bad_url')
    assert.equal(parseProxyUrl('socks5h://user:pw@127.0.0.1:7890'), null, '不收带密码的写法：密码另存')
  } finally {
    socks.srv.close()
    echo.srv.close()
  }
})

test('启动脚本 + 命令行入口：ssh 的 ProxyCommand 就是这样调用的；失败时 stderr 带「dsh-vps-proxy: 代码」，插件翻成句子', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-vps-jump-'))
  const env = { HOME: home, DSH_HOME: join(home, '.dsh') }
  const launcher = await jump.writeLauncher({ env, platform: process.platform === 'win32' ? 'win32' : 'linux' })
  if (process.platform !== 'win32') {
    assert.equal((await stat(launcher)).mode & 0o777, 0o700)
    const text = await readFile(launcher, 'utf8')
    assert.match(text, /ELECTRON_RUN_AS_NODE=1/)
    assert.match(text, /DSH_VPS_PROXY_AUTH=.*proxy\.json/)
  }
  const win = await jump.writeLauncher({ env: { ...env, DSH_HOME: join(home, 'w') }, platform: 'win32', execPath: 'C:\\Program Files\\DSH\\DSH.exe', relay: 'C:\\p\\proxy-connect.js' })
  assert.match(await readFile(win, 'utf8'), /set ELECTRON_RUN_AS_NODE=1\r\n.*\r\n"C:\\Program Files\\DSH\\DSH\.exe" "C:\\p\\proxy-connect\.js" %\*\r\n/)
  assert.equal(jump.proxyCommandOf('socks5h://127.0.0.1:7890', env, 'linux'), `"${jump.proxyFiles(env, 'linux').launcher}" socks5h://127.0.0.1:7890 %h %p`)
  assert.throws(() => jump.proxyCommandOf('socks5h://127.0.0.1:7890 ; rm', env), /写法不对/)
  if (process.platform === 'win32') return

  const echo = await echoServer()
  globalThis.__echoPort__ = echo.port
  const socks = await socksProxy()
  try {
    // 照 ssh 的样子：启动脚本 代理地址 主机 端口，标准输入输出就是连接
    const child = spawn(launcher, [`socks5h://127.0.0.1:${socks.port}`, 'vps.example.com', '22'])
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stdin.write('hello\n')
    for (let i = 0; i < 100 && !out.includes('hello'); i += 1) await new Promise((r) => setTimeout(r, 20))
    child.kill()
    assert.match(out, /^SSH-2\.0-Fake\r\nhello/)

    const bad = spawn(launcher, ['socks5h://127.0.0.1:1', 'a', '22'])
    let err = ''
    bad.stderr.on('data', (d) => { err += d })
    await new Promise((r) => bad.on('exit', r))
    assert.match(err, /^dsh-vps-proxy: refused/)
    const c = classifySshFailure(`${err}kex_exchange_identification: Connection closed by remote host`, 255)
    assert.equal(c.reason, 'proxy')
    assert.match(c.hint, /代理软件开着吗/)
  } finally {
    socks.srv.close()
    echo.srv.close()
  }
})

test('逐段检测：第 i 段经过前面几台连第 i 台；读出密钥交换、是不是抗量子；坏了就停', async () => {
  const d = doc({ b1: {}, b2: { via: ['b1'] }, hk: { via: ['b2'] } })
  const calls = []
  const run = async (_cmd, args) => {
    calls.push(args)
    const dest = args[args.indexOf('--') + 1]
    if (dest === 'hk') return { exitCode: 255, stderr: 'debug1: kex: algorithm: curve25519-sha256\nchannel 0: open failed: administratively prohibited: open failed\nstdio forwarding failed\n' }
    return { exitCode: 0, stderr: `debug1: kex: algorithm: ${dest === 'b1' ? 'mlkem768x25519-sha256' : 'sntrup761x25519-sha512'}\n` }
  }
  const res = await jump.diagnoseRoute({ doc: d, alias: 'hk', run })
  assert.deepEqual(res.route, ['b1', 'b2', 'hk'])
  assert.ok(!calls[0].some((a) => String(a).startsWith('ProxyJump=')), '第一段不写 ProxyJump：不然配置里的代理会失效')
  assert.ok(calls[1].includes('ProxyJump=b1'))
  assert.ok(calls[2].includes('ProxyJump=b1,b2'))
  assert.deepEqual(res.hops.map((x) => [x.alias, x.ok, x.pq]), [['b1', true, true], ['b2', true, true], ['hk', false, false]])
  assert.equal(res.hops[2].reason, 'jump_forward_denied')
  assert.match(res.hops[2].hint, /AllowTcpForwarding/)
})

test('锁定脚本：只换掉插件钥匙那一行（选项 ssh-keygen 认得），别的钥匙不动；到点没报到就自动还原，报到了就保留', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-vps-lock-'))
  await mkdir(join(home, '.ssh'))
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'dsh-vps-manager@test', '-f', join(home, 'k')])
  const pub = (await readFile(join(home, 'k.pub'), 'utf8')).trim()
  const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2E0fJ8x0vU7cS3eVYxDGWiJQmTr0aKy8kq4qKqk5h someone-else'
  const ak = join(home, '.ssh', 'authorized_keys')
  const original = `${other}\n${pub}\n`
  await writeFile(ak, original, { mode: 0o600 })
  const run = (nonce, restoreAfter) => execFileSync('sh', ['-c', jump.lockScript({ pubkey: pub, targets: ['10.0.0.5:22', '[fd00::5]:2222'], nonce, restoreAfter })], { env: { ...process.env, HOME: home } }).toString()

  assert.match(run('00112233445566778899aabb', 1), /lock=armed/)
  const locked = await readFile(ak, 'utf8')
  const lines = locked.trim().split('\n')
  assert.equal(lines[0], other, '别的钥匙一行不动')
  assert.match(lines[1], /^restrict,port-forwarding,permitopen="10\.0\.0\.5:22",permitopen="\[fd00::5\]:2222",command=".*" ssh-ed25519 /)
  // 格式对不对：ssh-keygen 能把这一行读成一把钥匙（选项写坏了它会报错）
  assert.match(execFileSync('ssh-keygen', ['-l', '-f', ak]).toString(), /dsh-vps-manager@test/)
  // 锁定后的命令：只认暗号（报到），别的只回一句话，不执行
  const forced = /command="((?:[^"\\]|\\.)*)"/.exec(lines[1])[1].replace(/\\"/g, '"')
  const sh = (cmd) => execFileSync('sh', ['-c', forced], { env: { ...process.env, HOME: home, SSH_ORIGINAL_COMMAND: cmd } }).toString()
  assert.equal(sh('cat /etc/passwd'), 'dsh-vps: jump only\n')
  assert.equal(sh('dsh-lock-ok-../../x'), 'dsh-vps: jump only\n')
  // 没报到：1 秒后还原
  await new Promise((r) => setTimeout(r, 1800))
  assert.equal(await readFile(ak, 'utf8'), original, '自动还原了')

  // 报到了：保留锁定
  run('ffeeddccbbaa998877665544', 1)
  sh('dsh-lock-ok-ffeeddccbbaa998877665544')
  await new Promise((r) => setTimeout(r, 1800))
  assert.match(await readFile(ak, 'utf8'), /^restrict,/m)
  // 解锁命令：换回原来那一行
  execFileSync('sh', ['-c', jump.unlockCommand(pub)], { env: { ...process.env, HOME: home } })
  assert.equal((await readFile(ak, 'utf8')).trim().split('\n').sort().join('\n'), original.trim().split('\n').sort().join('\n'))
  // 只有插件这一把钥匙时也能解锁（grep -v 一行不剩会返回 1，曾让整条命令中途停下）
  await writeFile(ak, `${jump.lockedLine(pub, ['10.0.0.5:22'])}\n`, { mode: 0o600 })
  execFileSync('sh', ['-c', jump.unlockCommand(pub)], { env: { ...process.env, HOME: home } })
  assert.equal((await readFile(ak, 'utf8')).trim(), pub)
  assert.throws(() => jump.lockScript({ pubkey: pub, targets: ['x;rm -rf /:22'], nonce: '00112233445566778899aabb' }), /bad target/)
})

test('用密码放公钥：经跳板机时带 -o ProxyJump；askpass 只回答目标自己的密码提示，不把密码交给跳板机', async () => {
  const { installKeyWithPassword } = await import('../lib/onboarding.js')
  let seen = null
  const run = async (cmd, args, opts) => {
    seen = { args, env: opts.env }
    if (process.platform !== 'win32') {
      const ask = (prompt) => {
        try {
          return execFileSync(opts.env.SSH_ASKPASS, [prompt], { env: opts.env }).toString()
        } catch {
          return null
        }
      }
      seen.target = ask("root@10.0.0.5's password: ")
      seen.ki = ask('(root@10.0.0.5) Password: ')
      seen.jump = ask("admin@1.2.3.4's password: ")
      seen.passphrase = ask("Enter passphrase for key '/x': ")
    }
    return { exitCode: 0, stdout: 'DSHVPS_KEY_OK', stderr: '' }
  }
  const res = await installKeyWithPassword({ hostname: '10.0.0.5', user: 'root', password: 's3cret', pubkey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2E0fJ8x0vU7cS3eVYxDGWiJQmTr0aKy8kq4qKqk5h x', run, proxyJump: 'b1,b2' })
  assert.equal(res.ok, true)
  assert.ok(seen.args.includes('ProxyJump=b1,b2'))
  assert.equal(seen.env.DSH_VPS_PW_FOR, 'root@10.0.0.5')
  if (process.platform !== 'win32') {
    assert.equal(seen.target, 's3cret\n')
    assert.equal(seen.ki, 's3cret\n')
    assert.equal(seen.jump, null, '跳板机那一跳问密码：不回答')
    assert.equal(seen.passphrase, null)
  }
  await installKeyWithPassword({ hostname: '10.0.0.5', password: 'p', pubkey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2E0fJ8x0vU7cS3eVYxDGWiJQmTr0aKy8kq4qKqk5h x', run, proxyCommand: '"/x/dsh-vps-proxy" socks5h://127.0.0.1:7890 %h %p' })
  assert.ok(seen.args.includes('ProxyCommand="/x/dsh-vps-proxy" socks5h://127.0.0.1:7890 %h %p'))
})

test('内网地址判断（网络体检据此决定跳不跳过）；读系统代理', async () => {
  for (const h of ['10.1.2.3', '172.20.0.1', '192.168.1.1', '100.100.1.1', '127.0.0.1', 'fd00::1', 'fe80::1', 'db.internal', 'nas.local', 'bastion']) assert.equal(jump.isPrivateAddress(h), true, h)
  for (const h of ['1.2.3.4', '172.32.0.1', '100.128.0.1', '2001:db8::1', 'vps.example.com']) assert.equal(jump.isPrivateAddress(h), false, h)
  const mac = await jump.detectSystemProxy({ platform: 'darwin', run: async () => ({ stdout: '<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  SOCKSEnable : 1\n  SOCKSPort : 7891\n  SOCKSProxy : 127.0.0.1\n}' }) })
  assert.equal(mac.url, 'socks5h://127.0.0.1:7891', '有 SOCKS 优先 SOCKS')
  const win = await jump.detectSystemProxy({ platform: 'win32', run: async () => ({ stdout: '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:10809\n' }) })
  assert.equal(win.url, 'http://127.0.0.1:10809')
  assert.equal((await jump.detectSystemProxy({ platform: 'win32', run: async () => ({ stdout: 'ProxyEnable    REG_DWORD    0x0' }) })).url, '')
  assert.equal((await jump.detectSystemProxy({ platform: 'linux', env: { all_proxy: 'socks5://127.0.0.1:1080' } })).url, 'socks5h://127.0.0.1:1080')
})

// —— 接口 ——

function makeReq(body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'
  req.headers = { 'content-type': 'application/json', host: '127.0.0.1:3000', 'x-dsh-vps-lang': 'zh' }
  req.socket = { remoteAddress: '127.0.0.1' }
  return req
}

async function sandbox() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-vps-jump-'))
  const env = { HOME: home, DSH_HOME: join(home, '.dsh') }
  const exact = new Map()
  const ws = { config: { host: '127.0.0.1', port: 3000 }, register({ path, handler }) { exact.set(path, handler); return () => exact.delete(path) } }
  const runner = () => Promise.resolve({ stdout: '', stderr: 'ssh: connect to host x port 22: Connection refused', exitCode: 255, durationMs: 1 })
  const reg = registerRoutes({ webServer: ws }, { env, runner, resolve: async (a) => ({ hostname: a === 'hk' ? '10.0.0.5' : '1.2.3.4', port: 22, proxyJump: '' }) })
  const call = async (path, body = {}) => {
    const req = makeReq(body)
    req.headers['x-dsh-vps-token'] = reg.token
    const out = {}
    await exact.get(`/api-vps/${path}`)(req, { writeHead: (c) => { out.code = c }, end: (t) => { out.body = JSON.parse(t) } })
    return out.body
  }
  return { env, call }
}

test('接口：保存时带 via；跳板机没登记、成环都拒绝；改名时别的机器链条跟着改；被经过的机器删不掉', async () => {
  const { env, call } = await sandbox()
  const save = (body) => call('host/save', { port: 22, user: 'root', managed: true, ...body })
  assert.equal((await save({ alias: 'b1', hostname: '1.2.3.4', jumpOnly: true })).ok, true)
  const bad = await save({ alias: 'hk', hostname: '10.0.0.5', via: ['nope'] })
  assert.match(bad.error, /还没登记/)
  assert.equal((await save({ alias: 'hk', hostname: '10.0.0.5', via: ['b1'] })).ok, true)
  assert.match((await save({ alias: 'b1', previousAlias: 'b1', hostname: '1.2.3.4', via: ['hk'] })).error, /绕成了圈|两次/)
  const detail = await call('host/detail', { alias: 'hk' })
  assert.deepEqual(detail.via, ['b1'])
  assert.deepEqual(detail.route, ['b1', 'hk'])
  assert.match(await readDropin(env), /Host hk\n[\s\S]*ProxyJump b1/)

  assert.equal((await save({ alias: 'bastion', previousAlias: 'b1', hostname: '1.2.3.4' })).ok, true, '改名')
  const doc2 = await readHosts(env)
  assert.deepEqual(doc2.hosts.hk.via, ['bastion'])
  assert.equal(doc2.hosts.bastion.jumpOnly, true, '没传的字段照原来的')
  const text = await readDropin(env)
  assert.match(text, /ProxyJump bastion/)
  assert.doesNotMatch(text, /Host b1\n/, '旧名字那一段删掉')

  const rm = await call('host/remove', { alias: 'bastion' })
  assert.match(rm.error, /hk 经过 bastion/)
  assert.deepEqual((await call('overview')).hosts.find((h) => h.alias === 'bastion'), { ...(await call('overview')).hosts.find((h) => h.alias === 'bastion'), jumpOnly: true })
})

test('接口：全局代理保存后，直连机器的 SSH 配置里多一行 ProxyCommand；代理地址写错拒绝；用户名密码单独存、界面只知道填没填', async () => {
  const { env, call } = await sandbox()
  await call('host/save', { alias: 'us', hostname: '5.6.7.8', port: 22, user: 'root', managed: true })
  assert.match((await call('settings/save', { settings: { proxy: { url: 'socks5h://127.0.0.1:7890 ; x' } } })).error, /写法不对/)
  const res = await call('settings/save', { settings: { proxy: { url: 'socks5h://127.0.0.1:7890', scope: 'all' } }, proxyAuth: { username: 'u', password: 'p' } })
  assert.equal(res.ok, true)
  assert.equal(res.proxyAuthSet, true)
  assert.match(await readDropin(env), /Host us\n[\s\S]*ProxyCommand ".*dsh-vps-proxy" socks5h:\/\/127\.0\.0\.1:7890 %h %p/)
  const auth = jump.proxyFiles(env).auth
  if (process.platform !== 'win32') assert.equal((await stat(auth)).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(await readFile(auth, 'utf8')), { username: 'u', password: 'p' })
  assert.doesNotMatch(await readFile(paths(env).hostsFile, 'utf8'), /"p"|password/, '密码不进 hosts.yml')
  const got = await call('proxy/get')
  assert.equal(got.proxy.url, 'socks5h://127.0.0.1:7890')
  assert.equal(got.proxyAuth, undefined, '不把密码回给界面')
  await call('host/save', { alias: 'us', previousAlias: 'us', hostname: '5.6.7.8', port: 22, user: 'root', managed: true, proxy: 'off' })
  assert.doesNotMatch(await readDropin(env), /ProxyCommand/, '单台设成不走')
})

test('界面：链条一行（坏的那段标红）、有序的跳板机列表（上下移、去掉、只能从已登记的机器里加）、代理选项、锁定卡片', async () => {
  const React = (await import('react')).default
  const { renderToStaticMarkup } = await import('react-dom/server')
  let spec = null
  globalThis.window = {
    __ModuleLoader__: { load: (s) => { spec = s } }, __DSH_VPS_TOKEN__: 't', confirm: () => true, innerHeight: 800,
    location: { origin: 'http://127.0.0.1:3000' }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  }
  delete globalThis.document
  globalThis.fetch = async () => ({ status: 200, json: async () => ({ ok: true }) })
  await import(`../lib/client.js?${Math.random()}`)
  const ui = spec.factory((n) => {
    if (n === 'react') return React
    throw new Error(n)
  }).__test
  const html = (c, p) => renderToStaticMarkup(React.createElement(c, p))

  const line = html(ui.RouteLine, { route: ['b1', 'b2', 'hk'], proxy: 'socks5h://127.0.0.1:7890', hops: [{ alias: 'b1', ok: true }, { alias: 'b2', ok: false }] })
  assert.match(line, /本机.*代理 socks5h:\/\/127\.0\.0\.1:7890.*✓ b1.*✗ b2.*hk/s)

  const machines = [{ alias: 'b1', note: '公司' }, { alias: 'b2', locked: true }, { alias: 'b3' }, { alias: 'hk' }]
  const via = html(ui.ViaEditor, { value: ['b1', 'b2', 'root@9.9.9.9'], onChange() {}, machines, self: 'hk', manualHops: ['root@9.9.9.9'] })
  assert.match(via, /disabled="" aria-label="b1 上移"/, '第一台不能再上移')
  assert.match(via, /disabled="" aria-label="root@9\.9\.9\.9 下移"/, '最后一台不能再下移')
  assert.doesNotMatch(via, /disabled="" aria-label="b2 上移"/)
  assert.match(via, /手填的/)
  assert.match(via, /已锁定/)
  assert.match(via, /<option value="b3">b3<\/option>/, '只能从已登记、还没加进来的机器里选')
  assert.doesNotMatch(via, /<option value="hk">/, '不能经过自己')
  assert.match(html(ui.ViaEditor, { value: [], onChange() {}, machines: [], self: 'hk' }), /直连，不经过跳板机/)

  const px = html(ui.ProxyModeSelect, { value: 'default', onChange() {}, global: { url: 'socks5h://127.0.0.1:7890', scope: 'all' } })
  assert.match(px, /跟全局（现在：走 socks5h:\/\/127\.0\.0\.1:7890）/)
  assert.match(px, /不走代理，直连/)

  const lockOff = html(ui.JumpLockCard, { alias: 'b1', d: { host: { jumpOnly: true }, nextHops: ['hk', 'jp'] } })
  assert.match(lockOff, /会放行：hk、jp/)
  assert.match(lockOff, />锁定…</)
  const notJump = html(ui.JumpLockCard, { alias: 'b1', d: { host: {}, nextHops: ['hk'] } })
  assert.match(notJump, /先勾上上面的「只当跳板机」/)
  const lockOn = html(ui.JumpLockCard, { alias: 'b1', d: { host: { jumpOnly: true, lock: { targets: ['10.0.0.5:22'], at: '2026-12-02T00:00:00Z' } }, nextHops: ['hk'] } })
  assert.match(lockOn, /已锁定（2026-12-02）/)
  assert.match(lockOn, /10\.0\.0\.5:22/)
  assert.match(lockOn, /我已经解锁了/)
})

test('卸载撤销钥匙：先做经过跳板机的机器、跳板机最后；锁定了的跳板机跳过并说明', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-vps-jump-'))
  const env = { HOME: home, DSH_HOME: join(home, '.dsh') }
  await writeHosts({ hosts: { b1: {}, hk: { via: ['b2'] }, b2: { via: ['b1'] }, us: {}, lk: { jumpOnly: true, lock: { targets: ['10.0.0.9:22'], at: 'x' } } } }, env)
  await mkdir(join(home, '.ssh'), { recursive: true })
  await writeFile(join(home, '.ssh', 'dsh_vps_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2E0fJ8x0vU7cS3eVYxDGWiJQmTr0aKy8kq4qKqk5h dsh-vps-manager@t\n')
  const order = []
  const runner = (alias, payload) => {
    order.push(alias)
    const nonce = /__DSH_BEGIN_([0-9a-f]+)__/.exec(payload)?.[1]
    return Promise.resolve({ stdout: `__DSH_BEGIN_${nonce}__\nrevoked\n__DSH_RC_${nonce}__=0\n`, stderr: '', exitCode: 0, durationMs: 1 })
  }
  const { runUninstall } = await import('../lib/uninstall.js')
  const res = await runUninstall({ env, runner, choices: { revokeKey: true } })
  assert.ok(order.indexOf('hk') < order.indexOf('b2') && order.indexOf('b2') < order.indexOf('b1'), order.join(' '))
  assert.ok(!order.includes('lk'), '锁定了的跳板机连不进去，不去碰')
  assert.match(res.steps.find((s) => /lk/.test(s.text)).text, /已锁定/)
})
