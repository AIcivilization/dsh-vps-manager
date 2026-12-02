// lib/uninstall.js — 设置页「卸载」
//
// 插件在三个地方留过东西，用户逐项勾选要清哪些：
//   服务器上：~/.cache/dsh-vps（任务目录、改文件前的备份、回收站）；authorized_keys 里插件专用钥匙的公钥
//             同一台服务器可能还被别的电脑上的插件管着：只撤销本机钥匙那一行；还有别的插件钥匙就不删共用目录
//   本机：~/.ssh/config 顶部的 Include 行 + ~/.ssh/config.d/dsh-vps.conf；专用钥匙；$DSH_HOME/vps-manager
//   插件本身：旧版 DSH Desktop 经宿主的 desktopPnpm 服务执行 `dsh plugin remove`；
//   DSH 官方桌面版和带插件管理器的 DSH 交给 pluginManager.removeBundle（界面在其他各项做完后单独请求，
//   因为它会当场把插件卸下、这个页面也随之消失）；都没有就给出命令让用户自己跑
//
// 顺序有讲究：服务器上的事必须先做——本机的连接配置和钥匙一删，就连不上服务器了。
// 插件本身放最后：它会把这些代码文件从磁盘上删掉，所以本文件只用顶部的静态 import，不做懒加载。

import { copyFile, readFile, rename, rm, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { atomicWrite, dshHome, dshPluginCommand, paths, readHosts } from './config.js'
import { runRemote } from './engine.js'
import { sshCloseMaster } from './ssh.js'
import { L } from './i18n.js'

export const PACKAGE_NAME = 'dsh-vps-manager'
const INCLUDE_LINE = 'include config.d/dsh-vps.conf'
const INCLUDE_COMMENT = '# added by dsh-vps-manager'

/** 卸载选项。default 只给能找回来的操作打勾 */
export const OPTIONS = [
  { id: 'plugin', group: 'plugin', default: true, label: '移除插件本身' },
  { id: 'remoteCache', group: 'remote', default: false, label: '清理服务器上的插件目录' },
  { id: 'revokeKey', group: 'remote', default: false, label: '撤销插件钥匙在服务器上的登录权限' },
  { id: 'sshConfig', group: 'local', default: true, label: '移除 SSH 连接配置' },
  { id: 'key', group: 'local', default: false, label: '删除插件专用钥匙' },
  { id: 'data', group: 'local', default: false, label: '删除插件数据' },
]

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

function hasIncludeLine(text) {
  return text.split('\n').some((line) => line.trim().toLowerCase() === INCLUDE_LINE)
}

/** 卸载前看一眼：哪些东西真的存在，界面只列存在的 */
export async function uninstallPreview({ env = process.env, desktop, pluginManager, profile } = {}) {
  const p = paths(env)
  const doc = await readHosts(env)
  const sshConfigText = (await exists(p.sshConfig)) ? await readFile(p.sshConfig, 'utf8') : ''
  return {
    packageName: PACKAGE_NAME,
    hosts: Object.keys(doc.hosts),
    present: {
      sshConfig: hasIncludeLine(sshConfigText) || (await exists(p.sshDropin)),
      key: await exists(p.defaultKey),
      data: await exists(p.base),
    },
    paths: { sshConfig: p.sshConfig, sshDropin: p.sshDropin, key: p.defaultKey, data: p.base },
    desktop: { canRemove: Boolean((desktop?.pnpm && desktop?.profileDir) || typeof pluginManager?.removeBundle === 'function'), canRestart: Boolean(desktop?.actions) },
    removeCommand: dshPluginCommand(`remove ${PACKAGE_NAME}`, profile),
  }
}

const REMOTE_CACHE_SCRIPT = [
  'D="$HOME/.cache/dsh-vps"',
  '[ -d "$D" ] || { echo "absent"; exit 0; }',
  // 有改动任务在跑就不删：删掉正在写日志的任务目录，任务结果就丢了
  'p=$(cat "$D/lock/pid" 2>/dev/null)',
  'if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "busy"; exit 0; fi',
  // 别的电脑上的插件也在管这台（authorized_keys 里还有别的插件钥匙）：任务记录、改文件前的备份、
  // 回收站都是大家共用的，不删
  'F="$HOME/.ssh/authorized_keys"',
  'if [ -f "$F" ]; then',
  '  n=$(grep -F " dsh-vps-manager" "$F" | grep -vF "${P_KEY:-__no_key__}" | wc -l | tr -d " ")',
  '  if [ "${n:-0}" -gt 0 ]; then echo "shared"; exit 0; fi',
  'fi',
  'rm -rf "$D" && echo "removed"',
].join('\n')

const REVOKE_SCRIPT = [
  'F="$HOME/.ssh/authorized_keys"',
  '[ -f "$F" ] || { echo "absent"; exit 0; }',
  'grep -qF "$P_KEY" "$F" || { echo "absent"; exit 0; }',
  // 先备份；用 cat > 写回，保留原文件的属主和权限
  'cp "$F" "$F.dsh-vps-bak" || exit 1',
  'grep -vF "$P_KEY" "$F.dsh-vps-bak" > "$F.dsh-vps-tmp" || true',
  'cat "$F.dsh-vps-tmp" > "$F" && rm -f "$F.dsh-vps-tmp" && echo "revoked"',
].join('\n')

async function remoteStep({ alias, body, params, specs, env, runner, signal }) {
  const res = await runRemote({ alias, body, params, specs, mode: 'read', withPrelude: false, timeoutMs: 30_000, env, runner, signal })
  return { res, word: String(res.stdout ?? '').trim().split('\n').pop() }
}

/**
 * 执行卸载。返回每一步的结果；一步失败不影响后面（除了明确依赖它的步骤）。
 * @param {object} o
 * @param {Record<string, boolean>} o.choices  选项 id → 是否执行
 * @param {{ pnpm?: object, actions?: object, profileDir?: string }} [o.desktop] DSH Desktop 宿主服务
 */
export async function runUninstall({ choices = {}, env = process.env, runner, signal, desktop, pluginManager, profile } = {}) {
  let removeVia = ''
  const p = paths(env)
  const doc = await readHosts(env)
  const aliases = Object.keys(doc.hosts)
  // 服务器上的几步按「先远后近」的顺序：经过跳板机的机器先做，跳板机最后。
  // 先撤销了跳板机上的钥匙，经过它的机器就再也连不上（Windows 不复用连接，实测碰到）。
  // 锁定了的跳板机插件进不了命令行，跳过并说明
  const jump = await import('./jump.js')
  const legacy = await (await import('./config.js')).legacyProxyJumps(env).catch(() => ({}))
  const depth = (alias) => {
    try {
      return jump.routeOf(doc, alias, { legacy }).length
    } catch {
      return 1
    }
  }
  const remoteAliases = aliases.filter((a) => !doc.hosts[a].lock).sort((a, b) => depth(b) - depth(a))
  const lockedAliases = aliases.filter((a) => doc.hosts[a].lock)
  const steps = []
  const step = (id, ok, text) => steps.push({ id, ok, text })

  // —— 服务器上（必须在删本机连接配置和钥匙之前）——
  // 本机插件钥匙的公钥主体：撤销时靠它找到服务器上属于这台电脑的那一行（别的电脑的钥匙不碰）
  const pub = (await exists(`${p.defaultKey}.pub`)) ? (await readFile(`${p.defaultKey}.pub`, 'utf8')).trim() : ''
  const keyBody = pub.split(/\s+/)[1] ?? ''
  const hasKey = /^[A-Za-z0-9+/=]{40,}$/.test(keyBody)
  const specs = [{ name: 'key', pattern: '[A-Za-z0-9+/=]{40,}', required: true }]
  for (const alias of (choices.remoteCache || choices.revokeKey) ? lockedAliases : []) {
    step(choices.revokeKey ? 'revokeKey' : 'remoteCache', false, L(`${alias}：跳板机已锁定，插件进不了它的命令行，没动。要撤销钥匙，自己登录它把带 dsh-vps-manager 备注的那一行删掉`, `${alias}: the jump host is locked and the plugin cannot open a shell on it, so it was left alone. To revoke the key, log in and delete the line commented dsh-vps-manager`))
  }
  if (choices.remoteCache) {
    for (const alias of remoteAliases) {
      const { res, word } = await remoteStep({
        alias, body: REMOTE_CACHE_SCRIPT, env, runner, signal, ...(hasKey ? { params: { key: keyBody }, specs } : {}),
      })
      if (!res.ok) step('remoteCache', false, L(`${alias}：连不上，没清（${res.hint ?? res.status}）`, `${alias}: unreachable, not cleaned up (${res.hint ?? res.status})`))
      else if (word === 'busy') step('remoteCache', false, L(`${alias}：有任务正在跑，没清。等任务结束后可以手动删 ~/.cache/dsh-vps`, `${alias}: a task is running, not cleaned up. Once it finishes you can delete ~/.cache/dsh-vps yourself`))
      else if (word === 'shared') step('remoteCache', true, L(`${alias}：别的电脑上的插件也在管这台服务器，~/.cache/dsh-vps 里的任务记录、备份和回收站是大家共用的，保留没删`, `${alias}: the plugin on another computer also manages this server, and the task records, backups and trash in ~/.cache/dsh-vps are shared, so it was kept`))
      else if (word === 'absent') step('remoteCache', true, L(`${alias}：服务器上没有插件目录`, `${alias}: no plugin folder on the server`))
      else step('remoteCache', true, L(`${alias}：已删除 ~/.cache/dsh-vps`, `${alias}: deleted ~/.cache/dsh-vps`))
    }
  }
  if (choices.revokeKey) {
    const body = keyBody
    if (!hasKey) {
      step('revokeKey', false, L('本机找不到插件专用钥匙的公钥，没法判断服务器上哪一行是它，没撤销', 'The public half of the plugin key is missing on this computer, so its line on the servers cannot be identified. Nothing was revoked'))
    } else {
      for (const alias of remoteAliases) {
        const { res, word } = await remoteStep({ alias, body: REVOKE_SCRIPT, params: { key: body }, specs, env, runner, signal })
        if (!res.ok) step('revokeKey', false, L(`${alias}：连不上，没撤销（${res.hint ?? res.status}）`, `${alias}: unreachable, not revoked (${res.hint ?? res.status})`))
        else if (word === 'revoked') step('revokeKey', true, L(`${alias}：已从 authorized_keys 删掉插件钥匙（原文件备份为 authorized_keys.dsh-vps-bak）`, `${alias}: removed the plugin key from authorized_keys (original backed up as authorized_keys.dsh-vps-bak)`))
        else step('revokeKey', true, L(`${alias}：服务器上没有登记这把钥匙`, `${alias}: this key is not registered on the server`))
      }
    }
  }

  // 断开复用连接：配置和钥匙马上要删，留着的主连接会让人误以为还连得上
  for (const alias of aliases) await sshCloseMaster(alias).catch(() => {})

  // —— 本机 ——
  if (choices.sshConfig) {
    try {
      const done = []
      if (await exists(p.sshConfig)) {
        const text = await readFile(p.sshConfig, 'utf8')
        if (hasIncludeLine(text)) {
          await copyFile(p.sshConfig, `${p.sshConfig}.dsh-uninstall-bak`)
          const lines = text.split('\n')
          const kept = lines.filter((line) => {
            const t = line.trim().toLowerCase()
            return t !== INCLUDE_LINE && t !== INCLUDE_COMMENT
          })
          // 插件加 Include 时在后面留了一个空行，去掉它，别让文件开头多出空行
          if (kept.length && kept[0].trim() === '' && lines[0].trim().toLowerCase() === INCLUDE_COMMENT) kept.shift()
          await atomicWrite(p.sshConfig, kept.join('\n'), 0o600)
          done.push(L(`去掉了 ${p.sshConfig} 里的 Include 行（原文件备份为 config.dsh-uninstall-bak）`, `Removed the Include line from ${p.sshConfig} (original backed up as config.dsh-uninstall-bak)`))
        }
      }
      if (await exists(p.sshDropin)) {
        await rename(p.sshDropin, `${p.sshDropin}.uninstall-bak`)
        done.push(L(`${p.sshDropin} 已改名为 dsh-vps.conf.uninstall-bak`, `Renamed ${p.sshDropin} to dsh-vps.conf.uninstall-bak`))
      }
      step('sshConfig', true, done.join(L('；', '; ')) || L('没有找到插件加的 SSH 配置', 'No SSH configuration added by the plugin was found'))
    } catch (error) {
      step('sshConfig', false, L(`移除 SSH 配置失败：${error.message}`, `Removing the SSH configuration failed: ${error.message}`))
    }
  }
  if (choices.key) {
    try {
      await rm(p.defaultKey, { force: true })
      await rm(`${p.defaultKey}.pub`, { force: true })
      step('key', true, L(`已删除 ${p.defaultKey} 和 .pub`, `Deleted ${p.defaultKey} and .pub`))
    } catch (error) {
      step('key', false, L(`删除钥匙失败：${error.message}`, `Deleting the key failed: ${error.message}`))
    }
  }
  if (choices.data) {
    // 只删插件自己的目录：路径必须正好是 $DSH_HOME/vps-manager
    const expected = join(dshHome(env), 'vps-manager')
    if (p.base !== expected || !p.base.endsWith(`${sep}vps-manager`)) {
      step('data', false, L(`数据目录路径异常（${p.base}），为安全起见没删`, `Unexpected data folder path (${p.base}); not deleted, to be safe`))
    } else {
      try {
        await rm(p.base, { recursive: true, force: true })
        step('data', true, L(`已删除 ${p.base}`, `Deleted ${p.base}`))
      } catch (error) {
        step('data', false, L(`删除数据失败：${error.message}`, `Deleting the data failed: ${error.message}`))
      }
    }
  }

  // —— 插件本身（最后做）——
  if (choices.plugin) {
    if (desktop?.pnpm && desktop?.profileDir) {
      try {
        const handle = desktop.pnpm.runPlugin(['remove', PACKAGE_NAME], desktop.profileDir, signal)
        let output = ''
        const collect = (chunk) => { output = (output + chunk.toString()).slice(-4000) }
        handle.stdout?.on?.('data', collect)
        handle.stderr?.on?.('data', collect)
        const outcome = await handle.done
        if (outcome?.exitCode === 0) step('plugin', true, L('插件已从 DSH 移除，重启 DSH 后生效', 'The plugin was removed from DSH; restart DSH to finish'))
        else step('plugin', false, L(`移除插件失败（退出码 ${outcome?.exitCode ?? '?'}）：${output.trim().split('\n').slice(-3).join(' ')}`, `Removing the plugin failed (exit code ${outcome?.exitCode ?? '?'}): ${output.trim().split('\n').slice(-3).join(' ')}`))
      } catch (error) {
        step('plugin', false, L(`移除插件失败：${error.message}`, `Removing the plugin failed: ${error.message}`))
      }
    } else if (typeof pluginManager?.removeBundle === 'function') {
      // 交给界面接着请求 uninstall/remove-plugin：先把这一批结果送回去，再让 DSH 卸下插件
      steps.push({ id: 'plugin', ok: true, pending: true, text: L('其他各项做完了，接着交给 DSH 移除插件本身…', 'Everything else is done; now asking DSH to remove the plugin itself…') })
      removeVia = 'manager'
    } else {
      const command = dshPluginCommand(`remove ${PACKAGE_NAME}`, profile)
      step('plugin', false, L(`这里没法直接移除插件。请完全退出 DSH，在终端执行：${command}，然后重新打开 DSH`, `The plugin cannot be removed from here. Quit DSH completely, run this in a terminal: ${command}, then reopen DSH`))
    }
  }

  return { ok: steps.every((s) => s.ok), steps, canRestart: Boolean(desktop?.actions), ...(removeVia ? { removeVia } : {}) }
}

/**
 * 用 DSH 的插件管理器移除插件本身（DSH 官方桌面版等）。它会先当场卸下插件（热重载），再跑 pnpm remove，
 * 所以放在卸载的最后、单独一个请求里做。DSH 不让移除时把原因说成人话，并给出可以自己运行的命令
 * @returns {{ ok: boolean, text: string }}
 */
export async function removePluginViaManager({ pluginManager, profile }) {
  const command = dshPluginCommand(`remove ${PACKAGE_NAME}`, profile)
  if (typeof pluginManager?.removeBundle !== 'function') {
    return { ok: false, text: L(`这里没法直接移除插件。请完全退出 DSH，在终端执行：${command}，然后重新打开 DSH`, `The plugin cannot be removed from here. Quit DSH completely, run this in a terminal: ${command}, then reopen DSH`) }
  }
  let result
  try {
    result = await pluginManager.removeBundle(PACKAGE_NAME)
  } catch (error) {
    return { ok: false, text: L(`移除插件失败：${error.message}。也可以完全退出 DSH 后在终端执行：${command}`, `Removing the plugin failed: ${error.message}. You can also quit DSH and run: ${command}`) }
  }
  if (result?.application === 'failed' || result?.application === 'cancelled' || result?.error) {
    const code = result?.error?.code ?? result?.application ?? 'failed'
    const reasons = {
      'stop-profile': () => L(`这个 DSH 不能在运行时移除插件：完全退出 DSH 后在终端执行 ${command}`, `This DSH cannot remove a plugin while running: quit DSH completely, then run ${command}`),
      'not-removable': () => L(`DSH 不让在这里移除这个插件（可能不是从插件市场或 dsh plugin add 装的）：完全退出 DSH 后在终端执行 ${command}`, `DSH does not allow removing this plugin here (it may not have been installed from the market or dsh plugin add): quit DSH completely, then run ${command}`),
      'bundle-in-use': () => L(`插件还没完全停下，没删干净：完全退出 DSH 再打开，再到这里卸载一次；或者完全退出 DSH 后在终端执行 ${command}`, `The plugin has not fully stopped, so it was not removed: quit DSH completely, reopen it and uninstall again here, or quit DSH and run ${command}`),
    }
    const detail = String(result?.error?.diagnostic ?? result?.packageResult?.output ?? '').trim().split('\n').slice(-3).join(' ').slice(-300)
    return { ok: false, text: reasons[code]?.() ?? L(`移除插件失败（${code}）${detail ? `：${detail}` : ''}。也可以完全退出 DSH 后在终端执行：${command}`, `Removing the plugin failed (${code})${detail ? `: ${detail}` : ''}. You can also quit DSH and run: ${command}`) }
  }
  return { ok: true, text: L('插件已从 DSH 移除，这个设置页会随之消失。完全退出 DSH 再打开就彻底干净了', 'The plugin has been removed from DSH, and this settings page will disappear with it. Quit DSH completely and reopen it for a clean start') }
}
