// lib/onboarding.js — 添加机器向导（设计 5.2）
//
// 认证只支持密钥。但「第一次把公钥放上去」通常需要密码，这一步由用户自己完成，
// 插件全程不接触密码：
//   A 服务商后台添加公钥（新机器）
//   B 已能登录 → 复制一行命令到服务器上执行
//   C 只有密码 → 在系统终端里跑 ssh-copy-id，用户自己输密码
//   D 在添加表单里直接填密码（最常见，用户定的）：插件拿它登录一次，把公钥放上去，
//     之后一律用钥匙。密码只进那一次 ssh 子进程的环境变量，经 SSH_ASKPASS 小脚本交给 ssh：
//     不写盘、不进日志、不保存，用完就丢
//
// 插件自己用专用钥匙 ~/.ssh/dsh_vps_ed25519，不动用户原有的钥匙。
// 同一台服务器可以被好几台电脑上的插件同时管理（Windows、Mac、Linux 各装一份）：每台电脑
// 各有一把钥匙，公钥备注带上电脑名，在 authorized_keys 里一眼分得清；卸载时只撤销自己那一行。

import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deviceName, paths, upsertDropinHost, validateConnection, writeHosts, readHosts } from './config.js'
import { runProcess } from './spawn.js'
import { probeHost } from './actions.js'
import { shellQuote } from './payload.js'
import { classifySshFailure } from './ssh.js'
import { L } from './i18n.js'

const exists = (f) => access(f, constants.F_OK).then(() => true, () => false)

/**
 * 公钥备注：dsh-vps-manager@电脑名。服务器上的 authorized_keys 里看得出是哪台电脑放的。
 * 老版本生成的钥匙备注只有 dsh-vps-manager，照样认
 */
export function keyComment(name) {
  const host = deviceName(name)
  return host ? `dsh-vps-manager@${host}` : 'dsh-vps-manager'
}

/** 检查（必要时生成）插件专用钥匙 */
export async function ensureKey({ env = process.env, create = false, keyPath, passphrase = '' } = {}) {
  const p = paths(env)
  const file = keyPath || p.defaultKey
  const pub = `${file}.pub`
  if (await exists(pub)) {
    return { path: file, pubkey: (await readFile(pub, 'utf8')).trim(), created: false, ...(await keyInfo(file)) }
  }
  if (!create) return { path: file, pubkey: '', created: false, missing: true }

  await mkdir(p.sshDir, { recursive: true, mode: 0o700 })
  const res = await runProcess('ssh-keygen', [
    '-t', 'ed25519',
    '-f', file,
    '-N', passphrase,
    '-C', keyComment(),
  ], { timeoutMs: 30_000 })
  if (res.exitCode !== 0) throw new Error(L(`生成钥匙失败：${res.stderr || res.stdout}`, `Generating the key failed: ${res.stderr || res.stdout}`))
  await chmod(file, 0o600).catch(() => {})
  return { path: file, pubkey: (await readFile(pub, 'utf8')).trim(), created: true, ...(await keyInfo(file)) }
}

async function keyInfo(file) {
  const res = await runProcess('ssh-keygen', ['-lf', `${file}.pub`], { timeoutMs: 10_000 }).catch(() => null)
  const fingerprint = res?.exitCode === 0 ? res.stdout.trim() : ''
  // 私钥有没有密码短语：用空密码尝试改密码，成功说明原来没有密码短语
  const probe = await runProcess('ssh-keygen', ['-y', '-P', '', '-f', file], { timeoutMs: 10_000 }).catch(() => null)
  return { fingerprint, hasPassphrase: probe ? probe.exitCode !== 0 : null }
}

/** 方式 B：用户在服务器上粘贴执行的一行命令 */
export function authorizedKeysCommand(pubkey) {
  const safe = String(pubkey).trim().replace(/'/g, "'\\''")
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${safe}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`
}

/**
 * 方式 C：在终端里跑的命令（密码由用户直接输给 ssh，插件看不到）。
 * Windows 没有 ssh-copy-id：用 type 把公钥喂给 ssh，PowerShell 和命令提示符里都能直接粘贴。
 * 远端命令里不能出现 $（PowerShell 会在双引号里展开它），tr -d 去掉 PowerShell 管道加的 \r
 */
export function sshCopyIdCommand({ identityFile, user, hostname, port = 22, platform = process.platform }) {
  const portPart = Number(port) === 22 ? '' : `-p ${Number(port)} `
  const target = `${user ? `${user}@` : ''}${hostname}`
  if (platform === 'win32') {
    return `type "${identityFile}.pub" | ssh ${portPart}${target} "umask 077; mkdir -p ~/.ssh && tr -d '\\r' >> ~/.ssh/authorized_keys"`
  }
  return `ssh-copy-id -i ${shellQuote(`${identityFile}.pub`)} ${portPart}${target}`
}

/**
 * 在系统终端里打开方式 C 的命令。做不到就把命令交回给界面让用户自己复制。
 */
export async function openInTerminal({ command, platform = process.platform }) {
  if (platform === 'darwin') {
    const file = join(tmpdir(), `dsh-vps-${Date.now()}.command`)
    await writeFile(file, L(`#!/bin/sh\necho "把公钥放到服务器上（需要输入服务器密码）"\n${command}\necho\necho "完成后可以关闭这个窗口"\n`, `#!/bin/sh\necho "Putting the public key on the server (you will be asked for the server password)"\n${command}\necho\necho "When it is done you can close this window"\n`), { mode: 0o700 })
    const res = await runProcess('open', ['-a', 'Terminal', file], { timeoutMs: 10_000 }).catch((e) => ({ exitCode: 1, stderr: e.message }))
    setTimeout(() => unlink(file).catch(() => {}), 120_000)
    return { opened: res.exitCode === 0, command }
  }
  if (platform === 'win32') {
    // 写成 .cmd 再用 start 打开一个新的命令行窗口；chcp 65001 让中文提示不乱码
    const file = join(tmpdir(), `dsh-vps-${Date.now()}.cmd`)
    const body = ['@echo off', 'chcp 65001 >nul', L('echo 把公钥放到服务器上（需要输入服务器密码）', 'echo Putting the public key on the server (you will be asked for the server password)'), 'echo.', command, 'echo.', L('echo 完成后可以关闭这个窗口', 'echo When it is done you can close this window'), 'pause']
    await writeFile(file, `${body.join('\r\n')}\r\n`)
    const opened = await new Promise((resolve) => {
      try {
        // start 的第一个带引号参数是窗口标题，所以先给一个空标题；整条命令外面再包一层引号给 cmd /s 剥掉
        const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"start "" "${file}""`], {
          windowsVerbatimArguments: true,
          stdio: 'ignore',
        })
        child.on('error', () => resolve(false))
        child.on('exit', (code) => resolve(code === 0))
      } catch {
        resolve(false)
      }
    })
    setTimeout(() => unlink(file).catch(() => {}), 120_000)
    return opened ? { opened: true, command } : { opened: false, command, hint: L('没能自动打开命令行窗口，请复制这条命令到 PowerShell 里执行', 'Could not open a command window automatically. Copy this command and run it in PowerShell') }
  }
  if (platform === 'linux') {
    for (const term of ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm']) {
      const res = await runProcess(term, ['-e', L(`sh -c '${command.replace(/'/g, "'\\''")}; read -p "按回车关闭"'`, `sh -c '${command.replace(/'/g, "'\\''")}; read -p "Press Enter to close"'`)], { timeoutMs: 10_000 }).catch(() => null)
      if (res && res.exitCode === 0) return { opened: true, command, terminal: term }
    }
  }
  return { opened: false, command, hint: L('没能自动打开终端，请手工复制这条命令到终端里执行', 'Could not open a terminal automatically. Copy this command and run it in a terminal yourself') }
}

// —————————————————————— D：填密码，插件帮你放公钥 ——————————————————————

const PUBKEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( [^\n'\\]*)?$/

/**
 * 在服务器上把一行公钥放进 authorized_keys：已经有就不重复加；原文件末尾没换行先补一个
 * （不然新公钥会接在上一行后面，两把都失效）；CentOS 这类开了 SELinux 的顺手修一下标签。
 */
export function authorizeScript(pubkey) {
  const key = String(pubkey ?? '').trim()
  if (!PUBKEY_RE.test(key)) throw new Error(L('公钥格式不对', 'Invalid public key format'))
  return [
    'umask 077',
    'mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"',
    'F="$HOME/.ssh/authorized_keys"; touch "$F" && chmod 600 "$F"',
    `K=${shellQuote(key)}`,
    'if ! grep -qxF "$K" "$F"; then',
    '  if [ -s "$F" ] && [ "$(tail -c 1 "$F" | wc -l | tr -d " ")" = 0 ]; then echo >> "$F"; fi',
    '  printf "%s\\n" "$K" >> "$F"',
    'fi',
    'command -v restorecon >/dev/null 2>&1 && restorecon -R "$HOME/.ssh" >/dev/null 2>&1',
    'echo DSHVPS_KEY_OK',
  ].join('\n')
}

/** 用密码登录失败时说人话：密码不对、服务器不许密码登录，和其余连接问题分开 */
export function classifyPasswordFailure(stderr = '', exitCode = null) {
  const text = String(stderr)
  if (/Permission denied \(publickey\)|no supported authentication methods available/i.test(text)) {
    return {
      reason: 'password_disabled',
      hint: L('这台服务器关掉了密码登录，只认密钥。展开下面的「没有密码？」，用服务商后台或已有的登录方式把公钥放上去', 'This server has password login turned off and only accepts keys. Expand "No password?" below and put the public key in place through your provider\'s console or a login you already have'),
    }
  }
  if (/Permission denied/i.test(text)) {
    return { reason: 'wrong_password', hint: L('密码不对，或者这个用户不允许用密码登录（有的系统默认禁止 root 用密码登录）', 'Wrong password, or this user may not log in with a password (some systems forbid password login for root by default)') }
  }
  return classifySshFailure(text, exitCode)
}

/**
 * 用密码登录一次，把插件的公钥放上去。
 * 密码只出现在这一次 ssh 子进程的环境变量里；SSH_ASKPASS 指向一个不含任何秘密的小脚本，
 * 它把环境变量里的密码交给 ssh。小脚本所在的临时目录用完就删。
 */
export async function installKeyWithPassword({
  hostname, port = 22, user = 'root', password, pubkey, env = process.env, platform = process.platform, run = runProcess,
  proxyJump = '', proxyCommand = '',
}) {
  if (!password) throw new Error(L('没有填密码', 'No password entered'))
  const target = validateConnection({ hostname, port, user })
  const script = authorizeScript(pubkey)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-vps-askpass-'))
  const helper = join(dir, platform === 'win32' ? 'askpass.cmd' : 'askpass.sh')
  try {
    if (platform === 'win32') {
      // Windows 的 ssh 也认 SSH_ASKPASS；批处理的 echo 会吃掉特殊字符，所以让 Node（DSH 自己带的）来输出
      await writeFile(helper, `@set ELECTRON_RUN_AS_NODE=1\r\n@"${process.execPath}" -e "const p=process.argv.slice(1).join(' ');if(!p.includes(process.env.DSH_VPS_PW_FOR))process.exit(1);process.stdout.write(process.env.DSH_VPS_PW+'\\n')" %*\r\n`)
    } else {
      // 只回答目标自己的密码提示（提示里有「用户@地址」）。经过跳板机时，askpass 也会被跳板机那一跳问到
      // （它的钥匙认证万一失败、退回密码登录）：那时不能把目标的密码交出去
      await writeFile(helper, '#!/bin/sh\ncase "$1" in *"$DSH_VPS_PW_FOR"*) printf \'%s\\n\' "$DSH_VPS_PW";; *) exit 1;; esac\n', { mode: 0o700 })
    }
    const args = [
      '-T',
      '-p', String(target.port),
      '-o', 'PreferredAuthentications=keyboard-interactive,password',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'NumberOfPasswordPrompts=1',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=10',
      '-o', 'ControlMaster=no',
      '-o', 'ControlPath=none',
      '-o', 'LogLevel=ERROR',
      // 经过跳板机：每一跳按 SSH 配置里它自己那一段连（用钥匙）；直连走代理：第一段经代理
      ...(proxyJump ? ['-o', `ProxyJump=${proxyJump}`] : proxyCommand ? ['-o', `ProxyCommand=${proxyCommand}`] : []),
      '--', `${target.user || 'root'}@${target.hostname}`,
      `sh -c ${shellQuote(script)}`,
    ]
    const res = await run('ssh', args, {
      env: { ...env, SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: env.DISPLAY || ':0', DSH_VPS_PW: String(password), DSH_VPS_PW_FOR: `${target.user || 'root'}@${target.hostname}` },
      timeoutMs: 40_000,
    })
    if (res.exitCode === 0 && String(res.stdout).includes('DSHVPS_KEY_OK')) return { ok: true }
    return { ok: false, ...classifyPasswordFailure(res.stderr, res.exitCode) }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 别名没填：按地址生成一个（1.2.3.4 → 1-2-3-4，vps.example.com → vps-example-com） */
export function autoAlias(hostname) {
  const base = String(hostname ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return base || 'vps'
}

/**
 * known_hosts 里记下的这台服务器的指纹：ssh 第一次连上时按 accept-new 记的那一把，以后就认它。
 * 不联网。输出整理成和 ssh-keygen -lf 一样带「(类型)」结尾的样子，界面按同一种写法挑 ED25519
 */
export async function knownFingerprints({ hostname, port = 22, signal, knownHostsFile }) {
  const target = Number(port) === 22 || !port ? hostname : `[${hostname}]:${Number(port)}`
  const args = ['-l', '-F', target, ...(knownHostsFile ? ['-f', knownHostsFile] : [])]
  const res = await runProcess('ssh-keygen', args, { timeoutMs: 10_000, signal }).catch(() => null)
  return String(res?.stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const [, type, fp] = l.split(/\s+/)
      return fp?.startsWith('SHA256:') ? `${fp} ${target} (${type})` : ''
    })
    .filter(Boolean)
}

/**
 * 取服务器指纹给用户看一眼（accept-new 之外的信息展示）。
 * @param preferKnown 刚用 ssh 连上过（添加机器时）：直接读 known_hosts 里记下的那把，最准，也不用再连一次。
 *        Windows 自带的 ssh-keyscan 实测取不到指纹，所以现扫失败时也退回读 known_hosts
 */
export async function scanFingerprint({ hostname, port = 22, signal, preferKnown = false }) {
  if (preferKnown) {
    const known = await knownFingerprints({ hostname, port, signal })
    if (known.length) return { ok: true, fingerprints: known, source: 'known_hosts' }
  }
  const res = await runProcess('ssh-keyscan', ['-p', String(Number(port) || 22), '-T', '5', hostname], {
    timeoutMs: 15_000,
    signal,
  }).catch(() => null)
  if (!res || !res.stdout.trim()) {
    const known = preferKnown ? [] : await knownFingerprints({ hostname, port, signal })
    if (known.length) return { ok: true, fingerprints: known, source: 'known_hosts' }
    return { ok: false, fingerprints: [], hint: L('没能取到服务器指纹（可能端口不通）', 'Could not get the server fingerprint (the port may be unreachable)') }
  }
  const tmp = join(tmpdir(), `dsh-vps-keyscan-${Date.now()}`)
  await writeFile(tmp, res.stdout)
  const fp = await runProcess('ssh-keygen', ['-lf', tmp], { timeoutMs: 10_000 }).catch(() => null)
  await unlink(tmp).catch(() => {})
  return {
    ok: true,
    fingerprints: (fp?.stdout ?? '').split('\n').filter(Boolean),
  }
}

/** 忘掉某台机器的指纹（重装系统后用；永远不自动执行） */
export async function resetHostKey({ hostname, port = 22 }) {
  const target = Number(port) === 22 ? hostname : `[${hostname}]:${Number(port)}`
  const res = await runProcess('ssh-keygen', ['-R', target], { timeoutMs: 10_000 }).catch((e) => ({ exitCode: 1, stderr: e.message }))
  return { ok: res.exitCode === 0, output: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() }
}

/**
 * 保存一台机器：写 hosts.yml + ssh 配置，然后体检一次。
 * 跳板机与代理（jump.js）：via 是按顺序经过的跳板机（必须是登记过的机器；老配置里手填的那几跳照旧认），
 * jumpOnly 是「只当跳板机」，proxy 是第一段走不走全局代理（default / on / off）。
 * 改名时别的机器链条里的旧名字一起换掉；整份清单的链条保存前查一遍（不许成环）
 */
export async function saveHost({
  alias,
  hostname,
  port = 22,
  user = 'root',
  identityFile,
  proxyJump = '',
  via,
  jumpOnly,
  proxy,
  note = '',
  group = '',
  confirm,
  managed = true,
  previousAlias,
  env = process.env,
  runner,
  probe = true,
}) {
  validateConnection({ alias, hostname, port, user })
  const p = paths(env)
  const jump = await import('./jump.js')
  const { legacyProxyJumps, syncDropin, removeDropinHost } = await import('./config.js')
  const legacy = await legacyProxyJumps(env)

  const doc = await readHosts(env)
  const hosts = { ...doc.hosts }
  const before = hosts[previousAlias ?? alias] ?? {}
  const renamed = previousAlias && previousAlias !== alias
  if (renamed) {
    if (hosts[alias]) throw new Error(L(`别名「${alias}」已经有一台机器在用了`, `The alias "${alias}" is already used by another machine`))
    delete hosts[previousAlias]
    // 别的机器经过它的，链条里的名字跟着改
    for (const [a, h] of Object.entries(hosts)) {
      if (h.via?.includes(previousAlias)) hosts[a] = { ...h, via: h.via.map((x) => (x === previousAlias ? alias : x)) }
    }
  }
  const entry = { note, group, confirm, managed }
  // via：没传就照原来的；传了的每一跳要么登记过，要么是这台原来手填的
  let nextVia = before.via
  if (via !== undefined) {
    const list = jump.normalizeVia(via) ?? []
    const oldManual = jump.viaFromProxyJump(legacy[previousAlias ?? alias])
    for (const hop of list) {
      if (hop === alias || hop === previousAlias) throw new Error(L(`${alias} 不能经过它自己`, `${alias} cannot go through itself`))
      if (!hosts[hop] && !oldManual.includes(hop)) throw new Error(L(`跳板机「${hop}」还没登记：先把它作为一台机器添加进来`, `The jump host "${hop}" is not registered yet: add it as a machine first`))
    }
    nextVia = list
  } else if (proxyJump && before.via === undefined) {
    nextVia = undefined // 老写法：直接给 ProxyJump 字符串（导入、老界面），照原样写进 SSH 配置
  }
  if (nextVia !== undefined) entry.via = nextVia
  if (jumpOnly ?? before.jumpOnly) entry.jumpOnly = true
  const px = proxy ?? before.proxy
  if (px === 'on' || px === 'off') entry.proxy = px
  if (before.lock) entry.lock = before.lock
  hosts[alias] = entry
  const next = { ...doc, hosts, current: doc.current === previousAlias ? alias : doc.current || alias }
  if (renamed && legacy[previousAlias]) legacy[alias] = legacy[previousAlias]
  jump.checkRoutes(next, legacy)
  // 经过已锁定的跳板机：锁定的钥匙只能去当时列出的目标
  const route = jump.routeOf(next, alias, { legacy })
  for (let i = 0; i < route.length - 1; i += 1) {
    const j = next.hosts[route[i]]
    if (!j?.lock) continue
    const { sshResolve } = await import('./ssh.js')
    const hop = route[i + 1]
    const target = hop === alias ? { hostname, port } : await sshResolve(hop).catch(() => null)
    if (target && !j.lock.targets.includes(jump.permitOf(target))) {
      throw new Error(L(`跳板机 ${route[i]} 已锁定，只能转发到 ${j.lock.targets.join('、')}。要经过它连 ${jump.permitOf(target)}，先在它的设置页解锁，再重新锁定`, `The jump host ${route[i]} is locked and can only forward to ${j.lock.targets.join(', ')}. To reach ${jump.permitOf(target)} through it, unlock it on its settings page first, then lock it again`))
    }
  }
  await writeHosts(next, env)

  if (managed) {
    await upsertDropinHost({
      alias,
      hostname,
      port: Number(port),
      user,
      identityFile: identityFile ?? p.defaultKey,
      proxyJump: nextVia === undefined ? proxyJump || legacy[alias] || '' : '',
      note,
    }, env)
    if (renamed) await removeDropinHost(previousAlias, env)
  }
  // 经过它的机器、全局代理：整份重新生成一遍
  await syncDropin(env)

  const probed = probe ? await probeHost({ alias, env, runner }).catch((e) => ({ ok: false, hint: e.message })) : null
  return { ok: true, alias, probe: probed }
}
