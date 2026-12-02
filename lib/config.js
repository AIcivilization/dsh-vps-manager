// lib/config.js — 插件自己的配置与 ~/.ssh/config 的读写（设计第四节）
//
// 分工：~/.ssh/config 管「怎么连」，hosts.yml 管「是什么、怎么管」，
// state.json 管「探测到了什么」（插件自管，删了会重新探测）。
//
// 插件写的机器放在 ~/.ssh/config.d/dsh-vps.conf，只在用户的 ~/.ssh/config 最顶部
// 加一行 Include（必须在第一个 Host / Match 之前，否则就变成条件包含）。

import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, copyFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import YAML from 'yaml'
import { L } from './i18n.js'

export const CONFIRM_LEVELS = ['careful', 'relaxed', 'auto']
export const DEFAULT_CONFIRM = 'careful'
export const DEFAULT_SAFETY_NET_SECONDS = 120

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
// 不许以连字符开头：地址会作为参数交给 ssh-keyscan 等程序，开头是 - 会被当成选项
const HOSTNAME_RE = /^[A-Za-z0-9._:][A-Za-z0-9._:-]{0,252}$/
// 跳板机：ssh 的 ProxyJump 写法（[user@]host[:port]，逗号分隔多跳）。写进 ssh 配置，不能带空白、换行
const PROXY_JUMP_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@:%\[\],-]{0,500}$/
const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/
const INCLUDE_LINE = 'Include config.d/dsh-vps.conf'
const INCLUDE_COMMENT = '# Added by dsh-vps-manager'

export class ConfigError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ConfigError'
    this.code = code
  }
}

// —— 路径 ——

/** $DSH_HOME 必须读环境变量解析后的值，不能硬编码 ~/.dsh */
export function dshHome(env = process.env) {
  const fromEnv = env.DSH_HOME?.trim()
  return fromEnv ? resolve(fromEnv) : join(homedir(), '.dsh')
}

/**
 * 给用户自己在终端执行的 dsh plugin 命令，比如 dshPluginCommand('remove dsh-vps-manager', 'desktop')。
 * DSH 0.2.0 起 `dsh plugin` 必须带 --profile，而且要写在 add / remove 前面——后面的参数原样交给 pnpm，
 * 写在后面就报「required option '--profile <name>' not specified」（0.2.1-alpha.2 实测）。
 * profile 名字读不到（老 DSH 没有 profileContext，也不要求带）就照老写法
 */
export function dshPluginCommand(args, profile) {
  const name = typeof profile === 'string' && /^[A-Za-z0-9._-]+$/.test(profile) ? profile : ''
  return name ? `dsh plugin --profile ${name} ${args}` : `dsh plugin ${args}`
}

/**
 * 这台电脑叫什么（给人看的短名字）。同一台服务器可能被几台电脑上的插件一起管：
 * 公钥备注、服务器上的任务记录都带上它，出了「另一个任务在跑」看得出是哪台电脑
 */
export function deviceName(name = hostname()) {
  return String(name ?? '').replace(/\.local$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40)
}

/**
 * ssh 眼里的家目录。Windows 自带的 OpenSSH 只认用户目录（USERPROFILE），不看 HOME ——
 * 装了 Git 之类的工具后 HOME 可能指向别处，照着 HOME 写配置，ssh 就找不到这台机器
 */
export function homeDir(env = process.env, platform = process.platform) {
  if (platform === 'win32' && env.USERPROFILE) return resolve(env.USERPROFILE)
  return env.HOME ? resolve(env.HOME) : homedir()
}

export function paths(env = process.env) {
  const home = homeDir(env)
  const base = join(dshHome(env), 'vps-manager')
  return {
    home,
    base,
    hostsFile: join(base, 'hosts.yml'),
    recipesDir: join(base, 'recipes'),
    stateFile: join(base, 'state.json'),
    trustFile: join(base, 'trust.json'),
    auditDir: join(base, 'audit'),
    spillDir: join(base, 'spill'),
    sshDir: join(home, '.ssh'),
    sshConfig: join(home, '.ssh', 'config'),
    sshDropinDir: join(home, '.ssh', 'config.d'),
    sshDropin: join(home, '.ssh', 'config.d', 'dsh-vps.conf'),
    defaultKey: join(home, '.ssh', 'dsh_vps_ed25519'),
  }
}

export async function ensureDirs(env = process.env) {
  const p = paths(env)
  for (const dir of [p.base, p.recipesDir, p.auditDir, p.spillDir]) {
    await mkdir(dir, { recursive: true })
  }
  await chmod(p.base, 0o700).catch(() => {})
  return p
}

/** 原子写：临时文件 + rename。崩在写一半会毁掉整个文件 */
export async function atomicWrite(file, content, mode = 0o600) {
  await mkdir(dirname(file), { recursive: true })
  // 临时文件名带随机数：同一毫秒里写两次同一个文件（state.json 常这样），只用时间会撞名，后一次改名报 ENOENT
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  await writeFile(tmp, content, { mode })
  // Windows 上目标文件正被别的程序打开（ssh 正在读配置、杀毒软件在扫）时改名会暂时失败，等一下再试
  for (let i = 0; ; i += 1) {
    try {
      await rename(tmp, file)
      return
    } catch (error) {
      if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
        await unlink(tmp).catch(() => {})
        throw error
      }
      await new Promise((r) => setTimeout(r, 50 * (i + 1)))
    }
  }
}

const exists = (file) => access(file, constants.F_OK).then(() => true, () => false)

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

// —— hosts.yml ——

export const TERMINAL_THEMES = ['system', 'dark', 'light']
export const TERMINAL_KEEP_MINUTES = [5, 10, 30, 60]

/** 终端设置：颜色方案（跟随系统 / 暗色 / 白色）、字号、断线后服务器保留会话多久、右侧栏开始页要不要放「VPS 终端」入口（默认不放） */
export function normalizeTerminalPrefs(raw) {
  const fontSize = Math.floor(Number(raw?.fontSize))
  const keep = Math.floor(Number(raw?.keepMinutes))
  return {
    theme: TERMINAL_THEMES.includes(raw?.theme) ? raw.theme : 'system',
    fontSize: fontSize >= 11 && fontSize <= 20 ? fontSize : 13,
    keepMinutes: keep >= 1 && keep <= 1440 ? keep : 10,
    sidebarEntry: raw?.sidebarEntry === true,
  }
}

// 和 jump.js 的 normalizeVia 同一套规则（这里不 import jump.js：两个文件互相引用，加载顺序会出问题）
const HOP_RE = /^(?:[a-z_][a-z0-9_.-]{0,31}@)?(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]{0,252})(?::\d{1,5})?$/
function normalizeViaList(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const hop of raw) {
    const v = String(hop ?? '').trim()
    if (v && !out.includes(v) && (ALIAS_RE.test(v) || HOP_RE.test(v))) out.push(v)
  }
  return out.slice(0, 6)
}

const PROXY_URL_RE = /^(socks5h|socks5|http):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]{0,252}):(\d{1,5})\/?$/
/** 全局代理：url 空 = 不用；scope all = 直连的机器默认都走，marked = 只有标了「走代理」的走 */
export function normalizeProxySettings(raw) {
  const url = String(raw?.url ?? '').trim()
  return {
    url: PROXY_URL_RE.test(url) && Number(PROXY_URL_RE.exec(url)[3]) <= 65535 ? url.replace(/\/$/, '') : '',
    scope: raw?.scope === 'marked' ? 'marked' : 'all',
  }
}

function normalizeHosts(doc) {
  const out = {
    schema: 1,
    current: typeof doc?.current === 'string' ? doc.current : '',
    settings: {
      confirm: CONFIRM_LEVELS.includes(doc?.settings?.confirm) ? doc.settings.confirm : DEFAULT_CONFIRM,
      safetyNetSeconds: Number(doc?.settings?.safetyNetSeconds) > 0
        ? Math.floor(Number(doc.settings.safetyNetSeconds))
        : DEFAULT_SAFETY_NET_SECONDS,
      allowPanelExecOnLan: doc?.settings?.allowPanelExecOnLan === true,
      allowTerminalRemote: doc?.settings?.allowTerminalRemote === true,
      terminal: normalizeTerminalPrefs(doc?.settings?.terminal),
      proxy: normalizeProxySettings(doc?.settings?.proxy),
    },
    groups: {},
    hosts: {},
  }
  for (const [name, group] of Object.entries(doc?.groups ?? {})) {
    out.groups[name] = {
      confirm: CONFIRM_LEVELS.includes(group?.confirm) ? group.confirm : undefined,
    }
  }
  for (const [alias, host] of Object.entries(doc?.hosts ?? {})) {
    if (!ALIAS_RE.test(alias)) continue
    out.hosts[alias] = {
      note: typeof host?.note === 'string' ? host.note : '',
      group: typeof host?.group === 'string' ? host.group : '',
      confirm: CONFIRM_LEVELS.includes(host?.confirm) ? host.confirm : undefined,
      managed: host?.managed !== false, // 连接配置是不是插件写的
    }
    // 跳板机与代理（见 jump.js）。via 没写过就不写（老机器的 ProxyJump 照 SSH 配置里原来的）
    const via = normalizeViaList(host?.via)
    if (via !== undefined) out.hosts[alias].via = via.filter((hop) => hop !== alias)
    if (host?.jumpOnly === true) out.hosts[alias].jumpOnly = true
    if (['on', 'off'].includes(host?.proxy)) out.hosts[alias].proxy = host.proxy
    if (host?.lock && Array.isArray(host.lock.targets)) {
      out.hosts[alias].lock = { targets: host.lock.targets.map(String).filter((t) => /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):\d{1,5}$/.test(t)), at: String(host.lock.at ?? '') }
    }
  }
  if (out.current && !out.hosts[out.current]) out.current = ''
  return out
}

export async function readHosts(env = process.env) {
  const { hostsFile } = paths(env)
  if (!(await exists(hostsFile))) return normalizeHosts({})
  const text = await readFile(hostsFile, 'utf8')
  let doc
  try {
    doc = YAML.parse(text)
  } catch (error) {
    throw new ConfigError('hosts_yaml_invalid', L(`hosts.yml 格式有误：${error.message}`, `hosts.yml has a format error: ${error.message}`))
  }
  return normalizeHosts(doc)
}

export async function writeHosts(doc, env = process.env) {
  const normalized = normalizeHosts(doc)
  const body = YAML.stringify({
    schema: 1,
    current: normalized.current || undefined,
    settings: normalized.settings,
    groups: Object.keys(normalized.groups).length ? normalized.groups : undefined,
    hosts: normalized.hosts,
  })
  const header = [
    '# dsh-vps-manager 的机器清单（可以手工编辑）',
    '# confirm: careful 谨慎 | relaxed 放手 | auto 全自动；优先级 机器 > 组 > 全局',
    '',
  ].join('\n')
  await atomicWrite(paths(env).hostsFile, header + body)
  return normalized
}

export function getHost(hostsDoc, alias) {
  if (!ALIAS_RE.test(String(alias ?? ''))) throw new ConfigError('invalid_alias', L(`机器别名不合法：${alias}`, `Invalid machine alias: ${alias}`))
  const host = hostsDoc.hosts[alias]
  if (!host) {
    const known = Object.keys(hostsDoc.hosts).join(L('、', ', ')) || L('（还没有添加任何机器）', '(no machines added yet)')
    throw new ConfigError('unknown_host', L(`没有登记过这台机器：${alias}。已登记的有：${known}`, `This machine is not registered: ${alias}. Registered: ${known}`))
  }
  return host
}

/** 确认档位：机器 > 组 > 全局 */
export function effectiveConfirm(hostsDoc, alias) {
  const host = hostsDoc.hosts[alias]
  if (host?.confirm) return host.confirm
  const group = host?.group ? hostsDoc.groups[host.group] : undefined
  if (group?.confirm) return group.confirm
  return hostsDoc.settings.confirm ?? DEFAULT_CONFIRM
}

// —— state.json / trust.json ——

async function readJson(file, fallback) {
  if (!(await exists(file))) return fallback
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

export const readState = (env = process.env) => readJson(paths(env).stateFile, { schema: 1, hosts: {}, sessions: {} })

/**
 * 会话 → 机器 的绑定（设计：VPS 模式是「这个对话」的开关，不是全局状态）。
 * 绑定存在插件自己的 state.json 里；删掉只是回到「每次都要显式指定机器」。
 */
// DSH 的工具守卫是同步调用的，读不了文件：绑定关系在内存里备一份。
// 所有写入都经过 bindSession，读取经过 sessionBinding，两处都顺手更新这份副本
const bindingCache = new Map()

/** 同步读绑定（给工具守卫用）。没绑定返回空字符串 */
export function cachedBinding(sessionId) {
  return sessionId ? bindingCache.get(String(sessionId)) ?? '' : ''
}

/** 插件启动时把已有的绑定读进内存 */
export async function loadBindingCache(env = process.env) {
  const state = await readState(env)
  const doc = await readHosts(env)
  for (const [sessionId, entry] of Object.entries(state.sessions ?? {})) {
    if (entry?.alias && doc.hosts[entry.alias]) bindingCache.set(sessionId, entry.alias)
  }
  return bindingCache.size
}

export async function bindSession(sessionId, alias, env = process.env) {
  if (!sessionId) return null
  const state = await readState(env)
  state.sessions = state.sessions ?? {}
  if (alias) state.sessions[sessionId] = { alias, at: new Date().toISOString() }
  else delete state.sessions[sessionId]
  await writeState(state, env)
  if (alias) bindingCache.set(String(sessionId), alias)
  else bindingCache.delete(String(sessionId))
  return alias ?? null
}

/**
 * 所有对话的绑定：{ 对话 id: 别名 }。机器被删掉的不算。
 * 界面用它对齐：头部按钮的显示状态存在浏览器本地，同一个对话在桌面版选了机器，
 * 网页版（另一个浏览器）打开时本地没有记录，要以这里为准（实测）。
 */
export async function allSessionBindings(env = process.env) {
  const [state, doc] = await Promise.all([readState(env), readHosts(env)])
  const out = {}
  for (const [sessionId, entry] of Object.entries(state.sessions ?? {})) {
    if (entry?.alias && doc.hosts[entry.alias]) out[sessionId] = entry.alias
  }
  return out
}

/** /vps-sh 在这个对话、这台机器上的当前目录。换了机器就不算数 */
export async function sessionCwd(sessionId, alias, env = process.env) {
  if (!sessionId) return null
  const entry = (await readState(env)).sessions?.[sessionId]
  return entry?.alias === alias && typeof entry.cwd === 'string' ? entry.cwd : null
}

export async function setSessionCwd(sessionId, alias, cwd, env = process.env) {
  if (!sessionId) return
  const state = await readState(env)
  const entry = state.sessions?.[sessionId]
  if (!entry || entry.alias !== alias) return // 没绑定或已经换了机器：不记
  entry.cwd = cwd
  await writeState(state, env)
}

export async function sessionBinding(sessionId, env = process.env) {
  if (!sessionId) return ''
  const state = await readState(env)
  const entry = state.sessions?.[sessionId]
  // 机器被删掉后，绑定自动失效
  const alias = entry && (await readHosts(env)).hosts[entry.alias] ? entry.alias : ''
  if (alias) bindingCache.set(String(sessionId), alias)
  else bindingCache.delete(String(sessionId))
  return alias
}

/**
 * 目标机器：-h 显式指定 > 这个对话绑定的机器。**没有全局兜底**。
 *
 * 曾经有「退回全局当前机器」这一层，结果是开关关掉后 /vps-* 照样能跑，
 * 开关等于摆设（用户实测发现）。现在关掉开关 = 这个对话不再有默认机器，
 * 要么打开开关，要么每条命令写 -h。
 *
 * hosts.yml 里的 current 只剩一个用途：打开开关时预选哪一台。
 */
export async function resolveTarget({ explicit, sessionId, env = process.env } = {}) {
  const doc = await readHosts(env)
  if (explicit) {
    if (!doc.hosts[explicit]) {
      throw new ConfigError('unknown_host', L(`没有登记过这台机器：${explicit}（已登记：${Object.keys(doc.hosts).join('、') || '无'}）`, `This machine is not registered: ${explicit} (registered: ${Object.keys(doc.hosts).join(', ') || 'none'})`))
    }
    return { alias: explicit, from: 'explicit' }
  }
  const bound = await sessionBinding(sessionId, env)
  if (bound) return { alias: bound, from: 'session' }
  return { alias: '', from: 'none' }
}
export const writeState = (state, env = process.env) =>
  atomicWrite(paths(env).stateFile, `${JSON.stringify(state, null, 2)}\n`)

export const readTrust = (env = process.env) => readJson(paths(env).trustFile, { schema: 1, hashes: {} })
export const writeTrust = (trust, env = process.env) =>
  atomicWrite(paths(env).trustFile, `${JSON.stringify(trust, null, 2)}\n`)

export async function isTrusted(hash, env = process.env) {
  const trust = await readTrust(env)
  return Boolean(trust.hashes?.[hash])
}

export async function trustHash(hash, info = {}, env = process.env) {
  const trust = await readTrust(env)
  trust.hashes = trust.hashes ?? {}
  trust.hashes[hash] = { ...info, trustedAt: new Date().toISOString() }
  await writeTrust(trust, env)
  return trust
}

// —— 连接字段校验（机器设置页与向导共用）——

export function validateConnection({ hostname, port, user, alias }) {
  if (alias !== undefined && !ALIAS_RE.test(String(alias))) {
    throw new ConfigError('invalid_alias', L('别名只能用字母、数字、点、下划线、连字符，且不能以连字符开头', 'An alias may only use letters, digits, dots, underscores and hyphens, and cannot start with a hyphen'))
  }
  if (!HOSTNAME_RE.test(String(hostname ?? ''))) {
    throw new ConfigError('invalid_hostname', L(`地址不合法：${hostname}`, `Invalid address: ${hostname}`))
  }
  const p = Number(port ?? 22)
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    throw new ConfigError('invalid_port', L(`端口不合法：${port}`, `Invalid port: ${port}`))
  }
  if (user !== undefined && user !== '' && !USER_RE.test(String(user))) {
    throw new ConfigError('invalid_user', L(`用户名不合法：${user}`, `Invalid user name: ${user}`))
  }
  return { hostname: String(hostname), port: p, user: user ? String(user) : '' }
}

// —— ~/.ssh/config ——

/** 扫描别名。跳过通配符与 Match 块，跟随 Include，剥掉行尾注释 */
export async function scanSshAliases(configFile, seen = new Set()) {
  const file = resolve(configFile)
  if (seen.has(file) || seen.size > 32) return []
  seen.add(file)
  if (!(await exists(file))) return []
  const text = await readFile(file, 'utf8')
  const aliases = []
  let inMatch = false
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const [keyword, ...rest] = line.split(/\s+/)
    const key = keyword.toLowerCase()
    if (key === 'match') {
      inMatch = true
      continue
    }
    if (key === 'host') {
      inMatch = false
      for (const token of rest) {
        if (/[*?!]/.test(token)) continue
        if (ALIAS_RE.test(token)) aliases.push({ alias: token, source: file })
      }
      continue
    }
    if (key === 'include' && !inMatch) {
      for (const pattern of rest) {
        const expanded = pattern.startsWith('~')
          ? join(homedir(), pattern.slice(1))
          : isAbsolute(pattern) ? pattern : join(dirname(file), pattern)
        for (const target of await expandGlob(expanded)) {
          aliases.push(...(await scanSshAliases(target, seen)))
        }
      }
    }
  }
  return aliases
}

async function expandGlob(pattern) {
  if (!/[*?]/.test(pattern)) return [pattern]
  const dir = dirname(pattern)
  const base = dirname(pattern) === pattern ? '' : pattern.slice(dir.length + 1)
  const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
  try {
    const entries = await readdir(dir)
    return entries.filter((e) => re.test(e)).map((e) => join(dir, e))
  } catch {
    return []
  }
}

/** 代码托管之类的条目不是 VPS，导入候选里默认排除 */
const NON_VPS = /^(github|gitlab|bitbucket|codeberg|gitee|git|ssh)\./i

export async function importCandidates(env = process.env) {
  const p = paths(env)
  const all = await scanSshAliases(p.sshConfig)
  const managed = new Set((await readHosts(env)).hosts ? Object.keys((await readHosts(env)).hosts) : [])
  const seen = new Set()
  return all.filter(({ alias, source }) => {
    if (seen.has(alias) || managed.has(alias) || NON_VPS.test(alias)) return false
    if (source === p.sshDropin) return false
    seen.add(alias)
    return true
  })
}

/**
 * 本机路径写进 ssh 配置的写法：Windows 路径换成正斜杠（ssh 配置里反斜杠是转义符，
 * 碰上 \\ 会被吃掉一个），有空格就加引号（C:/Users/John Smith/...）
 */
export function sshConfigPath(file) {
  let p = String(file)
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')) p = p.replace(/\\/g, '/')
  return /\s/.test(p) ? `"${p}"` : p
}

/** 写进 ssh 配置的字段：换行能凭空多出一行配置（比如 ProxyCommand，连接时就会在本机执行命令），一律拦住 */
export function validateSshFields({ identityFile, proxyJump }) {
  if (proxyJump && !PROXY_JUMP_RE.test(String(proxyJump))) {
    throw new ConfigError('invalid_proxy_jump', L(`跳板机写法不对：${proxyJump}（例：user@1.2.3.4:22，多跳用逗号分隔）`, `Invalid jump host: ${proxyJump} (e.g. user@1.2.3.4:22; separate several hops with commas)`))
  }
  if (identityFile && /[\0-\x1f\x7f"]/.test(String(identityFile))) {
    throw new ConfigError('invalid_identity_file', L('钥匙路径里有不能用的字符', 'The key path contains characters that cannot be used'))
  }
}

/**
 * 一台机器在 SSH 配置里的那一段。除了地址、钥匙，每一段都带齐连接选项：这台被当成跳板机时，
 * 命令行上给 ssh 的选项不会传给它（man ssh 的 -J 一节），只能靠它自己这一段
 */
export function hostBlock({ alias, hostname, port, user, identityFile, proxyJump, proxyCommand, note }) {
  validateSshFields({ identityFile, proxyJump })
  if (proxyCommand && /[\0-\x1f\x7f]/.test(proxyCommand)) throw new ConfigError('invalid_proxy', 'bad ProxyCommand')
  const lines = [`Host ${alias}`]
  if (note) lines.push(`  # ${String(note).replace(/[\0-\x1f\x7f]+/g, ' ')}`)
  lines.push(`  HostName ${hostname}`)
  if (port && Number(port) !== 22) lines.push(`  Port ${port}`)
  if (user) lines.push(`  User ${user}`)
  if (identityFile) {
    lines.push(`  IdentityFile ${sshConfigPath(identityFile)}`)
    lines.push('  IdentitiesOnly yes')
  }
  // 跳板机只转发加密字节；不把 ssh-agent 带过去（跳板机上的 root 能借用它）
  lines.push('  ForwardAgent no')
  lines.push('  ConnectTimeout 10')
  lines.push('  ServerAliveInterval 15')
  lines.push('  ServerAliveCountMax 3')
  lines.push('  StrictHostKeyChecking accept-new')
  if (proxyJump) lines.push(`  ProxyJump ${proxyJump}`)
  else if (proxyCommand) lines.push(`  ProxyCommand ${proxyCommand}`)
  return `${lines.join('\n')}\n`
}

/** 读回插件写的一段（重新生成时用：地址、钥匙这些只存在 SSH 配置里） */
export function parseBlock(text) {
  const out = { hostname: '', port: 22, user: '', identityFile: '', proxyJump: '', note: '' }
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (!out.note && /^#\s/.test(line) && !out.hostname) out.note = line.replace(/^#\s*/, '')
    const m = /^(\w+)\s+(.+)$/.exec(line)
    if (!m) continue
    const key = m[1].toLowerCase()
    const value = m[2].trim()
    if (key === 'hostname') out.hostname = value
    else if (key === 'port') out.port = Number(value) || 22
    else if (key === 'user') out.user = value
    else if (key === 'identityfile') out.identityFile = value.replace(/^"(.*)"$/, '$1')
    else if (key === 'proxyjump') out.proxyJump = value
  }
  return out
}

/** 照清单算出这一段：via 写成 ProxyJump；直连又要走代理的写 ProxyCommand */
async function renderBlock(alias, fields, doc, env) {
  const jump = await import('./jump.js')
  const pj = jump.proxyJumpOf(doc, alias)
  const proxyJump = pj ?? fields.proxyJump ?? ''
  const url = jump.effectiveProxy(doc, alias, { proxyJump })
  return hostBlock({ ...fields, alias, proxyJump, proxyCommand: url ? jump.proxyCommandOf(url, env) : '' })
}

export async function readDropin(env = process.env) {
  const { sshDropin } = paths(env)
  if (!(await exists(sshDropin))) return ''
  return readFile(sshDropin, 'utf8')
}

function splitBlocks(text) {
  const blocks = new Map()
  let current = null
  let buffer = []
  const flush = () => {
    if (current) blocks.set(current, buffer.join('\n').replace(/\n+$/, '\n'))
  }
  for (const line of text.split('\n')) {
    const m = /^Host\s+(\S+)\s*$/.exec(line.trim())
    if (m) {
      flush()
      current = m[1]
      buffer = [line]
    } else if (current) {
      buffer.push(line)
    }
  }
  flush()
  return blocks
}

/** 写入或更新插件自己的 Host 块（不碰用户原有内容） */
export async function upsertDropinHost(entry, env = process.env) {
  const p = paths(env)
  validateConnection(entry)
  await mkdir(p.sshDropinDir, { recursive: true, mode: 0o700 })
  const existing = await readDropin(env)
  if (existing) await copyFile(p.sshDropin, `${p.sshDropin}.bak`).catch(() => {})
  const blocks = splitBlocks(existing)
  blocks.set(entry.alias, await renderBlock(entry.alias, entry, await readHosts(env), env))
  const header = '# 由 dsh-vps-manager 维护，手工改动可能被覆盖\n\n'
  await atomicWrite(p.sshDropin, header + [...blocks.values()].join('\n'), 0o600)
  await ensureInclude(env)
  return p.sshDropin
}

/**
 * 按清单把插件管的每一段重新生成一遍：改了全局代理、跳板机改名或换了链条之后调用。
 * 地址、端口、钥匙照各段原来写的；不是插件管的、清单里没有的段一行不动
 */
export async function syncDropin(env = process.env) {
  const p = paths(env)
  const existing = await readDropin(env)
  if (!existing) return false
  const doc = await readHosts(env)
  const blocks = splitBlocks(existing)
  let changed = false
  for (const [alias, text] of blocks) {
    const host = doc.hosts[alias]
    if (!host || host.managed === false) continue
    const fields = parseBlock(text)
    if (!fields.hostname) continue
    const next = await renderBlock(alias, fields, doc, env)
    if (next.replace(/\n+$/, '') !== text.replace(/\n+$/, '')) {
      blocks.set(alias, next)
      changed = true
    }
  }
  if (!changed) return false
  await copyFile(p.sshDropin, `${p.sshDropin}.bak`).catch(() => {})
  const header = '# 由 dsh-vps-manager 维护，手工改动可能被覆盖\n\n'
  await atomicWrite(p.sshDropin, header + [...blocks.values()].join('\n'), 0o600)
  return true
}

/** SSH 配置里每台机器原来手填的 ProxyJump（清单里没有 via 的老机器用它） */
export async function legacyProxyJumps(env = process.env) {
  const out = {}
  for (const [alias, text] of splitBlocks(await readDropin(env))) {
    const pj = parseBlock(text).proxyJump
    if (pj) out[alias] = pj
  }
  return out
}

export async function removeDropinHost(alias, env = process.env) {
  const p = paths(env)
  const existing = await readDropin(env)
  if (!existing) return false
  const blocks = splitBlocks(existing)
  if (!blocks.delete(alias)) return false
  const header = '# 由 dsh-vps-manager 维护，手工改动可能被覆盖\n\n'
  await atomicWrite(p.sshDropin, header + [...blocks.values()].join('\n'), 0o600)
  return true
}

/**
 * 在 ~/.ssh/config 最顶部加一行 Include（先备份）。
 * 放在第一个 Host / Match 之后就会变成条件包含，所以必须在最前面。
 */
export async function ensureInclude(env = process.env) {
  const p = paths(env)
  const text = (await exists(p.sshConfig)) ? await readFile(p.sshConfig, 'utf8') : ''
  if (text.split('\n').some((line) => line.trim().toLowerCase() === INCLUDE_LINE.toLowerCase())) {
    return { changed: false, backup: null }
  }
  let backup = null
  if (text) {
    backup = `${p.sshConfig}.dsh-bak`
    await copyFile(p.sshConfig, backup)
  }
  const next = `${INCLUDE_COMMENT}\n${INCLUDE_LINE}\n\n${text}`
  await mkdir(p.sshDir, { recursive: true, mode: 0o700 })
  await atomicWrite(p.sshConfig, next, 0o600)
  return { changed: true, backup }
}


/**
 * 修复「机器还在清单里，SSH 却不认识它」（实测）：设置页卸载时勾了「移除 SSH 连接配置」、
 * 没勾「删除插件数据」，之后又重装插件 —— 清单里的机器永远连不上，ssh 报「域名解析不了」。
 * 插件启动时检查一次：清单里有插件管理的机器、连接配置却不在了，就从卸载留下的备份恢复，
 * 并补回 ~/.ssh/config 顶部的 Include 行。备份里没有这些机器就不动。
 * @returns {{ repaired: string[] }} 做了什么（给日志看）
 */
export async function repairSshSetup(env = process.env) {
  const p = paths(env)
  const doc = await readHosts(env)
  const managed = Object.entries(doc.hosts).filter(([, h]) => h.managed !== false).map(([alias]) => alias)
  const repaired = []
  if (!managed.length) return { repaired }
  const backup = `${p.sshDropin}.uninstall-bak`
  if (!(await exists(p.sshDropin)) && (await exists(backup))) {
    const text = await readFile(backup, 'utf8')
    const defines = (alias) => text.split('\n').some((line) => {
      const m = /^\s*host\s+(.+)$/i.exec(line)
      return m ? m[1].trim().split(/\s+/).includes(alias) : false
    })
    if (managed.some(defines)) {
      await rename(backup, p.sshDropin)
      repaired.push(`从卸载时的备份恢复了 ${p.sshDropin}`)
    }
  }
  if (await exists(p.sshDropin)) {
    const include = await ensureInclude(env)
    if (include.changed) repaired.push(`在 ${p.sshConfig} 顶部补回了 Include 行`)
  }
  return { repaired }
}
