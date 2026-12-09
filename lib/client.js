/* global window, document, fetch, navigator, setTimeout, clearTimeout */
// lib/client.js — 界面（设计第三节）
//
// 手写单文件 bundle，没有构建链：供 DSH web 客户端的 ModuleLoader 注入。
// 三处挂载，全部是「对话解决不了的事」：
//   conversation.session.header.actions  VPS 开关（这个对话操作哪台机器）
//   conversation.composer.dock           只在有任务在跑 / 连不上 / 磁盘快满时冒一行；点开终端时放终端
//   settings.section                     设置 → VPS 管理（机器管理、添加机器、全局设置）
//
// 曾经还有左边栏图标 + 主视区面板（机器 / 应用商店 / 系统维护 / 任务），实测后整个删掉：
// 机器管理搬进设置页，其余（浏览菜谱、装、看任务）命令和 AI 都能做，而且更快更省。
//
// 界面只通过 /api-vps/* 路由调 host：它没有 Session 绑定，不能直接执行命令。
// 请求头带的 token 由 host 侧经 index tap 注入页面，跨站网页读不到。
//
// 硬约束：客户端崩了不能影响命令与 AI 工具，所以注册一律包在 try/catch 里。

window.__ModuleLoader__.load({
  id: 'dsh-vps-manager',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    // ——————————————————————— 界面语言：跟着 DSH ———————————————————————
    //
    // DSH 自带中文、英文，语言包还能再加；每种语言都声明「缺词时退回哪种」，最后都退到英文。
    // 插件的文字只有中英两份：沿着当前语言的退回链，先碰到中文用中文，否则用英文。
    // 当前语言从 DSH 的语言服务拿（切换时它会通知）；没有这个服务的老版本，看网页的 lang
    // （DSH 切语言时会改它）。都没有（测试环境）按中文。
    // 写法：L('中文', 'English')，两种文字挨着写。请求里带上当前语言，服务端的报错、提示也照它说
    let localeSvc = null
    let langCache = ''
    const langListeners = new Set()
    function resolveLang() {
      try {
        const snap = localeSvc?.getLocale?.()
        if (snap?.active) {
          const byId = new Map((snap.locales ?? []).map((l) => [String(l.id).toLowerCase(), l]))
          let id = String(snap.active).toLowerCase()
          for (let i = 0; i < 10 && id; i += 1) {
            if (id === 'zh' || id.startsWith('zh-')) return 'zh'
            if (id === 'en' || id.startsWith('en-')) return 'en'
            id = String(byId.get(id)?.fallback ?? '').toLowerCase()
          }
          return 'en'
        }
      } catch {
        // 语言服务出错就看网页
      }
      const page = typeof document === 'undefined' ? '' : document.documentElement?.lang || navigator?.language || ''
      if (!page) return 'zh'
      return /^zh/i.test(page) ? 'zh' : 'en'
    }
    function lang() {
      if (!langCache) langCache = resolveLang()
      return langCache
    }
    function langChanged() {
      const next = resolveLang()
      if (next === langCache) return
      langCache = next
      for (const fn of [...langListeners]) fn()
    }
    /** 中英两份文字，按当前语言挑一份 */
    function L(zh, en) {
      return lang() === 'zh' ? zh : en
    }
    /** 挂在每个插槽的根组件上：语言一换就整棵重画 */
    function useLang() {
      const [, bump] = useState(0)
      useEffect(() => {
        const fn = () => bump((v) => v + 1)
        langListeners.add(fn)
        return () => langListeners.delete(fn)
      }, [])
      return lang()
    }

    // ——————————————————————— 与 host 通信 ———————————————————————

    // 默认 2 分钟超时：卸载要在服务器上干活，单独给更长的时间。
    // 没有超时的话，接口万一不回应，按钮就一直转着「处理中…」，用户只能干等
    const API_TIMEOUT = 120_000

    /**
     * 页面里没有令牌或令牌对不上（DSH 重启过、插件热更新过、DSH 官方桌面版的首页不经过插件）：
     * 悄悄换一个新的，用户什么都不用做。先问插件自己的 /api-vps/token（同源、过 DSH 登录校验才给），
     * 老一点的插件没有这个接口就退回从首页读。都取不到才返回 false
     */
    let tokenFetch = null
    function refreshToken() {
      // 好几个请求同时发现令牌不对：只去换一次
      tokenFetch ??= (async () => {
        try {
          const res = await fetch('/api-vps/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', credentials: 'same-origin', cache: 'no-store' })
          const data = await res.json().catch(() => null)
          if (data?.ok && typeof data.token === 'string' && data.token) {
            window.__DSH_VPS_TOKEN__ = data.token
            return true
          }
        } catch {
          // 接着试首页
        }
        try {
          const res = await fetch(`${window.location.origin}/`, { credentials: 'same-origin', cache: 'no-store' })
          const m = /__DSH_VPS_TOKEN__=("[a-f0-9]{16,}")/.exec(await res.text())
          if (!m) return false
          window.__DSH_VPS_TOKEN__ = JSON.parse(m[1])
          return true
        } catch {
          return false
        }
      })().finally(() => {
        tokenFetch = null
      })
      return tokenFetch
    }

    async function api(path, body = {}, { timeoutMs = API_TIMEOUT, retried = false } = {}) {
      if (!window.__DSH_VPS_TOKEN__ && !retried) await refreshToken()
      let res
      try {
        res = await fetch(`/api-vps/${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-dsh-vps-token': window.__DSH_VPS_TOKEN__ || '',
            'x-dsh-vps-lang': lang(), // 服务端的报错、提示照界面的语言说
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        if (error?.name === 'TimeoutError') throw new Error(L(`等了 ${Math.round(timeoutMs / 1000)} 秒没有回应：可以再试一次，或刷新页面`, `No response after ${Math.round(timeoutMs / 1000)} seconds: try again, or reload the page`))
        throw new Error(L('连不上 DSH：看看 DSH 还开着吗，或刷新页面', 'Cannot reach DSH: check that DSH is still running, or reload the page'))
      }
      let data = null
      try {
        data = await res.json()
      } catch {
        throw new Error(res.status === 405
          ? L('这个功能在当前运行的插件里还没有：DSH 运行期间装的新版本要重启 DSH 才生效', 'The running plugin does not have this yet: a version installed while DSH was running takes effect after DSH restarts')
          : L(`服务返回异常（HTTP ${res.status}）`, `Unexpected response (HTTP ${res.status})`))
      }
      if (!data || data.ok !== true) {
        // 有的接口把业务上的失败原因放在 hint 里（测连通、查指纹、跑菜谱）：有就显示它，别只说「请求失败」
        const message = data?.error || data?.hint || L(`请求失败（HTTP ${res.status}）`, `Request failed (HTTP ${res.status})`)
        if (/token/i.test(message)) {
          // 先自己换新令牌再试一次，用户什么都不用做；换不到才请他刷新
          if (!retried && (await refreshToken())) return api(path, body, { timeoutMs, retried: true })
          throw new Error(L('令牌对不上了（DSH 重启过或页面开太久）：刷新页面再试', 'Token mismatch (DSH restarted, or the page has been open a long time): reload the page and try again'))
        }
        throw new Error(message)
      }
      return data
    }

    // 按钮在等接口时显示「处理中…（N 秒）」：数字在动，用户就知道还活着，不是卡死了。
    // 接口本身有超时（见 api），所以这个数字不会无限涨下去
    function useElapsed(active) {
      const [seconds, setSeconds] = useState(0)
      useEffect(() => {
        if (!active) {
          setSeconds(0)
          return undefined
        }
        const started = Date.now()
        const timer = setInterval(() => setSeconds(Math.round((Date.now() - started) / 1000)), 1000)
        return () => clearInterval(timer)
      }, [active])
      return seconds
    }

    /** 等待中的按钮文字：一秒以内不显示秒数，免得闪一下 */
    function waitingLabel(text, seconds) {
      return seconds > 1 ? L(`${text}（${seconds} 秒）`, `${text} (${seconds} s)`) : text
    }

    /**
     * 让输入框下方那一栏给我们单独一行。
     *
     * DSH 0.1.7 把插件插槽和它自己的用量显示放进同一个「居中、不换行」的 flex 行，
     * 终端面板被压成窄窄一条（用户实测）。插槽外层是 display:contents，CSS 选择器不好写，
     * 这里直接往上找真正排版的那一层：是横向 flex 就让它换行，并把我们排到最后、整行独占。
     * 纵向排列的老版本什么都不做。
     */
    function claimOwnRow(node) {
      try {
        if (!node?.parentElement) return
        let parent = node.parentElement
        while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement
        if (!parent) return
        const style = getComputedStyle(parent)
        if (!/flex$/.test(style.display) || !style.flexDirection.startsWith('row')) return
        if (style.flexWrap === 'nowrap') parent.style.flexWrap = 'wrap'
        // 这一栏本身没写宽度，又放在「纵向居中」的容器里，宽度跟着内容走；终端按这一栏的宽度适配，
        // 这一栏又按终端的宽度定 —— Windows 的滚动条占十几像素，每适配一次就窄一点，
        // 一路缩到只剩一半（用户实测）。让它铺满整行，宽度就有了固定的参照
        if (parent.style.width !== '100%') parent.style.width = '100%'
        node.style.flexBasis = '100%'
        node.style.order = '1'
      } catch {
        // 拿不到样式（测试环境）就算了
      }
    }

    /**
     * 插槽里每样东西都套一层整行容器：它不限宽，占满整行（claimOwnRow 给它 flex-basis 100%），
     * 里面的面板再按输入框的宽度居中。只给面板本身设 100% 不够——面板有最大宽度，
     * 那一行比输入框宽时，面板加上用量显示仍然放得下一行，照样挤在一起（实测）。
     */
    function dockRow(ref, child) {
      return h('div', {
        ref,
        'data-vps-dock': '',
        style: { width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', boxSizing: 'border-box' },
      }, child)
    }

    /** 挂在插槽里那几个根元素上：拿到 ref 的同时把上面那件事办了 */
    function useOwnRow() {
      const ref = useRef(null)
      useEffect(() => {
        claimOwnRow(ref.current)
      })
      return ref
    }

    function useAsync(fn, deps = []) {
      const [state, setState] = useState({ loading: true, data: null, error: '' })
      const run = useCallback(async () => {
        setState((s) => ({ ...s, loading: true, error: '' }))
        try {
          const data = await fn()
          setState({ loading: false, data, error: '' })
        } catch (error) {
          setState({ loading: false, data: null, error: error.message })
        }
      }, deps) // eslint-disable-line react-hooks/exhaustive-deps
      useEffect(() => {
        run()
      }, [run])
      return { ...state, reload: run }
    }

    // ——————————————————————— 样式 ———————————————————————

    // 跟随 DSH 主题：宿主暴露了 shadcn 那套（--popover / --card / --border）和
    // DSW 别名（--dsw-alias-*）。写死颜色会在浅色主题下变成黑块。
    // 边框分三级，设置页和终端面板同一套（DSH 自己的设置页也是这几级）：
    // divider 行与行之间的分隔、border 板块边框、field 填空框
    const T = {
      border: 'var(--dsw-alias-border-l3, rgba(127,127,127,0.24))',
      field: 'var(--dsw-alias-border-l4, rgba(127,127,127,0.32))',
      divider: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.18))',
      // 分段按钮：浅色凹槽 + 浮起的选中项（DSH 代码块语言切换用的那组颜色）
      segTrack: 'var(--dsw-alias-markdown-code-segment-unselected, rgba(127,127,127,0.12))',
      segOn: 'var(--dsw-alias-markdown-code-segment-selected, #fff)',
      text: 'var(--dsw-alias-label-primary, inherit)',
      secondary: 'var(--dsw-alias-label-secondary, inherit)',
      popover: 'var(--popover, var(--dsw-alias-bg-layer-1, rgba(30,30,34,0.985)))',
      popoverText: 'var(--popover-foreground, inherit)',
      layer: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.10))',
      danger: 'var(--dsw-alias-state-error-primary, #e5534b)',
      ok: 'var(--dsw-alias-state-success-primary, #2ea043)',
      accent: 'var(--primary, #3b82f6)',
    }
    const line = `0.5px solid ${T.border}`
    const fieldLine = `0.5px solid ${T.field}`
    const S = {
      root: { padding: 16, height: '100%', overflow: 'auto', fontSize: 13, lineHeight: 1.6 },
      h1: { fontSize: 16, fontWeight: 600, margin: '0 0 12px' },
      h2: { fontSize: 14, fontWeight: 600, margin: '18px 0 8px' },
      tabs: { display: 'flex', gap: 4, borderBottom: `0.5px solid ${T.divider}`, marginBottom: 14 },
      tab: (on) => ({
        padding: '6px 14px',
        cursor: 'pointer',
        borderBottom: on ? `2px solid ${T.accent}` : '2px solid transparent',
        opacity: on ? 1 : 0.65,
        fontWeight: on ? 600 : 400,
      }),
      card: { border: line, borderRadius: 8, padding: 12, marginBottom: 10 },
      row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      spread: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' },
      muted: { opacity: 0.6 },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
      },
      pre: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
        background: T.layer,
        borderRadius: 6,
        padding: 10,
        maxHeight: 320,
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
      },
      input: {
        boxSizing: 'border-box', // 宽 100% 时连内边距一起算，不然会戳出卡片
        border: fieldLine,
        borderRadius: 6,
        padding: '5px 8px',
        background: 'transparent',
        color: 'inherit',
        fontSize: 13,
        minWidth: 0,
      },
      btn: (kind, disabled) => ({
        border: kind === 'primary' ? `0.5px solid ${T.accent}` : line,
        background: kind === 'primary' ? T.accent : 'transparent',
        color: kind === 'primary' ? 'var(--primary-foreground, #fff)' : kind === 'danger' ? T.danger : 'inherit',
        borderRadius: 6,
        padding: '5px 12px',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        fontSize: 13,
      }),
      badge: (tone) => ({
        fontSize: 11,
        padding: '1px 7px',
        borderRadius: 10,
        border: line,
        color: tone === 'danger' ? T.danger : tone === 'ok' ? 'var(--dsw-alias-state-success-primary, #2ea043)' : 'inherit',
        opacity: tone ? 1 : 0.7,
        whiteSpace: 'nowrap',
      }),
      err: { border: `1px solid ${T.danger}`, color: T.danger, borderRadius: 6, padding: '8px 10px', marginBottom: 10 },
      note: { border: line, borderRadius: 6, padding: '8px 10px', marginBottom: 10, background: T.layer },
      label: { display: 'block', fontSize: 12, opacity: 0.75, marginBottom: 3 },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 10 },
    }

    /**
     * 分段按钮的样子（设置页「颜色方案」「断线后保留」、终端面板「终端 | 文件 | 状态」共用）：
     * 浅色凹槽里几个分开的按钮，选中的那个浮起来；不用整块蓝色，免得太抢眼
     * @param {{ track: string, on: string, edge: string, text: string, idle: string }} k 颜色
     */
    const seg = {
      track: (k, extra) => ({ display: 'inline-flex', alignItems: 'center', gap: 2, padding: 2, borderRadius: 8, background: k.track, flex: '0 0 auto', ...extra }),
      item: (k, on, { height = 24, padding = '0 11px', fontSize = 12.5 } = {}) => ({
        display: 'inline-flex', alignItems: 'center', gap: 5, height, padding, borderRadius: 6, border: 'none',
        fontSize, fontWeight: on ? 500 : 400, whiteSpace: 'nowrap', cursor: on ? 'default' : 'pointer',
        background: on ? k.on : 'transparent', color: on ? k.text : k.idle,
        boxShadow: on ? `0 0 0 0.5px ${k.edge}, 0 1px 2px rgba(0,0,0,0.08)` : 'none',
        transition: 'background .12s, color .12s',
      }),
      // 没选中的按钮：鼠标移上去字变深，看得出能点
      hover: (k, on) => (on ? {} : {
        onMouseEnter: (e) => { e.currentTarget.style.color = k.text },
        onMouseLeave: (e) => { e.currentTarget.style.color = k.idle },
      }),
    }

    // ——————————————————————— 基础组件 ———————————————————————

    const Btn = ({ kind, onClick, disabled, children, title }) =>
      h('button', { style: S.btn(kind, disabled), onClick, disabled, title, type: 'button' }, children)

    const Badge = ({ tone, children }) => h('span', { style: S.badge(tone) }, children)

    const ErrorBar = ({ error }) => (error ? h('div', { style: S.err }, error) : null)

    const Field = ({ label, hint, children }) =>
      h('div', null,
        h('label', { style: S.label }, label),
        children,
        hint ? h('div', { style: { ...S.muted, fontSize: 11, marginTop: 2 } }, hint) : null)

    const Input = ({ value, onChange, placeholder, type, disabled }) =>
      h('input', {
        style: { ...S.input, width: '100%' },
        value: value ?? '',
        placeholder,
        type: type || 'text',
        disabled,
        onChange: (e) => onChange(e.target.value),
      })

    const Select = ({ value, onChange, options, disabled }) =>
      h('select', {
        style: { ...S.input, width: '100%' },
        value: value ?? '',
        disabled,
        onChange: (e) => onChange(e.target.value),
      }, options.map((o) => h('option', { key: o.value, value: o.value }, o.label)))

    function Copyable({ text, label }) {
      const [copied, setCopied] = useState(false)
      return h('div', { style: { ...S.row, alignItems: 'flex-start' } },
        h('div', { style: { ...S.pre, flex: 1, margin: 0 } }, text),
        h(Btn, {
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(text)
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            } catch {
              setCopied(false)
            }
          },
        }, copied ? L('已复制', 'Copied') : (label || L('复制', 'Copy'))))
    }

    const CONFIRM_LABEL = { get careful() { return L('谨慎（改动要确认）', 'Careful (changes need confirmation)') }, get relaxed() { return L('放手（只有高危才问）', 'Relaxed (only dangerous ones ask)') }, get auto() { return L('全自动（都不问）', 'Fully automatic (never asks)') } }
    const PRIV_LABEL = { root: 'root', get sudo() { return L('免密 sudo', 'passwordless sudo') }, get none() { return L('仅只读', 'read-only') }, get unknown() { return L('未知', 'unknown') } }
    const dot = (reachable) => (reachable === true ? '🟢' : reachable === false ? '🔴' : '⚪')

    /** 轮询直到任务结束，过程中把日志回调出去 */
    async function waitTask(alias, taskId, onLog) {
      for (let i = 0; i < 600; i += 1) {
        const res = await api('tasks/status', { alias, taskId, tailBytes: 8000 })
        if (onLog) onLog(res.log || '')
        const state = res.task?.state ?? 'running'
        if (state !== 'running') return res.task ?? { state, exitCode: null }
        await new Promise((r) => setTimeout(r, 1500))
      }
      return { state: 'running', exitCode: null }
    }

    // ——————————————————————— 跳板机与代理 ———————————————————————
    // 设计见 工作流/dsh-vps-manager-跳板机与代理设计.md。跳板机就是登记过的机器；每台机器按顺序经过几台，
    // 只用 SSH 跳转（ProxyJump：钥匙留在本机、跳板机看不到内容）；代理只加在从这台电脑出去的第一段

    /** 一条链：本机 →（代理）→ 跳板机… → 这台。hops 是逐段检测的结果：通的标 ✓，坏的那段标红 */
    function RouteLine({ route, proxy, hops }) {
      const state = (alias) => hops?.find((x) => x.alias === alias)
      const chip = (text, st, key) => h('span', {
        key,
        style: {
          ...S.badge(st ? (st.ok ? 'ok' : 'danger') : null), fontSize: 12, padding: '2px 8px', opacity: 1,
        },
      }, st ? `${st.ok ? '✓' : '✗'} ${text}` : text)
      const arrow = (key) => h('span', { key, 'aria-hidden': 'true', style: { opacity: 0.45 } }, '→')
      const items = [chip(L('本机', 'This computer'), null, 'me')]
      if (proxy) items.push(arrow('ap'), chip(L(`代理 ${proxy}`, `proxy ${proxy}`), null, 'proxy'))
      for (const alias of route ?? []) items.push(arrow(`a-${alias}`), chip(alias, state(alias), alias))
      return h('div', { 'data-vps-route': '', style: { ...S.row, gap: 6 } }, ...items)
    }

    /** 经过的跳板机（按顺序）：上移、下移、去掉；从已登记的机器里加。老配置手填的那几跳标出来 */
    function ViaEditor({ value, onChange, machines, self, manualHops = [], disabled }) {
      const list = value ?? []
      const move = (i, d) => {
        const next = [...list]
        const [x] = next.splice(i, 1)
        next.splice(i + d, 0, x)
        onChange(next)
      }
      const choices = (machines ?? []).filter((m) => m.alias !== self && !list.includes(m.alias))
      const small = (off) => ({ ...S.btn(null, off), padding: '1px 8px', fontSize: 12 })
      return h('div', { 'data-vps-via': '' },
        list.length
          ? h('ol', { style: { margin: '0 0 8px', paddingInlineStart: 20 } }, list.map((hop, i) => {
            const m = (machines ?? []).find((x) => x.alias === hop)
            return h('li', { key: hop, style: { margin: '3px 0' } },
              h('div', { style: { ...S.row, gap: 8 } },
                h('span', { style: { fontWeight: 500 } }, hop),
                m?.note ? h('span', { style: S.muted }, m.note) : null,
                manualHops.includes(hop) ? h(Badge, null, L('手填的（建议登记成机器）', 'typed by hand (better register it)')) : null,
                m?.locked ? h(Badge, { tone: 'ok' }, L('已锁定', 'locked')) : null,
                h('span', { style: { flex: 1 } }),
                h('button', { type: 'button', style: small(disabled || i === 0), disabled: disabled || i === 0, 'aria-label': L(`${hop} 上移`, `Move ${hop} up`), onClick: () => move(i, -1) }, '↑'),
                h('button', { type: 'button', style: small(disabled || i === list.length - 1), disabled: disabled || i === list.length - 1, 'aria-label': L(`${hop} 下移`, `Move ${hop} down`), onClick: () => move(i, 1) }, '↓'),
                h('button', { type: 'button', style: small(disabled), disabled, 'aria-label': L(`去掉 ${hop}`, `Remove ${hop}`), onClick: () => onChange(list.filter((x) => x !== hop)) }, '✕')))
          }))
          : h('div', { style: { ...S.muted, fontSize: 12, marginBottom: 8 } }, L('直连，不经过跳板机', 'Direct, no jump hosts')),
        h('select', {
          style: { ...S.input, maxWidth: 320 },
          value: '',
          disabled: disabled || !choices.length,
          'aria-label': L('加一台跳板机', 'Add a jump host'),
          onChange: (e) => {
            if (e.target.value) onChange([...list, e.target.value])
          },
        },
        h('option', { value: '' }, choices.length ? L('+ 加一台跳板机（从已登记的机器里选）', '+ Add a jump host (from registered machines)') : L('没有别的已登记机器：先把跳板机作为一台机器添加进来', 'No other registered machines: add the jump host as a machine first')),
        choices.map((m) => h('option', { key: m.alias, value: m.alias }, m.note ? `${m.alias}（${m.note}）` : m.alias))))
    }

    /** 第一段走不走代理（只对直连的机器有意义） */
    function ProxyModeSelect({ value, onChange, global, disabled }) {
      const on = Boolean(global?.url)
      const follow = on
        ? (global.scope === 'marked' ? L(`跟全局（现在：不走，${global.url} 只给标了的机器）`, `Follow global (now: off; ${global.url} is only for marked machines)`) : L(`跟全局（现在：走 ${global.url}）`, `Follow global (now: via ${global.url})`))
        : L('跟全局（现在：没设代理）', 'Follow global (no proxy set)')
      return h(Select, {
        value: value || 'default',
        disabled,
        onChange,
        options: [
          { value: 'default', label: follow },
          { value: 'on', label: on ? L(`走代理 ${global.url}`, `Via proxy ${global.url}`) : L('走代理（先在设置页填代理地址）', 'Via proxy (set the proxy address on the settings page first)') },
          { value: 'off', label: L('不走代理，直连', 'No proxy, direct') },
        ],
      })
    }

    /** 逐段检测：哪一段通、哪一段坏、每段用的密钥交换是不是抗量子的 */
    function RouteCheck({ alias, route, proxy }) {
      const [busy, setBusy] = useState(false)
      const [res, setRes] = useState(null)
      const [error, setError] = useState('')
      const waited = useElapsed(busy)
      const run = async () => {
        setBusy(true)
        setError('')
        try {
          setRes(await api('host/route-check', { alias }, { timeoutMs: 180_000 }))
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy(false)
        }
      }
      const bad = res?.hops?.find((x) => !x.ok)
      return h('div', { 'data-vps-route-check': '' },
        h('div', { style: { ...S.spread, marginBottom: 6 } },
          h(RouteLine, { route: res?.route ?? route, proxy: res ? res.proxy : proxy, hops: res?.hops }),
          h(Btn, { onClick: run, disabled: busy }, busy ? waitingLabel(L('逐段检测中…', 'Checking each hop…'), waited) : L('逐段检测', 'Check each hop'))),
        h(ErrorBar, { error }),
        res ? h('div', { style: { fontSize: 12 } },
          res.hops.map((x) => h('div', { key: x.alias, style: { ...S.row, gap: 8, margin: '2px 0' } },
            h('span', { style: { color: x.ok ? T.ok : T.danger, fontWeight: 600 } }, x.ok ? '✓' : '✗'),
            h('span', { style: { fontWeight: 500 } }, x.alias),
            x.kex ? h('span', { style: { ...S.mono, opacity: 0.7 } }, x.kex) : null,
            x.pq === true ? h(Badge, { tone: 'ok' }, L('抗量子', 'post-quantum')) : null,
            x.pq === false ? h(Badge, null, L('不抗量子：两边 OpenSSH 升到 9.0 以上就会自动用上', 'not post-quantum: upgrading OpenSSH to 9.0+ on both ends turns it on')) : null,
            x.ok ? null : h('span', { style: { color: T.danger } }, x.hint ?? ''))),
          bad && res.hops.length < res.route.length
            ? h('div', { style: { ...S.muted, marginTop: 4 } }, L(`${bad.alias} 后面的几段没法测：先把它修好`, `The hops after ${bad.alias} could not be checked: fix it first`))
            : null)
          : null)
    }

    /** 锁定跳板机：插件钥匙在它上面只能转发到经过它的那几台、开不了 shell。解锁要用户自己在跳板机上执行一行命令 */
    function JumpLockCard({ alias, d, onChanged }) {
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [msg, setMsg] = useState('')
      const [info, setInfo] = useState(null)
      const [confirming, setConfirming] = useState(false)
      const waited = useElapsed(Boolean(busy))
      const locked = Boolean(d.host.lock)
      useEffect(() => {
        if (locked) api('jump/unlock-info', { alias }).then(setInfo).catch(() => {})
      }, [alias, locked])
      const lock = async () => {
        setBusy('lock')
        setError('')
        setMsg('')
        try {
          const res = await api('jump/lock', { alias }, { timeoutMs: 180_000 })
          setMsg(L(`已锁定：插件钥匙在 ${alias} 上只能转发到 ${res.targets.join('、')}`, `Locked: on ${alias} the plugin key may only forward to ${res.targets.join(', ')}`))
          setConfirming(false)
          onChanged?.()
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy('')
        }
      }
      const unlocked = async () => {
        setBusy('unlock')
        setError('')
        try {
          const res = await api('jump/unlocked', { alias }, { timeoutMs: 60_000 })
          if (res.unlocked) {
            setMsg(L('已解锁，插件又能管理这台了', 'Unlocked; the plugin can manage this machine again'))
            onChanged?.()
          } else setError(res.hint)
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy('')
        }
      }
      return h('div', { style: S.card, 'data-vps-jump-lock': '' },
        h('div', { style: S.h2 }, L('锁定：钥匙只能转发', 'Lock: the key may only forward')),
        h(ErrorBar, { error }),
        msg ? h('div', { style: S.note }, msg) : null,
        locked
          ? h('div', null,
            h('div', { style: { marginBottom: 8 } }, L(`已锁定（${String(d.host.lock.at).slice(0, 10)}）。插件钥匙在这台上只能转发到：`, `Locked (${String(d.host.lock.at).slice(0, 10)}). On this machine the plugin key may only forward to:`),
              h('span', { style: S.mono }, ` ${d.host.lock.targets.join('  ')}`)),
            h('div', { style: { ...S.muted, fontSize: 12, marginBottom: 6 } }, L('插件进不了它的命令行，所以解锁要你自己用别的办法（服务商的网页控制台、别的钥匙）登录这台，执行下面这条命令，然后点「我已经解锁了」。要经过它连新的机器，也要先解锁、加好之后再锁定。', 'The plugin cannot open a shell on it, so to unlock, log in some other way (the provider\'s web console, another key), run the command below, then click "I have unlocked it". To reach a new machine through it, unlock first, add it, then lock again.')),
            info?.command ? h(Copyable, { text: info.command }) : null,
            h('div', { style: { marginTop: 8 } }, h(Btn, { onClick: unlocked, disabled: Boolean(busy) }, busy === 'unlock' ? waitingLabel(L('检查中…', 'Checking…'), waited) : L('我已经解锁了', 'I have unlocked it'))))
          : h('div', null,
            h('div', { style: { fontSize: 12, lineHeight: 1.7, marginBottom: 8 } },
              L('把插件钥匙在这台上的那一行改成：只能转发到经过它的机器，不能执行任何命令。这台被人攻破、或者钥匙泄露，这把钥匙也只能用来转发到这几台，开不了 shell。', 'Change the plugin key\'s line on this machine so it may only forward to the machines that go through it and cannot run any command. If this machine is broken into or the key leaks, the key can only forward to those machines and cannot open a shell.'),
              h('br'),
              L('代价：之后插件就管理不了这台本身了（状态、终端、命令都用不了），解锁要你自己登录这台执行一行命令。改之前在服务器上设好了自动恢复：锁定后 2 分钟内插件连不上，就自动还原。', 'The cost: the plugin can no longer manage this machine itself (status, terminal and commands stop working), and unlocking needs you to log in and run one command. An automatic restore is set on the server first: if the plugin cannot connect within 2 minutes after locking, it is restored.')),
            d.nextHops?.length
              ? h('div', { style: { fontSize: 12, marginBottom: 8 } }, L(`会放行：${d.nextHops.join('、')}`, `Will allow: ${d.nextHops.join(', ')}`))
              : h('div', { style: { ...S.muted, fontSize: 12, marginBottom: 8 } }, L('还没有机器经过它：先在要连的机器上把它加成跳板机。', 'No machine goes through it yet: add it as a jump host on the machines you want to reach.')),
            confirming
              ? h('div', { style: S.row },
                h(Btn, { kind: 'danger', onClick: lock, disabled: Boolean(busy) }, busy === 'lock' ? waitingLabel(L('锁定中…', 'Locking…'), waited) : L('确认锁定', 'Confirm lock')),
                h(Btn, { onClick: () => setConfirming(false), disabled: Boolean(busy) }, L('取消', 'Cancel')))
              : h(Btn, { onClick: () => setConfirming(true), disabled: !d.host.jumpOnly || !d.nextHops?.length }, L('锁定…', 'Lock…')),
            d.host.jumpOnly ? null : h('div', { style: { ...S.muted, fontSize: 12, marginTop: 6 } }, L('先勾上上面的「只当跳板机」并保存。', 'Tick "Jump host only" above and save first.'))))
    }

    /** 设置页：连接代理（issue #9：ssh 不走系统代理）。一个地址给所有直连的机器，每台机器还能单独选 */
    function ProxySettingsCard() {
      const data = useAsync(() => api('proxy/get'), [])
      const [form, setForm] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [msg, setMsg] = useState('')
      const [authOpen, setAuthOpen] = useState(false)
      useEffect(() => {
        if (data.data) setForm({ url: data.data.proxy?.url ?? '', scope: data.data.proxy?.scope ?? 'all', username: '', password: '' })
      }, [data.data])
      if (!form) return null
      const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }))
      const act = (name, fn) => async () => {
        setBusy(name)
        setError('')
        setMsg('')
        try {
          await fn()
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy('')
        }
      }
      const save = act('save', async () => {
        const body = { settings: { proxy: { url: form.url.trim(), scope: form.scope } } }
        if (authOpen) body.proxyAuth = { username: form.username, password: form.password }
        const res = await api('settings/save', body)
        setForm((f) => ({ ...f, password: '' }))
        setMsg(res.settings.proxy.url ? L(`已保存：直连的机器${res.settings.proxy.scope === 'marked' ? '里标了「走代理」的' : ''}经 ${res.settings.proxy.url} 连接`, `Saved: direct machines${res.settings.proxy.scope === 'marked' ? ' marked "via proxy"' : ''} connect through ${res.settings.proxy.url}`) : L('已保存：不用代理', 'Saved: no proxy'))
        data.reload()
      })
      const detect = act('detect', async () => {
        const res = await api('proxy/detect')
        if (res.url) {
          setForm((f) => ({ ...f, url: res.url }))
          setMsg(L(`从系统设置读到 ${res.url}，确认后点「保存」`, `Found ${res.url} in the system settings; click "Save" to use it`))
        } else setMsg(L('系统设置里没有开代理。代理软件只开了 TUN（虚拟网卡）模式的，ssh 本来就会走代理，这里不用填', 'No proxy is turned on in the system settings. If your proxy app only uses TUN (virtual network card) mode, ssh already goes through it and nothing needs to be set here'))
      })
      const test = act('test', async () => {
        const res = await api('proxy/test', { url: form.url.trim() }, { timeoutMs: 30_000 })
        setMsg(res.ok ? L(`通了：经代理连到 github.com 的 SSH 端口，用了 ${res.ms} 毫秒`, `Works: reached github.com's SSH port through the proxy in ${res.ms} ms`) : '')
        if (!res.ok) setError(res.hint || L('不通', 'Not working'))
      })
      return h('div', { style: S.card, 'data-vps-proxy-settings': '' },
        h('div', { style: S.h2 }, L('连接代理', 'Connection proxy')),
        h('div', { style: { ...S.muted, fontSize: 12, marginBottom: 8, lineHeight: 1.6 } },
          L('ssh 不走「系统代理」：线路不通（比如移动网络连 RackNerd）时，在这里填本机代理软件的 SOCKS5 或 HTTP 端口。只用在从这台电脑出去的第一段，代理只看得到加密后的数据。代理软件开了 TUN（虚拟网卡）模式的，不用填。', 'ssh ignores the "system proxy". If the route is bad (for example RackNerd over mobile data), enter your local proxy app\'s SOCKS5 or HTTP port here. It is only used for the first hop out of this computer, and the proxy only sees encrypted data. Not needed if your proxy app uses TUN (virtual network card) mode.')),
        h(ErrorBar, { error }),
        msg ? h('div', { style: S.note }, msg) : null,
        h('div', { style: S.grid },
          h(Field, { label: L('代理地址', 'Proxy address'), hint: L('socks5h:// 让代理去解析域名（推荐）；也可以 socks5://、http://。留空 = 不用代理', 'socks5h:// lets the proxy resolve names (recommended); socks5:// and http:// also work. Empty = no proxy') },
            h(Input, { value: form.url, onChange: set('url'), placeholder: 'socks5h://127.0.0.1:7890' })),
          h(Field, { label: L('用在哪些机器', 'Used for') },
            h(Select, {
              value: form.scope,
              onChange: set('scope'),
              options: [
                { value: 'all', label: L('所有直连的机器（单台可以设成不走）', 'All direct machines (each can opt out)') },
                { value: 'marked', label: L('只给标了「走代理」的机器', 'Only machines marked "via proxy"') },
              ],
            }))),
        h('div', { style: { marginTop: 8 } },
          h('button', { type: 'button', style: { ...S.btn(null, false), border: 'none', padding: 0, opacity: 0.75 }, onClick: () => setAuthOpen((v) => !v) },
            `${authOpen ? '▾' : '▸'} ${L('代理要用户名密码？', 'Proxy needs a user name and password?')}${data.data?.proxyAuthSet ? L('（已填）', ' (set)') : ''}`)),
        authOpen
          ? h('div', { style: { ...S.grid, marginTop: 6 } },
            h(Field, { label: L('用户名', 'User name') }, h(Input, { value: form.username, onChange: set('username') })),
            h(Field, { label: L('密码', 'Password'), hint: L('单独存在本机（只有你能读），不进 SSH 配置和日志。两项都留空再保存 = 删掉', 'Stored separately on this computer (readable only by you), never in the SSH configuration or logs. Save both empty to delete') },
              h(Input, { value: form.password, onChange: set('password'), type: 'password' })))
          : null,
        h('div', { style: { ...S.row, marginTop: 10 } },
          h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, busy === 'save' ? L('保存中…', 'Saving…') : L('保存', 'Save')),
          h(Btn, { onClick: detect, disabled: Boolean(busy) }, L('从系统设置读取', 'Read from system settings')),
          h(Btn, { onClick: test, disabled: Boolean(busy) || !form.url.trim() }, busy === 'test' ? L('测试中…', 'Testing…') : L('测一下', 'Test'))))
    }

    // ——————————————————————— 单台机器的设置页 ———————————————————————

    function MachineSettings({ alias, onBack, onChanged }) {
      const detail = useAsync(() => api('host/detail', { alias }), [alias])
      const [form, setForm] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [msg, setMsg] = useState('')
      const [fingerprints, setFingerprints] = useState(null)
      const waited = useElapsed(Boolean(busy))
      const [keyInfo, setKeyInfo] = useState(null)
      const [basics, setBasics] = useState({ tz: '', swapMb: '', bbr: false, autoUpdates: false, fail2ban: false, tools: false })
      const [applying, setApplying] = useState(null)
      const [removing, setRemoving] = useState(false)

      useEffect(() => {
        if (!detail.data) return
        const d = detail.data
        setForm({
          alias: d.alias,
          hostname: d.resolved?.hostname ?? '',
          port: String(d.resolved?.port ?? 22),
          user: d.resolved?.user ?? '',
          via: d.via ?? [],
          jumpOnly: Boolean(d.host.jumpOnly),
          proxy: d.host.proxy ?? 'default',
          note: d.host.note ?? '',
          group: d.host.group ?? '',
          confirm: d.host.confirm ?? '',
          managed: d.managed,
        })
        const f = d.state?.facts ?? {}
        setBasics({
          tz: f.timezone ?? '',
          swapMb: Number(f.swap_total_mb || 0) > 0 ? String(f.swap_total_mb) : '',
          bbr: f.congestion === 'bbr',
          autoUpdates: f.auto_updates === '1',
          fail2ban: f.fail2ban === '1',
          tools: Number(f.tools_missing ?? 1) === 0,
        })
      }, [detail.data])

      if (detail.loading || !form) return h('div', { style: S.muted }, L('读取中…', 'Loading…'))
      if (detail.error) return h('div', null, h(ErrorBar, { error: detail.error }), h(Btn, { onClick: onBack }, L('返回', 'Back')))

      const d = detail.data
      const facts = d.state?.facts ?? {}
      const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }))

      const save = async (extra = {}) => {
        setBusy('save')
        setError('')
        setMsg('')
        try {
          const res = await api('host/save', {
            alias: form.alias,
            previousAlias: d.alias,
            hostname: form.hostname,
            port: Number(form.port) || 22,
            user: form.user,
            via: form.via,
            jumpOnly: form.jumpOnly,
            proxy: form.proxy,
            note: form.note,
            group: form.group,
            confirm: form.confirm || undefined,
            managed: true,
            ...extra,
          })
          setMsg(res.probe?.ok
            ? L('已保存，连接正常', 'Saved; the connection works')
            : L(`已保存，但连接测试没通过：${res.probe?.hint ?? '未知原因'}（可以稍后在这里重试）`, `Saved, but the connection test failed: ${res.probe?.hint ?? 'unknown reason'} (you can retry here later)`))
          detail.reload()
          onChanged?.()
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy('')
        }
      }

      const test = async () => {
        setBusy('test')
        setError('')
        setMsg('')
        try {
          const res = await api('host/test', { alias: d.alias })
          setMsg(res.ok ? L(`连接正常：${res.address}`, `Connection works: ${res.address}`) : L(`连不上：${res.hint}`, `Unreachable: ${res.hint}`))
          detail.reload()
          onChanged?.()
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy('')
        }
      }

      return h('div', null,
        h('div', { style: { ...S.spread, marginBottom: 12 } },
          h('div', { style: S.row },
            onBack ? h(Btn, { onClick: onBack }, L('← 返回', '← Back')) : null,
            h('span', { style: { fontSize: 15, fontWeight: 600 } }, `${d.alias}`),
            h(Badge, { tone: d.state?.reachable ? 'ok' : d.state?.reachable === false ? 'danger' : null },
              L(`${dot(d.state?.reachable)} ${d.state?.address || '未测'}`, `${dot(d.state?.reachable)} ${d.state?.address || 'not tested'}`)),
            h(Badge, null, PRIV_LABEL[facts.privilege] ?? L('权限未知', 'privilege unknown'))),
          h('div', { style: S.row },
            h(Btn, { onClick: test, disabled: busy === 'test' }, busy === 'test' ? waitingLabel(L('测试中…', 'Testing…'), waited) : L('测连通', 'Test connection')),
            h(Btn, { kind: 'primary', onClick: () => save(), disabled: busy === 'save' }, busy === 'save' ? waitingLabel(L('保存中…', 'Saving…'), waited) : L('保存', 'Save')))),

        h(ErrorBar, { error }),
        msg ? h('div', { style: S.note }, msg) : null,

        !form.managed
          ? h('div', { style: S.note },
              L(`这台机器的连接配置来自你自己的 ${d.sshConfigPath}，这里先只读。`, `This machine's connection settings come from your own ${d.sshConfigPath}, so they are read-only here.`),
              h('div', { style: { marginTop: 6 } },
                h(Btn, { onClick: () => save({ managed: true }) },
                  L('交给插件管理（把当前配置复制成插件自己的一份，你的原文件不动）', 'Let the plugin manage it (copies the current settings into the plugin\'s own file; your file is left alone)'))))
          : null,

        h('div', { style: S.card },
          h('div', { style: S.h2 }, L('基本', 'Basics')),
          h('div', { style: S.grid },
            h(Field, { label: L('别名', 'Alias'), hint: L('改名会同步更新 SSH 配置', 'Renaming also updates the SSH configuration') },
              h(Input, { value: form.alias, onChange: set('alias') })),
            h(Field, { label: L('备注', 'Note') }, h(Input, { value: form.note, onChange: set('note'), placeholder: L('香港，建站用', 'Hong Kong, web sites') })),
            h(Field, { label: L('分组', 'Group') }, h(Input, { value: form.group, onChange: set('group'), placeholder: L('生产 / 测试', 'production / testing') })))),

        h('div', { style: S.card },
          h('div', { style: S.h2 }, L('连接', 'Connection')),
          h('div', { style: S.grid },
            h(Field, { label: L('地址', 'Address') }, h(Input, { value: form.hostname, onChange: set('hostname'), disabled: !form.managed })),
            h(Field, { label: L('端口', 'Port') }, h(Input, { value: form.port, onChange: set('port'), disabled: !form.managed })),
            h(Field, { label: L('用户名', 'User') }, h(Input, { value: form.user, onChange: set('user'), disabled: !form.managed }))),
          h('div', { style: { ...S.muted, marginTop: 8, fontSize: 12 } },
            L(`钥匙：${(d.resolved?.identityFiles ?? []).join('、') || '按 SSH 默认'}`, `Key: ${(d.resolved?.identityFiles ?? []).join(', ') || 'SSH default'}`))),

        h('div', { style: S.card, 'data-vps-route-card': '' },
          h('div', { style: S.h2 }, L('怎么连到它：跳板机与代理', 'How to reach it: jump hosts and proxy')),
          h(RouteCheck, { alias: d.alias, route: d.route, proxy: d.proxy?.effective }),
          h('div', { style: { ...S.muted, fontSize: 12, margin: '8px 0 10px', lineHeight: 1.6 } },
            L('用 SSH 跳转（ProxyJump）：这台电脑和每一台各自握手加密，跳板机只转发加密后的数据，看不到内容，也拿不到你的钥匙。改完点上面的「保存」。', 'Uses SSH jumping (ProxyJump): this computer does its own encrypted handshake with every machine, so jump hosts only relay encrypted data and never see the content or your key. Click "Save" above after changing.')),
          h(Field, { label: L('经过的跳板机（按顺序）', 'Jump hosts, in order') },
            h(ViaEditor, { value: form.via, onChange: set('via'), machines: d.machines, self: d.alias, manualHops: d.manualHops, disabled: !form.managed })),
          form.via.length
            ? h('div', { style: { ...S.muted, fontSize: 12, marginTop: 8 } }, L(`第一段（这台电脑 → ${form.via[0]}）走不走代理，在 ${form.via[0]} 的设置里定`, `Whether the first hop (this computer → ${form.via[0]}) uses the proxy is set on ${form.via[0]}`))
            : h('div', { style: { marginTop: 10, maxWidth: 420 } },
              h(Field, { label: L('从这台电脑出去走不走代理', 'Use the proxy out of this computer') },
                h(ProxyModeSelect, { value: form.proxy, onChange: set('proxy'), global: d.proxy?.global, disabled: !form.managed }))),
          h('label', { style: { ...S.row, marginTop: 10, gap: 6 } },
            h('input', { type: 'checkbox', checked: form.jumpOnly, onChange: (e) => setForm((f) => ({ ...f, jumpOnly: e.target.checked })) }),
            h('span', null, L('只当跳板机（不出现在对话头部的编号方块里）', 'Jump host only (not shown among the numbered squares in conversations)'))),
          d.dependents?.length
            ? h('div', { style: { ...S.muted, fontSize: 12, marginTop: 6 } }, L(`${d.dependents.join('、')} 经过这台连接`, `${d.dependents.join(', ')} connect through this machine`))
            : null),

        form.jumpOnly || d.host.lock ? h(JumpLockCard, { alias: d.alias, d, onChanged: () => { detail.reload(); onChanged?.() } }) : null,

        h('div', { style: S.card },
          h('div', { style: S.h2 }, L('钥匙与免密登录', 'Key and passwordless login')),
          h('div', { style: S.row },
            h(Btn, {
              onClick: async () => {
                setBusy('key')
                setError('')
                try {
                  setKeyInfo(await api('onboarding/commands', {
                    hostname: form.hostname,
                    port: Number(form.port) || 22,
                    user: form.user,
                  }))
                } catch (e) {
                  setError(e.message)
                } finally {
                  setBusy('')
                }
              },
              disabled: busy === 'key',
            }, keyInfo ? L('刷新', 'Refresh') : L('显示公钥与放置命令', 'Show the public key and placement commands')),
            keyInfo ? h('span', { style: { ...S.muted, fontSize: 12 } }, keyInfo.fingerprint) : null),
          keyInfo ? h('div', { style: { marginTop: 10 } },
            !form.managed
              ? h('div', { style: S.note }, L('这台机器的连接配置还不归插件管，插件专用钥匙不会被自动使用。放完公钥后记得点上面的「交给插件管理」。', 'The plugin does not manage this machine\'s connection settings yet, so its dedicated key will not be used automatically. After placing the public key, click "Let the plugin manage it" above.'))
              : null,
            h('div', { style: S.label }, L('A. 复制公钥，贴到服务商后台的「SSH 密钥」', 'A. Copy the public key and paste it into "SSH keys" in your provider\'s console')),
            h(Copyable, { text: keyInfo.pubkey, label: L('复制公钥', 'Copy public key') }),
            h('div', { style: { ...S.label, marginTop: 10 } }, L('B. 已经能登录服务器：粘贴这一行执行', 'B. If you can already log in to the server: paste and run this line')),
            h(Copyable, { text: keyInfo.authorizedKeys, label: L('复制命令', 'Copy command') }),
            h('div', { style: { ...S.label, marginTop: 10 } }, L('C. 只有密码：在终端里执行，密码你自己输', 'C. Password only: run this in a terminal and type the password yourself')),
            h(Copyable, { text: keyInfo.sshCopyId, label: L('复制命令', 'Copy command') }),
            h('div', { style: { marginTop: 8 } },
              h(Btn, {
                onClick: async () => {
                  setError('')
                  try {
                    const r = await api('onboarding/open-terminal', {
                      hostname: form.hostname,
                      port: Number(form.port) || 22,
                      user: form.user,
                    })
                    if (!r.opened) setError(r.hint || L('没能自动打开终端，请复制上面的命令自己执行', 'Could not open a terminal automatically. Copy the command above and run it yourself'))
                    else setMsg(L('已打开终端：输完密码后回到这里点「测连通」', 'A terminal is open: after entering the password, come back and click "Test connection"'))
                  } catch (e) {
                    setError(e.message)
                  }
                },
              }, L('在终端中打开', 'Open in a terminal')))) : null),

        h('div', { style: S.card },
          h('div', { style: S.h2 }, L('安全', 'Safety')),
          h(Field, { label: L('确认档位', 'Confirmation level'), hint: L('留空 = 跟随分组或全局设置', 'Empty = follow the group or global setting') },
            h(Select, {
              value: form.confirm,
              onChange: set('confirm'),
              options: [
                { value: '', label: L('跟随分组 / 全局', 'Follow group / global') },
                { value: 'careful', label: CONFIRM_LABEL.careful },
                { value: 'relaxed', label: CONFIRM_LABEL.relaxed },
                { value: 'auto', label: CONFIRM_LABEL.auto },
              ],
            })),
          h('div', { style: { ...S.row, marginTop: 10 } },
            h(Btn, {
              onClick: async () => {
                setBusy('fp')
                try {
                  const res = await api('host/fingerprint', { hostname: form.hostname, port: Number(form.port) || 22 })
                  setFingerprints(res.fingerprints ?? [])
                } catch (e) {
                  setError(e.message)
                } finally {
                  setBusy('')
                }
              },
              disabled: busy === 'fp',
            }, L('查看服务器指纹', 'Show server fingerprint')),
            h(Btn, {
              kind: 'danger',
              onClick: async () => {
                if (!window.confirm(L('重置指纹后，下次连接会重新记录。只有在确认服务器刚重装过时才这么做。', 'After a reset, the next connection records the fingerprint again. Only do this if you know the server was just reinstalled.'))) return
                try {
                  await api('host/reset-key', { hostname: form.hostname, port: Number(form.port) || 22 })
                  setMsg(L('已清除本机记录的该服务器指纹', 'The fingerprint stored on this computer for this server was cleared'))
                } catch (e) {
                  setError(e.message)
                }
              },
            }, L('重置指纹', 'Reset fingerprint'))),
          fingerprints ? h('div', { style: { ...S.pre, marginTop: 8 } }, fingerprints.join('\n') || L('没取到', 'not available')) : null),

        h('div', { style: S.card },
          h('div', { style: S.h2 }, L('基础配置', 'Basics')),
          h('div', { style: S.muted }, L('填好目标状态，保存时只执行和当前不一样的那几项。取消勾选不会卸载已装的东西。', 'Fill in the state you want; saving runs only the items that differ from now. Unticking does not uninstall anything.')),
          h('div', { style: { ...S.grid, marginTop: 10 } },
            h(Field, { label: L('时区', 'Timezone'), hint: L(`当前：${facts.timezone || '未知'}`, `Now: ${facts.timezone || 'unknown'}`) },
              h(Input, { value: basics.tz, onChange: (v) => setBasics({ ...basics, tz: v }), placeholder: 'Asia/Shanghai' })),
            h(Field, {
              label: L('虚拟内存 swap（MB）', 'Swap (MB)'),
              hint: Number(facts.swap_total_mb || 0) > 0
                ? L(`已有 ${facts.swap_total_mb} MB，改大小要手工操作`, `${facts.swap_total_mb} MB already; changing the size has to be done by hand`)
                : L('当前没有 swap，填个数字就会创建', 'No swap yet; enter a number to create it'),
            },
              h(Input, {
                value: basics.swapMb,
                onChange: (v) => setBasics({ ...basics, swapMb: v }),
                disabled: Number(facts.swap_total_mb || 0) > 0,
                placeholder: '2048',
              }))),
          h('div', { style: { marginTop: 10 } },
            [
              ['bbr', L(`开启 BBR 拥塞控制（当前：${facts.congestion || '未知'}）`, `Turn on BBR congestion control (now: ${facts.congestion || 'unknown'})`)],
              ['autoUpdates', L(`自动安装安全更新（当前：${facts.auto_updates === '1' ? '已开' : '未开'}）`, `Install security updates automatically (now: ${facts.auto_updates === '1' ? 'on' : 'off'})`)],
              ['fail2ban', L(`装 fail2ban 挡爆破（当前：${facts.fail2ban === '1' ? '已装并在跑' : '没装'}）`, `Install fail2ban against brute force (now: ${facts.fail2ban === '1' ? 'installed and running' : 'not installed'})`)],
              ['tools', L(`补齐常用命令行工具（当前缺 ${facts.tools_missing ?? '?'} 个）`, `Install the missing common CLI tools (${facts.tools_missing ?? '?'} missing)`)],
            ].map(([key, text]) => h('label', { key, style: { ...S.row, marginBottom: 4 } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(basics[key]),
                onChange: (e) => setBasics({ ...basics, [key]: e.target.checked }),
              }),
              h('span', null, text)))),
          h('div', { style: { ...S.row, marginTop: 10 } },
            h(Btn, {
              kind: 'primary',
              disabled: Boolean(applying),
              onClick: async () => {
                const steps = []
                if (basics.tz && basics.tz !== facts.timezone) {
                  steps.push({ id: 'set-timezone', params: { tz: basics.tz }, name: L(`设置时区为 ${basics.tz}`, `Set the timezone to ${basics.tz}`) })
                }
                if (Number(basics.swapMb) > 0 && Number(facts.swap_total_mb || 0) === 0) {
                  steps.push({ id: 'setup-swap', params: { size_mb: String(Number(basics.swapMb)) }, name: L(`创建 ${basics.swapMb} MB 虚拟内存`, `Create ${basics.swapMb} MB of swap`) })
                }
                if (basics.bbr && facts.congestion !== 'bbr') steps.push({ id: 'enable-bbr', name: L('开启 BBR', 'Turn on BBR') })
                if (basics.autoUpdates && facts.auto_updates !== '1') steps.push({ id: 'auto-security-updates', name: L('打开自动安全更新', 'Turn on automatic security updates') })
                if (basics.fail2ban && facts.fail2ban !== '1') steps.push({ id: 'install-fail2ban', name: L('安装 fail2ban', 'Install fail2ban') })
                if (basics.tools && Number(facts.tools_missing || 0) > 0) steps.push({ id: 'install-tools', name: L('补齐常用命令行工具', 'Install the missing CLI tools') })

                if (!steps.length) {
                  setMsg(L('当前状态已经和你填的一致，没有要执行的项', 'The machine already matches what you filled in; nothing to run'))
                  return
                }
                setError('')
                setMsg('')
                const state = steps.map((x) => ({ ...x, state: 'pending' }))
                setApplying({ steps: state, log: '' })
                for (let i = 0; i < state.length; i += 1) {
                  state[i].state = 'running'
                  setApplying({ steps: [...state], log: '' })
                  try {
                    const res = await api('recipes/run', { id: state[i].id, alias: d.alias, params: state[i].params ?? {}, waitSeconds: 0 })
                    if (res.taskId) {
                      const task = await waitTask(d.alias, res.taskId, (log) => setApplying((a) => ({ ...a, log })))
                      state[i].state = task.exitCode === 0 ? 'done' : 'failed'
                      state[i].hint = task.exitCode === 0 ? '' : L(`退出码 ${task.exitCode}`, `exit code ${task.exitCode}`)
                      if (task.exitCode === 0) {
                        const v = await api('recipes/verify', { id: state[i].id, alias: d.alias }).catch(() => null)
                        if (v && !v.ok) {
                          state[i].state = 'failed'
                          state[i].hint = L('验证没通过', 'verification failed')
                        }
                      }
                    } else {
                      state[i].state = res.ok ? 'done' : 'failed'
                      state[i].hint = res.hint ?? ''
                    }
                  } catch (e) {
                    state[i].state = 'failed'
                    state[i].hint = e.message
                  }
                  setApplying({ steps: [...state], log: '' })
                  if (state[i].state === 'failed') break
                }
                await api('host/test', { alias: d.alias }).catch(() => {})
                detail.reload()
                onChanged?.()
                setMsg(state.every((x) => x.state === 'done') ? L('全部执行完成', 'All done') : L('有项目没成功，展开看日志', 'Some items failed; expand to see the log'))
              },
            }, applying ? L('执行中…', 'Running…') : L('保存并应用', 'Save and apply')),
            h('span', { style: S.muted }, L('只执行有差异的项；每项都是远端任务，断线也会跑完', 'Only items that differ run; each is a remote task that finishes even if the connection drops'))),
          applying ? h('div', { style: { marginTop: 10 } },
            applying.steps.map((st) => h('div', { key: st.id, style: { ...S.row, padding: '2px 0' } },
              h(Badge, { tone: st.state === 'done' ? 'ok' : st.state === 'failed' ? 'danger' : null },
                { pending: L('等待', 'Waiting'), running: L('执行中', 'Running'), done: L('完成', 'Done'), failed: L('失败', 'Failed') }[st.state]),
              h('span', null, st.name),
              st.hint ? h('span', { style: S.muted }, st.hint) : null)),
            applying.log ? h('div', { style: { ...S.pre, marginTop: 6, maxHeight: 200 } }, applying.log) : null) : null),

        h('div', { style: S.card },
          h('div', { style: S.h2 }, L('状态', 'State')),
          h('div', { style: S.grid },
            h('div', null, h('div', { style: S.label }, L('系统', 'OS')), `${facts.os_id ?? '?'} ${facts.os_ver ?? ''}`),
            h('div', null, h('div', { style: S.label }, 'init'), facts.init ?? '?'),
            h('div', null, h('div', { style: S.label }, L('包管理', 'Packages')), facts.pkg ?? '?'),
            h('div', null, h('div', { style: S.label }, 'CPU'), L(`${facts.cpu ?? '?'} 核`, `${facts.cpu ?? '?'} cores`)),
            h('div', null, h('div', { style: S.label }, L('内存', 'Memory')), `${facts.mem_used_mb ?? '?'} / ${facts.mem_total_mb ?? '?'} MB`),
            h('div', null, h('div', { style: S.label }, L('磁盘', 'Disk')), `${facts.disk_used_mb ?? '?'} / ${facts.disk_total_mb ?? '?'} MB ${facts.disk_pct ?? ''}`)),
          h('div', { style: { ...S.muted, fontSize: 12, marginTop: 8 } },
            d.state?.lastSeen ? L(`上次体检：${new Date(d.state.lastSeen).toLocaleString()}`, `Last health check: ${new Date(d.state.lastSeen).toLocaleString()}`) : L('还没体检过', 'No health check yet'))),

        h('div', { style: { ...S.card, borderColor: 'rgba(229,83,75,0.5)' } },
          h('div', { style: { ...S.h2, color: T.danger } }, L('危险区', 'Danger zone')),
          !removing
            ? h(Btn, { kind: 'danger', onClick: () => setRemoving(true) }, L('移除这台机器', 'Remove this machine'))
            : h('div', null,
                h('div', { style: { marginBottom: 8 } }, L('移除后插件不再管理它。钥匙文件永远不会被删除。', 'After removal the plugin no longer manages it. Key files are never deleted.')),
                h('div', { style: S.row },
                  h(Btn, {
                    kind: 'danger',
                    onClick: async () => {
                      try {
                        await api('host/remove', { alias: d.alias, removeSshBlock: false })
                        onChanged?.()
                        onBack?.()
                      } catch (e) {
                        setError(e.message)
                      }
                    },
                  }, L('只从插件移除（保留 SSH 配置）', 'Remove from the plugin only (keep the SSH configuration)')),
                  h(Btn, {
                    kind: 'danger',
                    onClick: async () => {
                      try {
                        await api('host/remove', { alias: d.alias, removeSshBlock: true, removeKnownHost: true })
                        onChanged?.()
                        onBack?.()
                      } catch (e) {
                        setError(e.message)
                      }
                    },
                  }, L('同时删除插件写的 SSH 配置与指纹', 'Also delete the SSH configuration and fingerprint the plugin wrote')),
                  h(Btn, { onClick: () => setRemoving(false) }, L('取消', 'Cancel'))))))
    }

    // ——————————————————————— 添加机器（一页表单）———————————————————————
    // 照 WPN 那种一目了然的写法（用户定的）：地址、端口、用户名、密码填完，点「保存并连接」。
    // 密码只用这一次：插件拿它登录一次，把专用钥匙的公钥放上去，之后一律用钥匙；密码不保存。
    // 服务器关掉了密码登录的，展开「没有密码？」，用原来的几种办法放公钥。

    function autoAliasOf(hostname) {
      const base = String(hostname ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
      return base || 'vps'
    }

    // 别名会写进 SSH 配置的 Host 行，也用在 /vps-use 后面：只收英文字母、数字和 . _ -
    const ALIAS_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

    /** 别名哪里不行；没问题返回空串。中文名字（洛杉矶、香港）引导到备注里 */
    function aliasProblem(alias) {
      const a = String(alias ?? '').trim()
      if (!a || ALIAS_OK.test(a)) return ''
      if (/[^\x00-\x7f]/.test(a)) return L(`别名只能用英文字母、数字和 - _ .（它会写进 SSH 配置）。「${a}」这样的中文名字写到备注里，别名留空会自动起一个`, `An alias may only use letters, digits and - _ . (it goes into the SSH configuration). Put a name like "${a}" in the note; leave the alias empty and one is picked for you`)
      return L('别名只能用英文字母、数字和 - _ .，而且要以字母或数字开头', 'An alias may only use letters, digits and - _ ., and must start with a letter or digit')
    }

    /** ssh-keygen -l 的输出里挑一个给人看：优先 ED25519 */
    function pickFingerprint(lines) {
      const list = (lines ?? []).map((l) => ({
        fp: /SHA256:\S+/.exec(l)?.[0] ?? '',
        type: /\(([A-Z0-9-]+)\)\s*$/.exec(l)?.[1] ?? '',
      })).filter((x) => x.fp)
      return list.find((x) => x.type === 'ED25519') ?? list[0] ?? null
    }

    function AddWizard({ onDone, onCancel }) {
      const [form, setForm] = useState({ hostname: '', port: '22', user: 'root', password: '', alias: '', note: '', group: '', via: [], proxy: 'default', jumpOnly: false })
      // 「经过跳板机 / 代理」默认收起；展开时才读已登记的机器和全局代理
      const [routeOpen, setRouteOpen] = useState(false)
      const [routeData, setRouteData] = useState(null)
      useEffect(() => {
        if (!routeOpen || routeData) return
        Promise.all([api('overview'), api('proxy/get')])
          .then(([o, p]) => setRouteData({ machines: (o.hosts ?? []).map((x) => ({ alias: x.alias, note: x.note, jumpOnly: x.jumpOnly, locked: x.locked })), proxy: p.proxy }))
          .catch((e) => setError(e.message))
      }, [routeOpen]) // eslint-disable-line react-hooks/exhaustive-deps
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [result, setResult] = useState(null)
      const [manual, setManual] = useState(false)
      const [key, setKey] = useState(null)
      const [cmds, setCmds] = useState(null)
      const [hostKeyChanged, setHostKeyChanged] = useState(false)
      const waited = useElapsed(busy)
      const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }))
      const target = () => ({ hostname: form.hostname.trim(), port: Number(form.port) || 22, user: form.user.trim() || 'root' })

      // 展开「没有密码？」时才准备钥匙和命令
      async function loadManual() {
        try {
          const k = key ?? await api('onboarding/key', { create: true })
          setKey(k)
          if (form.hostname.trim()) setCmds(await api('onboarding/commands', target()))
        } catch (e) {
          setError(e.message)
        }
      }
      useEffect(() => {
        if (manual) loadManual()
      }, [manual, form.hostname, form.port, form.user]) // eslint-disable-line react-hooks/exhaustive-deps

      async function connect({ withPassword = true } = {}) {
        setError('')
        setHostKeyChanged(false)
        if (!form.hostname.trim()) return setError(L('先填服务器地址', 'Enter the server address first'))
        const aliasErr = aliasProblem(form.alias)
        if (aliasErr) return setError(aliasErr)
        if (withPassword && !form.password) return setError(L('填上服务器的登录密码。服务器只允许密钥登录的，展开下面的「没有密码？」', 'Enter the server\'s login password. If the server only allows key login, expand "No password?" below'))
        setBusy(true)
        try {
          const res = await api('onboarding/connect', {
            ...target(),
            password: withPassword ? form.password : '',
            alias: form.alias.trim(),
            note: form.note.trim(),
            group: form.group.trim(),
            via: form.via,
            proxy: form.proxy,
            jumpOnly: form.jumpOnly,
          }, { timeoutMs: 120_000 })
          setForm((f) => ({ ...f, password: '' })) // 密码用过就从页面上清掉
          if (res.connected || (res.alias && res.stage !== 'password')) {
            setResult(res)
            onDone?.(res.alias, res)
            return undefined
          }
          if (res.reason === 'password_disabled') setManual(true)
          if (res.reason === 'host_key_changed') setHostKeyChanged(true)
          setError(res.hint || L('没连上', 'Not connected'))
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy(false)
        }
        return undefined
      }

      async function resetKey() {
        try {
          await api('host/reset-key', target())
          setHostKeyChanged(false)
          setError(L('已经忘掉旧指纹。确认服务器刚重装过系统，再点一次「保存并连接」', 'The old fingerprint is forgotten. If the server was just reinstalled, click "Save and connect" again'))
        } catch (e) {
          setError(e.message)
        }
      }

      const grid2 = { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px 14px' }
      const section = (text) => h('div', { style: { fontSize: 14, fontWeight: 600, margin: '18px 0 10px' } }, text)
      const hint = { ...S.muted, fontSize: 12, marginTop: 4, lineHeight: 1.5 }

      // —— 连上了 ——
      if (result) {
        const fp = pickFingerprint(result.fingerprints)
        const f = result.probe?.facts ?? {}
        return h('div', null,
          h('div', { style: { fontSize: 16, fontWeight: 600, marginBottom: 12 } }, result.connected ? L(`已连上 ${result.alias}`, `Connected to ${result.alias}`) : L(`已保存 ${result.alias}，但还连不上`, `Saved ${result.alias}, but it is not reachable yet`)),
          h('div', { style: S.card },
            result.connected
              ? h('div', null, [
                result.probe?.address,
                f.os_id && f.os_id !== 'unknown' ? `${f.os_id} ${f.os_ver ?? ''}`.trim() : '',
                L(`权限 ${PRIV_LABEL[f.privilege] ?? '未知'}`, `privilege ${PRIV_LABEL[f.privilege] ?? 'unknown'}`),
              ].filter(Boolean).join('　'))
              : h('div', { style: { color: T.danger } }, L(`原因：${result.hint || result.probe?.hint || '未知'}`, `Reason: ${result.hint || result.probe?.hint || 'unknown'}`)),
            fp ? h('div', { style: { marginTop: 10 } },
              h('span', { style: { fontWeight: 600, marginRight: 8 } }, L('主机指纹', 'Host fingerprint')),
              h('span', { style: S.mono }, L(`${fp.fp}${fp.type ? `（${fp.type}）` : ''}`, `${fp.fp}${fp.type ? ` (${fp.type})` : ''}`)),
              h('div', { style: hint }, L('首次连接时记录。以后指纹变了会拒绝连接，防止有人冒充你的服务器。', 'Recorded on first contact. If it ever changes, connections are refused, so nobody can pose as your server.'))) : null,
            h('div', { style: { marginTop: 10, ...S.muted, fontSize: 12 } },
              result.keyInstalled
                ? L(`已把插件的专用钥匙放到服务器上，之后免密登录。密码没有保存。钥匙在 ${result.keyPath ?? '~/.ssh/dsh_vps_ed25519'}`, `The plugin's dedicated key is on the server; logins need no password from now on. The password was not stored. The key is at ${result.keyPath ?? '~/.ssh/dsh_vps_ed25519'}`)
                : L(`用插件的专用钥匙登录（${result.keyPath ?? '~/.ssh/dsh_vps_ed25519'}）`, `Logs in with the plugin's dedicated key (${result.keyPath ?? '~/.ssh/dsh_vps_ed25519'})`))),
          h('div', { style: { ...S.row, marginTop: 12 } }, h(Btn, { kind: 'primary', onClick: onCancel }, L('完成', 'Done'))))
      }

      // —— 表单 ——
      const passwordInput = h('input', {
        type: 'password',
        value: form.password,
        autoComplete: 'new-password', // 别让浏览器记住服务器密码
        placeholder: L('服务器的登录密码', 'The server\'s login password'),
        onChange: (e) => set('password')(e.target.value),
        onKeyDown: (e) => {
          if (e.key === 'Enter') connect()
        },
        style: { ...S.input, width: '100%' },
      })

      return h('div', null,
        h('div', { style: { fontSize: 16, fontWeight: 600 } }, L('添加机器', 'Add machine')),
        h('div', { style: { ...S.muted, fontSize: 12.5, marginTop: 4, lineHeight: 1.6 } },
          L('填好服务器的登录信息，点「保存并连接」。密码只用这一次：插件用它把专用钥匙放到服务器上，之后免密登录，密码不保存。', 'Fill in the server\'s login details and click "Save and connect". The password is used once, to put the plugin\'s dedicated key on the server; after that logins need no password, and the password is not stored.')),
        h('div', { style: { marginTop: 12 } }, h(ErrorBar, { error })),
        hostKeyChanged ? h('div', { style: { ...S.row, marginBottom: 10 } },
          h('span', { style: { ...S.muted, fontSize: 12 } }, L('只有在确认服务器刚重装过系统时才重置；否则可能是有人冒充你的服务器', 'Only reset if you know the server was just reinstalled; otherwise someone may be posing as your server')),
          h(Btn, { kind: 'danger', onClick: resetKey }, L('重置指纹', 'Reset fingerprint'))) : null,

        section(L('服务器', 'Server')),
        h('div', { style: grid2 },
          h('div', null,
            h('label', { style: S.label }, L('服务器 IP 或域名', 'Server IP or domain')),
            h(Input, { value: form.hostname, onChange: set('hostname'), placeholder: '1.2.3.4' }),
            h('div', { style: hint }, L('你买的 VPS 的公网地址', 'The public address of your VPS'))),
          h('div', null,
            h('label', { style: S.label }, L('SSH 端口', 'SSH port')),
            h(Input, { value: form.port, onChange: set('port') })),
          h('div', null,
            h('label', { style: S.label }, L('用户名', 'User')),
            h(Input, { value: form.user, onChange: set('user') }),
            h('div', { style: hint }, L('建议用 root；别的用户要有免密 sudo 才能装软件、改配置', 'root is recommended; other users need passwordless sudo to install software or change settings'))),
          h('div', null,
            h('label', { style: S.label }, L('密码', 'Password')),
            passwordInput,
            h('div', { style: hint }, L('只用这一次，不保存', 'Used once, not stored')))),

        h('div', { style: { marginTop: 12 } },
          h('button', {
            type: 'button',
            'aria-expanded': routeOpen,
            style: { ...S.btn(null, false), border: 'none', padding: 0, opacity: 0.8 },
            onClick: () => setRouteOpen((v) => !v),
          }, `${routeOpen ? '▾' : '▸'} ${L('经过跳板机 / 代理（选填）', 'Through jump hosts / a proxy (optional)')}${form.via.length ? ` · ${form.via.join(' → ')}` : ''}`)),
        routeOpen
          ? h('div', { style: { ...S.card, marginTop: 8 }, 'data-vps-add-route': '' },
            routeData
              ? h('div', null,
                h(RouteLine, { route: [...form.via, form.alias.trim() || (form.hostname.trim() ? autoAliasOf(form.hostname) : L('这台', 'this one'))], proxy: form.via.length ? '' : (form.proxy === 'on' || (form.proxy === 'default' && routeData.proxy?.scope !== 'marked') ? routeData.proxy?.url : '') }),
                h('div', { style: { ...hint, margin: '6px 0 10px' } }, L('跳板机要先作为一台机器添加进来（能用钥匙连上）。密码只给最后这一台；用 SSH 跳转，跳板机看不到内容，也拿不到你的钥匙。', 'Add each jump host as a machine first (it must work with the key). The password goes only to this last machine; with SSH jumping, jump hosts never see the content or your key.')),
                h(Field, { label: L('经过的跳板机（按顺序）', 'Jump hosts, in order') },
                  h(ViaEditor, { value: form.via, onChange: set('via'), machines: routeData.machines, self: form.alias.trim() })),
                form.via.length ? null : h('div', { style: { marginTop: 10, maxWidth: 420 } },
                  h(Field, { label: L('从这台电脑出去走不走代理', 'Use the proxy out of this computer') },
                    h(ProxyModeSelect, { value: form.proxy, onChange: set('proxy'), global: routeData.proxy }))),
                h('label', { style: { ...S.row, marginTop: 10, gap: 6 } },
                  h('input', { type: 'checkbox', checked: form.jumpOnly, onChange: (e) => setForm((f) => ({ ...f, jumpOnly: e.target.checked })) }),
                  h('span', null, L('这台是跳板机（只当跳板机，不出现在对话头部的编号方块里）', 'This is a jump host (jump host only, not shown among the numbered squares in conversations)'))))
              : h('div', { style: S.muted }, L('读取中…', 'Loading…')))
          : null,

        section(L('在 DSH 里怎么称呼它（选填）', 'What to call it in DSH (optional)')),
        h('div', { style: grid2 },
          h('div', null,
            h('label', { style: S.label }, L('别名', 'Alias')),
            h(Input, { value: form.alias, onChange: set('alias'), placeholder: form.hostname.trim() ? autoAliasOf(form.hostname) : L('不填就按地址自动起', 'Derived from the address if left empty') }),
            aliasProblem(form.alias)
              ? h('div', { style: { ...hint, color: T.danger, opacity: 1 } }, aliasProblem(form.alias))
              : h('div', { style: hint }, L('英文字母、数字和 - _ .，比如 la、hk-web；中文名字写备注', 'Letters, digits and - _ ., e.g. la, hk-web; put other names in the note'))),
          h('div', null,
            h('label', { style: S.label }, L('分组', 'Group')),
            h(Input, { value: form.group, onChange: set('group'), placeholder: L('生产 / 测试', 'production / testing') })),
          h('div', { style: { gridColumn: '1 / -1' } },
            h('label', { style: S.label }, L('备注', 'Note')),
            h(Input, { value: form.note, onChange: set('note'), placeholder: L('洛杉矶，建站用', 'Los Angeles, web sites') }))),

        h('div', { style: { marginTop: 16 } },
          h('button', {
            type: 'button',
            onClick: () => setManual((m) => !m),
            style: { border: 'none', background: 'transparent', color: 'inherit', padding: 0, cursor: 'pointer', fontSize: 12.5, opacity: 0.75 },
          }, L(`${manual ? '▾' : '▸'} 没有密码？（服务器只允许密钥登录）`, `${manual ? '▾' : '▸'} No password? (the server only allows key login)`))),
        manual ? h('div', { style: { marginTop: 10 } },
          h('div', { style: S.note }, L('把下面这把插件专用钥匙的公钥放到服务器上，任选一种办法；放好后点「公钥已经放好了，直接连接」。', 'Put the public half of the plugin\'s dedicated key below on the server, either way; then click "The public key is in place, connect".')),
          h('div', { style: S.card },
            h('div', { style: { fontWeight: 600, marginBottom: 6 } }, L('A. 服务商后台添加（新机器推荐）', 'A. Add it in your provider\'s console (recommended for new machines)')),
            h('div', { style: { ...S.muted, fontSize: 12, marginBottom: 6 } }, L('粘到服务商的「SSH 密钥」里，重装系统时勾选它。', 'Paste it into your provider\'s "SSH keys" and select it when reinstalling the OS.')),
            h(Copyable, { text: key?.pubkey ?? L('正在准备…', 'Preparing…'), label: L('复制公钥', 'Copy public key') })),
          h('div', { style: S.card },
            h('div', { style: { fontWeight: 600, marginBottom: 6 } }, L('B. 已经能登录（网页控制台或别的终端）', 'B. If you can already log in (web console or another terminal)')),
            h('div', { style: { ...S.muted, fontSize: 12, marginBottom: 6 } }, L('在服务器上粘贴执行这一行。', 'Paste and run this line on the server.')),
            h(Copyable, { text: cmds?.authorizedKeys ?? (form.hostname.trim() ? L('正在准备…', 'Preparing…') : L('先在上面填服务器地址', 'Enter the server address above first')), label: L('复制命令', 'Copy command') })),
          h(Btn, { onClick: () => connect({ withPassword: false }), disabled: busy }, L('公钥已经放好了，直接连接', 'The public key is in place, connect'))) : null,

        h('div', { style: { ...S.row, marginTop: 16 } },
          h(Btn, { kind: 'primary', onClick: () => connect(), disabled: busy }, busy ? waitingLabel(L('连接中…', 'Connecting…'), waited) : L('保存并连接', 'Save and connect')),
          h(Btn, { onClick: onCancel }, L('取消', 'Cancel'))))
    }

    // ——————————————————————— 设置页 ———————————————————————

    // ——————————————————————— 卸载 ———————————————————————
    // 默认只勾能找回来的两项（移除插件、移除 SSH 配置——配置会先备份）；
    // 删钥匙、删数据、撤销服务器上的登录权限都不能撤销，默认不勾，并写明后果。

    const UNINSTALL_ITEMS = {
      plugin: {
        get label() { return L('移除插件本身', 'Remove the plugin itself') },
        detail: (pv) => (pv.desktop.canRemove
          ? L('从 DSH 里卸载这个插件，重启 DSH 后生效', 'Uninstalls the plugin from DSH; takes effect after DSH restarts')
          : L(`这里没法直接移除，完成后会告诉你在终端执行：${pv.removeCommand}`, `It cannot be removed directly here; when done you will be told to run in a terminal: ${pv.removeCommand}`)),
      },
      remoteCache: {
        get label() { return L('清理服务器上的插件目录', 'Clean up the plugin folder on the servers') },
        detail: (pv) => L(`每台已登记的机器（${pv.hosts.join('、')}）上的 ~/.cache/dsh-vps：任务日志、改文件前的备份、回收站。有任务在跑的机器会跳过；别的电脑上的插件也在管的机器，这个目录是共用的，也会保留`, `~/.cache/dsh-vps on every registered machine (${pv.hosts.join(', ')}): task logs, backups taken before edits, the trash. Machines with a running task are skipped; on machines the plugin on another computer also manages, the folder is shared and is kept too`),
      },
      revokeKey: {
        get label() { return L('撤销插件钥匙在服务器上的登录权限', 'Revoke the plugin key\'s login access on the servers') },
        detail: () => L('从每台机器的 ~/.ssh/authorized_keys 删掉这台电脑的插件钥匙那一行（先备份）。别的电脑上的插件钥匙不动', 'Removes this computer\'s plugin key line from ~/.ssh/authorized_keys on every machine (after a backup). Other computers\' plugin keys are left alone'),
        get warn() { return L('如果这把钥匙是你登录某台服务器的唯一方式，撤销后就登不上了。确认还有密码或别的钥匙再勾', 'If this key is your only way into a server, you will be locked out. Tick it only if you still have a password or another key') },
      },
      sshConfig: {
        get label() { return L('移除 SSH 连接配置', 'Remove the SSH connection settings') },
        detail: (pv) => L(`去掉 ${pv.paths.sshConfig} 顶部插件加的 Include 行（先备份），${pv.paths.sshDropin} 改名留作备份。之后终端里 ssh <别名> 不再能用`, `Removes the Include line the plugin added at the top of ${pv.paths.sshConfig} (after a backup) and renames ${pv.paths.sshDropin} as a backup. ssh <alias> in a terminal stops working afterwards`),
      },
      key: {
        get label() { return L('删除插件专用钥匙', 'Delete the plugin\'s dedicated key') },
        detail: (pv) => L(`${pv.paths.key} 和 .pub`, `${pv.paths.key} and .pub`),
        get warn() { return L('删除后不能恢复', 'Cannot be restored once deleted') },
      },
      data: {
        get label() { return L('删除插件数据', 'Delete the plugin data') },
        detail: (pv) => L(`${pv.paths.data}：机器清单、体检结果、审计日志、自定义菜谱`, `${pv.paths.data}: machine list, health checks, audit log, your own recipes`),
        get warn() { return L('删除后不能恢复', 'Cannot be restored once deleted') },
      },
    }

    const UNINSTALL_GROUPS = [
      [() => L('插件', 'Plugin'), ['plugin']],
      [() => L('服务器上（先做：本机配置和钥匙删掉后就连不上了）', 'On the servers (done first: once the local settings and key are gone, the servers cannot be reached)'), ['remoteCache', 'revokeKey']],
      [() => L('本机', 'This computer'), ['sshConfig', 'key', 'data']],
    ]

    function uninstallVisible(id, pv) {
      if (id === 'remoteCache') return pv.hosts.length > 0
      if (id === 'revokeKey') return pv.hosts.length > 0 && pv.present.key
      if (id === 'sshConfig') return pv.present.sshConfig
      if (id === 'key') return pv.present.key
      if (id === 'data') return pv.present.data
      return true
    }

    // —— 姊妹产品 dsh-vps：把 DSH 装进 VPS，手机、平板用浏览器就能用。最多两行 ——
    const SISTER_URL = 'https://github.com/AIcivilization/dsh-vps'
    function SisterCard({ installed }) {
      const link = h('a', { href: SISTER_URL, target: '_blank', rel: 'noreferrer', style: { color: T.accent, fontWeight: 500 } }, 'GitHub：dsh-vps ↗')
      return h('div', { style: { ...S.card, display: 'flex', gap: 12, alignItems: 'flex-start' } },
        // 手机 + 平板的小图
        h('span', { 'aria-hidden': 'true', style: { flex: '0 0 auto', width: 30, height: 30, borderRadius: 8, background: T.layer, color: T.accent, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginTop: 1 } },
          h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
            h('rect', { x: 2, y: 4, width: 13, height: 16, rx: 2 }), h('rect', { x: 15.5, y: 9, width: 6.5, height: 11, rx: 1.5 }), h('path', { d: 'M7.5 17h2' }))),
        h('div', { style: { minWidth: 0, flex: 1, lineHeight: 1.65 } },
          h('div', null,
            h('span', { style: { fontWeight: 600 } }, L('在手机、平板上也用 DSH', 'Use DSH on your phone or tablet too')),
            h('span', { style: S.muted }, installed
              ? L(' · 你已经装了 dsh-vps', ' · you already have dsh-vps')
              : L(' · 用 dsh-vps 把 DSH 装进你的 VPS，自带登录页和 HTTPS，打开浏览器就能用', ' · dsh-vps installs DSH on your VPS with a login page and HTTPS, so any browser can open it'))),
          h('div', { style: { ...S.muted, fontSize: 12.5 } },
            installed
              ? L('在设置左侧「VPS 部署」里把 DSH 部署到服务器 · ', 'Deploy DSH to a server from "VPS Deploy" in the settings sidebar · ')
              : null,
            link,
            installed ? null : L(' · 或在插件市场搜索「dsh-vps」', ' · or search for "dsh-vps" in the plugin market'))))
    }

    // —— 设置页里可折叠的卡片（「界面」「怎么用」）：默认收起，点标题行展开；开没开记在本机 ——
    const foldKey = (id) => `dsh-vps.settings.open.${id}`
    function readFold(id) {
      try {
        return window.localStorage?.getItem(foldKey(id)) === '1'
      } catch {
        return false
      }
    }
    function FoldCard({ id, title, summary, right, children }) {
      const [open, setOpen] = useState(() => readFold(id))
      const toggle = () => {
        const next = !open
        setOpen(next)
        try {
          window.localStorage?.setItem(foldKey(id), next ? '1' : '0')
        } catch {
          // 记不住就每次都收起
        }
      }
      const label = open ? L(`收起「${title}」`, `Collapse ${title}`) : L(`展开「${title}」`, `Expand ${title}`)
      return h('div', { style: S.card },
        h('div', {
          role: 'button',
          tabIndex: 0,
          'aria-expanded': open,
          'aria-label': label,
          title: label,
          onClick: toggle,
          onKeyDown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              toggle()
            }
          },
          style: { display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', userSelect: 'none' },
        },
          h('div', { style: { ...S.h2, margin: 0, flex: '0 0 auto' } }, title),
          h('span', { style: { ...S.muted, fontSize: 12, flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, open ? '' : summary),
          right ?? null,
          // 和「状态」页一样的小三角：展开 ▾，收起 ▸
          h('svg', { width: 10, height: 10, viewBox: '0 0 10 10', 'aria-hidden': 'true', style: { flex: '0 0 auto', opacity: 0.55, transform: open ? 'none' : 'rotate(-90deg)', transition: 'transform .15s ease-out' } },
            h('path', { d: 'M1.5 3h7L5 7.6z', fill: 'currentColor' }))),
        open ? h('div', { style: { marginTop: 8 } }, children) : null)
    }

    function UninstallCard() {
      const [open, setOpen] = useState(false)
      const [preview, setPreview] = useState(null)
      const [choices, setChoices] = useState({ plugin: true, remoteCache: false, revokeKey: false, sshConfig: true, key: false, data: false })
      const [stage, setStage] = useState('idle') // idle | confirm | running | done
      const [result, setResult] = useState(null)
      const [error, setError] = useState('')
      const [restartMsg, setRestartMsg] = useState('')

      const expand = async () => {
        setOpen(true)
        setError('')
        try {
          setPreview(await api('uninstall/preview', {}))
        } catch (e) {
          setError(e.message)
        }
      }

      const selected = preview
        ? Object.keys(UNINSTALL_ITEMS).filter((id) => choices[id] && uninstallVisible(id, preview))
        : []

      const run = async () => {
        setStage('running')
        setError('')
        let res = null
        try {
          const picked = Object.fromEntries(selected.map((id) => [id, true]))
          // 卸载要在服务器上撤钥匙、清目录，给足时间
          res = await api('uninstall/run', { choices: picked }, { timeoutMs: 600_000 })
          setResult(res)
        } catch (e) {
          // 插件移除后自己的接口可能随之消失，请求就断了——多半已经卸载成功
          setResult(null)
          setError(L(`没收到结果（${e.message}）。插件可能已经卸载，请重启 DSH 后确认`, `No result received (${e.message}). The plugin may already be uninstalled; restart DSH to check`))
        }
        setStage('done')
        // 最后一步交给 DSH 的插件管理器：它会当场卸下插件，这一页随之消失，所以先把前面各项的结果摆出来
        if (res?.removeVia === 'manager') {
          const setPlugin = (patch) => setResult((r) => (r ? { ...r, steps: r.steps.map((s) => (s.id === 'plugin' ? { ...s, ...patch } : s)) } : r))
          try {
            const out = await api('uninstall/remove-plugin', {}, { timeoutMs: 600_000 })
            setPlugin({ ok: out.removed, pending: false, text: out.text })
          } catch {
            setPlugin({ ok: true, pending: false, text: L('已交给 DSH 移除插件。这个设置页消失就说明移除好了；完全退出 DSH 再打开确认一下', 'Handed the plugin to DSH for removal. When this settings page disappears it is done; quit DSH completely and reopen it to confirm') })
          }
        }
      }

      const restart = async () => {
        setRestartMsg(L('正在重启 DSH…', 'Restarting DSH…'))
        try {
          await api('desktop/restart', {})
        } catch (e) {
          setRestartMsg(L(`没能自动重启（${e.message}），请手动重启 DSH`, `Could not restart automatically (${e.message}); please restart DSH yourself`))
        }
      }

      if (!open) {
        return h('div', { style: S.card },
          h('div', { style: S.spread },
            h('div', null,
              h('div', { style: { ...S.h2, margin: 0 } }, L('卸载', 'Uninstall')),
              h('div', { style: { ...S.muted, fontSize: 12 } }, L('移除插件，并选择清理它在本机和服务器上留下的东西', 'Remove the plugin, and choose what it left on this computer and the servers to clean up'))),
            h(Btn, { onClick: expand }, L('卸载…', 'Uninstall…'))))
      }

      const pluginStep = result?.steps?.find((s) => s.id === 'plugin')

      return h('div', { style: { ...S.card, borderColor: T.danger } },
        h('div', { style: S.spread },
          h('div', { style: { ...S.h2, margin: 0 } }, L('卸载', 'Uninstall')),
          stage === 'running' ? null : h(Btn, { onClick: () => { setOpen(false); setStage('idle'); setResult(null); setError('') } }, L('收起', 'Collapse'))),
        h(ErrorBar, { error }),
        !preview && !error ? h('div', { style: S.muted }, L('读取中…', 'Loading…')) : null,

        preview && stage !== 'done'
          ? h('div', null,
              UNINSTALL_GROUPS.map(([title, ids]) => {
                const items = ids.filter((id) => uninstallVisible(id, preview))
                if (!items.length) return null
                return h('div', { key: ids[0], style: { marginTop: 10 } },
                  h('div', { style: { ...S.muted, fontSize: 12, marginBottom: 4 } }, title()),
                  items.map((id) => {
                    const item = UNINSTALL_ITEMS[id]
                    return h('label', { key: id, style: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '4px 0', cursor: 'pointer' } },
                      h('input', {
                        type: 'checkbox',
                        checked: Boolean(choices[id]),
                        disabled: stage !== 'idle',
                        onChange: (e) => setChoices({ ...choices, [id]: e.target.checked }),
                        style: { marginTop: 3 },
                      }),
                      h('span', null,
                        h('span', { style: { fontWeight: 600 } }, item.label),
                        h('div', { style: { ...S.muted, fontSize: 12 } }, item.detail(preview)),
                        item.warn ? h('div', { style: { color: T.danger, fontSize: 12 } }, `⚠ ${item.warn}`) : null))
                  }))
              }),
              h('div', { style: { ...S.row, marginTop: 12 } },
                stage === 'idle'
                  ? h(Btn, { kind: 'danger', disabled: selected.length === 0, onClick: () => setStage('confirm') }, L('开始卸载', 'Start uninstalling'))
                  : null,
                stage === 'confirm'
                  ? [
                      h('span', { key: 't', style: { color: T.danger } }, L(`确定执行这 ${selected.length} 项？勾了删除的项不能撤销`, `Run these ${selected.length} items? Deletions cannot be undone`)),
                      h(Btn, { key: 'y', kind: 'danger', onClick: run }, L('确认卸载', 'Confirm uninstall')),
                      h(Btn, { key: 'n', onClick: () => setStage('idle') }, L('取消', 'Cancel')),
                    ]
                  : null,
                stage === 'running' ? h('span', { style: S.muted }, L('卸载中…（要连服务器的项会慢一些）', 'Uninstalling… (items that reach the servers take longer)')) : null))
          : null,

        stage === 'done' && result
          ? h('div', { style: { marginTop: 10 } },
              result.steps.map((s, i) => h('div', { key: i, style: { display: 'flex', gap: 8, padding: '3px 0' } },
                s.pending
                  ? h('span', { style: { opacity: 0.6, fontWeight: 600, animation: 'dshVpsPulse 1s ease-in-out infinite' } }, '…')
                  : h('span', { style: { color: s.ok ? T.ok : T.danger, fontWeight: 600 } }, s.ok ? '✓' : '✗'),
                h('span', null, h('span', { style: S.muted }, L(`${UNINSTALL_ITEMS[s.id]?.label ?? s.id}：`, `${UNINSTALL_ITEMS[s.id]?.label ?? s.id}: `)), s.text))),
              pluginStep?.ok && !pluginStep.pending && result.removeVia !== 'manager'
                ? h('div', { style: { ...S.row, marginTop: 10 } },
                    result.canRestart ? h(Btn, { kind: 'primary', onClick: restart }, L('重启 DSH', 'Restart DSH')) : h('span', null, L('请重启 DSH 完成卸载', 'Restart DSH to finish uninstalling')),
                    restartMsg ? h('span', { style: S.muted }, restartMsg) : null)
                : null)
          : null)
    }

    // —— 插件自己的更新（设置页右上角）——

    const UPDATE_FAIL_TEXT = {
      'incompatible-version': () => L('新版要求的 DSH 版本和你现在用的对不上，先升级 DSH 再更新', 'The new version needs a different DSH version; update DSH first'),
      'no-manager': () => L('这个版本的 DSH 不能在这里装插件', 'This DSH version cannot install plugins from here'),
      timeout: () => L('下载超时了', 'The download timed out'),
      cancelled: () => L('更新被取消了', 'The update was cancelled'),
      'invalid-spec': () => L('版本号不对', 'Invalid version'),
    }

    /** 按钮长什么样：看查到的结果和当前在做什么（单独写出来好测） */
    function updateView(info, phase, elapsed = 0) {
      if (phase === 'updating') return { label: L(`正在更新…（${elapsed} 秒）`, `Updating… (${elapsed}s)`), kind: 'default', disabled: true }
      if (phase === 'done') return { label: L('已更新，重启后生效', 'Updated; restart to apply'), kind: 'default', disabled: true }
      if (!info) return { label: phase === 'checking' ? L('检查更新…', 'Checking…') : L('检查更新', 'Check for updates'), kind: 'default', disabled: phase === 'checking' }
      if (info.restartPending) return { label: L(`v${info.restartPending} 已装好，重启后生效`, `v${info.restartPending} installed; restart to apply`), kind: 'default', disabled: true }
      if (info.available && info.installable) return { label: L(`更新到 v${info.installable}`, `Update to v${info.installable}`), kind: 'primary', disabled: false, action: 'run' }
      if (info.available) return { label: L(`v${info.latest} 即将可更新`, `v${info.latest} coming soon`), kind: 'default', disabled: true, title: L('GitHub 上已经发布，npm 上还没同步好，过一会儿再来', 'Released on GitHub but not on npm yet; check back in a while') }
      return { label: phase === 'checking' ? L('检查更新…', 'Checking…') : L('检查更新', 'Check for updates'), kind: 'default', disabled: phase === 'checking', action: 'check' }
    }

    function useUpdate() {
      const [state, setState] = useState({ info: null, phase: 'checking', result: null, asked: false })
      const elapsed = useElapsed(state.phase === 'updating')
      const check = useCallback(async (force) => {
        setState((s) => ({ ...s, phase: 'checking', asked: s.asked || force }))
        try {
          const info = await api('update/check', { force })
          setState((s) => ({ ...s, info, phase: 'idle', result: null }))
        } catch {
          // 查不到（没网、老服务端）：不弹错，按钮还在
          setState((s) => ({ ...s, phase: 'idle' }))
        }
      }, [])
      useEffect(() => {
        check(false)
      }, [check])
      const run = async () => {
        const version = state.info?.installable
        if (!version) return
        setState((s) => ({ ...s, phase: 'updating', result: null }))
        try {
          const result = await api('update/run', { version }, { timeoutMs: 15 * 60_000 })
          setState((s) => ({ ...s, phase: result.updated ? 'done' : 'failed', result }))
        } catch (e) {
          // 命令用检查更新时服务端拼好的那条：它带着当前 profile（dsh plugin 的 --profile 是必填的）
          setState((s) => ({ ...s, phase: 'failed', result: { updated: false, code: 'failed', detail: e.message, command: s.info?.command || `dsh plugin add dsh-vps-manager@${version}` } }))
        }
      }
      return { ...state, elapsed, check, run }
    }

    function UpdateButton({ upd }) {
      const v = updateView(upd.info, upd.phase, upd.elapsed)
      return h('span', { style: { ...S.row, gap: 8 } },
        upd.info?.running ? h('span', { style: { ...S.muted, fontSize: 12, whiteSpace: 'nowrap' } },
          `v${upd.info.running}`,
          upd.asked && upd.phase === 'idle' && !upd.info.available && !upd.info.restartPending ? (upd.info.offline ? L(' · 查不到更新（网络）', ' · could not check (network)') : L(' · 已是最新', ' · up to date')) : '') : null,
        h(Btn, { kind: v.kind, disabled: v.disabled, title: v.title, onClick: () => (v.action === 'run' ? upd.run() : upd.check(true)) }, v.label))
    }

    function UpdateNotice({ upd }) {
      const { info, phase, result } = upd
      const [copied, setCopied] = useState(false)
      const copy = async (text) => {
        try {
          await navigator.clipboard.writeText(text)
          setCopied(true)
          setTimeout(() => setCopied(false), 1600)
        } catch {
          // 复制不了，命令就在眼前
        }
      }
      const command = (text) => h('span', { style: { ...S.row, gap: 6, marginTop: 6 } },
        h('code', { style: { ...S.mono, background: T.layer, borderRadius: 5, padding: '2px 6px' } }, text),
        h(Btn, { onClick: () => copy(text) }, copied ? L('已复制', 'Copied') : L('复制', 'Copy')))
      const notes = info?.github?.url || info?.releasesUrl
      const link = notes ? h('a', { href: notes, target: '_blank', rel: 'noreferrer', style: { color: T.accent, marginLeft: 6 } }, L('查看更新内容 ↗', 'What\'s new ↗')) : null
      const restart = async () => {
        try {
          await api('desktop/restart', {})
        } catch {
          // 重启不了就照提示手动来
        }
      }
      if (phase === 'done' && result?.updated) {
        return h('div', { style: { ...S.note, borderColor: T.ok } },
          h('span', null, L(`已更新到 v${result.version}。完全退出 DSH 再打开就生效。`, `Updated to v${result.version}. Quit DSH completely and reopen it to apply.`)),
          result.canRestart ? h('span', { style: { marginLeft: 8 } }, h(Btn, { kind: 'primary', onClick: restart }, L('重启 DSH', 'Restart DSH'))) : null)
      }
      if (phase === 'failed' && result) {
        const reason = UPDATE_FAIL_TEXT[result.code]?.() ?? (result.code ? L(`原因：${result.code}`, `Reason: ${result.code}`) : '')
        return h('div', { style: S.err },
          h('div', null, L('更新没成功。', 'The update did not finish. '), reason),
          result.detail ? h('pre', { style: { ...S.pre, maxHeight: 120, margin: '6px 0 0', color: 'inherit' } }, result.detail) : null,
          h('div', { style: { marginTop: 6, color: 'inherit' } }, L('也可以在 DSH 终端里运行这条命令来更新，装好后重启 DSH：', 'You can also run this in the DSH terminal, then restart DSH:')),
          command(result.command))
      }
      if (!info || phase === 'updating') return null
      if (info.restartPending) {
        return h('div', { style: S.note }, L(`新版 v${info.restartPending} 已经装好，现在跑的还是 v${info.running}。完全退出 DSH 再打开就生效。`, `v${info.restartPending} is installed but v${info.running} is still running. Quit DSH completely and reopen it to apply.`))
      }
      if (!info.available) return null
      return h('div', { style: S.note },
        h('span', null, L(`有新版本 v${info.latest}（现在是 v${info.running}）。`, `A new version, v${info.latest}, is available (you have v${info.running}).`)),
        link,
        !info.installable ? h('div', { style: { ...S.muted, marginTop: 4 } }, L('GitHub 上已经发布，npm 上还没同步好，过一会儿就能点「更新」。', 'It is released on GitHub but not on npm yet; you can update in a while.')) : null,
        info.installable && !info.canInstall ? h('div', { style: { marginTop: 4 } }, L('这个版本的 DSH 不能在这里装插件，在 DSH 终端里运行这条命令，装好后重启 DSH：', 'This DSH version cannot install plugins from here. Run this in the DSH terminal, then restart DSH:'), command(info.command)) : null)
    }

    function SettingsSection() {
      useLang()
      const overview = useAsync(async () => {
        const res = await api('overview', {})
        cacheHosts(res.hosts)
        return res
      }, [])
      const [selected, setSelected] = useState('')
      const [adding, setAdding] = useState(false)
      const [importing, setImporting] = useState(null)
      const [settings, setSettings] = useState(null)
      const upd = useUpdate()
      const [msg, setMsg] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')

      useEffect(() => {
        if (overview.data?.settings) setSettings(overview.data.settings)
      }, [overview.data])

      const reload = () => {
        overview.reload()
        setMsg('')
      }

      if (adding) {
        return h('div', { style: S.root },
          h(AddWizard, { onDone: reload, onCancel: () => { setAdding(false); reload() } }))
      }
      if (selected) {
        return h('div', { style: S.root },
          h(MachineSettings, { alias: selected, onBack: () => setSelected(''), onChanged: reload }))
      }

      const d = overview.data
      const hosts = d?.hosts ?? []
      const recipeCount = d?.recipes?.length ?? 0

      return h('div', { style: S.root },
        h('div', { style: S.spread },
          h('div', { style: S.h1 }, L('VPS 管理', 'VPS Manager')),
          h('div', { style: S.row },
            h(StarLink),
            h(UpdateButton, { upd }),
            h(Btn, {
              onClick: async () => {
                setError('')
                try {
                  const res = await api('import/candidates', {})
                  setImporting(res.candidates ?? [])
                } catch (e) {
                  setError(e.message)
                }
              },
            }, L('从 ~/.ssh/config 导入', 'Import from ~/.ssh/config')),
            h(Btn, { kind: 'primary', onClick: () => setAdding(true) }, L('+ 添加机器', '+ Add machine')))),

        h(UpdateNotice, { upd }),
        h(ErrorBar, { error: error || overview.error }),
        msg ? h('div', { style: S.note }, msg) : null,

        importing ? h('div', { style: S.card },
          h('div', { style: S.h2 }, L('可导入的条目', 'Entries you can import')),
          importing.length === 0
            ? h('div', { style: S.muted }, L('没有发现可导入的条目', 'No entries to import'))
            : importing.map((c) => h('div', { key: c.alias, style: { ...S.spread, padding: '4px 0' } },
                h('span', null, `${c.alias}　`, h('span', { style: S.muted }, `${c.hostname}:${c.port} ${c.user}`)),
                h(Btn, {
                  onClick: async () => {
                    try {
                      await api('import/adopt', { aliases: [c.alias] })
                      setImporting(importing.filter((x) => x.alias !== c.alias))
                      reload()
                    } catch (e) {
                      setError(e.message)
                    }
                  },
                }, L('导入', 'Import')))),
          h('div', { style: { marginTop: 8 } }, h(Btn, { onClick: () => setImporting(null) }, L('关闭', 'Close')))) : null,

        // —— 机器列表：编号与对话头部的方块一一对应 ——
        h('div', { style: S.card },
          h('div', { style: S.spread },
            h('div', { style: S.h2 }, L(`机器（${hosts.length}）`, `Machines (${hosts.length})`)),
            h('span', { style: { ...S.muted, fontSize: 11 } }, L('编号对应对话头部 VPS 后面的方块', 'Numbers match the squares after VPS in the conversation header'))),
          overview.loading && !d ? h('div', { style: S.muted }, L('读取中…', 'Loading…')) : null,
          hosts.length === 0 && !overview.loading
            ? h('div', { style: S.note }, L('还没有机器。点右上角「+ 添加机器」，填好地址、用户名和密码，点「保存并连接」就接上了（密码只用这一次，不保存）。', 'No machines yet. Click "+ Add machine" at the top right, fill in the address, user and password, and click "Save and connect" (the password is used once and not stored).'))
            : null,
          hosts.map((host, i) => h('div', { key: host.alias, style: { ...S.spread, padding: '6px 0', borderTop: i ? line : 'none' } },
            h('div', { style: S.row },
              // 编号只数普通机器（和对话头部的方块对得上）；只当跳板机的标「跳」
              h('span', {
                style: {
                  minWidth: 17, height: 17, borderRadius: 4, fontSize: 10, fontWeight: 600,
                  lineHeight: '17px', textAlign: 'center', padding: hosts.length > 9 ? '0 3px' : 0,
                  background: host.jumpOnly ? 'rgba(127,127,127,0.75)' : host.reachable === false ? T.danger : T.ok,
                  color: '#fff', opacity: host.reachable === false || host.jumpOnly ? 0.6 : 1,
                },
                title: host.jumpOnly ? L('只当跳板机', 'Jump host only') : undefined,
              }, host.jumpOnly ? L('跳', 'J') : ballLabel(hosts.filter((x) => !x.jumpOnly).indexOf(host))),
              h('span', { style: { fontWeight: 600 } }, host.alias),
              host.via?.length ? h('span', { style: { ...S.muted, fontSize: 12 } }, L(`经 ${host.via.join(' → ')}`, `via ${host.via.join(' → ')}`)) : null,
              host.locked ? h(Badge, { tone: 'ok' }, L('已锁定', 'locked')) : null,
              h('span', { style: S.mono }, host.address || L('未测', 'not tested')),
              host.group ? h(Badge, null, host.group) : null,
              h('span', { style: S.muted }, host.note || ''),
              h(Badge, null, PRIV_LABEL[host.privilege] ?? L('权限未知', 'privilege unknown'))),
            h('div', { style: S.row },
              h(Btn, {
                onClick: async () => {
                  setBusy(host.alias)
                  setError('')
                  try {
                    const res = await api('host/test', { alias: host.alias })
                    setMsg(res.ok ? L(`${host.alias} 连接正常（${res.address}）`, `${host.alias} connection works (${res.address})`) : L(`${host.alias} 连不上：${res.hint}`, `${host.alias} is unreachable: ${res.hint}`))
                    reload()
                  } catch (e) {
                    setError(e.message)
                  } finally {
                    setBusy('')
                  }
                },
                disabled: busy === host.alias,
              }, busy === host.alias ? L('测试中…', 'Testing…') : L('测连通', 'Test connection')),
              h(Btn, { kind: 'primary', onClick: () => setSelected(host.alias) }, L('设置', 'Settings')))))),

        settings ? h('div', { style: S.card },
          h('div', { style: S.h2 }, L('全局', 'Global')),
          h('div', { style: S.grid },
            h(Field, { label: L('默认确认档位', 'Default confirmation level'), hint: L('机器设置 > 分组 > 这里', 'machine setting > group > this') },
              h(Select, {
                value: settings.confirm,
                onChange: (v) => setSettings({ ...settings, confirm: v }),
                options: Object.entries(CONFIRM_LABEL).map(([value, label]) => ({ value, label })),
              })),
            h(Field, { label: L('连通性保险时长（秒）', 'Connectivity safety net (seconds)'), hint: L('改防火墙 / SSH 后多久自动恢复', 'How long after a firewall / SSH change to restore automatically') },
              h(Input, {
                value: String(settings.safetyNetSeconds ?? 120),
                onChange: (v) => setSettings({ ...settings, safetyNetSeconds: Number(v) || 120 }),
              }))),
          d?.lanBound ? h('div', { style: { marginTop: 10 } },
            h('label', { style: S.row },
              h('input', {
                type: 'checkbox',
                checked: Boolean(settings.allowPanelExecOnLan),
                onChange: (e) => setSettings({ ...settings, allowPanelExecOnLan: e.target.checked }),
              }),
              h('span', null, L('DSH 的 Web 服务绑定在局域网地址上（别的设备也连得上），允许在这里执行会改东西的操作', 'DSH\'s web server is bound to a local-network address (other devices can reach it); allow actions that change things from here')))) : null,
          h('div', { style: { marginTop: 10 } },
            h(Btn, {
              kind: 'primary',
              onClick: async () => {
                setError('')
                try {
                  // 代理由下面的「连接代理」卡片自己存：这里带上旧值会把刚改的盖掉
                  const { proxy: _proxy, ...rest } = settings
                  await api('settings/save', { settings: rest })
                  setMsg(L('已保存', 'Saved'))
                  reload()
                } catch (e) {
                  setError(e.message)
                }
              },
            }, L('保存设置', 'Save settings')))) : null,

        settings ? h(ProxySettingsCard) : null,

        settings ? h(TerminalSettingsCard, { settings, setSettings }) : null,

        // —— 怎么用：机器加完之后的下一步都在对话里，这里只留一张导览 ——
        h(FoldCard, {
          id: 'howto',
          title: L('怎么用', 'How to use it'),
          summary: L('终端、文件、状态怎么打开，选机器，常用命令和菜谱', 'Opening the terminal, files and status, choosing a machine, common commands and recipes'),
        },
          h('div', { style: { ...S.muted, fontSize: 12, lineHeight: 1.9 } },
            // 终端面板怎么开、怎么收：放最前面
            h('div', null, L('对话头部「VPS」后面的 ', 'Click '), h('span', { style: S.mono }, '>_'), L(' 打开终端；再点一次最小化，再点恢复。面板标题栏可以切到「文件」（文件管理）和「状态」（服务器状态，标题栏右边的方框按钮把它扩展到右侧栏常驻）', ' after "VPS" in the conversation header to open the terminal; click again to minimize, again to restore. The panel\'s title bar switches to "Files" (file manager) and "Status" (server status; the square button on the right of the title bar keeps it open in the right sidebar)')),
            h('div', null, L('终端右上角：红色 × 结束（服务器上的 shell 一起结束）· 黄色 − 最小化成输入框下方的横栏 · 绿色最大化（再点恢复，双击标题栏也行）', 'Top right of the terminal: red × ends it (the shell on the server too) · yellow − minimizes to a bar below the input box · green maximizes (click again, or double-click the title bar, to restore)')),
            h('div', { style: { marginBottom: 6 } }, L('最小化、切到别的对话再回来，终端和里面的内容都还在', 'Minimize, switch to another conversation and come back: the terminal and everything in it are still there')),
            h('div', null, L('① 在对话头部点「VPS」后面的编号方块，这个对话就绑到那台机器（编号和上面列表一致，点另一个编号切换）。方块颜色：灰 没选 · 黄 连接中 · 绿 已连上 · 红 连不上（输入框下方写原因，可重试）', '① In the conversation header, click a numbered square after "VPS" to bind the conversation to that machine (numbers match the list above; click another to switch). Colours: grey not selected · yellow connecting · green connected · red unreachable (the reason is shown below the input box, with a retry)')),
            h('div', null, L('② 看信息不花 token：', '② Look things up without spending tokens: '), h('span', { style: S.mono }, '/vps-sysinfo　/vps-disk　/vps-ports　/vps-sh df -h')),
            h('div', null, L(`③ 装软件与系统维护走菜谱（现有 ${recipeCount} 条）：`, `③ Installs and system maintenance are recipes (${recipeCount} so far): `),
              h('span', { style: S.mono }, '/vps-recipes'), L(' 看清单，', ' lists them, '),
              h('span', { style: S.mono }, '/vps-install <id>'), L(' 看计划，', ' shows the plan, '), h('span', { style: S.mono }, '/vps-yes'), L(' 执行', ' runs it')),
            h('div', null, L('④ 剩下的直接跟 AI 说，例如「给这台装个 nginx，把 a.com 反代到 3000」', '④ For anything else just tell the AI, e.g. "install nginx on this machine and reverse-proxy a.com to 3000"')),
            h('div', null, L('⑤ 传文件、改配置：终端面板标题栏切到「文件」——拖进来上传、右键下载、双击编辑、删了进回收站；右键「让 AI 看看这个文件」', '⑤ Move files and edit configs: switch the terminal panel\'s title bar to "Files" — drag in to upload, right-click to download, double-click to edit, deletes go to the trash; right-click "Let the AI look at this file"')),
            h('div', null, L('全部命令与用法：', 'Every command and how to use it: '), h('span', { style: S.mono }, '/vps-help')))),

        h(SisterCard, { installed: d?.sister?.installed ?? null }),

        d?.paths ? h('div', { style: S.card },
          h('div', { style: S.h2 }, L('数据位置', 'Data location')),
          h('div', { style: S.mono }, d.paths.base),
          h('div', { style: { ...S.muted, fontSize: 12 } },
            L('hosts.yml 可以手工编辑；recipes/ 放自己的菜谱；audit/ 是操作记录', 'hosts.yml can be edited by hand; recipes/ holds your own recipes; audit/ is the activity log'))) : null,

        h(FeedbackCard),

        h(UninstallCard))
    }

    // —— 设置页标题行的「⭐ Star」：打开 GitHub 仓库页，用户在那里点星（插件没法替用户点，要用他自己的 GitHub 账号）——
    const REPO_URL = 'https://github.com/AIcivilization/dsh-vps-manager'
    function StarLink() {
      const title = L('觉得好用的话，到 GitHub 给 VPS 管理点个星，让更多人看到它', 'If you find it useful, star VPS Manager on GitHub so more people can find it')
      return h('a', {
        href: REPO_URL,
        target: '_blank',
        rel: 'noopener noreferrer',
        title,
        'aria-label': title,
        'data-vps-star': '',
        style: { ...S.btn(null, false), textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 5 },
      }, h('span', { 'aria-hidden': 'true', style: { color: '#f5b301' } }, '★'), 'Star')
    }

    // —— 反馈与建议：平时只有两个按钮；诊断信息（版本、注册情况、最近错误）收起来，要用时自己点开 ——
    // 用户定的：自动摆出一堆报错记录，看起来像产品有很多问题；这些只在反馈问题时才用得上。
    // 诊断照样在后台读好，「反馈问题」的链接要带上它（预填进问题单，用户在 GitHub 上看过再提交，
    // 不会自动上传任何东西；内容已打码、不含机器地址）
    const ISSUE_URL = 'https://github.com/AIcivilization/dsh-vps-manager/issues/new'
    function FeedbackCard() {
      const diag = useAsync(() => api('diag/status', {}), [])
      const [open, setOpen] = useState(false)
      const d = diag.data
      const link = (href, label, primary) => h('a', {
        href,
        target: '_blank',
        rel: 'noopener noreferrer',
        style: { ...S.btn(primary ? 'primary' : null, false), textDecoration: 'none', display: 'inline-block' },
      }, label)
      const parts = Object.values(d?.parts ?? {})
      const failed = parts.filter((p) => !p.ok)
      return h('div', { style: S.card },
        h('div', { style: S.h2 }, L('反馈与建议', 'Feedback and suggestions')),
        h('div', { style: { ...S.muted, fontSize: 12 } }, L('用着不顺手、遇到问题，或者想要什么功能，都欢迎告诉我们。', 'Something awkward, a problem, or a feature you want? Tell us.')),
        // 装了新版还没重启：这是更新提示，不是报错，照常显示
        d?.restartNeeded
          ? h('div', { style: { fontSize: 12, marginTop: 8 } },
            L(`新版本 ${d.restartNeeded} 已经装好，完全退出 DSH 再打开就会用上`, `Version ${d.restartNeeded} is installed; quit DSH completely and open it again to use it`))
          : null,
        h('div', { style: { ...S.row, marginTop: 10 } },
          link(d?.feedbackUrl ?? `${ISSUE_URL}?template=bug_report.yml`, L('反馈问题', 'Report a problem'), true),
          link(d?.suggestUrl ?? `${ISSUE_URL}?template=feature_request.yml`, L('提建议', 'Suggest'), false),
          h(Btn, { onClick: () => setOpen(!open) }, open ? L('收起诊断信息', 'Hide diagnostics') : L('诊断信息', 'Diagnostics'))),
        open ? h('div', { style: { fontSize: 12, lineHeight: 1.9, marginTop: 10 } },
          diag.loading && !d ? h('div', { style: S.muted }, L('读取中…', 'Loading…')) : null,
          diag.error ? h(ErrorBar, { error: diag.error }) : null,
          d ? h('div', null,
            h('div', null, L(`插件 ${d.plugin} · ${d.dsh.status === 'verified' ? `DSH ${d.dsh.version}（已验证）` : d.dsh.text}`, `Plugin ${d.plugin} · ${d.dsh.status === 'verified' ? `DSH ${d.dsh.version} (verified)` : d.dsh.text}`)),
            h('div', null,
              failed.length
                ? L(`没注册成功：${failed.map((p) => `${p.label}（${p.detail}）`).join('、')}`, `Failed to register: ${failed.map((p) => `${p.label} (${p.detail})`).join(', ')}`)
                : L(`各部分都正常：${parts.map((p) => `${p.label}${p.detail ? ` ${p.detail}` : ''}`).join(' · ') || '还没有记录'}`, `Every part is fine: ${parts.map((p) => `${p.label}${p.detail ? ` ${p.detail}` : ''}`).join(' · ') || 'nothing recorded yet'}`)),
            d.errors.some((e) => e.at >= (d.startedAt ?? '') && /already registered|duplicate (exact|upgrade) route/.test(e.message))
              ? h('div', null, L('同一个 DSH 里加载过两份本插件（常见于插件市场装了新版、DSH 没重启）：完全退出 DSH 再打开就好', 'Two copies of this plugin were loaded in the same DSH (common after installing a new version from the plugin market without restarting DSH): quit DSH completely and open it again'))
              : null,
            h('div', { style: S.muted }, d.errors.length ? L(`最近的错误 ${d.errors.length} 条（已打码）：`, `Recent errors (${d.errors.length}, masked):`) : L('最近没有错误记录', 'No recent errors')),
            d.errors.slice(0, 3).map((e, i) => h('div', { key: i, style: { ...S.mono, opacity: 0.75 } },
              `${e.at.slice(5, 16).replace('T', ' ')} [${e.source}] ${e.message.slice(0, 140)}`)),
            h('div', { style: { ...S.row, marginTop: 6 } }, h(Btn, { onClick: () => diag.reload() }, L('刷新', 'Refresh'))),
            h('div', { style: { ...S.muted, fontSize: 11, marginTop: 4 } },
              L('这些信息只在排查问题时用得上。点「反馈问题」会打开 GitHub 上预填好这些内容的问题单，你看过、改好再提交；插件不会自动上传任何东西', 'This is only useful when tracking down a problem. "Report a problem" opens a GitHub issue pre-filled with it, for you to review and edit before submitting; the plugin never uploads anything by itself'))) : null) : null)
    }

    // ——————————————————————— 对话里的 VPS 开关 ———————————————————————
    // 「打开 = 这个对话在操作这台 VPS，关闭 = 不操作」。绑定是**每个对话各自的**，
    // 所以另一个窗口切机器不会影响这里；host 侧从 agent.session 认出是哪个会话，
    // 于是命令和 AI 工具都能省掉 -h。

    const BIND_EVENT = 'dsh-vps:binding'

    function readBinding(sessionId) {
      if (!sessionId) return ''
      try {
        return window.localStorage?.getItem(`dsh-vps:bind:${sessionId}`) ?? ''
      } catch {
        return ''
      }
    }

    function writeBinding(sessionId, alias) {
      if (!sessionId) return
      try {
        if (alias) window.localStorage?.setItem(`dsh-vps:bind:${sessionId}`, alias)
        else window.localStorage?.removeItem(`dsh-vps:bind:${sessionId}`)
      } catch {
        // 隐私模式写不了，只影响刷新后开关的显示，host 侧的绑定仍在
      }
    }

    // 服务器记的所有对话绑定：每个页面读一次（30 秒内复用），不是每个对话一次。
    // 头部按钮的状态存在浏览器本地，同一个对话在桌面版选了机器，网页版（另一个浏览器）
    // 打开时本地没有记录，方块就全是灰的（实测）—— 这里以服务器为准补上。
    const SERVER_BINDINGS_TTL_MS = 30_000
    let serverBindingsCache = null // { at, promise }

    function serverBindings() {
      if (serverBindingsCache && Date.now() - serverBindingsCache.at < SERVER_BINDINGS_TTL_MS) return serverBindingsCache.promise
      const promise = api('session/bindings', {}).then((res) => res.bindings ?? {}).catch(() => ({}))
      serverBindingsCache = { at: Date.now(), promise }
      return promise
    }

    /** 头部开关和输入框下方的状态条是两个组件，用事件保持同步 */
    function useBinding(sessionId) {
      const [alias, setAlias] = useState(() => readBinding(sessionId))
      useEffect(() => {
        const onChange = (e) => {
          if (e?.detail?.sessionId === sessionId) setAlias(e.detail.alias ?? '')
        }
        window.addEventListener(BIND_EVENT, onChange)
        // 本地没有记录、服务器有：以服务器为准（本地有记录的由输入框下方的检测对齐）
        let alive = true
        if (sessionId && !readBinding(sessionId)) {
          serverBindings().then((map) => {
            const server = map[sessionId] ?? ''
            if (!alive || !server) return
            // 头部和输入框下方各有一份，谁先到谁写；写完用事件通知所有人，别让后到的那个以为「已经有了」就不更新自己
            if (!readBinding(sessionId)) writeBinding(sessionId, server)
            if (readBinding(sessionId) !== server) return
            setAlias(server)
            try {
              window.dispatchEvent(new CustomEvent(BIND_EVENT, { detail: { sessionId, alias: server } }))
            } catch {
              // 老浏览器没有 CustomEvent 构造器
            }
          })
        }
        return () => {
          alive = false
          window.removeEventListener(BIND_EVENT, onChange)
        }
      }, [sessionId])
      const bind = useCallback(async (next) => {
        await api('session/bind', { sessionId, alias: next || null })
        serverBindingsCache = null // 绑定变了，下次重新读
        writeBinding(sessionId, next || '')
        setAlias(next || '')
        try {
          window.dispatchEvent(new CustomEvent(BIND_EVENT, { detail: { sessionId, alias: next || '' } }))
        } catch {
          // 老浏览器没有 CustomEvent 构造器时，另一个组件下次挂载时会自己读
        }
      }, [sessionId])
      return { alias, bind }
    }

    // —— 对话头部的开关：VPS + 一串方块，不弹任何东西 ——
    //
    // 顺序（用户定的）：VPS → 终端按钮 >_ → 每台机器一个圆角方块。
    // 方块：绿 = 这个对话正在操作它，红 = 没有；里面写编号 1234（只有一台也写 1），
    // 和设置页的编号一致。点哪个绑哪个，再点一次关掉；每次只能亮一个。
    //
    // 机器清单缓存在 localStorage，所以**挂载时依然零请求**——大多数对话跟 VPS 无关。

    const HOSTS_CACHE_KEY = 'dsh-vps:hosts'

    function readCachedHosts() {
      try {
        const raw = window.localStorage?.getItem(HOSTS_CACHE_KEY)
        const list = raw ? JSON.parse(raw) : []
        return Array.isArray(list) ? list : []
      } catch {
        return []
      }
    }

    /** 任何地方拉到机器清单都顺手缓存，供头部开关零请求渲染 */
    function cacheHosts(hosts) {
      try {
        const list = (hosts ?? []).map((h) => ({ alias: h.alias, note: h.note ?? '' }))
        window.localStorage?.setItem(HOSTS_CACHE_KEY, JSON.stringify(list))
      } catch {
        // 写不了就每次点开关时现拉
      }
    }

    const CHIP_BG = {
      off: 'var(--dsw-alias-label-tertiary, #81858c)',
      checking: '#f5a623',
      ok: T.ok,
      fail: T.danger,
    }

    /** 方块的颜色：没选 → 灰；选了 → 看测出来的连接状态（还没结果就算正在连接） */
    function chipTone(selected, reach) {
      if (!selected) return 'off'
      if (reach?.state === 'ok') return 'ok'
      if (reach?.state === 'fail') return 'fail'
      return 'checking'
    }

    /** 方块里的编号：第一台 1，第二台 2……只有一台也写 1 */
    function ballLabel(index) {
      return String(index + 1)
    }

    /** 让这个对话改用某台（空 = 关掉开关）。头部方块和右侧栏的「改用这台」都走这里 */
    async function switchMachine(sessionId, bind, next) {
      await bind(next)
      if (next) checkNow(sessionId, next, true) // 打开开关就现测：绿要是真连上了
      // 关掉开关或换机器：终端连的是原来那台，一并结束（服务器那头也会结束）
      if (termStore.has(sessionId)) endTerminal(sessionId, { confirm: false })
    }

    function VpsToggle(props) {
      useLang()
      const sessionId = props?.sessionId ? String(props.sessionId) : ''
      const { alias, bind } = useBinding(sessionId)
      const termEntry = useTermState(sessionId)
      const termView = termEntry && termEntry.alias === alias ? termEntry.view : ''
      const reach = useReach(alias)
      const [hosts, setHosts] = useState(() => readCachedHosts())
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')

      const refresh = useCallback(async () => {
        const res = await api('overview', {})
        const list = (res.hosts ?? []).filter((x) => !x.jumpOnly).map((x) => ({ alias: x.alias, note: x.note ?? '' })) // 只当跳板机的不放进编号方块
        cacheHosts(list)
        setHosts(list)
        return list
      }, [])

      // 这个对话绑着机器、但这个浏览器还没缓存机器清单（比如第一次在网页版打开）：自己拉一次，
      // 不然头部只有一个空方块，看不出绑的是哪台
      useEffect(() => {
        if (alias && !hosts.length) refresh().catch(() => {})
      }, [alias, hosts.length, refresh])

      const click = async (target) => {
        setError('')
        setBusy(target?.alias ?? 'load')
        try {
          // 还没有缓存：先拉清单；只有一台就直接绑上，多台则显示出来让你点
          if (!target) {
            const list = await refresh()
            if (list.length === 1) {
              await bind(list[0].alias)
              checkNow(sessionId, list[0].alias, true)
            } else if (list.length === 0) setError(L('还没有机器：DSH 设置 → VPS 管理 → 添加', 'No machines yet: DSH Settings → VPS Manager → Add'))
            return
          }
          await switchMachine(sessionId, bind, alias === target.alias ? '' : target.alias)
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy('')
        }
      }

      // 方块颜色 = 连接状态（实测教训：原来绿只表示「选了这台」，连不上也是绿的）：
      //   灰 = 这个对话没选这台 · 黄（闪）= 正在连接 · 绿 = 已连上 · 红 = 选了但连不上
      // 每次只能选一台。用圆角方块而不是圆球：数字更好读、点击面积大、和 DSH 其他控件一致。
      const chip = (key, text, tone, title, onClick) => h('button', {
        key,
        type: 'button',
        onClick,
        title,
        'data-vps-chip': tone,
        style: {
          minWidth: 17,
          height: 17,
          padding: text.length > 1 ? '0 3px' : 0,
          borderRadius: 4,
          border: 'none',
          cursor: 'pointer',
          fontSize: 10,
          lineHeight: '17px',
          fontWeight: 600,
          background: CHIP_BG[tone],
          color: '#fff',
          opacity: tone === 'off' ? 0.45 : 1,
          animation: tone === 'checking' ? 'dshVpsPulse 1s ease-in-out infinite' : 'none',
          flex: '0 0 auto',
        },
      }, text)

      // 终端按钮：紧跟在 VPS 后面，一直在（位置不跳），仍是开关。
      // 已绑定：没开 → 打开；开着 → 最小化；最小化 → 恢复。
      // 没绑定：只有一台机器就顺手绑上并打开；多台时先点后面的编号选一台。
      const clickTerminal = async () => {
        if (alias) {
          toggleTerminal(sessionId, alias)
          return
        }
        setError('')
        try {
          const list = hosts.length ? hosts : await refresh()
          if (list.length === 1) {
            setBusy(list[0].alias)
            await bind(list[0].alias)
            checkNow(sessionId, list[0].alias, true)
            openTerminal(sessionId, list[0].alias)
          } else if (list.length === 0) {
            setError(L('还没有机器：DSH 设置 → VPS 管理 → 添加', 'No machines yet: DSH Settings → VPS Manager → Add'))
          } else {
            setError(L('先点后面的编号选一台机器，再打开终端', 'Pick a machine with one of the numbers first, then open the terminal'))
          }
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy('')
        }
      }

      const terminalButton = h('button', {
        key: 'terminal',
        type: 'button',
        'data-vps-terminal': '',
        onClick: clickTerminal,
        title: !alias
          ? (hosts.length > 1 ? L('先点后面的编号选一台机器，再打开终端', 'Pick a machine with one of the numbers first, then open the terminal') : L('打开终端：跟在 ssh 里一样操作', 'Open the terminal: works just like ssh'))
          : termView === 'minimized' ? L('终端在后台运行，点一下恢复', 'The terminal is running in the background; click to restore')
            : termView ? L('最小化终端（在后台继续运行）', 'Minimize the terminal (keeps running in the background)') : L(`打开 ${alias} 的终端：跟在 ssh 里一样操作`, `Open the terminal on ${alias}: works just like ssh`),
        style: {
          position: 'relative',
          height: 17,
          padding: '0 4px',
          marginRight: 2,
          borderRadius: 4,
          border: termView ? `1px solid ${T.accent}` : line,
          background: termView && termView !== 'minimized' ? T.accent : 'transparent',
          color: termView && termView !== 'minimized' ? '#fff' : 'inherit',
          opacity: alias ? 1 : 0.55,
          cursor: 'pointer',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 10,
          lineHeight: '15px',
          fontWeight: 600,
          flex: '0 0 auto',
        },
      },
        '>_',
        // 最小化着：右上角一个小绿点，表示终端在后台跑着
        termView === 'minimized' ? h('span', {
          'data-vps-terminal-running': '',
          style: {
            position: 'absolute', top: -3, right: -3, width: 6, height: 6, borderRadius: '50%',
            background: T.ok, border: '1px solid var(--dsw-alias-bg-base, #fff)',
          },
        }) : null)

      // 外面一圈浅色细框：一眼看出 VPS、终端、机器方块是同一个插件的一组按钮。
      // 颜色取 DSH 主题的边框变量，深浅色都合适
      const wrap = (children) => h('span', {
        'data-vps-group': '',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          fontSize: 12,
          height: 25,
          boxSizing: 'border-box',
          padding: '0 4px 0 7px',
          border: '1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.25))',
          borderRadius: 8,
        },
        title: error || undefined,
      },
        h('span', { style: { opacity: 0.7, letterSpacing: 0.3 } }, 'VPS'),
        terminalButton,
        children)

      if (!hosts.length) {
        return wrap(chip('load', busy ? '·' : '', 'off', error || L('点一下绑定这个对话要操作的 VPS', 'Click to bind the VPS this conversation operates on'), () => click(null)))
      }

      return wrap(hosts.map((host, i) => {
        const name = L(`${host.alias}${host.note ? `（${host.note}）` : ''}`, `${host.alias}${host.note ? ` (${host.note})` : ''}`)
        const tone = chipTone(host.alias === alias, reach)
        const title = {
          off: L(`点一下改成操作 ${name}`, `Click to operate ${name} instead`),
          checking: L(`正在连接 ${name}…`, `Connecting to ${name}…`),
          ok: L(`这个对话正在操作 ${name} · 已连上　点一下关掉`, `This conversation operates ${name} · connected. Click to turn off`),
          fail: L(`这个对话选了 ${name}，但连不上：${reach?.hint || '原因未知'}　输入框下方可以重试；点一下关掉`, `This conversation selected ${name}, but it is unreachable: ${reach?.hint || 'reason unknown'}. Retry below the input box; click to turn off`),
        }[tone]
        return chip(host.alias, busy === host.alias ? '·' : ballLabel(i), tone, title, () => click(host))
      }))
    }

    // —— 输入框下方：只在「你不问就会漏掉」的时候才冒一行 ——
    //
    // 判断标准（用户定的）：对话解决不了的，才有保留的意义。
    // 查询、跑命令、装软件，说话都能办，而且更自然 —— 所以按钮、命令框全部删掉。
    // 剩下的只有一件事对话给不了：**你不主动问就不会知道的状况**。
    // 所以这里平时渲染为空，只有这三种情况才出现一行：
    //   1. 有后台任务在跑（你关掉页面它还在跑，不说你不知道）
    //   2. 机器连不上
    //   3. 体检发现了该管的事（磁盘快满、有服务挂了）

    /**
     * 该不该打扰你：只报「你不主动问就不会知道」的事。
     * 一切正常时返回空数组 —— 平时一个像素都不占。
     */
    function alertsFor(alias, state) {
      const items = []
      const running = state?.running ?? []
      if (running.length) {
        const names = running.map((t) => t.meta?.recipeId ?? t.meta?.action ?? L('任务', 'task')).join(L('、', ', '))
        items.push({ tone: 'ok', text: L(`${alias} 上有 ${running.length} 个任务在跑：${names}`, `${running.length} tasks running on ${alias}: ${names}`) })
      }
      if (state?.reachable === false) {
        items.push({ tone: 'danger', text: L(`${alias} 连不上${state.hint ? `：${state.hint}` : '了'}`, `${alias} is unreachable${state.hint ? `: ${state.hint}` : ''}`), action: 'retry' })
      } else {
        const facts = state?.facts ?? {}
        const pct = Number(String(facts.disk_pct ?? '').replace('%', ''))
        if (pct >= 85) items.push({ tone: 'danger', text: L(`${alias} 磁盘已用 ${facts.disk_pct}`, `${alias} disk ${facts.disk_pct} used`) })
      }
      return items
    }

    const ALERT_TTL_MS = 60_000
    const alertCache = new Map() // alias → { at, data }

    // —— 连得上吗：顶部方块的颜色 ——
    //
    // 实测的教训：方块原来只表示「选了这台」，SSH 配置被卸载移走后照样是绿的，
    // 命令和终端却全部失败。现在方块颜色是测出来的连接状态：
    //   灰 = 这个对话没选这台 · 黄（闪）= 正在连接 · 绿 = 已连上 · 红 = 选了但连不上
    // 打开开关、打开这个对话、切回 DSH 窗口时现测（服务器 30 秒内测过就用上次的）；
    // 命令、AI 工具、终端每次连服务器的成败，服务器也会记下，这里每 30 秒读一次。

    const REACH_EVENT = 'dsh-vps:reach'
    const reachStore = new Map() // 别名 → { state: 'checking' | 'ok' | 'fail', hint, at }

    function setReach(alias, patch) {
      if (!alias) return
      reachStore.set(alias, { ...(reachStore.get(alias) ?? {}), ...patch })
      try {
        window.dispatchEvent(new CustomEvent(REACH_EVENT, { detail: { alias } }))
      } catch {
        // 老浏览器没有 CustomEvent 构造器
      }
    }

    function useReach(alias) {
      const [, force] = useState(0)
      useEffect(() => {
        const on = (e) => {
          if (e?.detail?.alias === alias) force((n) => n + 1)
        }
        window.addEventListener(REACH_EVENT, on)
        return () => window.removeEventListener(REACH_EVENT, on)
      }, [alias])
      return alias ? reachStore.get(alias) ?? null : null
    }

    /** 服务器给的结果 → 方块颜色 */
    function applyReach(alias, res) {
      if (!res || res.alias !== alias || typeof res.reachable !== 'boolean') return
      setReach(alias, { state: res.reachable ? 'ok' : 'fail', hint: res.hint || '', at: res.checkedAt || null })
    }

    /** 现测一次。force：不用缓存（打开开关、点重试）。已有结果时不闪黄，免得每次打开对话都跳一下 */
    async function checkNow(sessionId, alias, force = false) {
      if (!sessionId || !alias) return null
      if (force || !reachStore.get(alias)?.state) setReach(alias, { state: 'checking' })
      try {
        const res = await api('session/status', { sessionId, check: force ? 'force' : true })
        applyReach(alias, res)
        return res
      } catch (error) {
        setReach(alias, { state: 'fail', hint: error.message })
        return null
      }
    }

    const REACH_POLL_MS = 30_000

    function VpsAlert(props) {
      const alertRef = useOwnRow()
      const sessionId = props?.sessionId ? String(props.sessionId) : ''
      const { alias } = useBinding(sessionId)
      const reach = useReach(alias)
      const [state, setState] = useState(null)

      // 打开对话：测连接 + 读体检和任务；头部和服务器的绑定不一致时对齐
      useEffect(() => {
        if (!alias) {
          setState(null)
          return undefined
        }
        let alive = true
        ;(async () => {
          const status = await checkNow(sessionId, alias, false)
          // 头部显示的绑定和服务器记的不一致：一律以服务器为准（实测：头部是绿的，/vps-disk 却说没开开关）。
          // 头部状态存在浏览器本地，桌面版和网页版是两个浏览器；在一边关掉开关，另一边打开这个对话时
          // 不能又把它绑回去 —— 服务器没记就变灰，记的是另一台（/vps-use 改过）就跟着换
          if (status && status.alias !== alias) {
            writeBinding(sessionId, status.alias || '')
            if (!status.alias && termStore.has(sessionId)) endTerminal(sessionId, { confirm: false })
            try {
              window.dispatchEvent(new CustomEvent(BIND_EVENT, { detail: { sessionId, alias: status.alias || '' } }))
            } catch {
              // 老浏览器没有 CustomEvent 构造器
            }
            return
          }
          const cached = alertCache.get(alias)
          if (cached && Date.now() - cached.at < ALERT_TTL_MS) {
            if (alive) setState(cached.data)
            return
          }
          try {
            const tasks = await api('tasks/list', { alias }).catch(() => ({ tasks: [] }))
            const data = {
              facts: status?.facts ?? {},
              running: (tasks.tasks ?? []).filter((t) => t.state === 'running'),
            }
            alertCache.set(alias, { at: Date.now(), data })
            if (alive) setState(data)
          } catch {
            // 读不到就当没事，别为了报错占地方
          }
        })()

        // 切回 DSH 窗口时再测；平时每 30 秒读一次服务器记下的结果（命令、AI 工具连不上也会反映出来）
        const onVisible = () => {
          if (document.visibilityState === 'visible') checkNow(sessionId, alias, false)
        }
        const poll = setInterval(() => {
          if (document.visibilityState !== 'visible') return
          api('session/status', { sessionId }).then((res) => applyReach(alias, res)).catch(() => {})
        }, REACH_POLL_MS)
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          clearInterval(poll)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [alias, sessionId])

      if (!alias) return null
      const reachable = reach?.state === 'fail' ? false : reach?.state === 'ok' ? true : null
      const items = alertsFor(alias, { ...(state ?? {}), reachable, hint: reach?.hint ?? '' })
      if (!items.length) return null // 没事就什么都不显示

      return dockRow(alertRef, h('div', {
        style: {
          ...DOCK_WIDTH,
          marginTop: 6,
          padding: '4px 10px',
          border: line,
          borderRadius: 8,
          fontSize: 12,
          background: T.layer,
        },
      }, items.map((item, i) => h('div', {
        key: i,
        style: {
          display: 'flex', alignItems: 'center', gap: 8,
          color: item.tone === 'danger' ? T.danger : 'inherit', opacity: item.tone === 'ok' ? 0.85 : 1,
        },
      },
        h('span', { style: { flex: 1, minWidth: 0 } }, `• ${item.text}`),
        item.action === 'retry' ? h('button', {
          type: 'button',
          onClick: () => checkNow(sessionId, alias, true),
          disabled: reach?.state === 'checking',
          style: {
            border: line, background: 'transparent', color: 'inherit', borderRadius: 6,
            padding: '1px 8px', fontSize: 12, cursor: 'pointer', flex: '0 0 auto',
          },
        }, reach?.state === 'checking' ? L('连接中…', 'Connecting…') : L('重试', 'Retry')) : null))))
    }

    // ——————————————————————— 对话里的终端 ———————————————————————
    //
    // /vps-sh 一问一答，菜单脚本、top、vim 这类要反复按键的程序用不了；这里是真终端：
    // xterm.js ⇄ WebSocket ⇄ 插件 ⇄ ssh -tt ⇄ 服务器上的伪终端。
    //
    // DSH 两种形态通用：连接地址用 location.origin 拼（http→ws、https→wss），
    // Desktop 的 127.0.0.1:端口、dsh web 的本机 / 局域网地址、反向代理的域名都一样。
    // 浏览器 WebSocket 加不了请求头，token 放在子协议里带过去。
    //
    // 窗口三态（用户定的，照 macOS 的红黄绿）：
    //   normal     输入框下方的终端，右下角可拖高度
    //   minimized  黄色 −：缩成输入框下方的一条横栏，点横栏回来
    //   maximized  绿色：终端撑满对话区，输入框被推到最上面
    //   红色 ×：结束这个终端（服务器上的 shell 一起结束）
    // 第四种位置 sidebar：扩展到 DSH 的右侧栏（「VPS 终端」页签），输入框下方只留一条横栏。
    // 关掉那个页签终端不结束，回到输入框下方的横栏
    // 顶部 >_ 仍是开关：没开 → 打开；开着 → 最小化；最小化 → 恢复。
    //
    // 终端不属于某个 React 组件，而是每个对话一个常驻会话（termStore）：
    // 最小化、切走对话、再回来，屏幕内容和服务器上的 shell 都还在。
    // 刷新页面或断网时，服务器把会话保留一段时间（设置里可调），回来按记下的会话 id
    // 接上，从断开处补发输出。xterm.js 三百多 KB，第一次打开终端时才加载。

    const XTERM_VERSION = '6.0.0'
    const TERMINAL_PROTOCOL = 'dsh-vps-terminal'
    const TERM_EVENT = 'dsh-vps:terminal'
    const TERM_HEIGHT_KEY = 'dsh-vps:terminal-height'
    const TERM_PREFS_KEY = 'dsh-vps:terminal-prefs'
    const TERM_PREFS_EVENT = 'dsh-vps:terminal-prefs'
    const TERM_RESUME_PREFIX = 'dsh-vps:term:'
    const TERM_THEMES = [
      { value: 'system', get label() { return L('跟随系统', 'Follow system') } },
      { value: 'dark', get label() { return L('暗色', 'Dark') } },
      { value: 'light', get label() { return L('白色', 'Light') } },
    ]
    const TERM_KEEP = [
      { value: 5, get label() { return L('5 分钟', '5 minutes') } },
      { value: 10, get label() { return L('10 分钟', '10 minutes') } },
      { value: 30, get label() { return L('30 分钟', '30 minutes') } },
      { value: 60, get label() { return L('1 小时', '1 hour') } },
    ]
    const TERM_KEYS = ['keydown', 'keypress', 'keyup', 'paste', 'copy', 'cut']
    const RETRY_DELAYS = [1000, 2000, 4000]

    /** 连接地址：跟着页面走，http→ws，https→wss */
    function terminalUrl(origin, sessionId, cols, rows, extra = {}) {
      const url = new URL('/api-vps/ws/terminal', origin)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      const q = new URLSearchParams({ sessionId, cols: String(cols), rows: String(rows) })
      for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
      q.set('lang', lang()) // 实时连接加不了请求头：终端里的提示照界面的语言说
      url.search = q.toString()
      return url.toString()
    }

    let xtermLoading = null

    function loadXterm() {
      if (xtermLoading) return xtermLoading
      const asset = (file) => `${window.location.origin}/api-vps/assets/${file}?v=${XTERM_VERSION}`
      // 必须等样式表加载完再建终端（实测）：样式没到时量出来的字符宽度不对，
      // 终端会按一两列打开，服务器那头的 shell 也按这个宽度折行
      const css = new Promise((resolve) => {
        try {
          if (document.querySelector('link[data-dsh-vps-xterm][data-loaded]')) return resolve()
          let link = document.querySelector('link[data-dsh-vps-xterm]')
          if (!link) {
            link = document.createElement('link')
            link.rel = 'stylesheet'
            link.href = asset('xterm.css')
            link.setAttribute('data-dsh-vps-xterm', '')
            document.head.appendChild(link)
          }
          const done = () => {
            link.setAttribute('data-loaded', '')
            resolve()
          }
          link.addEventListener('load', done, { once: true })
          link.addEventListener('error', () => resolve(), { once: true }) // 样式加载不了也能用，只是不好看
          setTimeout(resolve, 4000)
        } catch {
          resolve()
        }
      })
      xtermLoading = Promise.all([import(asset('xterm.mjs')), import(asset('addon-fit.mjs')), css])
        .then(([xterm, fit]) => ({ Terminal: xterm.Terminal, FitAddon: fit.FitAddon }))
        .catch((error) => {
          xtermLoading = null // 下次点开再试
          throw error
        })
      return xtermLoading
    }

    function readTerminalHeight() {
      try {
        const n = Number(window.localStorage?.getItem(TERM_HEIGHT_KEY))
        return n >= 120 && n <= 2000 ? n : 300
      } catch {
        return 300
      }
    }

    // —— 终端设置：存在 host 的 hosts.yml，本地缓存一份让终端打开时立刻可用 ——

    function normalizeTermPrefs(raw) {
      const fontSize = Math.floor(Number(raw?.fontSize))
      const keep = Math.floor(Number(raw?.keepMinutes))
      return {
        theme: TERM_THEMES.some((t) => t.value === raw?.theme) ? raw.theme : 'system',
        fontSize: fontSize >= 11 && fontSize <= 20 ? fontSize : 13,
        keepMinutes: keep >= 1 && keep <= 1440 ? keep : 10,
        // 右侧栏开始页要不要放「VPS 终端」入口：默认不放（用户定的），从终端标题栏的小图标扩展过去就行
        sidebarEntry: raw?.sidebarEntry === true,
      }
    }

    function readTermPrefs() {
      try {
        return normalizeTermPrefs(JSON.parse(window.localStorage?.getItem(TERM_PREFS_KEY) || 'null'))
      } catch {
        return normalizeTermPrefs(null)
      }
    }

    /** 设置变了：写缓存、通知界面、已经开着的终端立刻换字号和配色 */
    function writeTermPrefs(raw) {
      const prefs = normalizeTermPrefs(raw)
      try {
        window.localStorage?.setItem(TERM_PREFS_KEY, JSON.stringify(prefs))
      } catch {
        // 写不了就只在这次页面里生效
      }
      for (const entry of termStore.values()) applyPrefs(entry)
      try {
        window.dispatchEvent(new CustomEvent(TERM_PREFS_EVENT, { detail: prefs }))
      } catch {
        // 老浏览器没有 CustomEvent 构造器
      }
      return prefs
    }

    let prefsFetched = false
    function refreshTermPrefs() {
      if (prefsFetched) return
      prefsFetched = true
      api('terminal/prefs', {})
        .then((res) => writeTermPrefs(res.terminal))
        .catch(() => {
          prefsFetched = false
        })
    }

    function useTermPrefs() {
      const [prefs, setPrefs] = useState(() => readTermPrefs())
      useEffect(() => {
        const on = () => setPrefs(readTermPrefs())
        window.addEventListener(TERM_PREFS_EVENT, on)
        return () => window.removeEventListener(TERM_PREFS_EVENT, on)
      }, [])
      return prefs
    }

    // —— 跟 DSH 的主题走 ——
    //
    // 输入框下方那一栏是「居中排列」的弹性布局，里面的东西不写宽度就会缩到最窄（实测）。
    // DSH 自己的输入框卡片写的是「宽 100%、最大宽度 --dsh-composer-card-max-width」，照抄。
    // 插槽外层是 display:contents，不占布局，所以这里的宽度就是相对那一栏算的。
    const DOCK_WIDTH = {
      boxSizing: 'border-box',
      width: '100%',
      maxWidth: 'var(--dsh-composer-card-max-width, 100%)',
    }

    // 颜色和字体全部取 DSH 主题变量（与输入框卡片同一套），深浅色切换时即时跟随。
    // DSH 没有终端专用的 16 色表：按深浅两套底色各调一份看得清的，蓝红绿用 DSH 自己的色值。
    const DS = {
      bg: 'var(--dsw-specific-input-major, var(--dsw-alias-bg-base, #fff))',
      text: 'var(--dsw-alias-label-primary, #0f1115)',
      secondary: 'var(--dsw-alias-label-secondary, #4b4f56)',
      tertiary: 'var(--dsw-alias-label-tertiary, #81858c)',
      border: 'var(--dsw-alias-border-l2, rgba(0,0,0,0.1))',
      divider: 'var(--dsw-alias-border-l1, rgba(0,0,0,0.04))',
      // 板块边框、填空框、分段按钮：和设置页同一套（见上面 T 的说明）
      edge: 'var(--dsw-alias-border-l3, rgba(0,0,0,0.12))',
      field: 'var(--dsw-alias-border-l4, rgba(0,0,0,0.16))',
      segTrack: 'var(--dsw-alias-markdown-code-segment-unselected, #f1f3f5)',
      segOn: 'var(--dsw-alias-markdown-code-segment-selected, #fff)',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,0.06))',
      tip: 'var(--dsw-specific-tip, rgba(127,127,127,0.08))',
      accent: 'var(--dsw-alias-state-business-primary, #4176e6)',
      // 卡片上「+AI」的颜色：DSH 的主题蓝和紫色各一半，醒目但和蓝色协调，深浅色跟着主题蓝变
      ai: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 50%, #8b5cf6)',
      ok: 'var(--dsw-alias-state-success-primary, #22c55e)',
      danger: 'var(--dsw-alias-state-error-primary, #ec1313)',
      scrollbar: 'var(--dsw-alias-scrollbar-bg-l2, rgba(127,127,127,0.3))',
      code: 'var(--ds-font-family-code, "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, Courier, "PingFang SC", "Microsoft YaHei", monospace)',
      shadow: 'var(--dsw-elevation-soft, none)',
      selected: 'var(--dsw-alias-interactive-bg-selected, rgba(80,130,240,0.16))',
      // 「状态」页签：警告黄、各状态的浅底色、AI 解读框的浅蓝底（DSH 自己的状态色，深浅色跟着变）
      warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
      okBg: 'var(--dsw-alias-state-success-tertiary, rgba(34,197,94,0.12))',
      warnBg: 'var(--dsw-alias-state-warn-tertiary, rgba(217,119,6,0.13))',
      dangerBg: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #ec1313) 11%, transparent)',
      infoBg: 'var(--dsw-alias-state-business-tertiary, rgba(65,118,230,0.09))',
      track: 'color-mix(in srgb, var(--dsw-alias-label-tertiary, #81858c) 18%, transparent)',
    }

    const ANSI = {
      light: {
        black: '#0f1115', red: '#ec1313', green: '#1a7f37', yellow: '#9a6700',
        blue: '#4176e6', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
        brightBlack: '#57606a', brightRed: '#ef4444', brightGreen: '#22a355', brightYellow: '#b7791f',
        brightBlue: '#5686fe', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#81858c',
      },
      dark: {
        black: '#5e6168', red: '#f25a5a', green: '#4ed17e', yellow: '#e3b341',
        blue: '#679efe', magenta: '#bc8cff', cyan: '#39c5cf', white: '#d0d3d8',
        brightBlack: '#81858c', brightRed: '#ff8080', brightGreen: '#6fdd96', brightYellow: '#f0cc6b',
        brightBlue: '#8fb6ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#f9fafb',
      },
    }

    function isDarkTheme() {
      try {
        return document.body.hasAttribute('data-ds-dark-theme')
      } catch {
        return false
      }
    }

    /** CSS 变量 → 具体颜色：xterm 画在 canvas 上，不认 var() */
    function resolveCss(anchor, property, value) {
      const probe = document.createElement('span')
      probe.style.display = 'none'
      probe.style[property] = value
      anchor.appendChild(probe)
      const out = window.getComputedStyle(probe)[property]
      probe.remove()
      return out
    }

    function withAlpha(color, alpha) {
      const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(String(color))
      return m ? `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${alpha})` : color
    }

    // 选了「暗色」或「白色」时不跟 DSH 走：用 DSH 那一套配色的具体值，面板和终端一起换
    const SCHEME = {
      light: {
        bg: '#ffffff', text: '#0f1115', secondary: '#4b4f56', tertiary: '#81858c',
        border: 'rgba(0,0,0,0.1)', divider: 'rgba(0,0,0,0.05)', hover: 'rgba(38,49,72,0.06)',
        tip: '#f5f6f7', accent: '#4176e6', ai: '#6a5af0', ok: '#22c55e', danger: '#ec1313', scrollbar: 'rgba(0,0,0,0.12)',
        selected: 'rgba(65,118,230,0.12)',
        warn: '#d97706', okBg: 'rgba(34,197,94,0.12)', warnBg: 'rgba(217,119,6,0.12)', dangerBg: 'rgba(236,19,19,0.09)',
        infoBg: 'rgba(65,118,230,0.08)', track: 'rgba(0,0,0,0.07)',
        edge: 'rgba(0,0,0,0.12)', field: 'rgba(0,0,0,0.16)', segTrack: '#f1f3f5', segOn: '#ffffff',
      },
      dark: {
        bg: '#2c2c2e', text: '#f9fafb', secondary: '#d0d3d8', tertiary: '#adb2b8',
        border: 'rgba(255,255,255,0.12)', divider: 'rgba(255,255,255,0.06)', hover: 'rgba(255,255,255,0.08)',
        tip: '#353638', accent: '#679efe', ai: '#9f8fff', ok: '#22c55e', danger: '#f25a5a', scrollbar: 'rgba(255,255,255,0.16)',
        selected: 'rgba(103,158,254,0.22)',
        warn: '#f5a524', okBg: 'rgba(34,197,94,0.16)', warnBg: 'rgba(245,165,36,0.16)', dangerBg: 'rgba(242,90,90,0.16)',
        infoBg: 'rgba(103,158,254,0.13)', track: 'rgba(255,255,255,0.10)',
        edge: 'rgba(255,255,255,0.16)', field: 'rgba(255,255,255,0.2)', segTrack: '#1b1b1c', segOn: '#353638',
      },
    }

    /** 面板用的颜色：跟随系统 = DSH 主题变量；暗色 / 白色 = 固定值 */
    function termChrome(theme) {
      return theme === 'dark' || theme === 'light' ? { ...DS, ...SCHEME[theme] } : DS
    }

    function termIsDark(theme) {
      return theme === 'dark' ? true : theme === 'light' ? false : isDarkTheme()
    }

    /** xterm 的配色（它画在 canvas 上，颜色要换成具体值） */
    function terminalTheme(anchor, theme = 'system') {
      const c = termChrome(theme)
      const dark = termIsDark(theme)
      const color = (v) => resolveCss(anchor, 'color', v)
      const background = color(c.bg)
      const accent = color(c.accent)
      return {
        ...(dark ? ANSI.dark : ANSI.light),
        background,
        foreground: color(c.text),
        cursor: accent,
        cursorAccent: background,
        selectionBackground: withAlpha(accent, dark ? 0.4 : 0.25),
        scrollbarSliderBackground: color(c.scrollbar),
        scrollbarSliderHoverBackground: withAlpha(color(c.tertiary), 0.5),
        scrollbarSliderActiveBackground: withAlpha(color(c.tertiary), 0.7),
      }
    }

    // —— 每个对话一个常驻终端 ——

    const termStore = new Map() // 对话 id → 终端

    function termEmit(entry) {
      entry.version += 1
      try {
        window.dispatchEvent(new CustomEvent(TERM_EVENT, { detail: { sessionId: entry.sessionId } }))
      } catch {
        // 老浏览器没有 CustomEvent 构造器
      }
    }

    /** 头部按钮、输入框下方都订阅同一个对话的终端状态 */
    function useTermState(sessionId) {
      const [, force] = useState(0)
      useEffect(() => {
        const on = (e) => {
          if (e?.detail?.sessionId === sessionId) force((n) => n + 1)
        }
        window.addEventListener(TERM_EVENT, on)
        return () => window.removeEventListener(TERM_EVENT, on)
      }, [sessionId])
      return termStore.get(sessionId) ?? null
    }

    /** 不在屏幕上的终端放这里：页面外、但有尺寸，xterm 照常接收输出 */
    let termHolderEl = null
    function termHolder() {
      if (termHolderEl?.isConnected) return termHolderEl
      termHolderEl = document.createElement('div')
      termHolderEl.setAttribute('data-dsh-vps-terminal-holder', '')
      Object.assign(termHolderEl.style, {
        position: 'fixed', left: '-10000px', top: '0', width: '900px', height: '320px',
        overflow: 'hidden', visibility: 'hidden', pointerEvents: 'none',
      })
      document.body.appendChild(termHolderEl)
      return termHolderEl
    }

    // 刷新页面后按记下的会话 id 接回（服务器那头还保留着的话）
    function saveResume(entry) {
      try {
        if (!entry.id) return
        window.localStorage?.setItem(TERM_RESUME_PREFIX + entry.sessionId,
          JSON.stringify({ id: entry.id, alias: entry.alias, view: entry.view }))
      } catch {
        // 写不了就只是刷新后接不回
      }
    }

    function clearResume(sessionId) {
      try {
        window.localStorage?.removeItem(TERM_RESUME_PREFIX + sessionId)
      } catch {
        // 无所谓
      }
    }

    function readResume(sessionId) {
      try {
        const raw = JSON.parse(window.localStorage?.getItem(TERM_RESUME_PREFIX + sessionId) || 'null')
        return raw && typeof raw.id === 'string' && typeof raw.alias === 'string' ? raw : null
      } catch {
        return null
      }
    }

    function createEntry(sessionId, alias, view) {
      const el = document.createElement('div')
      el.style.width = '100%'
      el.style.height = '100%'
      // xterm.js 借用 VS Code 的滚动阴影，默认黑色，贴着终端四边画出细灰线（实测）
      el.style.setProperty('--vscode-scrollbar-shadow', 'transparent')
      termHolder().appendChild(el)
      const entry = {
        key: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        sessionId, alias, view,
        restoreView: 'normal', // 最小化前是普通还是最大化
        status: 'loading', note: '',
        id: null, received: 0, startedAt: Date.now(),
        term: null, fit: null, socket: null, el,
        ended: false, closedByUs: false, retries: 0, retryTimer: null, themeObserver: null,
        version: 0,
      }
      termStore.set(sessionId, entry)
      return entry
    }

    /** 面板里切「终端」「文件」「状态」：终端一直在后台跑，切回来接着用 */
    function setTab(entry, tab) {
      entry.tab = tab
      if (tab === 'files') entry.filesOpened = true
      if (tab === 'status') entry.statusOpened = true
      termEmit(entry)
      if (tab === 'terminal') {
        setTimeout(() => {
          try {
            entry.fit?.fit()
            entry.term?.focus()
          } catch {
            // 终端已经销毁
          }
        }, 80)
      }
    }

    function setView(entry, view) {
      if (view === 'minimized' && entry.view !== 'minimized') entry.restoreView = entry.view
      entry.view = view
      saveResume(entry)
      termEmit(entry)
    }

    function applyPrefs(entry) {
      if (!entry.term) return
      const prefs = readTermPrefs()
      try {
        entry.term.options.fontSize = prefs.fontSize
        entry.term.options.theme = terminalTheme(entry.el, prefs.theme)
        if (entry.el.parentElement !== termHolderEl) entry.fit?.fit()
      } catch {
        // 终端已经销毁
      }
    }

    function sendTerm(entry, data) {
      if (entry.socket?.readyState === 1) entry.socket.send(JSON.stringify(data))
    }

    /** 建 xterm 并连上。resume：接回服务器上还留着的会话 */
    /** 等面板把终端挂上（React 的副作用在下一帧才跑），最小化着的就不等 */
    function whenPlaced(entry) {
      return new Promise((resolve) => {
        const started = Date.now()
        const check = () => {
          if (entry.disposed || entry.view === 'minimized' || entry.el.parentElement !== termHolderEl || Date.now() - started > 300) return resolve()
          requestAnimationFrame(check)
        }
        check()
      })
    }

    function startTerm(entry, resume) {
      loadXterm().then(async (mods) => {
        await whenPlaced(entry)
        return mods
      }).then(({ Terminal, FitAddon }) => {
        if (entry.disposed) return
        const prefs = readTermPrefs()
        const term = new Terminal({
          cursorBlink: true,
          fontSize: prefs.fontSize,
          fontFamily: resolveCss(entry.el, 'fontFamily', DS.code) || 'monospace',
          scrollback: 5000,
          theme: terminalTheme(entry.el, prefs.theme),
        })
        const fit = new FitAddon()
        term.loadAddon(fit)
        term.open(entry.el)
        entry.term = term
        entry.fit = fit
        if (entry.el.parentElement !== termHolderEl) {
          try {
            fit.fit()
          } catch {
            // 容器还没尺寸
          }
        }
        // Windows / Linux 的习惯：选中了文字时 Ctrl+C 是复制（没选中才是中断），Ctrl+Shift+C 也复制。
        // Mac 用 ⌘C，不走这里。粘贴（Ctrl+V / ⌘V）浏览器本来就会交给终端
        if (!/Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '')) {
          term.attachCustomKeyEventHandler((e) => {
            if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey || e.key.toLowerCase() !== 'c') return true
            if (!e.shiftKey && !term.hasSelection()) return true
            const text = term.getSelection()
            if (text) navigator.clipboard?.writeText(text).catch(() => {})
            term.clearSelection()
            e.preventDefault()
            return false
          })
        }
        term.onData((data) => sendTerm(entry, { t: 'i', d: data }))
        term.onResize(({ cols, rows }) => sendTerm(entry, { t: 'r', cols, rows }))
        // DSH 切换深浅色：改的是 body 上的属性和变量。只有「跟随系统」才需要跟
        entry.themeObserver = new MutationObserver(() => {
          if (readTermPrefs().theme === 'system') applyPrefs(entry)
        })
        entry.themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })
        connectTerm(entry, resume)
      }).catch((error) => {
        if (entry.disposed) return
        entry.status = 'closed'
        entry.note = L(`终端组件加载失败：${error?.message ?? error}`, `The terminal component failed to load: ${error?.message ?? error}`)
        termEmit(entry)
      })
    }

    /**
     * 实时连接（终端）连哪里：DSH 官方桌面版的页面从本地打开（dsh-app://），实时连接要直连 DSH 服务，
     * 地址由 DSH 给在 __DSH_TRANSPORT__.streamBaseUrl（桌面版会替这条连接带上登录信息）；其他情况就是页面自己的地址
     */
    function streamOrigin() {
      const base = globalThis.__DSH_TRANSPORT__?.streamBaseUrl
      return typeof base === 'string' && /^https?:\/\//.test(base) ? base : window.location.origin
    }

    function connectTerm(entry, resume, tokenTried = false) {
      const token = window.__DSH_VPS_TOKEN__ || ''
      if (!token) {
        if (!tokenTried) {
          // 页面里还没有令牌：悄悄取一个再连
          refreshToken().then(() => {
            if (!entry.disposed) connectTerm(entry, resume, true)
          })
          return
        }
        entry.status = 'closed'
        entry.note = L('页面里没有 VPS 管理的令牌：刷新页面再试', 'The page has no VPS Manager token: reload the page and try again')
        termEmit(entry)
        return
      }
      const term = entry.term
      const extra = resume ? { resume: resume.id, since: resume.since, resumeOnly: resume.only ? 1 : '' } : {}
      entry.status = entry.status === 'reconnecting' ? 'reconnecting' : 'connecting'
      entry.closedByUs = false
      termEmit(entry)
      let socket
      try {
        socket = new WebSocket(terminalUrl(streamOrigin(), entry.sessionId, term.cols, term.rows, extra), [TERMINAL_PROTOCOL, token])
      } catch (error) {
        entry.status = 'closed'
        entry.note = L(`连不上终端服务：${error.message}`, `Cannot reach the terminal service: ${error.message}`)
        termEmit(entry)
        return
      }
      socket.binaryType = 'arraybuffer'
      entry.socket = socket
      let finished = false // 服务器明确说了结果（结束 / 没了 / 让位），不用自动重连
      let opened = false
      socket.addEventListener('open', () => {
        opened = true
      })
      socket.onmessage = (event) => {
        if (typeof event.data !== 'string') {
          const bytes = new Uint8Array(event.data)
          entry.received += bytes.length
          term.write(bytes)
          return
        }
        let msg = null
        try {
          msg = JSON.parse(event.data)
        } catch {
          return
        }
        if (msg?.t === 'ready') {
          if (msg.resizable) setReach(entry.alias, { state: 'ok', hint: '', at: new Date().toISOString() })
          entry.id = msg.id
          entry.received = Number(msg.offset) || 0
          entry.status = 'open'
          entry.note = ''
          entry.retries = 0
          saveResume(entry)
          termEmit(entry)
          if (entry.view !== 'minimized') term.focus()
        } else if (msg?.t === 'error') {
          entry.note = msg.message || L('终端出错了', 'The terminal ran into an error')
          termEmit(entry)
        } else if (msg?.t === 'exit') {
          if (msg.code === 255 && msg.hint) setReach(entry.alias, { state: 'fail', hint: msg.hint, at: new Date().toISOString() })
          finished = true
          entry.ended = true
          entry.note = msg.hint ? L(`连接断开：${msg.hint}`, `Disconnected: ${msg.hint}`) : msg.code === 0 ? L('已退出', 'Exited') : L(`连接断开（退出码 ${msg.code ?? msg.signal}）`, `Disconnected (exit code ${msg.code ?? msg.signal})`)
          clearResume(entry.sessionId)
          termEmit(entry)
        } else if (msg?.t === 'gone') {
          finished = true
          entry.ended = true
          entry.id = null
          clearResume(entry.sessionId)
          if (entry.view === 'minimized') {
            disposeEntry(entry) // 最小化着的终端已经没了：横栏也不留
            return
          }
          entry.note = L('上次的终端已经结束了（断开超过保留时间）。点「重新连接」开一个新的', 'The previous terminal has ended (it was disconnected longer than the keep time). Click "Reconnect" to open a new one')
          termEmit(entry)
        } else if (msg?.t === 'taken') {
          finished = true
          entry.note = L('这个终端在别的窗口打开了', 'This terminal was opened in another window')
          termEmit(entry)
        }
      }
      socket.onclose = () => {
        if (entry.disposed || entry.socket !== socket) return
        entry.socket = null
        // 还没连上就被拒：多半是令牌对不上（DSH 重启过、插件热更新过）。悄悄换个新令牌再连一次
        if (!opened && !finished && !tokenTried) {
          const stale = window.__DSH_VPS_TOKEN__
          refreshToken().then((ok) => {
            if (entry.disposed) return
            if (ok && window.__DSH_VPS_TOKEN__ !== stale) connectTerm(entry, resume, true)
            else {
              tokenTried = true
              socket.onclose?.()
            }
          })
          entry.socket = socket
          return
        }
        // 意外断开（网络抖、DSH 重启中）：服务器还留着会话，自动接回几次
        if (!finished && !entry.closedByUs && entry.id && entry.retries < RETRY_DELAYS.length) {
          entry.status = 'reconnecting'
          termEmit(entry)
          const delay = RETRY_DELAYS[entry.retries]
          entry.retries += 1
          // 只接回，不新开：服务器那头已经没了（比如 DSH 重启过）就如实告诉用户，
          // 不能悄悄开一个新 shell 接在旧屏幕后面
          entry.retryTimer = setTimeout(() => {
            if (!entry.disposed) connectTerm(entry, { id: entry.id, since: entry.received, only: true })
          }, delay)
          return
        }
        entry.status = 'closed'
        if (!entry.note) entry.note = entry.id ? L('连接断开了，点「重新连接」接回', 'Disconnected. Click "Reconnect" to resume') : L('连不上终端服务：可能是登录过期或 DSH 刚重启过，刷新页面再试', 'Cannot reach the terminal service: the login may have expired or DSH just restarted; reload the page and try again')
        try {
          term.write(L('\r\n\x1b[2m[连接已断开]\x1b[0m\r\n', '\r\n\x1b[2m[disconnected]\x1b[0m\r\n'))
        } catch {
          // 终端已经销毁
        }
        termEmit(entry)
      }
    }

    /** 打开这个对话的终端：已有就恢复显示，没有就新开 */
    function openTerminal(sessionId, alias, view = 'normal') {
      let entry = termStore.get(sessionId)
      if (entry && entry.alias !== alias) {
        endTerminal(sessionId, { confirm: false })
        entry = null
      }
      if (entry) {
        setView(entry, entry.view === 'minimized' ? entry.restoreView : entry.view)
        return entry
      }
      refreshTermPrefs()
      entry = createEntry(sessionId, alias, view)
      termEmit(entry)
      startTerm(entry, null)
      return entry
    }

    /** 刷新页面后：服务器上还留着就接回，已经没了就什么都不做 */
    function restoreTerminal(sessionId, alias) {
      if (termStore.has(sessionId)) return
      const saved = readResume(sessionId)
      if (!saved) return
      if (saved.alias !== alias) {
        clearResume(sessionId)
        return
      }
      refreshTermPrefs()
      const view = ['normal', 'minimized', 'maximized', 'sidebar'].includes(saved.view) ? saved.view : 'normal'
      const entry = createEntry(sessionId, alias, view)
      entry.id = saved.id
      entry.status = 'reconnecting'
      termEmit(entry)
      startTerm(entry, { id: saved.id, since: 0, only: true })
    }

    /** 重新连接：服务器上还留着就接回，没了就开个新的 */
    function reconnectTerminal(entry) {
      clearTimeout(entry.retryTimer)
      entry.retries = 0
      entry.note = ''
      if (entry.ended || !entry.id) {
        entry.ended = false
        entry.id = null
        entry.received = 0
        entry.startedAt = Date.now()
        try {
          entry.term?.write(L('\r\n\x1b[2m[新的终端]\x1b[0m\r\n', '\r\n\x1b[2m[new terminal]\x1b[0m\r\n'))
        } catch {
          // 终端已经销毁
        }
        connectTerm(entry, null)
      } else {
        // 先试着接回；已经没了会收到 gone，再点一次就开新的
        connectTerm(entry, { id: entry.id, since: entry.received, only: true })
      }
    }

    function disposeEntry(entry) {
      entry.disposed = true
      clearTimeout(entry.retryTimer)
      entry.themeObserver?.disconnect()
      try {
        entry.closedByUs = true
        entry.socket?.close()
      } catch {
        // 已经关了
      }
      try {
        entry.term?.dispose()
      } catch {
        // 已经销毁
      }
      entry.el.remove()
      if (termStore.get(entry.sessionId) === entry) termStore.delete(entry.sessionId)
      clearResume(entry.sessionId)
      termEmit(entry)
    }

    /** 结束（红色 ×）：服务器上的 shell 一起结束 */
    function endTerminal(sessionId, { confirm = true } = {}) {
      const entry = termStore.get(sessionId)
      if (!entry) return
      if (confirm && entry.status === 'open' && typeof window.confirm === 'function'
        && !window.confirm(L('结束这个终端？服务器上的 shell 和里面正在跑的程序会一起结束。', 'End this terminal? The shell on the server and anything running in it will end too.'))) return
      sendTerm(entry, { t: 'end' })
      disposeEntry(entry)
    }

    /** 顶部 >_ 仍是开关：没开 → 打开；开着 → 最小化；最小化 → 恢复 */
    function toggleTerminal(sessionId, alias) {
      const entry = termStore.get(sessionId)
      if (!entry || entry.alias !== alias) return openTerminal(sessionId, alias)
      if (entry.view === 'sidebar') revealTermSidebar() // 在右侧栏：把右侧栏翻到终端
      else if (entry.view === 'minimized') setView(entry, entry.restoreView)
      else setView(entry, 'minimized')
      return entry
    }

    // —— 扩展到右侧栏 / 放回输入框下方 ——
    const TERM_TAB_ID = 'dsh-vps-manager/terminal'
    const TERM_KIND = 'vps-manager-terminal'
    function revealTermSidebar() {
      try {
        sidebarRightApi?.openTab?.(TERM_KIND)
      } catch (error) {
        console.warn('[dsh-vps-manager] 打不开右侧栏', error)
      }
    }
    /** 搬到右侧栏：在「状态」页时换回终端页（状态有自己的「VPS 状态」页签） */
    function moveTermToSidebar(entry, reveal = true) {
      if (reveal && !sidebarRightApi?.openTab) return
      if (entry.view !== 'sidebar') {
        entry.restoreView = entry.view === 'minimized' ? entry.restoreView : entry.view
        if (entry.restoreView === 'sidebar') entry.restoreView = 'normal'
        if (entry.tab === 'status') entry.tab = 'terminal'
        setView(entry, 'sidebar')
      }
      if (reveal) revealTermSidebar()
    }
    /** 放回输入框下方：先改位置再关页签，关页签的处理就不会把它缩成横栏 */
    function moveTermToDock(entry, closeTab) {
      setView(entry, entry.restoreView === 'maximized' ? 'maximized' : 'normal')
      try {
        if (closeTab) closeTab()
        else if (entry.sidebarTabId) sidebarRightApi?.close?.(entry.sidebarTabId)
      } catch {
        // 页签已经没了
      }
    }
    /** 用户关掉了右侧栏的「VPS 终端」页签：终端不结束，回到输入框下方的横栏 */
    function onTermTabClosed(sessionId) {
      const entry = termStore.get(String(sessionId))
      if (!entry || entry.view !== 'sidebar') return
      entry.restoreView = 'normal'
      entry.view = 'minimized'
      entry.sidebarTabId = null
      saveResume(entry)
      termEmit(entry)
    }

    function minutesSince(ts) {
      const m = Math.floor((Date.now() - ts) / 60000)
      if (m < 1) return L('刚打开', 'just opened')
      if (m < 60) return L(`已开 ${m} 分钟`, `open ${m} min`)
      return L(`已开 ${Math.floor(m / 60)} 小时 ${m % 60} 分钟`, `open ${Math.floor(m / 60)} h ${m % 60} min`)
    }

    const STATUS_TEXT = { get loading() { return L('加载中…', 'Loading…') }, get connecting() { return L('连接中…', 'Connecting…') }, get reconnecting() { return L('重新连接中…', 'Reconnecting…') }, get open() { return L('已连接', 'Connected') }, get closed() { return L('已断开', 'Disconnected') } }

    // —— 红黄绿三个圆按钮 ——
    const LIGHTS = {
      close: { color: '#ff5f57', ring: '#e0443e', icon: 'M3.5 3.5l5 5M8.5 3.5l-5 5' },
      minimize: { color: '#febc2e', ring: '#dea123', icon: 'M3 6h6' },
      maximize: { color: '#28c840', ring: '#1aab29', icon: 'M3.5 6h5M6 3.5v5' },
      restore: { color: '#28c840', ring: '#1aab29', icon: 'M3.5 8.5l2-2M8.5 3.5l-2 2M3.5 6.5v2h2M8.5 5.5v-2h-2' },
    }

    function Light({ kind, title, onClick }) {
      const l = LIGHTS[kind]
      return h('button', {
        type: 'button',
        title,
        'aria-label': title,
        'data-vps-light': kind,
        onClick: (e) => {
          e.stopPropagation()
          onClick()
        },
        style: {
          width: 13, height: 13, padding: 0, borderRadius: '50%', flex: '0 0 auto',
          border: `0.5px solid ${l.ring}`, background: l.color, cursor: 'pointer',
          display: 'grid', placeItems: 'center',
        },
      }, h('svg', { width: 9, height: 9, viewBox: '0 0 12 12', 'aria-hidden': true },
        h('path', { d: l.icon, stroke: 'rgba(0,0,0,0.55)', strokeWidth: 1.6, strokeLinecap: 'round', fill: 'none' })))
    }

    /**
     * 标题栏三个圆点左边的按钮：在「状态」页时把状态页扩展到右侧栏（「VPS 状态」页签），
     * 在终端、文件页时把整个终端搬到右侧栏（「VPS 终端」页签）
     */
    function SidebarOpenButton({ c, title: given, onClick: action, icon = 'panelRight' }) {
      const title = given ?? L('扩展到右侧栏：一直开着，边聊边看', 'Expand to the right sidebar: stays open while you chat')
      return h('button', {
        type: 'button',
        title,
        'aria-label': title,
        'data-vps-sidebar-open': '',
        onClick: (e) => {
          e.stopPropagation()
          try {
            if (action) action()
            else openStatusSidebar()
          } catch (error) {
            console.warn('[dsh-vps-manager] 打不开右侧栏', error)
          }
        },
        onDoubleClick: (e) => e.stopPropagation(),
        onMouseEnter: (e) => { e.currentTarget.style.background = c.hover; e.currentTarget.style.color = c.text },
        onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = c.secondary },
        style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 22, padding: 0, marginRight: 4, borderRadius: 6, border: 'none', background: 'transparent', color: c.secondary, cursor: 'pointer', flex: '0 0 auto' },
      }, h(Icon, { name: icon, size: 15 }))
    }

    function Lights({ entry }) {
      const maximized = entry.view === 'maximized'
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 7, marginLeft: 4 } },
        h(Light, { kind: 'close', title: L('结束这个终端（服务器上的 shell 一起结束）', 'End this terminal (the shell on the server ends too)'), onClick: () => endTerminal(entry.sessionId) }),
        h(Light, {
          kind: 'minimize',
          title: entry.view === 'minimized' ? L('恢复', 'Restore') : L('最小化：缩成输入框下方的一条横栏，终端在后台继续运行', 'Minimize to a bar below the input box; the terminal keeps running in the background'),
          onClick: () => setView(entry, entry.view === 'minimized' ? entry.restoreView : 'minimized'),
        }),
        h(Light, {
          kind: maximized ? 'restore' : 'maximize',
          title: maximized ? L('恢复原来的大小', 'Restore the previous size') : L('最大化：终端撑满对话区，输入框移到最上面', 'Maximize: the terminal fills the conversation area and the input box moves to the top'),
          onClick: () => setView(entry, maximized ? 'normal' : 'maximized'),
        }))
    }

    /** 最大化时终端区域的高度：对话区高度减去输入框和边距，输入框就被推到最上面 */
    function maximizedHeight(panel) {
      let node = panel?.parentElement
      let area = null
      while (node && node !== document.body) {
        const oy = window.getComputedStyle(node).overflowY
        if (oy === 'auto' || oy === 'scroll') {
          area = node
          break
        }
        node = node.parentElement
      }
      const areaHeight = area ? area.clientHeight : window.innerHeight
      const dock = panel?.closest?.('[data-slot="conversation.composer.dock"]')
      const card = dock?.previousElementSibling
      const cardHeight = card ? card.getBoundingClientRect().height : 140
      return Math.max(200, Math.floor(areaHeight - cardHeight - 34 - 48))
    }

    /** 展开的终端（普通 / 最大化） */
    /** 终端面板标题栏上的「终端 | 文件 | 状态」：和设置页的分段按钮同一个样子 */
    function PanelTabs({ entry, tab, c, keys = ['terminal', 'files', 'status'] }) {
      const segColors = { track: c.segTrack, on: c.segOn, edge: c.edge, text: c.text, idle: c.secondary }
      return h('span', {
        role: 'tablist',
        style: seg.track(segColors, { marginLeft: 6 }),
        onDoubleClick: (e) => e.stopPropagation(),
      }, [['terminal', 'terminal', L('终端', 'Terminal')], ['files', 'folder', L('文件', 'Files')], ['status', 'activity', L('状态', 'Status')]].filter(([key]) => keys.includes(key)).map(([key, icon, label]) => {
        const on = tab === key
        return h('button', {
          key,
          type: 'button',
          role: 'tab',
          'aria-selected': on,
          'aria-label': label,
          title: label,
          onClick: (e) => {
            e.stopPropagation()
            if (!on) setTab(entry, key)
          },
          ...seg.hover(segColors, on),
          style: seg.item(segColors, on, { height: 22, padding: '0 9px 0 8px', fontSize: 12 }),
        }, h(Icon, { name: icon, size: 12, style: { opacity: on ? 0.9 : 0.7 } }), h('span', { 'data-vps-tab-label': '' }, label))
      }))
    }

    /**
     * 把常驻的终端挂进 box；卸下时放回页面外，不销毁。box 或外层尺寸变了就重新适配。
     * rememberHeight：输入框下方普通大小时，记住用户拖出来的高度
     */
    function useTermMount(entry, boxRef, rememberHeight = false) {
      useEffect(() => {
        const box = boxRef.current
        if (!box) return undefined
        box.appendChild(entry.el)
        const stop = (e) => e.stopPropagation()
        for (const type of TERM_KEYS) box.addEventListener(type, stop)
        let fitTimer = null
        const refit = () => {
          clearTimeout(fitTimer)
          fitTimer = setTimeout(() => {
            try {
              // 高度从外层量：终端页和文件页共用一块，拖哪一页都记住
              if (rememberHeight && entry.view === 'normal') {
                const height = Math.round((box.parentElement ?? box).getBoundingClientRect().height)
                if (height >= 120) window.localStorage?.setItem(TERM_HEIGHT_KEY, String(height))
              }
              if (box.offsetWidth > 0) entry.fit?.fit() // 在文件页时终端看不见，不量
            } catch {
              // 量不到尺寸
            }
          }, 60)
        }
        refit()
        if (entry.term && entry.status === 'open' && (entry.tab ?? 'terminal') === 'terminal') entry.term.focus()
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(refit) : null
        observer?.observe(box)
        if (box.parentElement) observer?.observe(box.parentElement)
        return () => {
          clearTimeout(fitTimer)
          observer?.disconnect()
          for (const type of TERM_KEYS) box.removeEventListener(type, stop)
          if (entry.el.parentElement === box && !entry.disposed) termHolder().appendChild(entry.el)
        }
      }, [entry])
    }

    function TerminalPanel({ entry, prefs }) {
      const rowRef = useOwnRow() // 每次渲染都确认一次：DSH 换布局/重挂载也不会又挤回去
      const panelRef = useRef(null)
      const boxRef = useRef(null)
      const [maxHeight, setMaxHeight] = useState(0)
      const c = termChrome(prefs.theme)
      const maximized = entry.view === 'maximized'
      useTermMount(entry, boxRef, true)

      // 最大化：跟着窗口大小算高度
      useEffect(() => {
        if (!maximized) return undefined
        const measure = () => setMaxHeight(maximizedHeight(panelRef.current))
        measure()
        window.addEventListener('resize', measure)
        return () => window.removeEventListener('resize', measure)
      }, [maximized])

      const textBtn = (label, onClick, title) => h('button', {
        type: 'button',
        onClick,
        title,
        onMouseEnter: (e) => { e.currentTarget.style.background = c.hover },
        onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
        style: {
          border: 'none', background: 'transparent', color: c.secondary, borderRadius: 8,
          padding: '0 8px', height: 24, fontSize: 12, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap', flex: '0 0 auto',
        },
      }, label)

      const dotColor = entry.status === 'open' ? c.ok : entry.status === 'closed' ? c.danger : c.tertiary
      const tab = entry.tab ?? 'terminal'
      const boxHeight = maximized ? (maxHeight || maximizedHeight(panelRef.current)) : readTerminalHeight()

      return dockRow(rowRef, h('div', {
        ref: panelRef,
        'data-vps-terminal-panel': entry.view,
        style: {
          ...DOCK_WIDTH, marginTop: 8, borderRadius: 16, overflow: 'hidden',
          background: c.bg, color: c.text, border: `0.5px solid ${c.border}`, boxShadow: c.shadow,
        },
      },
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: 8, height: 34, padding: '0 12px 0 14px',
            borderBottom: `0.5px solid ${c.divider}`, fontSize: 13, minWidth: 0,
          },
          'data-vps-head': '',
          onDoubleClick: () => setView(entry, maximized ? 'normal' : 'maximized'),
        },
          h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: dotColor, flex: '0 0 auto' } }),
          // 对话区被右侧栏挤窄时：状态文字先缩成省略号，再缩机器名；页签和按钮不缩、不换行
          h('span', { title: entry.alias, style: { fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 24, flex: '0 3 auto' } }, entry.alias),
          h('span', { 'data-vps-head-status': '', style: { color: c.tertiary, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, flex: '0 10 auto' } }, STATUS_TEXT[entry.status] ?? ''),
          h(PanelTabs, { entry, tab, c }),
          h('span', { style: { flex: 1 } }),
          entry.status === 'closed' ? textBtn(L('重新连接', 'Reconnect'), () => reconnectTerminal(entry), entry.ended ? L('开一个新的 shell', 'Open a new shell') : L('接回服务器上的这个终端', 'Resume this terminal on the server')) : null,
          tab === 'status' && sidebarRightApi ? h(SidebarOpenButton, { c }) : null,
          tab !== 'status' && sidebarRightApi ? h(SidebarOpenButton, { c, title: L('扩展到右侧栏：地方大，边聊边用', 'Expand to the right sidebar: more room, beside the chat'), onClick: () => moveTermToSidebar(entry) }) : null,
          h(Lights, { entry })),
        entry.note && tab === 'terminal' ? h('div', { style: { padding: '6px 14px', fontSize: 12, color: c.secondary, background: c.tip } }, entry.note) : null,
        h('div', {
          style: {
            height: boxHeight,
            minHeight: 120,
            maxHeight: maximized ? 'none' : '80vh',
            resize: maximized ? 'none' : 'vertical', // 普通大小时右下角拖高度；宽度跟着输入框走
            overflow: 'hidden',
            boxSizing: 'border-box',
          },
        },
          h('div', {
            ref: boxRef,
            style: { display: tab === 'terminal' ? 'block' : 'none', height: '100%', padding: '6px 4px 4px 12px', boxSizing: 'border-box' },
          }),
          // 文件页第一次打开后就一直挂着（隐藏而不卸载）：上传进度、编辑中的内容切回终端也不丢
          entry.filesOpened ? h('div', { style: { display: tab === 'files' ? 'block' : 'none', height: '100%' } }, h(FileBrowser, { entry, c })) : null,
          // 状态页同理：第一次打开后一直挂着，切走再回来还是上次看到的样子
          entry.statusOpened ? h('div', { style: { display: tab === 'status' ? 'block' : 'none', height: '100%' } }, h(StatusView, { entry, c, maximized, visible: tab === 'status' })) : null)))
    }

    /** 最小化后的横栏：在输入框下方，点它恢复 */
    function TerminalBar({ entry, prefs }) {
      const barRef = useOwnRow()
      const [, tick] = useState(0)
      useEffect(() => {
        const t = setInterval(() => tick((n) => n + 1), 30_000)
        return () => clearInterval(t)
      }, [])
      const c = termChrome(prefs.theme)
      const running = entry.status === 'open'
      const text = running
        ? L(`终端在后台运行 · ${minutesSince(entry.startedAt)}`, `Terminal running in the background · ${minutesSince(entry.startedAt)}`)
        : entry.status === 'closed' ? L('终端已断开', 'Terminal disconnected') : STATUS_TEXT[entry.status] ?? ''
      return dockRow(barRef, h('div', {
        'data-vps-terminal-bar': '',
        role: 'button',
        title: L('点这里恢复终端', 'Click here to restore the terminal'),
        onClick: () => setView(entry, entry.restoreView),
        style: {
          ...DOCK_WIDTH, marginTop: 8, height: 34, borderRadius: 12, cursor: 'pointer',
          display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px 0 14px',
          background: c.bg, color: c.text, border: `0.5px solid ${c.border}`, boxShadow: c.shadow, fontSize: 13,
        },
      },
        h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: running ? c.ok : c.tertiary, flex: '0 0 auto' } }),
        h('span', { style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, fontWeight: 600, color: c.tertiary } }, entry.tab === 'files' ? L('文件', 'Files') : entry.tab === 'status' ? L('状态', 'Status') : '>_'),
        h('span', { style: { fontWeight: 500 } }, entry.alias),
        h('span', { style: { color: c.tertiary, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, text),
        h('span', { style: { flex: 1 } }),
        h('span', { style: { color: c.tertiary, fontSize: 12 } }, L('点击恢复', 'Click to restore')),
        h(Lights, { entry })))
    }

    /** 终端在右侧栏时输入框下方的横栏：点它把右侧栏翻到终端，右边「放回这里」 */
    function TerminalSidebarBar({ entry, prefs }) {
      const barRef = useOwnRow()
      const [, tick] = useState(0)
      useEffect(() => {
        const t = setInterval(() => tick((n) => n + 1), 30_000)
        return () => clearInterval(t)
      }, [])
      const c = termChrome(prefs.theme)
      const running = entry.status === 'open'
      const text = running ? L(`终端在右侧栏 · ${minutesSince(entry.startedAt)}`, `Terminal is in the right sidebar · ${minutesSince(entry.startedAt)}`)
        : entry.status === 'closed' ? L('终端在右侧栏 · 已断开', 'Terminal is in the right sidebar · disconnected') : L('终端在右侧栏', 'Terminal is in the right sidebar')
      return dockRow(barRef, h('div', {
        'data-vps-terminal-bar': 'sidebar',
        role: 'button',
        title: L('点这里在右侧栏看终端', 'Click to show the terminal in the right sidebar'),
        onClick: () => revealTermSidebar(),
        style: {
          ...DOCK_WIDTH, marginTop: 8, height: 34, borderRadius: 12, cursor: 'pointer',
          display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px 0 14px',
          background: c.bg, color: c.text, border: `0.5px solid ${c.border}`, boxShadow: c.shadow, fontSize: 13,
        },
      },
        h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: running ? c.ok : c.tertiary, flex: '0 0 auto' } }),
        h('span', { style: { display: 'inline-flex', color: c.tertiary } }, h(Icon, { name: 'panelRight', size: 13 })),
        h('span', { style: { fontWeight: 500 } }, entry.alias),
        h('span', { style: { color: c.tertiary, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, text),
        h('span', { style: { flex: 1 } }),
        h('button', {
          type: 'button',
          title: L('把终端放回输入框下方', 'Put the terminal back below the input box'),
          onClick: (e) => {
            e.stopPropagation()
            moveTermToDock(entry)
          },
          onMouseEnter: (e) => { e.currentTarget.style.background = c.hover },
          onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
          style: { border: 'none', background: 'transparent', color: c.secondary, borderRadius: 8, padding: '0 8px', height: 24, fontSize: 12, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap', flex: '0 0 auto' },
        }, L('放回这里', 'Put it back here'))))
    }

    // ——————————————————————— 「状态」页签 ———————————————————————
    // 这台机器现在怎么样、哪些要紧：插件一次 SSH 看一遍，规则判出「需注意」（零 token），
    // 点「让 AI 解读」才调模型。设计见 工作流/dsh-vps-manager-状态页签设计.md。
    // 页签第一次打开后一直挂着（隐藏不卸载）；状态挂在 entry.statusState 上，最小化再恢复也还在。
    // 图标路径取自 Lucide（ISC 许可），只用到几个，内联，不引图标库。

    const ICONS = {
      refresh: [['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }], ['path', { d: 'M21 3v5h-5' }], ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }], ['path', { d: 'M8 16H3v5' }]],
      sparkles: [['path', { d: 'M9.94 15.5a2 2 0 0 0-1.44-1.44l-6.13-1.58a.5.5 0 0 1 0-.96L8.5 9.94a2 2 0 0 0 1.44-1.44l1.58-6.13a.5.5 0 0 1 .96 0L14.06 8.5a2 2 0 0 0 1.44 1.44l6.13 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.13a.5.5 0 0 1-.96 0z' }]],
      chevron: [['path', { d: 'm6 9 6 6 6-6' }]],
      check: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'm9 12 2 2 4-4' }]],
      terminal: [['polyline', { points: '4 17 10 11 4 5' }], ['line', { x1: 12, x2: 20, y1: 19, y2: 19 }]],
      folder: [['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }]],
      activity: [['path', { d: 'M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2' }]],
      // 「状态」页各分区的小图标
      server: [['rect', { x: 2, y: 2, width: 20, height: 8, rx: 2 }], ['rect', { x: 2, y: 14, width: 20, height: 8, rx: 2 }], ['path', { d: 'M6 6h.01' }], ['path', { d: 'M6 18h.01' }]],
      box: [['path', { d: 'M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z' }], ['path', { d: 'm3.3 7 8.7 5 8.7-5' }], ['path', { d: 'M12 22V12' }]],
      cpu: [['rect', { x: 4, y: 4, width: 16, height: 16, rx: 2 }], ['rect', { x: 9, y: 9, width: 6, height: 6, rx: 1 }], ['path', { d: 'M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2' }]],
      plug: [['path', { d: 'M12 22v-5' }], ['path', { d: 'M9 8V2' }], ['path', { d: 'M15 8V2' }], ['path', { d: 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z' }]],
      shield: [['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }]],
      shieldAlert: [['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }], ['path', { d: 'M12 8v4' }], ['path', { d: 'M12 16h.01' }]],
      shieldCheck: [['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }], ['path', { d: 'm9 12 2 2 4-4' }]],
      clock: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'M12 6v6l4 2' }]],
      lock: [['rect', { x: 3, y: 11, width: 18, height: 11, rx: 2 }], ['path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' }]],
      archive: [['rect', { x: 2, y: 3, width: 20, height: 5, rx: 1 }], ['path', { d: 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8' }], ['path', { d: 'M10 12h4' }]],
      hardDrive: [['path', { d: 'M22 12H2' }], ['path', { d: 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }], ['path', { d: 'M6 16h.01M10 16h.01' }]],
      panelRight: [['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }], ['path', { d: 'M15 3v18' }]],
      panelBottom: [['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }], ['path', { d: 'M3 15h18' }]],
      mapPin: [['path', { d: 'M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0' }], ['circle', { cx: 12, cy: 10, r: 3 }]],
      arrowDownUp: [['path', { d: 'm3 16 4 4 4-4' }], ['path', { d: 'M7 20V4' }], ['path', { d: 'm21 8-4-4-4 4' }], ['path', { d: 'M17 4v16' }]],
      globe: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20' }], ['path', { d: 'M2 12h20' }]],
      alert: [['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3' }], ['path', { d: 'M12 9v4' }], ['path', { d: 'M12 17h.01' }]],
    }
    function Icon({ name, size = 14, style }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { flex: '0 0 auto', ...style },
      }, ICONS[name].map(([tag, attrs], i) => h(tag, { key: i, ...attrs })))
    }

    const NUM = { fontVariantNumeric: 'tabular-nums', fontFeatureSettings: '"tnum" 1' }
    const levelColor = (c, level) => (level === 'danger' ? c.danger : level === 'warn' ? c.warn : level === 'ok' ? c.ok : c.tertiary)
    const levelBg = (c, level) => (level === 'danger' ? c.dangerBg : level === 'warn' ? c.warnBg : level === 'ok' ? c.okBg : c.track)
    const pctLevel = (pct, warn = 85, danger = 95) => (pct >= danger ? 'danger' : pct >= warn ? 'warn' : 'ok')

    /** 秒数说成人话：12 天 3 小时 / 5 小时 20 分 */
    function fmtUptime(sec) {
      if (!Number.isFinite(sec)) return ''
      const d = Math.floor(sec / 86400)
      const hr = Math.floor((sec % 86400) / 3600)
      const m = Math.floor((sec % 3600) / 60)
      if (d) return L(`${d} 天${hr ? ` ${hr} 小时` : ''}`, `${d}d${hr ? ` ${hr}h` : ''}`)
      if (hr) return L(`${hr} 小时 ${m} 分`, `${hr}h ${m}m`)
      return L(`${m} 分钟`, `${m} min`)
    }
    const fmtClock = (iso) => {
      const d = new Date(iso)
      return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }

    /**
     * 替用户在对话里发一句（同「让 AI 看看这个文件」）。
     * @returns 'sent' 发出去了；'draft' 输入框里有没发的话，没动；'none' 拿不到输入框
     */
    async function sendToChat(sessionId, text) {
      const input = composerFor(sessionId)
      if (!input) return 'none'
      if (composerDraft(input)) return 'draft'
      // 同一句话已经在排队就不再排一条：AI 忙着时连点几下，会留下一串重复的排队消息
      if (queuedTexts(input).includes(text.trim())) return 'queued'
      input.setDraft(text)
      // 输入框更新是异步的：等它收到这句话再发，不然发出去的是空的
      for (let i = 0; i < 20 && !composerDraft(input); i += 1) await new Promise((r) => setTimeout(r, 25))
      if (!composerDraft(input)) {
        input.focus?.()
        return 'none'
      }
      await input.submit('queue')
      return 'sent'
    }

    // —— 卡片上的「+AI」：把这张卡的结论和关键数字整理成一段话发进对话，AI 在对话里回答 ——
    // 只发结论，不发原始数据（免得占对话的上下文）；末尾说清楚只查看、不改动
    const MARK = { ok: '✓', warn: '!', danger: '✗', na: '?' }
    const colon = () => L('：', ': ')
    const lookOnly = () => L('（只查看，不要改动）', ' (Look only, change nothing.)')
    /** 分流检查 → 发进对话的一段话（不含任何 IP） */
    function askRoute(v) {
      let ipN = 0
      // 「我加的」里填的是 IP 的，换成「IP 1」：发进对话的内容不带 IP
      const nameOf = (s) => (s.ip ? `IP ${(ipN += 1)}` : s.name)
      const site = (s) => `${nameOf(s)} ${s.text ?? (s.ok ? `${s.ms} ms${s.path ? ` · ${s.path}` : ''}` : L('打不开', 'unreachable'))}`
      return [
        L(`帮我看看这台电脑上网的分流（${fmtClock(v.checkedAt)} 测，${v.mode === 'tun' ? '代理软件开着隧道模式' : v.mode === 'proxy' ? '用的系统代理' : '没开代理'}）：`, `Please look at how this computer routes its traffic (measured ${fmtClock(v.checkedAt)}, ${v.mode === 'tun' ? 'proxy app in TUN mode' : v.mode === 'proxy' ? 'system proxy' : 'no proxy'}):`),
        v.headline.text,
        ...v.groups.map((g) => `${g.title}${g.path ? `（${g.path}）` : ''}${colon()}${g.sites.map(site).join(L('，', ', '))}`),
        ...v.items.map((i) => `${MARK[i.level] ?? '·'} ${i.text}`),
        '',
        L(`分流规则要不要改、怎么改${lookOnly()}？`, `Should the routing rules change, and how?${lookOnly()}`),
      ].join('\n')
    }
    function askNet(alias, v) {
      return [
        L(`帮我看看 ${alias} 的网络体检结果（${fmtClock(v.checkedAt)} 测）：`, `Please look at the network check-up of ${alias} (measured ${fmtClock(v.checkedAt)}):`),
        ...v.items.map((i) => `${MARK[i.level] ?? '?'} ${i.title}${colon()}${i.text}`),
        '',
        L(`请说说这台适合做什么、最要紧的问题和怎么办${lookOnly()}。`, `What is this server good for, what is the most important problem, and what should I do?${lookOnly()}`),
      ].join('\n')
    }
    function askSpeed(alias, sp, broadband) {
      const row = (r) => (r.skipped && r.down === null
        ? `${r.label}${colon()}${L('没测', 'not tested')}`
        : `${r.label}${colon()}${L('下载', 'down')} ${r.down ?? '—'} · ${L('单连接', 'single')} ${r.single ?? '—'} · ${L('上传', 'up')} ${r.up ?? '—'} Mbps · ${L('延迟', 'latency')} ${r.latency ?? '—'} ms${r.loss ? ` · ${L('丢包', 'loss')} ${r.loss}%` : ''}`)
      return [
        L(`帮我看看 ${alias} 的测速结果（${fmtClock(sp.at)} 从我电脑测的${broadband ? `，宽带签约 ${broadband} Mbps` : ''}）：`, `Please look at the speed test of ${alias} (measured from my computer at ${fmtClock(sp.at)}${broadband ? `, ${broadband} Mbps broadband plan` : ''}):`),
        sp.headline.text,
        ...sp.rows.map(row),
        ...(sp.usage.length ? [`${L('够不够用', 'Good enough for')}${colon()}${sp.usage.map((u) => `${u.label} ${MARK[u.level] ?? '?'}`).join(L('，', ', '))}`] : []),
        ...sp.notes.map((n) => `${MARK[n.level] ?? '·'} ${n.text}`),
        '',
        L(`请说说慢在哪、怎么提速${lookOnly()}。`, `Where is it slow, and how can it be faster?${lookOnly()}`),
      ].join('\n')
    }
    function askPick(v) {
      return [
        L(`我在挑 VPS，下面是从我电脑直连测的几台候选机器（${fmtClock(v.at)} 测）：`, `I am choosing a VPS; these candidates were measured directly from my computer (${fmtClock(v.at)}):`),
        ...v.rows.map((r) => (r.error
          ? `${r.label ?? r.input}${colon()}${r.error}`
          : `${r.label ?? r.input}${colon()}${L('延迟', 'latency')} ${r.latency ?? '—'} ms · ${L('丢包', 'loss')} ${r.loss ?? '—'}% · ${L('下载', 'down')} ${r.down ?? '—'} · ${L('单连接', 'single')} ${r.single ?? '—'} Mbps`)),
        ...(v.reference ? [`${v.reference.label}${colon()}${L('延迟', 'latency')} ${v.reference.latency ?? '—'} ms`] : []),
        ...(v.verdict ? [v.verdict] : []),
        '',
        L('请帮我比一比该选哪台、为什么。只根据这些数据说，不知道的就说不知道。', 'Which one should I pick, and why? Go only by these numbers, and say so when something is unknown.'),
      ].join('\n')
    }
    function askPorts(alias, data, at) {
      const fw = data.firewall
      return [
        L(`帮我看看 ${alias} 上监听的端口（${fmtClock(at)} 看的）：`, `Please look at the listening ports on ${alias} (checked ${fmtClock(at)}):`),
        ...data.ports.map((p) => `${p.port} ${p.proc || '?'} · ${p.local ? L('只在本机', 'local only') : L('对外', 'public')}`),
        ...(fw && fw.type !== 'unknown' ? [`${L('防火墙', 'Firewall')}${colon()}${fw.type === 'none' ? L('没有', 'none') : `${fw.type}${fw.allow?.length ? ` · ${L('放行', 'allowed')} ${fw.allow.join(' ')}` : ''}`}`] : []),
        '',
        L(`有没有不该对外开放的端口？该怎么处理${lookOnly()}？`, `Is anything public that should not be, and what should I do about it?${lookOnly()}`),
      ].join('\n')
    }
    function askFirewall(alias, data, at) {
      const fw = data.firewall
      const pub = data.ports.filter((p) => !p.local).map((p) => `${p.port}${p.proc ? ` ${p.proc}` : ''}`)
      return [
        L(`帮我看看 ${alias} 的防火墙（${fmtClock(at)} 看的）：`, `Please look at the firewall on ${alias} (checked ${fmtClock(at)}):`),
        `${L('防火墙', 'Firewall')}${colon()}${fw.type === 'none' ? L('没检测到（可能用的是服务商的防火墙）', 'none detected (the provider\'s firewall may be in use)') : `${fw.type}${fw.active ? '' : L('（没开）', ' (inactive)')}`}`,
        ...(fw.allow?.length ? [`${L('放行', 'Allowed')}${colon()}${fw.allow.join(' ')}`] : []),
        ...(pub.length ? [`${L('对外监听的端口', 'Public listening ports')}${colon()}${pub.join(L('，', ', '))}`] : []),
        '',
        L(`规则合不合理、有没有漏洞${lookOnly()}？`, `Are the rules sensible, and is anything left open?${lookOnly()}`),
      ].join('\n')
    }
    function askSecurity(alias, data, at) {
      const n = (v) => (v === null || v === undefined ? L('不知道', 'unknown') : v)
      return [
        L(`帮我看看 ${alias} 的安全情况（${fmtClock(at)} 看的）：`, `Please look at the security of ${alias} (checked ${fmtClock(at)}):`),
        `${L('待装安全更新', 'Security updates pending')}${colon()}${data.updatesSec !== null && data.updatesSec !== undefined ? data.updatesSec : data.updates !== null && data.updates !== undefined ? L(`可升级 ${data.updates}`, `${data.updates} upgradable`) : L('不知道', 'unknown')}`,
        `${L('需要重启', 'Reboot required')}${colon()}${data.reboot ? L('是', 'yes') : L('否', 'no')}`,
        `${L('24 小时登录失败', 'Failed logins in 24 h')}${colon()}${n(data.loginFail)}`,
        `fail2ban${colon()}${data.fail2ban ? L('在跑', 'running') : L('没有', 'not running')}`,
        '',
        L(`要不要处理、怎么处理${lookOnly()}？`, `Does anything need doing, and how?${lookOnly()}`),
      ].join('\n')
    }
    function askIntrusion(alias, v, light = []) {
      return [
        L(`帮我看看 ${alias} 的入侵排查结果（${fmtClock(v.checkedAt)} 查的）：${v.headline}`, `Please look at the compromise check of ${alias} (checked ${fmtClock(v.checkedAt)}): ${v.headline}`),
        ...light.map((i) => `${MARK[i.level] ?? '?'} ${L('刷新时发现', 'Found on refresh')}${colon()}${describeItem(i).name} ${describeItem(i).detail}`),
        ...v.groups.flatMap((g) => [
          `${MARK[g.level] ?? '?'} ${g.title}${colon()}${g.text || L(`${g.items.length} 项`, `${g.items.length} items`)}`,
          ...g.items.slice(0, 8).map((i) => `   ${MARK[i.level] ?? '?'} ${i.text}`),
        ]),
        '',
        L(`这些是真的入侵还是误报？最要紧的是哪一项、该怎么处理${lookOnly()}？`, `Are these real intrusions or false alarms? Which matters most, and what should I do?${lookOnly()}`),
      ].join('\n')
    }
    /** 卡片标题行上的「+AI」：醒目但和 DSH 的蓝色协调；点它不会把卡片收起来 */
    function AiChip({ c, onClick }) {
      const [hover, setHover] = useState(false)
      return h('button', {
        type: 'button',
        title: L('把这张卡的结论发到对话里，AI 在对话里回答', 'Send this card\'s findings to the conversation; the AI answers there'),
        'aria-label': L('把这张卡发到对话里问 AI', 'Ask the AI about this card in the conversation'),
        onClick: (e) => {
          e.stopPropagation()
          onClick()
        },
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'inline-flex', alignItems: 'center', height: 18, padding: '0 7px', borderRadius: 9, cursor: 'pointer', flex: '0 0 auto', whiteSpace: 'nowrap',
          border: `0.5px solid color-mix(in srgb, ${c.ai} ${hover ? 62 : 40}%, transparent)`,
          background: `linear-gradient(135deg, color-mix(in srgb, ${c.accent} ${hover ? 22 : 12}%, transparent), color-mix(in srgb, ${c.ai} ${hover ? 28 : 18}%, transparent))`,
          color: c.ai, fontSize: 10.5, fontWeight: 650, letterSpacing: 0.2, lineHeight: 1,
        },
      }, '+AI')
    }

    /** 从别的页签跳到文件页的某个目录（或回收站） */
    function openInFiles(entry, { path, trash = false } = {}) {
      if (!entry.files) entry.files = { cwd: '', back: [], fwd: [], hidden: false, view: 'dir', sort: 'name', desc: false }
      const st = entry.files
      if (trash) st.view = 'trash'
      else {
        if (st.cwd && st.cwd !== path) {
          st.back.push(st.cwd)
          st.fwd = []
        }
        st.cwd = path
        st.view = 'dir'
      }
      entry.filesGoto = Date.now()
      setTab(entry, 'files')
    }

    /** 一项「需注意」或「正常」说成人话：名字 + 一句说明（采集只给类型和数字，句子在这里拼） */
    function describeItem(item) {
      const days = item.days
      switch (item.type) {
        case 'svc_failed': return { name: item.name, detail: L('服务运行失败', 'service failed') }
        case 'svc_down': return { name: item.name, detail: L('设了开机自启，但没在运行', 'enabled at boot, but not running') }
        case 'timer_failed': return { name: item.name, detail: L('定时任务上次运行失败', 'last scheduled run failed') }
        case 'ctr_exited': return { name: item.name, detail: L('容器已退出，不会自动重启', 'container exited and will not restart'), raw: item.status }
        case 'ctr_restarting': return { name: item.name, detail: L('容器在反复重启', 'container keeps restarting'), raw: item.status }
        case 'disk': return { name: L(`磁盘 ${item.mount}`, `Disk ${item.mount}`), detail: L(`已用 ${item.pct}% · 剩 ${fmtBytes(item.avail)}`, `${item.pct}% used · ${fmtBytes(item.avail)} free`), pct: item.pct }
        case 'inode': return { name: L(`inode ${item.mount}`, `Inodes ${item.mount}`), detail: L(`已用 ${item.pct}%（小文件太多）`, `${item.pct}% used (too many small files)`), pct: item.pct }
        case 'mem': return { name: L('内存', 'Memory'), detail: L(`只剩 ${item.availPct}% 可用（${fmtBytes(item.avail)}）`, `only ${item.availPct}% available (${fmtBytes(item.avail)})`), pct: 100 - item.availPct }
        case 'swap': return { name: 'Swap', detail: L(`已用 ${item.usedPct}%`, `${item.usedPct}% used`), pct: item.usedPct }
        case 'expiry': return {
          name: L('服务器到期', 'Server expiry'),
          detail: item.daysLeft < 0 ? L(`已经过期 ${-item.daysLeft} 天（${fmtDay(item.date)}）`, `expired ${-item.daysLeft} days ago (${fmtDay(item.date)})`)
            : item.daysLeft === 0 ? L(`今天到期（${fmtDay(item.date)}），记得续费`, `expires today (${fmtDay(item.date)}); remember to renew`)
              : L(`还有 ${item.daysLeft} 天到期（${fmtDay(item.date)}），记得续费`, `expires in ${item.daysLeft} days (${fmtDay(item.date)}); remember to renew`),
        }
        case 'traffic': return {
          name: L('月流量', 'Monthly traffic'),
          detail: item.pct >= 80
            ? L(`已用 ${item.pct}%（${fmtBytes(item.used)} / ${fmtBytes(item.quota)}），${fmtDay(item.end)}重置`, `${item.pct}% used (${fmtBytes(item.used)} of ${fmtBytes(item.quota)}), resets ${fmtDay(item.end)}`)
            : L(`照现在的速度会用到 ${fmtBytes(item.projected)}，超过月流量 ${fmtBytes(item.quota)}`, `At this rate it will reach ${fmtBytes(item.projected)}, over the ${fmtBytes(item.quota)} allowance`),
          pct: item.pct,
        }
        case 'load': return { name: L('负载', 'Load'), detail: L(`${item.load} · ${item.cores} 核`, `${item.load} on ${item.cores} cores`) }
        case 'cert': return {
          name: item.name,
          detail: days < 0 ? L(`证书已过期 ${-days} 天`, `certificate expired ${-days} days ago`) : days === 0 ? L('证书今天到期', 'certificate expires today') : L(`证书还有 ${days} 天到期`, `certificate expires in ${days} days`),
        }
        case 'reboot': return { name: L('需要重启', 'Reboot required'), detail: L('有更新要重启才生效，可以发 /vps-reboot 先检查', 'updates take effect after a reboot; to check first, use /vps-reboot') }
        case 'updates_sec': return { name: L('安全更新', 'Security updates'), detail: L(`${item.count} 个待装`, `${item.count} pending`) }
        case 'login_fail': return { name: L('登录失败', 'Failed logins'), detail: L(`24 小时 ${item.count} 次，没有 fail2ban`, `${item.count} in 24 h, no fail2ban`) }
        case 'ioc': return {
          name: { miner: L('挖矿程序', 'Crypto miner'), tmp: L('临时目录里的程序', 'Program in a temp dir'), shm: L('临时目录里的程序', 'Program in a temp dir'), kthread: L('冒充内核线程', 'Fake kernel thread'), memfd: L('无文件程序', 'Fileless program'), deleted: L('文件已删的进程', 'Deleted program') }[item.reason] ?? L('可疑进程', 'Suspicious process'),
          detail: `${String(item.path ?? '').replace(/ \(deleted\)$/, '') || item.args} · PID ${item.pid}`,
          raw: item.args,
        }
        case 'preload': return { name: 'ld.so.preload', detail: L('不是空的，rootkit 常用它藏自己（除非是你自己加的）', 'is not empty; rootkits use it to hide (unless you added it)'), raw: item.preload }
        default: return { name: item.type, detail: '' }
      }
    }

    /** 「其余正常」那一行里每一项的短名字 */
    function okChip(item) {
      switch (item.type) {
        case 'mem': return L('内存', 'Memory')
        case 'swap': return 'Swap'
        case 'load': return L('负载', 'Load')
        case 'disks': return L('磁盘', 'Disks')
        case 'services': return item.level === 'na' ? L('服务', 'Services') : L(`服务 ${item.running}`, `${item.running} services`)
        case 'containers': return item.level === 'na' ? L('容器', 'Containers') : L(`容器 ${item.running}`, `${item.running} containers`)
        case 'certs': return L(`证书 ${item.count}`, `${item.count} certs`)
        case 'updates_sec': return L('安全更新', 'Security updates')
        case 'login_fail': return L('登录', 'Logins')
        case 'firewall': return item.level === 'na' ? L('防火墙', 'Firewall') : item.fwType === 'none' ? L('无防火墙', 'No firewall') : item.fwType
        default: return item.type
      }
    }

    /** 细用量条：4px 高，按阈值变色；正常时用强调色 */
    function UsageBar({ c, pct, level, width = '100%' }) {
      const v = Math.max(0, Math.min(100, Number(pct) || 0))
      const color = level === 'danger' ? c.danger : level === 'warn' ? c.warn : c.accent
      return h('span', { style: { display: 'block', width, height: 4, borderRadius: 2, background: c.track, overflow: 'hidden', flex: width === '100%' ? '1 1 auto' : '0 0 auto' } },
        h('span', { style: { display: 'block', width: `${v}%`, height: '100%', borderRadius: 2, background: color, transition: 'width .3s ease-out' } }))
    }

    // 「状态」页里用户收起了哪些分区（AI 解读、需注意、各张卡片）：存本机，所有机器、
    // 底部面板和右侧栏都按这一份来，一边收起另一边跟着收
    const COLLAPSE_KEY = 'dsh-vps.status.collapsed'
    const COLLAPSE_EVENT = 'dsh-vps-manager:collapse'
    function readCollapsed() {
      try {
        const list = JSON.parse(window.localStorage?.getItem(COLLAPSE_KEY) ?? '[]')
        return new Set(Array.isArray(list) ? list : [])
      } catch {
        return new Set()
      }
    }
    function useCollapsed() {
      const [set, setSet] = useState(readCollapsed)
      useEffect(() => {
        const on = () => setSet(readCollapsed())
        try {
          window.addEventListener(COLLAPSE_EVENT, on)
          return () => window.removeEventListener(COLLAPSE_EVENT, on)
        } catch {
          return undefined
        }
      }, [])
      const toggle = (id) => {
        const next = readCollapsed()
        if (next.has(id)) next.delete(id)
        else next.add(id)
        try {
          window.localStorage?.setItem(COLLAPSE_KEY, JSON.stringify([...next]))
        } catch {
          // 记不住就只管这一次
        }
        setSet(next)
        try {
          window.dispatchEvent(new CustomEvent(COLLAPSE_EVENT))
        } catch {
          // 没有 DOM
        }
      }
      return [set, toggle]
    }
    /** 分区右上角的倒三角：展开时 ▾，收起后转成 ▸ */
    function Caret({ c, open, label, onToggle }) {
      const text = open ? L(`收起「${label}」`, `Collapse ${label}`) : L(`展开「${label}」`, `Expand ${label}`)
      return h('button', {
        type: 'button',
        'aria-expanded': open,
        'aria-label': text,
        title: text,
        onClick: (e) => {
          e.stopPropagation()
          onToggle()
        },
        onMouseEnter: (e) => { e.currentTarget.style.background = c.hover; e.currentTarget.style.color = c.secondary },
        onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = c.tertiary },
        style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, padding: 0, border: 'none', borderRadius: 5, background: 'transparent', color: c.tertiary, cursor: 'pointer', flex: '0 0 auto' },
      }, h('svg', { width: 10, height: 10, viewBox: '0 0 10 10', 'aria-hidden': 'true', style: { transform: open ? 'none' : 'rotate(-90deg)', transition: 'transform .15s ease-out' } },
        h('path', { d: 'M1.5 3h7L5 7.6z', fill: 'currentColor' })))
    }

    /**
     * 环形仪表：一个比例对上限（CPU、内存、Swap）。填充色表示轻重（蓝 → 黄 → 红），
     * 底下的环是同一个颜色的浅色版；中间写百分比（字用正文色，不用填充色）
     */
    function Ring({ c, pct, level = 'ok', size = 46, stroke = 5, title }) {
      const r = (size - stroke) / 2
      const len = 2 * Math.PI * r
      const p = pct === null || pct === undefined ? null : Math.max(0, Math.min(100, Math.round(pct)))
      const fill = level === 'danger' ? c.danger : level === 'warn' ? c.warn : c.accent
      const mid = size / 2
      return h('span', { role: 'img', 'aria-label': title, title, style: { position: 'relative', display: 'inline-block', width: size, height: size, flex: '0 0 auto' } },
        h('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': 'true', style: { display: 'block', transform: 'rotate(-90deg)' } },
          h('circle', { cx: mid, cy: mid, r, fill: 'none', stroke: `color-mix(in srgb, ${fill} 17%, transparent)`, strokeWidth: stroke }),
          p ? h('circle', { cx: mid, cy: mid, r, fill: 'none', stroke: fill, strokeWidth: stroke, strokeLinecap: 'round', strokeDasharray: `${(len * p) / 100} ${len}`, style: { transition: 'stroke-dasharray .4s ease-out' } }) : null),
        h('span', { style: { position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', ...NUM, fontSize: 12, fontWeight: 600, color: c.text } },
          p === null ? '—' : h(React.Fragment, null, p, h('span', { style: { fontSize: 8.5, fontWeight: 500, color: c.tertiary, marginInlineStart: 1 } }, '%'))))
    }

    // 「状态」的数据按机器存一份：底部面板和右侧栏看同一台时用同一份，不会各采各的，
    // 哪边刷新了两边一起变
    const statusStore = new Map()
    const statusSubs = new Map()

    // —— 「网络」卡片（网络体检）的状态：每台机器一份，底部面板和右侧栏共用 ——
    // 体检要花半分钟、会用到公共探测网络，所以只在用户点了才跑；打开时只读上次的结果
    const netStore = new Map()
    const netSubs = new Map()
    function netStateOf(alias) {
      if (!netStore.has(alias)) netStore.set(alias, { view: null, loaded: false, loading: false, running: false, error: '', detail: false })
      return netStore.get(alias)
    }
    function notifyNet(alias) {
      for (const fn of netSubs.get(alias) ?? []) fn()
    }
    function useNetState(alias) {
      const [, force] = useState(0)
      useEffect(() => {
        const fn = () => force((n) => n + 1)
        if (!netSubs.has(alias)) netSubs.set(alias, new Set())
        netSubs.get(alias).add(fn)
        return () => netSubs.get(alias)?.delete(fn)
      }, [alias])
      return netStateOf(alias)
    }
    async function loadNet(alias) {
      const st = netStateOf(alias)
      if (st.loaded || st.loading) return
      st.loading = true
      try {
        st.view = (await api('status/net/get', { alias })).net
      } catch (error) {
        st.error = error.message
      } finally {
        st.loading = false
        st.loaded = true
        notifyNet(alias)
      }
    }
    // —— 「网速」「挑机器」两张卡片的状态：网速每台机器一份，挑机器全局一份（和是哪台无关）——
    function makeStore(init) {
      const store = new Map()
      const subs = new Map()
      const of = (key) => {
        if (!store.has(key)) store.set(key, init())
        return store.get(key)
      }
      const notify = (key) => {
        for (const fn of subs.get(key) ?? []) fn()
      }
      const use = (key) => {
        const [, force] = useState(0)
        useEffect(() => {
          const fn = () => force((n) => n + 1)
          if (!subs.has(key)) subs.set(key, new Set())
          subs.get(key).add(fn)
          return () => subs.get(key)?.delete(fn)
        }, [key])
        return of(key)
      }
      return { of, notify, use }
    }
    const speedStore = makeStore(() => ({ view: null, loaded: false, loading: false, running: false, error: '', detail: false, ask: false, broadband: '' }))
    const candStore = makeStore(() => ({ entries: [''], view: null, loaded: false, loading: false, running: false, error: '' }))
    // —— 「入侵排查」卡片：每台机器一份。完整排查点了才跑；轻量检查的结果在状态采集里 ——
    const intrStore = makeStore(() => ({ view: null, loaded: false, loading: false, running: false, error: '', detail: false, acking: '' }))
    async function loadIntrusion(alias) {
      const st = intrStore.of(alias)
      if (st.loaded || st.loading) return
      st.loading = true
      try {
        st.view = (await api('status/intrusion/get', { alias })).intrusion
      } catch (error) {
        st.error = error.message
      } finally {
        st.loading = false
        st.loaded = true
        intrStore.notify(alias)
      }
    }
    async function runIntrusionCheck(alias) {
      const st = intrStore.of(alias)
      if (st.running) return
      st.running = true
      st.error = ''
      intrStore.notify(alias)
      try {
        st.view = (await api('status/intrusion/check', { alias }, { timeoutMs: 150_000 })).intrusion
      } catch (error) {
        st.error = error.message
      } finally {
        st.running = false
        st.loaded = true
        intrStore.notify(alias)
      }
    }
    /** 「是我的」/「是我加的」：记进本机的「认得的」，以后不再报 */
    async function ackIntrusionItem(alias, ack) {
      const st = intrStore.of(alias)
      st.acking = `${ack.kind}:${ack.value}`
      intrStore.notify(alias)
      try {
        st.view = (await api('status/intrusion/ack', { alias, kind: ack.kind, value: ack.value })).intrusion
      } catch (error) {
        st.error = error.message
      } finally {
        st.acking = ''
        intrStore.notify(alias)
      }
    }
    // —— 「IP 归属地」卡片：每台机器一份（「服务器看到的你」和 VPS 那块跟着机器），点了才查 ——
    const ipStore = makeStore(() => ({ view: null, loaded: false, loading: false, running: false, error: '', detail: false }))
    // 「查 IP」和是哪台无关：全局一份，只留最近 5 条，不存盘
    const ipLookStore = makeStore(() => ({ query: '', rows: [], busy: false, error: '' }))
    // —— 「分流检查」：这台电脑一份（看哪台机器都一样，只是「这台」标在不同的机器上）。
    // 第一次打开状态页、还没有结果时自动测一次：只在这台电脑上发十几个轻量请求，不碰服务器、不花 token ——
    const routeStore = makeStore(() => ({ view: null, alias: '', loaded: false, loading: false, running: false, error: '', auto: false, mine: [], hidden: [], maxMine: 8, editing: false, draft: '', saving: false }))
    const takeRoute = (st, res) => {
      st.view = res.route
      if (Array.isArray(res.mine)) st.mine = res.mine
      if (Array.isArray(res.hidden)) st.hidden = res.hidden
      if (res.maxMine) st.maxMine = res.maxMine
    }
    const ROUTE_NEW_KEY = 'dsh-vps:route-first-seen'
    /** 新功能标记：第一次看到后 7 天内在标题旁显示「新」 */
    function routeIsNew() {
      try {
        let t = Number(window.localStorage.getItem(ROUTE_NEW_KEY))
        if (!t) {
          t = Date.now()
          window.localStorage.setItem(ROUTE_NEW_KEY, String(t))
        }
        return Date.now() - t < 7 * 86_400_000
      } catch {
        return false
      }
    }
    async function loadRouteCard(alias) {
      const st = routeStore.of('all')
      if (st.loading || (st.loaded && st.alias === alias)) return
      st.loading = true
      try {
        takeRoute(st, await api('route/get', { alias }))
        st.alias = alias
      } catch (error) {
        st.error = error.message
      } finally {
        st.loading = false
        st.loaded = true
        routeStore.notify('all')
      }
      if (!st.view && !st.auto) {
        st.auto = true
        runRouteCard(alias)
      }
    }
    async function runRouteCard(alias) {
      const st = routeStore.of('all')
      if (st.running) return
      st.running = true
      st.error = ''
      routeStore.notify('all')
      try {
        takeRoute(st, await api('route/check', { alias }, { timeoutMs: 120_000 }))
        st.alias = alias
      } catch (error) {
        st.error = error.message
      } finally {
        st.running = false
        st.loaded = true
        routeStore.notify('all')
      }
    }
    /** 网站列表：change = { entries?（「我加的」整张）, hidden?（删掉的常用网站） }；加了新的、恢复了默认就重新测一次 */
    async function saveRouteSites(alias, change, { run = false } = {}) {
      const st = routeStore.of('all')
      if (st.saving) return
      st.saving = true
      st.error = ''
      routeStore.notify('all')
      let saved = false
      try {
        takeRoute(st, await api('route/sites', { alias, ...change }))
        saved = true
      } catch (error) {
        st.error = error.message
      } finally {
        st.saving = false
        routeStore.notify('all')
      }
      if (saved && run) {
        st.draft = ''
        runRouteCard(alias)
      }
    }
    async function loadIpCard(alias) {
      const st = ipStore.of(alias)
      if (st.loaded || st.loading) return
      st.loading = true
      try {
        st.view = (await api('status/ip/get', { alias })).ip
      } catch (error) {
        st.error = error.message
      } finally {
        st.loading = false
        st.loaded = true
        ipStore.notify(alias)
      }
    }
    async function runIpCard(alias) {
      const st = ipStore.of(alias)
      if (st.running) return
      st.running = true
      st.error = ''
      ipStore.notify(alias)
      try {
        st.view = (await api('status/ip/check', { alias }, { timeoutMs: 90_000 })).ip
      } catch (error) {
        st.error = error.message
      } finally {
        st.running = false
        st.loaded = true
        ipStore.notify(alias)
      }
    }
    async function lookupIpQuery() {
      const st = ipLookStore.of('all')
      const query = st.query.trim()
      if (!query || st.busy) return
      st.busy = true
      st.error = ''
      ipLookStore.notify('all')
      try {
        const { row } = await api('ip/lookup', { query }, { timeoutMs: 40_000 })
        st.rows = [row, ...st.rows.filter((r) => r.id !== row.id)].slice(0, 5)
      } catch (error) {
        st.error = error.message
      } finally {
        st.busy = false
        ipLookStore.notify('all')
      }
    }
    // —— 「月流量」卡片：额度、重置日、计费方式存本机（按机器）；装 vnstat 会改服务器，先问 ——
    const TB = 1024 ** 4
    const GB = 1024 ** 3
    const trafficStore = makeStore(() => ({ form: null, saving: false, asking: false, installing: false, error: '', note: '' }))
    function trafficForm(saved) {
      const q = Number(saved?.quota) || 0
      const tb = q && q >= TB && Math.abs(q / TB - Math.round((q / TB) * 100) / 100) < 1e-9
      return { quota: q ? String(Math.round((q / (tb ? TB : GB)) * 100) / 100) : '', unit: !q || tb ? 'TB' : 'GB', resetDay: String(saved?.resetDay ?? 1), mode: saved?.mode ?? 'sum', expires: saved?.expires ?? '' }
    }
    async function saveTraffic(alias) {
      const st = trafficStore.of(alias)
      const f = st.form
      if (!f || st.saving) return
      st.saving = true
      st.error = ''
      trafficStore.notify(alias)
      try {
        const n = Number(f.quota)
        const quota = f.quota.trim() === '' ? 0 : Number.isFinite(n) && n >= 0 ? Math.round(n * (f.unit === 'GB' ? GB : TB)) : NaN
        if (!Number.isFinite(quota)) throw new Error(L('月流量填一个数字', 'Enter a number for the monthly allowance'))
        const res = await api('status/traffic/settings', { alias, quota, resetDay: Number(f.resetDay), mode: f.mode, expires: f.expires })
        if (res.status) {
          statusStateOf(alias).view = res
          notifyStatus(alias)
        }
        st.note = L('已保存', 'Saved')
      } catch (error) {
        st.error = error.message
      } finally {
        st.saving = false
        trafficStore.notify(alias)
      }
    }
    async function installVnstat(alias) {
      const st = trafficStore.of(alias)
      if (st.installing) return
      st.installing = true
      st.asking = false
      st.error = ''
      trafficStore.notify(alias)
      try {
        await api('status/traffic/install', { alias }, { timeoutMs: 300_000 })
        // 装好了重新看一遍，卡片换成按月统计
        const res = await api('status/collect', { alias }, { timeoutMs: 90_000 })
        if (res.status) {
          statusStateOf(alias).view = res
          notifyStatus(alias)
        }
      } catch (error) {
        st.error = error.message
      } finally {
        st.installing = false
        trafficStore.notify(alias)
      }
    }
    // —— 「过去 24 小时」卡片：sar 的点 + 这台电脑记的点；装 sysstat 会改服务器，先问 ——
    const trendStore = makeStore(() => ({ view: null, sar: null, loaded: false, loading: false, error: '', asking: false, installing: false }))
    async function loadTrend(alias, refresh = false) {
      const st = trendStore.of(alias)
      if (st.loading || (st.loaded && !refresh)) return
      st.loading = true
      st.error = ''
      trendStore.notify(alias)
      try {
        const res = await api('status/trend/get', { alias, refresh }, { timeoutMs: 60_000 })
        st.view = res.trend
        st.sar = res.sar
        st.error = res.error || ''
      } catch (error) {
        st.error = error.message
      } finally {
        st.loading = false
        st.loaded = true
        trendStore.notify(alias)
      }
    }
    async function installSysstat(alias) {
      const st = trendStore.of(alias)
      if (st.installing) return
      st.installing = true
      st.asking = false
      st.error = ''
      trendStore.notify(alias)
      try {
        await api('status/trend/install', { alias }, { timeoutMs: 300_000 })
        st.loaded = false
        st.installing = false
        await loadTrend(alias, true)
      } catch (error) {
        st.error = error.message
      } finally {
        st.installing = false
        trendStore.notify(alias)
      }
    }
    /** 小曲线：x 按时间，两点隔了半小时以上就断开（那段时间没有数据） */
    function Sparkline({ c, series, from, to, max = null, height = 34 }) {
      const W = 300
      const top = max ?? Math.max(1, ...series.flatMap((s) => s.points.map((p) => p[1])))
      const path = (points) => {
        let d = ''
        let last = null
        for (const [t, v] of points) {
          const x = ((t - from) / Math.max(1, to - from)) * W
          const y = height - 2 - (Math.min(v, top) / top) * (height - 4)
          d += `${last === null || t - last > 30 * 60_000 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)} `
          last = t
        }
        return d.trim()
      }
      return h('svg', { viewBox: `0 0 ${W} ${height}`, preserveAspectRatio: 'none', width: '100%', height, 'aria-hidden': 'true', style: { display: 'block', background: c.track, borderRadius: 5 } },
        series.map((s, i) => h('path', { key: i, d: path(s.points), fill: 'none', stroke: s.color, strokeWidth: 1.4, vectorEffect: 'non-scaling-stroke', strokeLinejoin: 'round' })))
    }
    async function loadSpeed(alias) {
      const st = speedStore.of(alias)
      if (st.loaded || st.loading) return
      st.loading = true
      try {
        st.view = await api('status/speed/get', { alias })
      } catch (error) {
        st.error = error.message
      } finally {
        st.loading = false
        st.loaded = true
        speedStore.notify(alias)
      }
    }
    async function runSpeedTest(alias, { allowPort = false } = {}) {
      const st = speedStore.of(alias)
      if (st.running) return
      st.running = true
      st.ask = false
      st.error = ''
      speedStore.notify(alias)
      try {
        const broadband = Number(st.broadband) > 0 ? Number(st.broadband) : undefined
        st.view = await api('status/speed/run', { alias, allowPort, ...(broadband ? { broadband } : {}) }, { timeoutMs: 300_000 })
      } catch (error) {
        st.error = error.message
      } finally {
        st.running = false
        st.loaded = true
        speedStore.notify(alias)
      }
    }
    async function loadCandidates() {
      const st = candStore.of('all')
      if (st.loaded || st.loading) return
      st.loading = true
      try {
        const res = await api('speed/candidates/get', {})
        st.entries = res.entries?.length ? res.entries : ['']
        st.view = res.view ?? null
      } catch (error) {
        st.error = error.message
      } finally {
        st.loading = false
        st.loaded = true
        candStore.notify('all')
      }
    }
    function saveCandidates() {
      const st = candStore.of('all')
      api('speed/candidates/save', { entries: st.entries.filter((e) => e.trim()) }).catch(() => {})
    }
    async function runCandidateTest(alias) {
      const st = candStore.of('all')
      if (st.running) return
      st.running = true
      st.error = ''
      candStore.notify('all')
      try {
        const res = await api('speed/candidates/run', { entries: st.entries.filter((e) => e.trim()), ...(alias ? { alias } : {}) }, { timeoutMs: 600_000 })
        st.entries = res.entries?.length ? res.entries : ['']
        st.view = res.view ?? null
      } catch (error) {
        st.error = error.message
      } finally {
        st.running = false
        candStore.notify('all')
      }
    }
    async function runNet(alias) {
      const st = netStateOf(alias)
      if (st.running) return
      st.running = true
      st.error = ''
      notifyNet(alias)
      try {
        st.view = (await api('status/net/check', { alias }, { timeoutMs: 120_000 })).net
      } catch (error) {
        st.error = error.message
      } finally {
        st.running = false
        st.loaded = true
        notifyNet(alias)
      }
    }
    const STATUS_EVENT = 'dsh-vps-manager:status'
    function statusStateOf(alias, seed) {
      if (seed && statusStore.get(alias) !== seed) statusStore.set(alias, seed)
      if (!statusStore.has(alias)) statusStore.set(alias, { view: null, loading: false, error: '', expanded: false, interpreting: false, interpError: '' })
      return statusStore.get(alias)
    }
    function notifyStatus(alias) {
      for (const fn of statusSubs.get(alias) ?? []) fn()
    }
    /** 采完一次（不管成没成）：告诉右侧栏重读编号方块上的小点 */
    function announceCollected(alias) {
      try {
        window.dispatchEvent(new CustomEvent(STATUS_EVENT, { detail: { alias } }))
      } catch {
        // 没有 DOM（测试环境）
      }
    }
    function useStatusState(alias, seed) {
      const [, force] = useState(0)
      useEffect(() => {
        const fn = () => force((n) => n + 1)
        if (!statusSubs.has(alias)) statusSubs.set(alias, new Set())
        statusSubs.get(alias).add(fn)
        return () => statusSubs.get(alias)?.delete(fn)
      }, [alias])
      return statusStateOf(alias, seed)
    }
    /** 窗口最小化或切到别的标签页时算看不见：右侧栏的每分钟刷新跟着停 */
    function useDocVisible() {
      const read = () => {
        try {
          return document.visibilityState !== 'hidden'
        } catch {
          return true
        }
      }
      const [on, setOn] = useState(read)
      useEffect(() => {
        const fn = () => setOn(read())
        try {
          document.addEventListener('visibilitychange', fn)
          return () => document.removeEventListener('visibilitychange', fn)
        } catch {
          return undefined
        }
      }, [])
      return on
    }
    const SIDEBAR_REFRESH_MS = 60_000
    /**
     * 右侧栏离下一次自动采集还有多久（毫秒，0 = 该采了）。从「最近一次采到」和「最近一次试」里较近的那个算起，
     * 所以连不上时也是一分钟试一次；一次都没有就马上采
     */
    function refreshWait(collectedAt, lastTry, now = Date.now(), every = SIDEBAR_REFRESH_MS) {
      const times = [Date.parse(collectedAt ?? ''), lastTry ?? NaN].filter(Number.isFinite)
      if (!times.length) return 0
      return Math.max(0, every - (now - Math.max(...times)))
    }

    /**
     * 一台机器的状态页。底部面板（mode 'panel'）看这个对话绑定的那台；
     * 右侧栏（mode 'sidebar'）看选中的那台，看得见时每分钟采一次。
     * canAct：这台是不是这个对话在操作的——不是的话只能看，不给「问 AI」「看日志」这类会对它动手的按钮
     */
    function StatusView(props) {
      const { entry, c, maximized, visible, mode = 'panel', canAct = true } = props
      const sessionId = props.sessionId ?? entry?.sessionId
      const alias = props.alias ?? entry?.alias
      const st = useStatusState(alias, entry?.statusState)
      const [collapsed, toggleCollapsed] = useCollapsed()
      const bump = () => notifyStatus(alias)
      const [notice, setNotice] = useState('')
      const loadingSecs = useElapsed(st.loading)
      const aiSecs = useElapsed(st.interpreting)
      const view = st.view
      const status = view?.status
      const data = status?.data
      const judged = status?.judged
      // 终端、文件页只属于这个对话绑定的那台：看别的机器时不用它们
      const termEntry = entry && entry.alias === alias ? entry : null

      async function collect() {
        if (st.loading) return
        st.loading = true
        st.error = ''
        st.lastTry = Date.now() // 每分钟刷新从「上一次试」算起：没采成也不会连着重试
        bump()
        try {
          const res = await api('status/collect', { sessionId, alias }, { timeoutMs: 90_000 })
          st.view = res.status ? res : { ...(st.view ?? {}), ...res, status: st.view?.status ?? null }
          st.error = res.failed ? res.failed.hint || L('没采到', 'Could not check') : ''
          // 看一遍也说明了连不连得上：顺手更新编号方块的颜色
          if (res.failed?.status === 'ssh_error') setReach(alias, { state: 'fail', hint: res.failed.hint || '', at: new Date().toISOString() })
          else if (!res.failed && res.status) setReach(alias, { state: 'ok', hint: '', at: res.status.collectedAt })
        } catch (e) {
          st.error = e.message
        } finally {
          st.loading = false
          bump()
          announceCollected(alias)
        }
      }

      async function loadCached(alive) {
        if (st.view) return
        try {
          const cached = await api('status/get', { sessionId, alias })
          if (alive() && !st.view) {
            st.view = cached
            bump()
          }
        } catch {
          // 读不到上次的结果就直接采
        }
      }
      const ageOf = () => Date.now() - Date.parse(st.view?.status?.collectedAt ?? '')

      // 上次的结果存在本机：一挂上就读出来（不连服务器），看不见的时候也先有东西
      useEffect(() => {
        if (!alias) return undefined
        let alive = true
        loadCached(() => alive)
        return () => {
          alive = false
        }
      }, [alias]) // eslint-disable-line react-hooks/exhaustive-deps

      // 底部面板：切到这个页签时采一次；刚采过（2 分钟内）就不重复采，要新的点刷新
      useEffect(() => {
        if (!visible || mode !== 'panel') return
        let alive = true
        ;(async () => {
          await loadCached(() => alive)
          if (alive && !(ageOf() < 120_000)) collect()
        })()
        return () => {
          alive = false
        }
      }, [visible, sessionId, alias, mode]) // eslint-disable-line react-hooks/exhaustive-deps

      // 右侧栏：看得见时每分钟采一次；看不见（收起、切走、窗口最小化）不采；重新看见时超过一分钟就马上采。
      useEffect(() => {
        if (!visible || mode !== 'sidebar' || !alias) return
        let alive = true
        let timer = null
        const tick = async () => {
          if (!alive) return
          if (refreshWait(st.view?.status?.collectedAt, st.lastTry) === 0) await collect()
          if (!alive) return
          // 另一边正在采（这次没轮到我）时，稍等一会儿再看
          timer = setTimeout(tick, Math.max(5_000, refreshWait(st.view?.status?.collectedAt, st.lastTry)))
        }
        ;(async () => {
          await loadCached(() => alive)
          tick()
        })()
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [visible, alias, mode]) // eslint-disable-line react-hooks/exhaustive-deps

      const flash = (text) => {
        setNotice(text)
        setTimeout(() => setNotice((now) => (now === text ? '' : now)), 6000)
      }

      async function chat(text, sentNote) {
        const r = await sendToChat(sessionId, text)
        if (r === 'sent') flash(sentNote)
        else if (r === 'queued') flash(L('这个问题已经在排队了，AI 忙完这一轮就会回答', 'This question is already queued; the AI answers it after the current turn'))
        else if (r === 'draft') flash(L('输入框里有你还没发出去的话，先发掉或清空再试', 'The input box holds a message you have not sent; send or clear it first'))
        else {
          try {
            await navigator.clipboard.writeText(text)
            flash(L('已复制到剪贴板：粘贴到上面的输入框发送', 'Copied: paste it into the input box above and send'))
          } catch {
            flash(L('没能发到对话里', 'Could not send it to the conversation'))
          }
        }
      }

      async function interpret() {
        if (!status) return
        if (!view.canInterpret) {
          return chat(L(`请根据下面这台服务器的状态，用几句话说说它现在怎么样、最要紧的是什么（只查看，不要改动）：\n\n${status.brief}`, `Based on this server status, tell me in a few sentences how it is doing and what matters most (look only, change nothing):\n\n${status.brief}`), L('已在对话里请 AI 解读', 'Asked the AI in the conversation'))
        }
        st.interpreting = true
        st.interpError = ''
        bump()
        try {
          const res = await api('status/interpret', { sessionId, alias }, { timeoutMs: 150_000 })
          if (res.interpretation) st.view = { ...st.view, interpretation: res.interpretation }
          else st.interpError = res.error || L('解读没成功', 'Interpretation failed')
        } catch (e) {
          st.interpError = e.message
        } finally {
          st.interpreting = false
          bump()
        }
      }

      function followUp() {
        const it = view?.interpretation
        if (!it || !status) return
        chat(L(
          `接着这次对服务器 ${alias} 的状态解读往下聊（只查看，需要改动先告诉我）：\n\n解读：${it.text}\n\n状态数据：\n${status.brief}`,
          `Let's continue from this status interpretation of server ${alias} (look only; tell me before changing anything):\n\nInterpretation: ${it.text}\n\nStatus data:\n${status.brief}`,
        ), L('已带进对话，可以接着问', 'Sent to the conversation; ask away'))
      }

      function askItem(item) {
        const { name, detail, raw } = describeItem(item)
        chat(L(
          `请看看服务器 ${alias} 上的这个问题：${name}：${detail}${raw ? `（${raw}）` : ''}。先只查看、找出原因；需要改动时先告诉我再做。`,
          `Please look into this on server ${alias}: ${name}: ${detail}${raw ? ` (${raw})` : ''}. Investigate first without changing anything; tell me before making changes.`,
        ), L('已在对话里问 AI', 'Asked the AI in the conversation'))
      }

      function showLogs(item) {
        if (termEntry?.socket?.readyState !== 1) return flash(L('终端还没连上，稍等一下再试', 'The terminal is not connected yet; try again in a moment'))
        const cmd = item.type.startsWith('ctr_') ? `docker logs --tail 50 ${shellQ(item.name)}` : `journalctl -u ${shellQ(item.name)} -n 50 --no-pager`
        setTab(termEntry, 'terminal')
        sendTerm(termEntry, { t: 'i', d: `${cmd}\r` })
      }

      // —— 小部件 ——
      const smallBtn = (label, onClick, { primary = false, icon, title, disabled = false } = {}) => h('button', {
        type: 'button', onClick, title, disabled,
        onMouseEnter: (e) => { if (!primary && !disabled) e.currentTarget.style.background = c.hover },
        onMouseLeave: (e) => { if (!primary) e.currentTarget.style.background = 'transparent' },
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 5, height: 24, padding: '0 9px', borderRadius: 7, fontSize: 12, fontWeight: 500,
          whiteSpace: 'nowrap', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.55 : 1, flex: '0 0 auto',
          border: primary ? 'none' : `0.5px solid ${c.edge}`, background: primary ? c.accent : 'transparent', color: primary ? '#fff' : c.secondary,
        },
      }, icon ? h(Icon, { name: icon, size: 13 }) : null, label)
      const dot = (level, size = 8) => h('span', { 'aria-hidden': 'true', style: { width: size, height: size, borderRadius: '50%', background: levelColor(c, level), flex: '0 0 auto' } })
      const tag = (text, level) => h('span', { style: { ...NUM, fontSize: 11, padding: '1px 6px', borderRadius: 4, background: levelBg(c, level), color: level === 'na' || level === 'ok' ? c.secondary : levelColor(c, level), whiteSpace: 'nowrap', flex: '0 0 auto' } }, text)
      const sectionTitle = (text, right) => h('div', { role: 'heading', 'aria-level': 3, style: { display: 'flex', alignItems: 'baseline', gap: 8, margin: '0 0 6px', fontSize: 12, fontWeight: 500, color: c.secondary } },
        h('span', null, text), right ? h('span', { style: { ...NUM, marginInlineStart: 'auto', fontSize: 11, fontWeight: 400, color: c.tertiary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, right) : null)
      const pad = maximized ? 16 : 12

      // —— 第一次、还没有任何数据：骨架 ——
      if (!status) {
        return h('div', { style: { height: '100%', overflow: 'auto', padding: pad, boxSizing: 'border-box' } },
          st.error
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, background: c.dangerBg, color: c.danger, fontSize: 12.5 } },
              h(Icon, { name: 'alert', size: 15 }), h('span', { style: { flex: 1 } }, st.error), smallBtn(L('重试', 'Retry'), collect, { icon: 'refresh' }))
            : h('div', null,
              h('div', { style: { fontSize: 12, color: c.tertiary, marginBottom: 12 } }, waitingLabel(L(`正在看一遍 ${alias}…`, `Checking ${alias}…`), loadingSecs)),
              [72, 44, 32, 32, 32].map((height, i) => h('div', { key: i, style: { height, borderRadius: 8, background: c.track, marginBottom: 8, animation: 'dshVpsPulse 1.2s ease-in-out infinite' } }))))
      }

      const attention = judged.attention
      const okItems = [...judged.ok, ...judged.na]
      const worst = attention.some((i) => i.level === 'danger') ? 'danger' : attention.length ? 'warn' : 'ok'
      const showSections = maximized || st.expanded
      const it = view.interpretation
      const stale = it && it.basedOn !== status.collectedAt
      const privText = { root: 'root', sudo: L('免密 sudo', 'passwordless sudo'), none: L('只读账号', 'read-only account') }[data.priv] ?? ''

      // —— 顶部：结论一行 + 机器概况 ——
      const header = h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 } },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 26, borderRadius: 8, background: levelBg(c, worst), color: levelColor(c, worst), flex: '0 0 auto' } },
          h(Icon, { name: worst === 'ok' ? 'check' : 'alert', size: 15 })),
        h('div', { style: { minWidth: 0, flex: 1 } },
          h('div', { style: { ...NUM, fontSize: 14, fontWeight: 500, color: c.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
            attention.length ? L(`需注意 ${attention.length} 项`, `${attention.length} need attention`) : L('一切正常', 'All good')),
          h('div', { style: { ...NUM, fontSize: 11.5, color: c.tertiary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 1 } },
            [data.host || alias, data.os, data.kernel && `${L('内核', 'kernel')} ${data.kernel}`, data.uptime ? L(`已运行 ${fmtUptime(data.uptime)}`, `up ${fmtUptime(data.uptime)}`) : '', privText].filter(Boolean).join(' · '))),
        h('span', { style: { ...NUM, fontSize: 11, color: c.tertiary, whiteSpace: 'nowrap' } },
          st.loading ? waitingLabel(L('正在采集…', 'Checking…'), loadingSecs) : L(`${fmtClock(status.collectedAt)} 采集`, `checked ${fmtClock(status.collectedAt)}`)),
        h('button', {
          type: 'button', onClick: collect, disabled: st.loading, title: L('重新看一遍', 'Check again'), 'aria-label': L('刷新', 'Refresh'),
          style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 26, borderRadius: 7, border: `0.5px solid ${c.edge}`, background: 'transparent', color: c.secondary, cursor: st.loading ? 'default' : 'pointer', flex: '0 0 auto' },
        }, h(Icon, { name: 'refresh', size: 13, style: st.loading ? { animation: 'dshVpsSpin 1s linear infinite' } : undefined })))

      const errorBar = st.error
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderRadius: 8, background: c.dangerBg, color: c.danger, fontSize: 12, marginBottom: 10 } },
          h(Icon, { name: 'alert', size: 14 }), h('span', { style: { flex: 1, minWidth: 0 } }, L(`这次没采到，下面是 ${fmtClock(status.collectedAt)} 的结果：`, `This check failed; below are the results from ${fmtClock(status.collectedAt)}: `), st.error))
        : null

      // —— AI 解读框：还没解读时只占一行；有结果时按钮放在标题那一行 ——
      const aiIntro = view.canInterpret
        ? L('用几句话说说这台机器怎么样、最要紧的是什么（点了才调用模型）', 'A few sentences on how the machine is doing and what matters most (calls the model only when clicked)')
        : L('这个版本的 DSH 不让插件直接调用模型，点一下会在对话里问 AI', 'This DSH version does not let plugins call the model; clicking asks the AI in the conversation')
      const aiTitle = h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500, color: c.accent, whiteSpace: 'nowrap', flex: '0 0 auto' } },
        h(Icon, { name: 'sparkles', size: 13 }), L('AI 解读', 'AI interpretation'))
      const aiOpen = !collapsed.has('ai')
      const aiCaret = h(Caret, { c, open: aiOpen, label: L('AI 解读', 'AI interpretation'), onToggle: () => toggleCollapsed('ai') })
      const aiBox = !aiOpen
        ? h('div', { onClick: () => toggleCollapsed('ai'), style: { display: 'flex', alignItems: 'center', gap: 8, borderRadius: 10, background: c.infoBg, padding: '6px 6px 6px 12px', marginBottom: 12, cursor: 'pointer', minHeight: 24 } },
          aiTitle,
          it ? h('span', { style: { ...NUM, flex: 1, minWidth: 0, fontSize: 11, color: c.tertiary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, L(`已收起 · 有 ${fmtClock(it.at)} 的解读`, `collapsed · reading from ${fmtClock(it.at)}`)) : h('span', { style: { flex: 1 } }),
          aiCaret)
        : h('div', { style: { borderRadius: 10, background: c.infoBg, padding: it || st.interpreting ? '9px 6px 10px 12px' : '6px 6px 6px 12px', marginBottom: 12 } },
          it || st.interpreting
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 24 } },
              aiTitle,
              h('span', { style: { ...NUM, flex: 1, minWidth: 0, fontSize: 11, color: c.tertiary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
                st.interpreting ? waitingLabel(L('AI 正在看这些数据…', 'The AI is reading the data…'), aiSecs) : [L(`基于 ${fmtClock(it.basedOn)} 的数据`, `from ${fmtClock(it.basedOn)} data`), it.model].filter(Boolean).join(' · ')),
              st.interpreting || !canAct ? null : smallBtn(L('在对话里追问', 'Ask in chat'), followUp),
              st.interpreting ? null : smallBtn(L('重新解读', 'Re-check'), interpret, { icon: 'sparkles' }),
              aiCaret)
            : h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 } },
              aiTitle,
              h('span', { title: aiIntro, style: { flex: 1, minWidth: 0, fontSize: 12, color: c.secondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, aiIntro),
              view.canInterpret || canAct ? smallBtn(view.canInterpret ? L('让 AI 解读', 'Interpret') : L('在对话里问', 'Ask in chat'), interpret, { primary: true, icon: 'sparkles' }) : null,
              aiCaret),
          st.interpreting
            ? h('div', { style: { paddingInlineEnd: 6 } }, [100, 92, 60].map((w, i) => h('div', { key: i, style: { width: `${w}%`, height: 10, borderRadius: 5, background: c.track, margin: '7px 0 0', animation: 'dshVpsPulse 1.2s ease-in-out infinite' } })))
            : it
              ? h('div', { style: { paddingInlineEnd: 6 } },
                h('div', { lang: it.lang === 'en' ? 'en' : 'zh-CN', style: { fontSize: 13, lineHeight: 1.65, color: c.text, whiteSpace: 'pre-wrap', marginTop: 6 } }, it.text),
                stale ? h('div', { style: { fontSize: 11.5, color: c.warn, marginTop: 6 } }, L('数据已经更新，可以重新解读', 'The data has been updated; you can re-check')) : null)
              : null,
          st.interpError ? h('div', { style: { fontSize: 12, color: c.danger, marginTop: 6, paddingInlineEnd: 6 } }, st.interpError) : null)

      // —— 需注意 ——
      const actionsFor = (item) => {
        if (!canAct) return []
        const btns = []
        if (termEntry && ['svc_failed', 'svc_down', 'timer_failed', 'ctr_exited', 'ctr_restarting'].includes(item.type)) btns.push(smallBtn(L('看日志', 'Logs'), () => showLogs(item)))
        if (termEntry && (item.type === 'disk' || item.type === 'inode')) btns.push(smallBtn(L('打开', 'Open'), () => openInFiles(termEntry, { path: item.mount })))
        btns.push(smallBtn(L('问 AI', 'Ask AI'), () => askItem(item)))
        return btns
      }
      // 名字一栏按最长的那个定宽（有上限），说明文字就能对齐成一列
      const textWidth = (t) => [...String(t)].reduce((w, ch) => w + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 13 : 7.6), 0)
      const nameCol = Math.ceil(Math.min(150, Math.max(56, ...attention.map((i) => textWidth(describeItem(i).name) + 6))))
      const attentionOpen = !collapsed.has('attention')
      const attentionList = attention.length && !attentionOpen
        ? h('div', { onClick: () => toggleCollapsed('attention'), style: { display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 12px', cursor: 'pointer', fontSize: 12, fontWeight: 500, color: c.secondary } },
          h('span', null, L('需注意', 'Needs attention')),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 400, color: levelColor(c, worst) } }, dot(worst, 6), L(`${attention.length} 项（已收起）`, `${attention.length} (collapsed)`)),
          h('span', { style: { flex: 1 } }),
          h(Caret, { c, open: false, label: L('需注意', 'Needs attention'), onToggle: () => toggleCollapsed('attention') }))
        : attention.length
        ? h('div', { style: { marginBottom: 12 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 6px' } },
            h('span', { role: 'heading', 'aria-level': 3, style: { fontSize: 12, fontWeight: 500, color: c.secondary } }, L('需注意', 'Needs attention')),
            h('span', { style: { flex: 1 } }),
            h(Caret, { c, open: true, label: L('需注意', 'Needs attention'), onToggle: () => toggleCollapsed('attention') })),
          h('div', { style: { borderRadius: 10, border: `0.5px solid ${c.edge}`, overflow: 'hidden' } },
            attention.map((item, i) => {
              const d = describeItem(item)
              return h('div', { key: item.id, style: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderTop: i ? `0.5px solid ${c.divider}` : 'none', minWidth: 0 } },
                dot(item.level),
                h('span', { title: d.name, style: { fontSize: 13, fontWeight: 500, color: c.text, whiteSpace: 'nowrap', flex: `0 0 ${nameCol}px`, overflow: 'hidden', textOverflow: 'ellipsis' } }, d.name),
                h('span', { style: { ...NUM, fontSize: 12, color: c.tertiary, flex: '1 1 0', minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }, title: d.raw ? `${d.detail} · ${d.raw}` : d.detail },
                  d.detail, d.raw ? h('span', { style: { opacity: 0.8 } }, ` · ${d.raw}`) : null),
                d.pct !== undefined ? h(UsageBar, { c, pct: d.pct, level: item.level, width: 64 }) : null,
                h('span', { style: { display: 'inline-flex', gap: 6, flex: '0 0 auto' } }, ...actionsFor(item)))
            })))
        : null

      // —— 其余正常（折成一行） ——
      const okRow = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderRadius: 10, background: c.okBg, marginBottom: showSections ? 14 : 0, minWidth: 0 } },
        h('span', { style: { color: c.ok, display: 'inline-flex' } }, h(Icon, { name: 'check', size: 15 })),
        h('span', { style: { ...NUM, fontSize: 12.5, fontWeight: 500, color: c.text, whiteSpace: 'nowrap' } },
          attention.length ? L(`其余 ${judged.ok.length} 项正常`, `${judged.ok.length} others OK`) : L(`检查了 ${judged.ok.length} 项`, `${judged.ok.length} checks`)),
        h('span', { style: { ...NUM, flex: 1, minWidth: 0, fontSize: 12, color: c.secondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
          okItems.map((item, i) => h('span', { key: item.id, title: item.level === 'na' ? (item.reason === 'root' ? L('取不到（需要 root）', 'Unavailable (needs root)') : L('取不到', 'Unavailable')) : undefined, style: { color: item.level === 'na' ? c.tertiary : undefined } }, i ? ' · ' : '', okChip(item), item.level === 'na' ? L('（取不到）', ' (n/a)') : ''))),
        maximized ? null : smallBtn(st.expanded ? L('收起', 'Less') : L('展开全部', 'Show all'), () => {
          st.expanded = !st.expanded
          bump()
        }, { icon: 'chevron' }))

      return h('div', { style: { height: '100%', overflow: 'auto', padding: pad, boxSizing: 'border-box' } },
        header,
        errorBar,
        notice ? h('div', { style: { fontSize: 12, color: c.secondary, background: c.tip, borderRadius: 8, padding: '6px 10px', marginBottom: 10 } }, notice) : null,
        aiBox,
        attentionList,
        okRow,
        showSections ? h(StatusSections, { c, alias, at: status.collectedAt, data, judged, entry: canAct ? termEntry : null, ask: canAct ? (text) => chat(text, L('已发到对话里，AI 正在看', 'Sent to the conversation; the AI is looking')) : null, sectionTitle, tag, dot, smallBtn, collapsed, toggleCollapsed }) : null)
    }

    /** 展开 / 最大化后的完整分区：资源环形图、磁盘，其余分区按各自特点排成卡片（瀑布流，高度随内容） */
    function StatusSections({ c, alias, at, data, judged, entry, ask = null, sectionTitle, tag, dot, smallBtn, collapsed = new Set(), toggleCollapsed = () => {} }) {
      const net = useNetState(alias)
      const netSecs = useElapsed(net.running)
      const speed = speedStore.use(alias)
      const speedSecs = useElapsed(speed.running)
      const cand = candStore.use('all')
      const candSecs = useElapsed(cand.running)
      const intr = intrStore.use(alias)
      const intrSecs = useElapsed(intr.running)
      const ipc = ipStore.use(alias)
      const ipSecs = useElapsed(ipc.running)
      const rts = routeStore.use('all')
      const routeSecs = useElapsed(rts.running)
      const look = ipLookStore.use('all')
      const tfs = trafficStore.use(alias || '-')
      const trs = trendStore.use(alias || '-')
      useEffect(() => {
        if (alias) {
          loadNet(alias)
          loadSpeed(alias)
          loadIntrusion(alias)
          loadIpCard(alias)
          loadTrend(alias)
          loadRouteCard(alias)
        }
        loadCandidates()
      }, [alias])
      const levelOf = (prefix) => {
        const hits = judged.attention.filter((i) => i.area === prefix)
        return hits.some((i) => i.level === 'danger') ? 'danger' : hits.length ? 'warn' : 'ok'
      }
      const worse = (a, b) => (['danger', 'warn', 'ok'].find((l) => l === a || l === b) ?? 'ok')
      const na = L('取不到', 'n/a')
      const naText = (reason) => (reason === 'root' ? L('取不到（需要 root）', 'Unavailable (needs root)') : L('取不到', 'Unavailable'))
      const edge = `0.5px solid ${c.edge}`
      const ellipsis = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }

      // —— 资源：CPU、内存、Swap 用环形仪表，网络用同样大小的图标位 ——
      const memUsed = data.mem ? data.mem.total - data.mem.avail : null
      const memPct = data.mem ? Math.round((memUsed / data.mem.total) * 100) : null
      const swapUsed = data.swap?.total ? data.swap.total - data.swap.free : null
      const swapPct = data.swap?.total ? Math.round((swapUsed / data.swap.total) * 100) : null
      const loadRatio = data.cores && data.load[0] !== null ? data.load[0] / data.cores : null
      const cpuLevel = worse(loadRatio === null ? 'ok' : loadRatio > 2 ? 'danger' : loadRatio > 1 ? 'warn' : 'ok', data.cpu === null ? 'ok' : pctLevel(data.cpu))
      const memLevel = memPct === null ? 'ok' : 100 - memPct < 5 ? 'danger' : 100 - memPct < 10 ? 'warn' : 'ok'
      const swapLevel = swapPct !== null && swapPct > 50 ? 'warn' : 'ok'
      const traffic = judged?.traffic ?? null
      const trafficLv = judged?.attention?.find((i) => i.type === 'traffic')?.level ?? 'ok'
      const meter = (key, visual, label, main, sub, title) => h('div', { key, title, style: { display: 'flex', alignItems: 'center', gap: 11, padding: '10px 12px', borderRadius: 10, border: edge, minWidth: 0 } },
        visual,
        h('div', { style: { minWidth: 0, flex: 1 } },
          h('div', { style: { fontSize: 11.5, color: c.tertiary, ...ellipsis } }, label),
          h('div', { style: { ...NUM, fontSize: 13.5, fontWeight: 500, color: c.text, lineHeight: 1.35, ...ellipsis } }, main),
          sub ? h('div', { style: { ...NUM, fontSize: 11, color: c.tertiary, ...ellipsis } }, sub) : null))
      // 「3.5 / 3.8 GB」：单位一样就只写一次，窄的时候也放得下
      const pair = (a, b) => {
        const [va, ua] = fmtBytes(a).split(' ')
        const fb = fmtBytes(b)
        return ua === fb.split(' ')[1] ? `${va} / ${fb}` : `${fmtBytes(a)} / ${fb}`
      }
      const loadAll = data.load.every((x) => x !== null) ? data.load.join(' / ') : ''
      const tiles = h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8, marginBottom: 14 } },
        meter('cpu', h(Ring, { c, pct: data.cpu, level: cpuLevel, title: data.cpu !== null ? `CPU ${data.cpu}%` : 'CPU' }), 'CPU',
          data.cores ? L(`${data.cores} 核`, `${data.cores} cores`) : na,
          data.load[0] !== null ? L(`负载 ${data.load[0]}`, `load ${data.load[0]}`) : '',
          loadAll ? L(`负载（1 / 5 / 15 分钟平均）：${loadAll}`, `Load (1 / 5 / 15 minute averages): ${loadAll}`) : undefined),
        meter('mem', h(Ring, { c, pct: memPct, level: memLevel, title: memPct !== null ? L(`内存已用 ${memPct}%`, `Memory ${memPct}% used`) : L('内存', 'Memory') }), L('内存', 'Memory'),
          data.mem ? pair(memUsed, data.mem.total) : na,
          data.mem ? L(`可用 ${fmtBytes(data.mem.avail)}`, `${fmtBytes(data.mem.avail)} available`) : ''),
        meter('swap', h(Ring, { c, pct: swapPct, level: swapLevel, title: swapPct !== null ? L(`Swap 已用 ${swapPct}%`, `Swap ${swapPct}% used`) : 'Swap' }), 'Swap',
          data.swap?.total ? pair(swapUsed, data.swap.total) : L('没有 swap', 'No swap'),
          data.swap?.total ? L(`空闲 ${fmtBytes(data.swap.free)}`, `${fmtBytes(data.swap.free)} free`) : ''),
        traffic && traffic.empty
          ? meter('net', h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 46, height: 46, borderRadius: '50%', background: c.track, color: c.secondary, flex: '0 0 auto' } }, h(Icon, { name: 'arrowDownUp', size: 18 })),
            L('本月流量', 'Traffic this month'), L('刚开始记', 'Just started'), L('几分钟后刷新就有数', 'Refresh in a few minutes'))
          : traffic
          ? meter('net', traffic.quota
            ? h(Ring, { c, pct: traffic.pct, level: trafficLv, title: L(`本月流量已用 ${traffic.pct}%`, `${traffic.pct}% of this month's traffic used`) })
            : h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 46, height: 46, borderRadius: '50%', background: c.track, color: c.secondary, flex: '0 0 auto' } }, h(Icon, { name: 'arrowDownUp', size: 18 })),
          L('本月流量', 'Traffic this month'),
          traffic.quota ? pair(traffic.used, traffic.quota) : fmtBytes(traffic.used),
          traffic.quota ? L(`${fmtDay(traffic.end)}重置`, `resets ${fmtDay(traffic.end)}`) : L('没填月流量', 'No allowance set'),
          L(`收 ${fmtBytes(traffic.rx)} · 发 ${fmtBytes(traffic.tx)}（${fmtDay(traffic.start)}起）`, `In ${fmtBytes(traffic.rx)} · out ${fmtBytes(traffic.tx)} (since ${fmtDay(traffic.start)})`))
          : meter('net', h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 46, height: 46, borderRadius: '50%', background: c.track, color: c.secondary, flex: '0 0 auto' } }, h(Icon, { name: 'arrowDownUp', size: 18 })),
            L('网络（开机以来）', 'Network (since boot)'),
            data.net ? h('span', null, h('span', { style: { color: c.tertiary, fontWeight: 400 } }, '↓ '), fmtBytes(data.net.rx)) : na,
            data.net ? `↑ ${fmtBytes(data.net.tx)} · ${data.net.dev}` : ''),
        data.netRate ? meter('rate', h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 46, height: 46, borderRadius: '50%', background: c.track, color: c.secondary, flex: '0 0 auto' } }, h(Icon, { name: 'activity', size: 18 })),
          L('此刻网速', 'Speed right now'),
          h('span', null, h('span', { style: { color: c.tertiary, fontWeight: 400 } }, '↓ '), fmtBps(data.netRate.rx)),
          `↑ ${fmtBps(data.netRate.tx)}`,
          L('采集时 1 秒内的收发速度（只读网卡计数，不产生流量）', 'Receive and send speed over one second during the check (reads the interface counters; uses no traffic)')) : null)

      // —— 磁盘：每个挂载点一条用量 ——
      const disks = data.disks.length
        ? h('div', { style: { marginBottom: 14 } },
          sectionTitle(L('磁盘', 'Disks'), L(`${data.disks.length} 个挂载点`, `${data.disks.length} mounts`)),
          h('div', { style: { borderRadius: 10, border: edge, overflow: 'hidden' } },
            data.disks.map((d, i) => {
              const lv = pctLevel(d.pct ?? 0)
              // 一行放不下（手机）时「剩多少」换到第二行，不截断（vpssh 先改的）
              return h('div', { key: d.mount, style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 12, rowGap: 3, padding: '9px 12px', borderTop: i ? `0.5px solid ${c.divider}` : 'none' } },
                h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0, flex: '1 1 64px' } },
                  h('span', { style: { color: c.tertiary, display: 'inline-flex', flex: '0 0 auto' } }, h(Icon, { name: 'hardDrive', size: 13 })),
                  h('span', { title: d.mount, style: { fontFamily: DS.code, fontSize: 12, color: c.text, ...ellipsis } }, d.mount)),
                h('span', { style: { display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flex: '2.4 1 90px' } },
                  h('span', { style: { flex: 1, height: 6, borderRadius: 3, background: `color-mix(in srgb, ${lv === 'ok' ? c.accent : levelColor(c, lv)} 15%, transparent)`, overflow: 'hidden' } },
                    h('span', { style: { display: 'block', width: `${Math.max(2, Math.min(100, d.pct ?? 0))}%`, height: '100%', borderRadius: 3, background: lv === 'ok' ? c.accent : levelColor(c, lv), transition: 'width .3s ease-out' } })),
                  h('span', { style: { ...NUM, fontSize: 12, fontWeight: 600, color: lv === 'ok' ? c.text : levelColor(c, lv), width: 34, textAlign: 'end', flex: '0 0 auto' } }, d.pct !== null ? `${d.pct}%` : '—')),
                h('span', { style: { ...NUM, fontSize: 11, color: c.tertiary, whiteSpace: 'nowrap', flex: '0 0 auto', marginLeft: 'auto' } },
                  L(`剩 ${fmtBytes(d.avail)} / ${fmtBytes(d.size)}`, `${fmtBytes(d.avail)} free of ${fmtBytes(d.size)}`), d.inodePct !== null ? ` · inode ${d.inodePct}%` : ''))
            })))
        : null

      // —— 卡片的零件 ——
      const card = (key, { icon, title, level = 'ok', right, body, ai = null, badge = '' }) => {
        const open = !collapsed.has(key)
        // 横跨整行的卡片（分流检查）：在多栏里占满一行、排在最上面
        const wide = key === 'route' ? { display: 'block', columnSpan: 'all' } : {}
        return h('div', { key, 'data-vps-card': key, style: { display: 'inline-block', width: '100%', boxSizing: 'border-box', breakInside: 'avoid', marginBottom: 8, borderRadius: 10, border: edge, padding: open ? '10px 8px 9px 12px' : '9px 8px 9px 12px', minWidth: 0, verticalAlign: 'top', ...wide } },
        // 点标题行（或右边的倒三角）收起 / 展开
        h('div', { onClick: () => toggleCollapsed(key), style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: open ? 8 : 0, cursor: 'pointer' } },
          // 图标底色表示这一块的轻重：正常是灰底，有问题是黄 / 红底
          h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 22, height: 22, borderRadius: 6, background: level === 'warn' || level === 'danger' ? levelBg(c, level) : c.track, color: level === 'warn' || level === 'danger' ? levelColor(c, level) : c.secondary, flex: '0 0 auto' } }, h(Icon, { name: icon, size: 13 })),
          h('span', { role: 'heading', 'aria-level': 3, style: { fontSize: 12.5, fontWeight: 500, color: level === 'na' ? c.tertiary : c.text, whiteSpace: 'nowrap' } }, title),
          // 新功能的小标签（「新」）：放在标题后面，点开前就看得到
          badge ? h('span', { 'data-vps-badge': '', style: { fontSize: 10, fontWeight: 600, lineHeight: '15px', padding: '0 6px', borderRadius: 8, background: c.accent, color: '#fff', flex: '0 0 auto' } }, badge) : null,
          h('span', { style: { ...NUM, marginInlineStart: 'auto', fontSize: 11, color: c.tertiary, minWidth: 0, ...ellipsis } }, right || ''),
          ai ? h(AiChip, { c, onClick: ai }) : null,
          h(Caret, { c, open, label: title, onToggle: () => toggleCollapsed(key) })),
        open ? h('div', { style: { paddingInlineEnd: 4 } }, body) : null)
      }
      const line = (left, right, { mono = false, color, key } = {}) => h('div', { key, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', fontSize: 12, minWidth: 0 } },
        h('span', { style: { flex: 1, minWidth: 0, ...ellipsis, color: color ?? c.secondary, fontFamily: mono ? DS.code : undefined, fontSize: mono ? 11.5 : 12 } }, left),
        right === undefined || right === null ? null : typeof right === 'string' || typeof right === 'number' ? h('span', { style: { ...NUM, color: c.tertiary, whiteSpace: 'nowrap' } }, right) : right)
      const empty = (text) => h('div', { style: { fontSize: 12, color: c.tertiary, padding: '2px 0' } }, text)
      const more = (n) => (n > 0 ? h('div', { style: { fontSize: 11, color: c.tertiary, paddingTop: 3 } }, L(`还有 ${n} 项`, `${n} more`)) : null)
      const chip = (text, { mono = false, key } = {}) => h('span', { key: key ?? text, style: { ...NUM, fontFamily: mono ? DS.code : undefined, fontSize: 11, padding: '1px 7px', borderRadius: 5, background: c.track, color: c.secondary, whiteSpace: 'nowrap' } }, text)
      const chips = (list, opts) => h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } }, list.map((x) => chip(x, opts)))
      const sub = (text, key) => h('div', { key, style: { fontSize: 11, color: c.tertiary, margin: '6px 0 3px' } }, text)
      // 小数字格子：标签在上、数在下；数按轻重上色
      const stats = (items, cols = Math.min(items.length, 3)) => h('div', { style: { display: 'grid', gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gap: 6 } },
        items.map(([label, value, level = 'ok'], i) => h('div', { key: i, style: { padding: '6px 8px', borderRadius: 7, background: level === 'warn' || level === 'danger' ? levelBg(c, level) : c.track, minWidth: 0 } },
          h('div', { style: { fontSize: 10.5, color: c.tertiary, ...ellipsis } }, label),
          h('div', { style: { ...NUM, fontSize: 14, fontWeight: 600, lineHeight: 1.35, color: level === 'warn' || level === 'danger' ? levelColor(c, level) : level === 'na' ? c.tertiary : c.text, ...ellipsis } }, value))))
      // 横条：名字和数在上，细条在下（同一个蓝色，长短表示占多少）
      const barRow = (key, name, value, frac) => h('div', { key, style: { padding: '3px 0' } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 } },
          h('span', { style: { flex: 1, minWidth: 0, fontFamily: DS.code, fontSize: 11.5, color: c.text, ...ellipsis } }, name),
          h('span', { style: { ...NUM, fontSize: 11.5, color: c.tertiary, whiteSpace: 'nowrap' } }, value)),
        h('div', { style: { height: 3, borderRadius: 2, background: `color-mix(in srgb, ${c.accent} 14%, transparent)`, marginTop: 3, overflow: 'hidden' } },
          h('div', { style: { width: `${Math.max(3, Math.min(100, frac * 100))}%`, height: '100%', borderRadius: 2, background: c.accent } })))

      const cards = []
      // 网络：国内连不连得上、AI 和流媒体能不能用、IP 干不干净。结论一项一行，数字收在「详细数据」里
      if (alias) {
        const v = net.view
        const rows = v ? v.items.map((it) => h('div', { key: it.id, style: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0', fontSize: 12, lineHeight: 1.5, minWidth: 0 } },
          h('span', { style: { display: 'inline-flex', paddingTop: 5 } }, dot(it.level, 7)),
          h('div', { style: { minWidth: 0 } },
            h('span', { style: { color: c.text, fontWeight: 500, marginInlineEnd: 6 } }, it.title),
            h('span', { style: { color: it.level === 'danger' ? levelColor(c, 'danger') : c.secondary } }, it.text)))) : null
        const details = v && net.detail
          ? h('div', { style: { marginTop: 6, padding: '6px 8px', borderRadius: 7, background: c.track, fontSize: 11, lineHeight: 1.55, color: c.secondary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
            v.items.filter((i) => i.detail).map((i) => `${i.title}\n${i.detail}`).join('\n\n'))
          : null
        cards.push(card('net', { icon: 'globe', title: L('网络', 'Network'), level: v && v.worst !== 'na' ? v.worst : 'ok', ai: ask && v && !net.running ? () => ask(askNet(alias, v)) : null,
          right: net.running ? '' : v ? L(`${fmtClock(v.checkedAt)} 体检`, `checked ${fmtClock(v.checkedAt)}`) : '',
          body: h('div', null,
            v ? null : h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary, marginBottom: 6 } },
              L('看看这台在国内连不连得上、ChatGPT 等 AI 和流媒体能不能用、IP 干不干净。大约 30 秒，不花 token。', 'Is this server reachable from China, do ChatGPT and other AI and streaming services work, how clean is the IP? About 30 seconds, no tokens.')),
            rows,
            net.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, net.error) : null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
              smallBtn(net.running ? waitingLabel(L('体检中…', 'Checking…'), netSecs) : v ? L('重新体检', 'Check again') : L('开始体检', 'Start check-up'), () => runNet(alias), { primary: !v, disabled: net.running }),
              v && v.items.some((i) => i.detail) ? smallBtn(net.detail ? L('收起详细数据', 'Hide details') : L('详细数据', 'Details'), () => { net.detail = !net.detail; notifyNet(alias) }) : null),
            details) }))
      }
      const field = { height: 26, boxSizing: 'border-box', padding: '0 8px', borderRadius: 7, border: `1px solid ${c.field ?? c.edge}`, background: 'transparent', color: c.text, fontSize: 12, minWidth: 0, outline: 'none' }
      const mbps = (v) => (v === null || v === undefined ? '—' : `${v}`)
      const note = (level, text, key) => h('div', { key, style: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0', fontSize: 12, lineHeight: 1.5 } },
        h('span', { style: { display: 'inline-flex', paddingTop: 5 } }, dot(level, 7)),
        h('span', { style: { color: level === 'danger' ? levelColor(c, 'danger') : c.secondary } }, text))
      const grid = (cols, cells, key) => h('div', { key, style: { display: 'grid', gridTemplateColumns: cols, gap: '4px 10px', alignItems: 'baseline', fontSize: 12 } }, cells)
      const th = (text, key) => h('span', { key, style: { fontSize: 10.5, color: c.tertiary, whiteSpace: 'nowrap' } }, text)
      const td = (text, key, style = {}) => h('span', { key, style: { ...NUM, color: c.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', ...style } }, text)
      // 流量和到期：本月用了多少 / 每月额度，服务器哪天到期。额度、到期日服务器上读不到，用户填；
      // 用量来自服务器上的 vnstat（按天记，重启不丢）。放在所有卡片最前面
      if (alias) {
        const saved = statusStateOf(alias).view?.trafficSettings ?? {}
        if (!tfs.form) tfs.form = trafficForm(saved)
        const f = tfs.form
        const set = (k) => (e) => { f[k] = e.target.value; tfs.note = ''; trafficStore.notify(alias) }
        const t = traffic
        const over = t?.quota && t.projected > t.quota
        const vnInstalled = Boolean(data.vnstat)
        const summary = t && t.empty
          ? h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary } },
            L('vnstat 已经装好，正在开始记：它要过几分钟才写下第一条记录，过一会儿刷新状态就有数了。', 'vnstat is installed and has started counting: it writes its first record after a few minutes, so refresh the status shortly.'))
          : t
          ? h('div', null,
            h('div', { style: { ...NUM, fontSize: 14, fontWeight: 600, color: trafficLv === 'ok' ? c.text : levelColor(c, trafficLv) } },
              t.quota ? L(`已用 ${fmtBytes(t.used)} / ${fmtBytes(t.quota)}（${t.pct}%）`, `${fmtBytes(t.used)} of ${fmtBytes(t.quota)} used (${t.pct}%)`) : L(`这个周期已用 ${fmtBytes(t.used)}`, `${fmtBytes(t.used)} used this cycle`)),
            t.quota ? h('div', { style: { height: 6, borderRadius: 3, background: c.track, overflow: 'hidden', margin: '5px 0 6px' } },
              h('div', { style: { width: `${Math.max(2, Math.min(100, t.pct))}%`, height: '100%', borderRadius: 3, background: trafficLv === 'ok' ? c.accent : levelColor(c, trafficLv) } })) : null,
            note('ok', L(`周期 ${fmtDay(t.start)} – ${fmtDay(t.end)}，还有 ${t.daysLeft} 天重置`, `Cycle ${fmtDay(t.start)} – ${fmtDay(t.end)}, resets in ${t.daysLeft} days`), 'cycle'),
            note(over ? 'warn' : 'ok', t.quota
              ? (over ? L(`照现在的速度，这个周期约用 ${fmtBytes(t.projected)}，会超出月流量`, `At this rate the cycle will use about ${fmtBytes(t.projected)}, over the allowance`) : L(`照现在的速度，这个周期约用 ${fmtBytes(t.projected)}，够用`, `At this rate the cycle will use about ${fmtBytes(t.projected)}, within the allowance`))
              : L(`照现在的速度，这个周期约用 ${fmtBytes(t.projected)}`, `At this rate the cycle will use about ${fmtBytes(t.projected)}`), 'proj'),
            t.partial ? note('ok', L(`vnstat 从 ${fmtDay(t.since)}才开始记，这之前的流量没算进去`, `vnstat started counting on ${fmtDay(t.since)}; traffic before that is not included`), 'partial') : null,
            t.stale ? note('warn', L('vnstat 已经两天以上没记了：它的服务可能停了', 'vnstat has not recorded anything for two days or more: its service may have stopped'), 'stale') : null)
          : vnInstalled
          ? h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary } },
            L('vnstat 已经装了，但这次没读到它的记录（可能还没记过默认网卡）。过几分钟再刷新看看。', 'vnstat is installed, but no records were read this time (it may not be counting the default network interface yet). Refresh again in a few minutes.'))
          : h('div', null,
            h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary } },
              L('现在只看得到开机以来的流量，重启就清零。服务器上装个 vnstat（很小的记流量程序，开机自启），就能按月算。', 'Only traffic since boot is visible now, and it resets on reboot. Install vnstat on the server (a tiny traffic counter that starts at boot) to count by month.')),
            tfs.asking
              ? h('div', { style: { marginTop: 8, padding: '8px 10px', borderRadius: 8, background: c.track, fontSize: 12, lineHeight: 1.55, color: c.text } },
                L(`会在 ${alias} 上安装 vnstat 并设成开机自启，从现在开始按天记；装之前的流量记不到。`, `This installs vnstat on ${alias} and starts it at boot. It counts from now on; earlier traffic cannot be recovered.`),
                h('div', { style: { display: 'flex', gap: 8, marginTop: 6 } },
                  smallBtn(L('确定安装', 'Install'), () => installVnstat(alias), { primary: true }),
                  smallBtn(L('取消', 'Cancel'), () => { tfs.asking = false; trafficStore.notify(alias) })))
              : h('div', { style: { marginTop: 8 } }, smallBtn(tfs.installing ? L('安装中…', 'Installing…') : L('安装 vnstat', 'Install vnstat'), () => { tfs.asking = true; trafficStore.notify(alias) }, { primary: true, disabled: tfs.installing })))
        const label = (text) => h('span', { style: { fontSize: 12, color: c.secondary, whiteSpace: 'nowrap' } }, text)
        const select = (value, onChange, options, aria) => h('select', { value, onChange, 'aria-label': aria, style: { ...field, paddingInlineEnd: 4 } }, options.map(([v, t]) => h('option', { key: v, value: v }, t)))
        const settings = h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 10 } },
          label(L('月流量', 'Allowance')),
          h('input', { type: 'number', min: 0, step: 'any', inputMode: 'decimal', value: f.quota, placeholder: '4', 'aria-label': L('每月流量额度', 'Monthly allowance'), onChange: set('quota'), style: { ...field, width: 64 } }),
          select(f.unit, set('unit'), [['TB', 'TB'], ['GB', 'GB']], L('单位', 'Unit')),
          label(L('每月', 'Resets on day')),
          h('input', { type: 'number', min: 1, max: 31, value: f.resetDay, 'aria-label': L('每月几号重置', 'Day of the month it resets'), onChange: set('resetDay'), style: { ...field, width: 48 } }),
          label(L('号重置', '')),
          select(f.mode, set('mode'), [['sum', L('收发相加', 'In + out')], ['out', L('只算出站', 'Out only')], ['max', L('收发取大', 'Larger of in / out')]], L('计费方式', 'Counting method')),
          label(L('到期日', 'Expires')),
          h('input', { type: 'date', value: f.expires, 'aria-label': L('服务器到期日', 'Server expiry date'), onChange: set('expires'), style: { ...field, width: 136 } }),
          smallBtn(tfs.saving ? L('保存中…', 'Saving…') : L('保存', 'Save'), () => saveTraffic(alias), { disabled: tfs.saving }),
          tfs.note ? h('span', { style: { fontSize: 11.5, color: c.tertiary } }, tfs.note) : null)
        const ex = judged?.expiry ?? null
        const exLv = judged?.attention?.find((i) => i.type === 'expiry')?.level ?? 'ok'
        const exLine = ex ? h('div', { style: { marginTop: 6 } }, note(exLv,
          ex.daysLeft < 0 ? L(`服务器已经过期 ${-ex.daysLeft} 天（${fmtDay(ex.date)}）`, `The server expired ${-ex.daysLeft} days ago (${fmtDay(ex.date)})`)
            : ex.daysLeft === 0 ? L(`服务器今天到期（${fmtDay(ex.date)}），记得续费`, `The server expires today (${fmtDay(ex.date)}); remember to renew`)
              : L(`服务器 ${fmtDay(ex.date)}到期，还有 ${ex.daysLeft} 天${ex.daysLeft <= 7 ? '，记得续费' : ''}`, `The server expires on ${fmtDay(ex.date)}, in ${ex.daysLeft} days${ex.daysLeft <= 7 ? '; remember to renew' : ''}`), 'expiry')) : null
        cards.unshift(card('traffic', { icon: 'arrowDownUp', title: L('流量和到期', 'Traffic & renewal'), level: worse(trafficLv, exLv),
          right: t && !t.empty ? (t.quota ? `${t.pct}%` : fmtBytes(t.used)) : '',
          body: h('div', null,
            summary,
            exLine,
            settings,
            tfs.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, tfs.error) : null,
            h('div', { style: { fontSize: 10.5, color: c.tertiary, lineHeight: 1.55, marginTop: 8 } },
              L('月流量、到期日是服务商定的，服务器上读不到，照服务商给的填；到期前 7 天开始提醒。计费方式看服务商说明：多数是收发相加，也有只算出站或收发取大的。设置只存在这台电脑上。', 'The allowance and expiry date are set by your provider and cannot be read from the server, so enter what they give you; reminders start 7 days before expiry. Check how traffic is counted: most add in and out, some count only outbound or the larger direction. Settings are kept on this computer only.'))) }))
      }
      // 过去 24 小时：CPU、内存、网速的小曲线。sar 的点（服务器自己每 10 分钟记）+ 这台电脑每次看状态记的点
      if (alias) {
        const v = trs.view
        const clock = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
        const pctText = (x) => (x === undefined || x === null ? '—' : `${Math.round(x)}%`)
        const row = (key, label, text, spark) => h('div', { key, style: { padding: '4px 0' } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 12, marginBottom: 3, minWidth: 0 } },
            h('span', { style: { color: c.text, fontWeight: 500, flex: '0 0 auto' } }, label),
            h('span', { style: { ...NUM, color: c.tertiary, fontSize: 11.5, minWidth: 0, ...ellipsis } }, text)),
          spark)
        const has = (s) => s?.points?.length > 0
        const rows = v ? [
          has(v.cpu) ? row('cpu', 'CPU', L(`现在 ${pctText(v.cpu.now)} · 平均 ${pctText(v.cpu.avg)} · 最高 ${pctText(v.cpu.max)}（${clock(v.cpu.maxAt)}）`, `now ${pctText(v.cpu.now)} · avg ${pctText(v.cpu.avg)} · peak ${pctText(v.cpu.max)} (${clock(v.cpu.maxAt)})`),
            h(Sparkline, { c, series: [{ points: v.cpu.points, color: c.accent }], from: v.from, to: v.to, max: 100 })) : null,
          has(v.mem) ? row('mem', L('内存', 'Memory'), L(`现在 ${pctText(v.mem.now)} · 平均 ${pctText(v.mem.avg)} · 最高 ${pctText(v.mem.max)}（${clock(v.mem.maxAt)}）`, `now ${pctText(v.mem.now)} · avg ${pctText(v.mem.avg)} · peak ${pctText(v.mem.max)} (${clock(v.mem.maxAt)})`),
            h(Sparkline, { c, series: [{ points: v.mem.points, color: c.accent }], from: v.from, to: v.to, max: 100 })) : null,
          has(v.rx) || has(v.tx) ? row('net', L('网速', 'Network'), L(`收最高 ${fmtBps(v.rx.max)}（${clock(v.rx.maxAt)}）· 发最高 ${fmtBps(v.tx.max)}（${clock(v.tx.maxAt)}）`, `in peak ${fmtBps(v.rx.max)} (${clock(v.rx.maxAt)}) · out peak ${fmtBps(v.tx.max)} (${clock(v.tx.maxAt)})`),
            h(Sparkline, { c, series: [{ points: v.rx.points, color: c.accent }, { points: v.tx.points, color: levelColor(c, 'warn') }], from: v.from, to: v.to })) : null,
        ].filter(Boolean) : []
        const sarInstalled = trs.sar?.installed
        const sarOff = trs.sar?.off
        const offer = trs.sar && (!sarInstalled || sarOff)
        const source = v ? [
          v.sources.sar ? L('服务器上的 sysstat 每 10 分钟记一次', 'sysstat on the server records every 10 minutes') : '',
          v.sources.local ? L(`这台电脑看状态时记了 ${v.sources.local} 个点`, `${v.sources.local} points recorded on this computer while viewing the status`) : '',
        ].filter(Boolean).join(L('；', '; ')) : ''
        const ask = offer
          ? (trs.asking
            ? h('div', { style: { marginTop: 8, padding: '8px 10px', borderRadius: 8, background: c.track, fontSize: 12, lineHeight: 1.55, color: c.text } },
              sarOff ? L(`会在 ${alias} 上打开 sysstat 的记录并设成开机自启，从现在开始每 10 分钟记一次。`, `This turns on sysstat recording on ${alias} and starts it at boot; it records every 10 minutes from now on.`)
                : L(`会在 ${alias} 上安装 sysstat 并打开记录、设成开机自启，从现在开始每 10 分钟记一次 CPU、内存、网速；之前的记不到。`, `This installs sysstat on ${alias}, turns on recording and starts it at boot. It records CPU, memory and network every 10 minutes from now on; earlier history cannot be recovered.`),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 6 } },
                smallBtn(sarOff ? L('确定打开', 'Turn on') : L('确定安装', 'Install'), () => installSysstat(alias), { primary: true }),
                smallBtn(L('取消', 'Cancel'), () => { trs.asking = false; trendStore.notify(alias) })))
            : h('div', { style: { marginTop: 8, fontSize: 12, lineHeight: 1.55, color: c.secondary } },
              sarOff ? L('sysstat 装了，但没打开记录。', 'sysstat is installed but not recording.')
                : L('服务器上装个 sysstat（很小的记录程序，每 10 分钟记一次，不费流量），DSH 没开的时候也有记录。', 'Install sysstat on the server (a tiny recorder that samples every 10 minutes and uses no traffic) to have history even while DSH is closed.'),
              h('div', { style: { marginTop: 6 } }, smallBtn(trs.installing ? L('处理中…', 'Working…') : sarOff ? L('打开记录', 'Turn on recording') : L('安装 sysstat', 'Install sysstat'), () => { trs.asking = true; trendStore.notify(alias) }, { primary: true, disabled: trs.installing }))))
          : null
        const trendCard = card('trend', { icon: 'activity', title: L('过去 24 小时', 'Last 24 hours'),
          right: trs.loading ? '' : v ? clock(v.to) : '',
          body: h('div', null,
            !v && trs.loading ? h('div', { style: { fontSize: 12, color: c.tertiary } }, L('读取中…', 'Loading…')) : null,
            v && !rows.length ? h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary } }, L('还没有记录。每次看状态会记一个点，右侧栏开着时每分钟一个。', 'No history yet. A point is recorded every time you view the status, and every minute while the right sidebar is open.')) : null,
            rows,
            source ? h('div', { style: { fontSize: 11, color: c.tertiary, marginTop: 4 } }, source) : null,
            ask,
            trs.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, trs.error) : null,
            h('div', { style: { marginTop: 8 } }, smallBtn(trs.loading ? L('读取中…', 'Loading…') : L('刷新', 'Refresh'), () => loadTrend(alias, true), { disabled: trs.loading }))) })
        cards.splice(cards[0]?.key === 'traffic' ? 1 : 0, 0, trendCard)
      }
      // 分流检查：这台电脑上常用网站各走哪条路（直连 / 哪台 VPS / 别的节点）、多快、有没有问题。
      // 放在最上面：一眼看到「AI 是不是从我的 VPS 出去的、国内是不是直连」
      if (alias) {
        const v = rts.view
        const dotOf = (s) => (s.level === 'danger' || s.level === 'warn' ? levelColor(c, s.level) : s.level === 'slow' ? levelColor(c, 'warn') : s.level === 'na' ? c.tertiary : levelColor(c, 'ok'))
        const valueOf = (s) => s.text ?? (s.ok ? `${s.ms} ms` : L('打不开', 'down'))
        const removeSite = (s) => saveRouteSites(alias, s.input ? { entries: rts.mine.filter((e) => e !== s.input) } : { hidden: [...rts.hidden, s.id] })
        const addSite = () => { if (rts.draft.trim()) saveRouteSites(alias, { entries: [...rts.mine, rts.draft.trim()] }, { run: true }) }
        const full = rts.mine.length >= rts.maxMine
        const siteChip = (s) => h('span', {
          key: s.id,
          'data-vps-site': s.id,
          title: s.text ? `${s.name} · ${s.text}` : s.ok ? `${s.name} · ${s.ms} ms${s.path ? ` · ${s.path}` : ''}` : L(`${s.name}：打不开`, `${s.name}: unreachable`),
          style: { display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 8px', borderRadius: 7, background: s.level === 'danger' || s.level === 'warn' ? levelBg(c, s.level) : c.track, fontSize: 12, lineHeight: 1.4, minWidth: 0, maxWidth: '100%' },
        },
        h('span', { 'aria-hidden': 'true', style: { width: 6, height: 6, borderRadius: 3, background: dotOf(s), flex: '0 0 auto' } }),
        h('span', { style: { color: c.text, fontWeight: 500, whiteSpace: 'nowrap' } }, s.name),
        h('span', { style: { ...NUM, fontSize: 11, color: s.ok ? (s.level === 'slow' ? levelColor(c, 'warn') : c.tertiary) : s.level === 'na' ? c.tertiary : levelColor(c, s.level), whiteSpace: 'nowrap' } }, valueOf(s)),
        s.path ? h('span', { style: { fontSize: 11, color: s.via && s.via === alias ? c.accent : c.secondary, ...ellipsis } }, `· ${s.path}`) : null,
        rts.editing && (s.input || s.builtin) ? h('button', { type: 'button', 'aria-label': L(`删掉 ${s.name}`, `Remove ${s.name}`), title: L('删掉', 'Remove'), disabled: rts.saving || rts.running, onClick: () => removeSite(s),
          style: { border: 'none', background: 'transparent', color: c.tertiary, cursor: 'pointer', padding: '0 0 0 2px', fontSize: 13, lineHeight: 1 } }, '×') : null)
        const groupRow = (g) => h('div', { key: g.id, style: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0', minWidth: 0 } },
          h('div', { style: { flex: '0 0 64px', paddingTop: 3, fontSize: 11.5, color: c.tertiary, lineHeight: 1.35 } },
            g.title,
            g.path ? h('div', { style: { fontSize: 10.5, color: c.secondary } }, g.path) : null),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, minWidth: 0, flex: 1 } }, g.sites.map(siteChip)))
        const headline = v ? h('div', { 'data-vps-route-headline': '', style: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderRadius: 8, marginBottom: 6, background: levelBg(c, v.headline.level), color: levelColor(c, v.headline.level), fontSize: 13, fontWeight: 500, lineHeight: 1.45 } },
          h('span', { 'aria-hidden': 'true', style: { flex: '0 0 auto' } }, v.headline.level === 'ok' ? '✓' : '!'),
          h('span', { style: { minWidth: 0 } }, v.headline.text)) : null
        cards.unshift(card('route', {
          icon: 'globe',
          title: L('分流检查', 'Routing check'),
          badge: routeIsNew() ? L('新', 'New') : '',
          level: v ? (v.headline.level === 'ok' ? 'ok' : v.headline.level) : 'ok',
          right: rts.running ? '' : v ? L(`${fmtClock(v.checkedAt)} 测 · ${v.reach}/${v.total} 通`, `checked ${fmtClock(v.checkedAt)} · ${v.reach}/${v.total} up`) : '',
          ai: v ? () => sendToChat(askRoute(v)) : null,
          body: h('div', null,
            v ? null : h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary, marginBottom: 6 } },
              rts.running ? L('正在从这台电脑访问十几个常用网站…', 'Visiting a dozen popular sites from this computer…')
                : L('从这台电脑访问十几个常用网站，看各走哪条路：国内是不是直连、AI 是不是从你的 VPS 出去、哪些打不开；顺便 ping 一下你的服务器。', 'Visits a dozen popular sites from this computer to see which way each goes: is China direct, do AI sites leave through your VPS, which ones fail; and pings your servers.')),
            headline,
            v ? v.groups.map(groupRow) : null,
            v && v.items.length ? h('div', { style: { marginTop: 4 } }, v.items.map((i, k) => note(i.level === 'info' ? 'na' : i.level, i.text, k))) : null,
            rts.editing ? h('div', { 'data-vps-route-add': '', style: { marginTop: 8, padding: '8px 10px', borderRadius: 8, background: c.track } },
              h('div', { style: { fontSize: 11.5, color: c.secondary, lineHeight: 1.5, marginBottom: 6 } },
                L('点网站旁边的 × 删掉，不再测；在下面加自己关心的。', 'Click × next to a site to stop checking it; add your own below.')),
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h('input', { value: rts.draft, autoFocus: true, disabled: full, placeholder: full ? L(`最多加 ${rts.maxMine} 个`, `At most ${rts.maxMine}`) : L('网站或 IP，比如 example.com、1.2.3.4:8080', 'Site or IP, e.g. example.com, 1.2.3.4:8080'), 'aria-label': L('要加的网站或 IP', 'Site or IP to add'),
                  onChange: (e) => { rts.draft = e.target.value; routeStore.notify('all') },
                  onKeyDown: (e) => { if (e.key === 'Enter') addSite(); if (e.key === 'Escape') { rts.editing = false; routeStore.notify('all') } },
                  style: { ...field, flex: 1 } }),
                smallBtn(rts.saving ? L('保存中…', 'Saving…') : L('加上并测', 'Add and check'), addSite, { primary: true, disabled: full || rts.saving || rts.running || !rts.draft.trim() })),
              rts.hidden.length ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, fontSize: 11.5, color: c.tertiary } },
                L(`删掉了 ${rts.hidden.length} 个常用网站`, `${rts.hidden.length} built-in site${rts.hidden.length > 1 ? 's' : ''} removed`),
                smallBtn(L('恢复默认', 'Restore defaults'), () => saveRouteSites(alias, { hidden: [] }, { run: true }), { disabled: rts.saving || rts.running })) : null) : null,
            rts.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, rts.error) : null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
              smallBtn(rts.running ? waitingLabel(L('测试中…', 'Checking…'), routeSecs) : v ? L('重新测', 'Check again') : L('开始测', 'Check'), () => runRouteCard(alias), { primary: !v, disabled: rts.running }),
              smallBtn(rts.editing ? L('完成', 'Done') : L('增删网站', 'Edit sites'), () => { rts.editing = !rts.editing; rts.draft = ''; routeStore.notify('all') }, { primary: rts.editing })),
            h('div', { style: { fontSize: 10.5, color: c.tertiary, lineHeight: 1.55, marginTop: 8 } },
              L('网站从这台电脑按平时上网的路访问（代理软件按它的规则分流），延迟是连上之后一来一回的时间。ChatGPT、Claude、Grok、X、npm 会告诉我们它看到的你从哪出去，和你登记的 VPS 对一下。「你的服务器」是从这台电脑直连各 ping 10 下，不登录；要测下载、上传速度，看各台机器的「网速」卡片。每次几十 KB，不花 token。', 'Sites are visited from this computer the way it normally goes online (the proxy app applies its own rules); latency is one round trip on an open connection. ChatGPT, Claude, Grok, X and npm tell us where they see you coming from, matched against your registered VPSes. "Your servers" pings each machine 10 times directly from this computer, without logging in; for download and upload speed, use each machine\'s "Speed" card. A few dozen KB each time, no tokens.'))),
        }))
      }
      // IP 归属地：你这台电脑（家里宽带、代理出口、服务器看到的你）、这台 VPS、查任意 IP。
      // 一行：说明在左；归属地 · 运营商、IP、标签在右，窄了换行。没有「+AI」：里面有家里宽带的 IP
      if (alias) {
        const v = ipc.view
        const ipLine = (r) => h('div', { key: r.id, style: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 8, rowGap: 1, padding: '3px 0', fontSize: 12, lineHeight: 1.5, minWidth: 0 } },
          h('span', { title: r.label, style: { flex: '0 0 auto', maxWidth: 140, color: c.tertiary, fontSize: 11.5, ...ellipsis } }, r.label),
          h('span', { style: { flex: '1 1 140px', minWidth: 0, color: r.level === 'na' ? c.tertiary : c.text, overflowWrap: 'anywhere' } },
            r.level === 'na' ? r.note : [r.place, r.isp].filter(Boolean).join(' · ')),
          r.ip ? h('span', { title: r.ip, style: { fontFamily: DS.code, fontSize: 11, color: c.secondary, maxWidth: '100%', ...ellipsis } }, r.ip) : null,
          ...r.tags.map((t) => chip(t, { key: `${r.id}:${t}` })),
          r.level === 'ok' && r.note ? h('div', { style: { flexBasis: '100%', fontSize: 11, color: levelColor(c, 'warn'), lineHeight: 1.45 } }, r.note) : null)
        const details = v && ipc.detail
          ? h('div', { style: { marginTop: 6, padding: '6px 8px', borderRadius: 7, background: c.track, fontSize: 11, lineHeight: 1.55, color: c.secondary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
            v.groups.flatMap((g) => g.rows.filter((r) => r.detail).map((r) => `${g.title} · ${r.label}\n${r.detail}`)).join('\n\n'))
          : null
        cards.push(card('ip', { icon: 'mapPin', title: L('IP 归属地', 'IP location'),
          right: ipc.running ? '' : v ? L(`${fmtClock(v.checkedAt)} 查`, `checked ${fmtClock(v.checkedAt)}`) : '',
          body: h('div', null,
            v ? null : h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary, marginBottom: 6 } },
              L('看你这台电脑（家里宽带、走代理的出口）和这台 VPS 的 IP 在哪、是哪家运营商；下面还能查任意 IP 或域名。点了才查，会把这些 IP 发给 ip-api.com、ipinfo.io 查归属地。', 'Where are the IPs of this computer (home broadband, proxy exit) and this VPS, and whose network are they on? You can also look up any IP or domain below. Runs only when you click, and sends these IPs to ip-api.com and ipinfo.io for the lookup.')),
            v ? v.groups.map((g) => h('div', { key: g.id }, sub(g.title, `${g.id}-t`), g.rows.map(ipLine))) : null,
            v && v.notes.length ? h('div', { style: { marginTop: 4 } }, v.notes.map((n, i) => note(n.level, n.text, i))) : null,
            ipc.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, ipc.error) : null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
              smallBtn(ipc.running ? waitingLabel(L('查询中…', 'Looking up…'), ipSecs) : v ? L('重新查', 'Check again') : L('开始查', 'Look up'), () => runIpCard(alias), { primary: !v, disabled: ipc.running }),
              v && v.groups.some((g) => g.rows.some((r) => r.detail)) ? smallBtn(ipc.detail ? L('收起详细数据', 'Hide details') : L('详细数据', 'Details'), () => { ipc.detail = !ipc.detail; ipStore.notify(alias) }) : null),
            details,
            sub(L('查 IP', 'Look up an IP'), 'look-t'),
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', { value: look.query, placeholder: L('IP 或域名', 'IP or domain'), 'aria-label': L('要查归属地的 IP 或域名', 'IP or domain to look up'),
                onChange: (e) => { look.query = e.target.value; ipLookStore.notify('all') }, onKeyDown: (e) => { if (e.key === 'Enter') lookupIpQuery() }, style: { ...field, flex: 1 } }),
              smallBtn(look.busy ? L('查询中…', 'Looking up…') : L('查询', 'Look up'), () => lookupIpQuery(), { disabled: look.busy || !look.query.trim() })),
            look.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, look.error) : null,
            look.rows.length ? h('div', { style: { marginTop: 4 } }, look.rows.map(ipLine)) : null,
            h('div', { style: { fontSize: 10.5, color: c.tertiary, lineHeight: 1.55, marginTop: 8 } },
              L('归属地来自 ip-api.com、ipinfo.io 的数据库，按 IP 段登记，和实际位置可能不一样（VPS、手机网络尤其如此）。', 'Locations come from the ip-api.com and ipinfo.io databases, which record IP ranges and can differ from the real location (especially for VPSes and mobile networks).'))) }))
      }
      // 网速：这台走代理、不走代理各多快，以签约带宽为 100%
      if (alias) {
        const sv = speed.view
        const sp = sv?.speed
        const bbValue = speed.broadband !== '' ? speed.broadband : sv?.broadband ?? ''
        const start = () => (sv?.consent ? runSpeedTest(alias) : (speed.ask = true, speedStore.notify(alias)))
        const skippedText = (why) => ({
          consent: L('没测：没同意临时开端口', 'Not tested: no consent for the temporary port'),
          bypass: L('没测：绕不开这台电脑上的代理软件', 'Not tested: could not bypass the proxy app'),
          unreachable: L('没测成：临时端口连不上，经 SSH 也没测出来', 'Not measured: the temporary port was unreachable, and SSH did not work either'),
          home: L('没测：不知道你家宽带的 IP', 'Not tested: your home IP is unknown'),
        }[why] ?? '')
        const rowCells = sp ? sp.rows.flatMap((r) => [
          td(r.label, `${r.id}l`, { color: c.secondary, fontFamily: 'inherit', whiteSpace: 'normal', lineHeight: 1.35 }),
          ...(r.skipped && r.down === null
            ? [h('span', { key: `${r.id}s`, style: { gridColumn: 'span 4', fontSize: 11.5, color: c.tertiary } }, skippedText(r.skipped))]
            : [td(mbps(r.down), `${r.id}d`, { fontWeight: 600 }), td(mbps(r.single), `${r.id}1`), td(mbps(r.up), `${r.id}u`), td(r.latency === null ? '—' : `${r.latency}`, `${r.id}t`)]),
        ]) : []
        const pctBar = sp?.headline?.pct !== null && sp?.headline?.pct !== undefined
          ? h('div', { style: { height: 6, borderRadius: 3, background: c.track, overflow: 'hidden', margin: '4px 0 8px' } },
            h('div', { style: { width: `${Math.max(2, Math.min(100, sp.headline.pct))}%`, height: '100%', borderRadius: 3, background: sp.headline.level === 'ok' ? c.accent : levelColor(c, sp.headline.level) } }))
          : null
        cards.push(card('speed', { icon: 'activity', title: L('网速', 'Speed'), level: sp && sp.headline.level !== 'na' ? sp.headline.level : 'ok', ai: ask && sp && !speed.running ? () => ask(askSpeed(alias, sp, sv?.broadband)) : null,
          right: speed.running ? '' : sp ? (sp.headline.pct !== null && sp.headline.pct !== undefined ? L(`宽带的 ${sp.headline.pct}%`, `${sp.headline.pct}% of plan`) : fmtClock(sp.at)) : '',
          body: h('div', null,
            sp ? null : h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary, marginBottom: 6 } },
              L('测这台走代理上网多快、不走代理直连它多快，以你的签约带宽为 100%。大约 1 分钟，一次大约用掉 1～2 GB 流量（看速度）。', 'Measures how fast you browse through this server and how fast a direct connection to it is, against your broadband plan. About a minute, and roughly 1–2 GB of traffic depending on speed.')),
            sp ? h('div', { style: { fontSize: 14, fontWeight: 600, color: sp.headline.level === 'ok' ? c.text : levelColor(c, sp.headline.level) } }, sp.headline.text) : null,
            pctBar,
            sp ? grid('minmax(84px, 1.4fr) repeat(4, minmax(42px, 1fr))', [
              th('', 'h0'), th(L('下载', 'Down'), 'h1'), th(L('单连接', 'Single'), 'h2'), th(L('上传', 'Up'), 'h3'), th(L('延迟 ms', 'Lat. ms'), 'h4'),
              ...rowCells,
            ]) : null,
            sp ? h('div', { style: { fontSize: 10.5, color: c.tertiary, marginTop: 2 } }, L('速度单位 Mbps；单连接 = 看一个视频、下一个文件时的速度', 'Speeds in Mbps; single = one connection, as when watching a video or downloading a file')) : null,
            sp?.usage?.length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 12px', marginTop: 8 } },
              sp.usage.map((u) => h('span', { key: u.id, title: u.note || undefined, style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: c.secondary } }, dot(u.level, 7), u.label))) : null,
            sp?.notes?.length ? h('div', { style: { marginTop: 6 } }, sp.notes.map((n, i) => note(n.level, n.text, i))) : null,
            speed.ask ? h('div', { style: { marginTop: 8, padding: '8px 10px', borderRadius: 8, background: c.tip ?? c.track, fontSize: 12, lineHeight: 1.55, color: c.text } },
              L('测"直连这台"要在服务器上临时开一个端口，防火墙只对你家的 IP 放行，测完就关、规则撤掉。会记进审计日志。同意吗？', 'Testing "direct to this server" opens a temporary port on the server, allowed only for your home IP, closed and removed when done. It is recorded in the audit log. OK?'),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 } },
                smallBtn(L('同意，开始测速', 'OK, start'), () => runSpeedTest(alias, { allowPort: true }), { primary: true }),
                smallBtn(L('这次只测走代理', 'Proxy only this time'), () => runSpeedTest(alias)),
                smallBtn(L('取消', 'Cancel'), () => { speed.ask = false; speedStore.notify(alias) }))) : null,
            speed.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, speed.error) : null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
              smallBtn(speed.running ? waitingLabel(L('测速中…', 'Measuring…'), speedSecs) : sp ? L('重新测速', 'Test again') : L('开始测速', 'Start test'), start, { primary: !sp, disabled: speed.running || speed.ask }),
              sp?.detail ? smallBtn(speed.detail ? L('收起详细数据', 'Hide details') : L('详细数据', 'Details'), () => { speed.detail = !speed.detail; speedStore.notify(alias) }) : null,
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: c.tertiary, marginInlineStart: 'auto' } },
                L('签约带宽', 'Plan'),
                h('input', { type: 'number', min: 1, inputMode: 'numeric', value: bbValue, placeholder: '1000', 'aria-label': L('签约带宽（Mbps）', 'Broadband plan (Mbps)'),
                  onChange: (e) => { speed.broadband = e.target.value; speedStore.notify(alias) }, style: { ...field, width: 72 } }),
                'Mbps')),
            sp && speed.detail ? h('div', { style: { marginTop: 6, padding: '6px 8px', borderRadius: 7, background: c.track, fontSize: 11, lineHeight: 1.55, color: c.secondary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, sp.detail) : null) }))
      }
      // 挑机器：填几台候选机器（IP、域名、Looking Glass 地址），从这台电脑直连测，放在一起比
      {
        const v = cand.view
        const setEntry = (i, value) => { cand.entries = cand.entries.map((e, j) => (j === i ? value : e)); candStore.notify('all') }
        const removeEntry = (i) => { cand.entries = cand.entries.filter((_, j) => j !== i); if (!cand.entries.length) cand.entries = ['']; candStore.notify('all'); saveCandidates() }
        const addEntry = () => { if (cand.entries.length < 10) { cand.entries = [...cand.entries, '']; candStore.notify('all') } }
        const inputs = cand.entries.map((value, i) => h('div', { key: i, style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 5 } },
          h('input', { value, placeholder: i === 0 ? L('IP、域名或 Looking Glass 地址', 'IP, domain or Looking Glass address') : L('再填一个', 'Another one'), 'aria-label': L(`候选机器 ${i + 1}`, `Candidate ${i + 1}`),
            onChange: (e) => setEntry(i, e.target.value), onBlur: saveCandidates, onKeyDown: (e) => { if (e.key === 'Enter') runCandidateTest(alias) }, style: { ...field, flex: 1 } }),
          cand.entries.length > 1 ? smallBtn('×', () => removeEntry(i), { title: L('删掉这一行', 'Remove this row') }) : null))
        const resultRows = v ? [
          ...v.rows.flatMap((r) => {
            const best = v.best === r.input
            const st = { fontWeight: best ? 600 : 400, color: best ? c.text : c.secondary }
            return r.error
              ? [td(r.label ?? r.input, `${r.input}a`, { ...st, fontFamily: 'inherit', whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 1.35 }), h('span', { key: `${r.input}e`, style: { gridColumn: 'span 4', fontSize: 11.5, color: levelColor(c, 'danger') } }, r.error)]
              : [td(r.label ?? r.input, `${r.input}a`, { ...st, fontFamily: 'inherit', whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 1.35 }), td(r.latency === null ? '—' : `${r.latency}`, `${r.input}t`, st), td(r.loss === null ? '—' : `${r.loss}%`, `${r.input}l`, { ...st, color: r.loss ? levelColor(c, r.loss >= 5 ? 'danger' : 'warn') : st.color }), td(mbps(r.down), `${r.input}d`, st), td(mbps(r.single), `${r.input}1`, st)]
          }),
          ...(v.reference ? [td(v.reference.label, 'refa', { color: c.tertiary, fontFamily: 'inherit', whiteSpace: 'normal', lineHeight: 1.35 }), td(v.reference.latency === null ? '—' : `${v.reference.latency}`, 'reft', { color: c.tertiary }), td(v.reference.loss === null ? '—' : `${v.reference.loss}%`, 'refl', { color: c.tertiary }), td('—', 'refd', { color: c.tertiary }), td('—', 'ref1', { color: c.tertiary })] : []),
        ] : []
        cards.push(card('pick', { icon: 'server', title: L('挑机器', 'Compare servers'), right: cand.running ? '' : v ? fmtClock(v.at) : '', ai: ask && v && !cand.running ? () => ask(askPick(v)) : null,
          body: h('div', null,
            h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary, marginBottom: 6 } },
              L('挑 VPS 服务商时用：填几台候选机器，从这台电脑直连测（不走代理），放在一起比。填商家 Looking Glass 页面的地址还能测下载速度。', 'For choosing a VPS provider: enter a few candidates and they are tested directly from this computer (not through your proxy), side by side. A provider\'s Looking Glass page also gives a download speed.')),
            inputs,
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 2 } },
              smallBtn('+', addEntry, { title: L('再加一个', 'Add another'), disabled: cand.entries.length >= 10 }),
              smallBtn(cand.running ? waitingLabel(L('比较中…', 'Comparing…'), candSecs) : L('开始比较', 'Compare'), () => runCandidateTest(alias), { primary: true, disabled: cand.running || !cand.entries.some((e) => e.trim()) })),
            cand.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, cand.error) : null,
            v ? h('div', { style: { marginTop: 10 } },
              grid('minmax(90px, 2fr) repeat(4, minmax(40px, 1fr))', [th(L('地址', 'Address'), 'p0'), th(L('延迟 ms', 'Lat. ms'), 'p1'), th(L('丢包', 'Loss'), 'p2'), th(L('下载', 'Down'), 'p3'), th(L('单连接', 'Single'), 'p4'), ...resultRows]),
              v.verdict ? h('div', { style: { marginTop: 8, fontSize: 12.5, fontWeight: 500, color: c.text } }, v.verdict) : null,
              ...(v.hints ?? []).map((t, i) => h('div', { key: i, style: { fontSize: 11, color: c.tertiary, marginTop: 4, lineHeight: 1.5 } }, t))) : null) }))
      }
      // 入侵排查：这台有没有被人控制（俗称肉鸡）。顶上是每次刷新顺手看的几项（轻量检查），
      // 下面是点了才跑的完整排查：一组一行，有问题的项列在组下面，能确认的旁边一个「是我的」
      if (alias) {
        const v = intr.view
        const light = judged.attention.filter((i) => i.area === 'intrusion')
        const lightLevel = light.some((i) => i.level === 'danger') ? 'danger' : light.length ? 'warn' : 'ok'
        const level = worse(lightLevel, v && v.worst !== 'na' ? v.worst : 'ok')
        const ackLabel = (kind) => (kind === 'keys' || kind === 'ips' || kind === 'cpu' ? L('是我的', 'Mine') : L('是我加的', 'I added it'))
        const row = (key, lv, content, { size = 7, indent = 0 } = {}) => h('div', { key, style: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0', paddingInlineStart: indent, fontSize: indent ? 11.5 : 12, lineHeight: 1.5, minWidth: 0 } },
          h('span', { style: { display: 'inline-flex', paddingTop: 5 } }, dot(lv, size)), content)
        const itemRow = (it) => row(it.id, it.level, h('div', { style: { flex: 1, minWidth: 0, display: 'flex', gap: 8, alignItems: 'flex-start' } },
          h('span', { style: { flex: 1, minWidth: 0, color: it.level === 'danger' ? levelColor(c, 'danger') : c.secondary, overflowWrap: 'anywhere' } }, it.text),
          it.ack ? smallBtn(intr.acking === `${it.ack.kind}:${it.ack.value}` ? '…' : ackLabel(it.ack.kind), () => ackIntrusionItem(alias, it.ack), { disabled: Boolean(intr.acking), title: L('记在这台电脑上，以后不再提醒', 'Remembered on this computer and not flagged again') }) : null), { size: 6, indent: 15 })
        const groupRow = (g) => {
          const shown = intr.detail ? g.items : g.items.slice(0, 6)
          return h('div', { key: g.id },
            row(`${g.id}-h`, g.level, h('div', { style: { minWidth: 0 } },
              h('span', { style: { color: c.text, fontWeight: 500, marginInlineEnd: 6 } }, g.title),
              h('span', { style: { color: g.level === 'na' ? c.tertiary : c.secondary } }, g.text || L(`${g.items.length} 项`, `${g.items.length} to look at`)))),
            shown.map(itemRow),
            g.items.length > shown.length ? h('div', { style: { fontSize: 11, color: c.tertiary, paddingInlineStart: 15 } }, L(`还有 ${g.items.length - shown.length} 项，在「详细数据」里`, `${g.items.length - shown.length} more under Details`)) : null)
        }
        const lightBox = light.length
          ? h('div', { style: { padding: '6px 8px', borderRadius: 7, background: levelBg(c, lightLevel), marginBottom: 8 } },
            h('div', { style: { fontSize: 11.5, fontWeight: 600, color: levelColor(c, lightLevel), marginBottom: 2 } }, L(`刷新状态时发现 ${light.length} 项`, `${light.length} found when the status was refreshed`)),
            light.map((i) => {
              const d = describeItem(i)
              return row(i.id, i.level, h('span', { style: { color: c.text, fontSize: 11.5, overflowWrap: 'anywhere' } }, `${d.name}${L('：', ': ')}${d.detail}`), { size: 6 })
            }))
          : null
        const details = v && intr.detail
          ? h('div', { style: { marginTop: 6, padding: '6px 8px', borderRadius: 7, background: c.track, fontSize: 11, lineHeight: 1.55, color: c.secondary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
            v.groups.map((g) => [g.title, g.detail, ...g.items.filter((i) => i.detail).map((i) => `· ${i.detail.replace(/\n/g, '\n  ')}`)].filter(Boolean)).filter((x) => x.length > 1).map((x) => x.join('\n')).join('\n\n'))
          : null
        cards.push(card('intrusion', { icon: 'shieldAlert', title: L('入侵排查', 'Compromise check'), level, ai: ask && v && !intr.running ? () => ask(askIntrusion(alias, v, light)) : null,
          right: intr.running ? '' : v ? L(`${fmtClock(v.checkedAt)} 排查`, `checked ${fmtClock(v.checkedAt)}`) : '',
          body: h('div', null,
            v ? null : h('div', { style: { fontSize: 12, lineHeight: 1.55, color: c.secondary, marginBottom: 6 } },
              L('看这台有没有被人控制、拿去挖矿或攻击别人（俗称肉鸡）：可疑进程、对外乱连（含连没连恶意 IP）、后门、系统命令和内核、登录记录（含此刻谁在线）、IP 名声。只看不改，10～40 秒，不花 token。', 'Has someone taken over this server to mine crypto or attack others? Checks suspicious processes, outbound abuse (including known malicious IPs), backdoors, system commands and the kernel, logins (including who is online now) and IP reputation. Read-only, 10–40 seconds, no tokens.')),
            lightBox,
            !v && !light.length ? h('div', { style: { fontSize: 11.5, lineHeight: 1.5, color: c.tertiary, marginBottom: 6 } },
              L('每次刷新状态都会顺手看几项最明显的（挖矿、藏在临时目录、冒充系统的程序）：目前没发现。', 'Every status refresh also looks for the most obvious signs (miners, programs hiding in temp dirs or posing as the system): none so far.')) : null,
            v ? h('div', { style: { fontSize: 12.5, fontWeight: 500, color: v.worst === 'danger' ? levelColor(c, 'danger') : c.text, marginBottom: 4 } }, v.headline) : null,
            v ? v.groups.map(groupRow) : null,
            intr.error ? h('div', { style: { fontSize: 12, color: levelColor(c, 'danger'), padding: '4px 0' } }, intr.error) : null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
              smallBtn(intr.running ? waitingLabel(L('排查中…', 'Checking…'), intrSecs) : v ? L('重新排查', 'Check again') : L('开始排查', 'Start check'), () => runIntrusionCheck(alias), { primary: !v, disabled: intr.running }),
              v ? smallBtn(intr.detail ? L('收起详细数据', 'Hide details') : L('详细数据', 'Details'), () => { intr.detail = !intr.detail; intrStore.notify(alias) }) : null),
            details,
            v ? h('div', { style: { fontSize: 10.5, color: c.tertiary, lineHeight: 1.55, marginTop: 8 } },
              v.worst === 'danger' ? h('div', { style: { color: levelColor(c, 'danger'), marginBottom: 3 } }, L('确认被入侵的话，最稳的是备份数据、重装系统，再换掉所有钥匙和密码。只清理不重装，没法保证清干净。', 'If this is a real intrusion, the safest fix is to back up your data, reinstall the system, and replace every key and password. Cleaning up without reinstalling cannot guarantee a clean machine.')) : null,
              L('没发现迹象不等于保证干净：内核级的 rootkit 能骗过在机器上运行的任何检查。这里能抓住的是常见的批量入侵（挖矿、爆破僵尸网络、DDoS 木马）。', 'No signs does not guarantee a clean machine: a kernel rootkit can fool any check run on the machine itself. This catches the common mass intrusions (miners, brute-force botnets, DDoS malware).')) : null) }))
      }
      // 服务：在跑多少、出问题的单列、常见服务名
      if (data.services) {
        const sv = data.services
        const bad = [...sv.failed.map((u) => [u, L('失败', 'failed')]), ...sv.down.map((u) => [u, L('没在跑', 'not running')])]
        cards.push(card('svc', { icon: 'server', title: L('服务', 'Services'), level: levelOf('service'), right: '',
          body: h('div', null,
            stats([[L('在跑', 'Running'), sv.running ?? '—'], [L('失败', 'Failed'), sv.failed.length, sv.failed.length ? 'danger' : 'ok'], [L('没在跑', 'Not running'), sv.down.length, sv.down.length ? 'danger' : 'ok']]),
            bad.length ? h('div', { style: { marginTop: 6 } }, bad.map(([u, t]) => line(h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } }, dot('danger', 6), u.replace(/\.service$/, '')), tag(t, 'danger'), { key: u, color: c.text }))) : null,
            sv.names.length ? h('div', null, sub(L('常见服务', 'Notable services')), chips(sv.names.slice(0, 14))) : null) }))
      } else {
        cards.push(card('svc', { icon: 'server', title: L('服务', 'Services'), level: 'na', body: empty(naText()) }))
      }
      // 容器：每个一行，绿点在跑，黄点退出，红点反复重启；右边是 docker 自己的状态
      if (data.containers) {
        const list = data.containers.list
        const running = list.filter((x) => x.state === 'running').length
        const ctrLevel = (x) => (x.state === 'running' ? 'ok' : x.state === 'restarting' ? 'danger' : x.policy && x.policy !== 'no' ? 'na' : 'warn')
        cards.push(card('ctr', { icon: 'box', title: L('容器', 'Containers'), level: levelOf('container'), right: data.containers.noAccess ? '' : L(`运行 ${running} / 共 ${list.length}`, `${running} of ${list.length} running`),
          body: data.containers.noAccess ? empty(naText('root')) : list.length
            ? h('div', null, list.slice(0, 8).map((x) => h('div', { key: x.name, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', minWidth: 0 } },
              dot(ctrLevel(x), 7),
              h('span', { style: { minWidth: 0, flex: '1 1 auto', ...ellipsis } },
                h('span', { style: { fontSize: 12, color: c.text } }, x.name),
                x.image ? h('span', { style: { fontFamily: DS.code, fontSize: 10.5, color: c.tertiary, marginInlineStart: 6 } }, x.image) : null),
              h('span', { title: x.status, style: { ...NUM, fontSize: 11, color: x.state === 'running' ? c.tertiary : levelColor(c, ctrLevel(x)), whiteSpace: 'nowrap', flex: '0 0 auto', maxWidth: '45%', overflow: 'hidden', textOverflow: 'ellipsis' } },
                x.state === 'running' ? (x.status || L('运行中', 'running')) : x.state === 'restarting' ? L('反复重启', 'restarting') : L('已退出', 'exited')))), more(list.length - 8))
            : empty(L('没有容器', 'No containers')) }))
      }
      // 进程：最占 CPU、最占内存，各一列横条
      if (data.procCpu.length || data.procMem.length) {
        const memTotal = data.mem?.total ?? Math.max(1, ...data.procMem.map((p) => p.bytes))
        cards.push(card('proc', { icon: 'cpu', title: L('进程', 'Processes'), right: L('近 1 秒', 'last second'),
          body: h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 14 } },
            h('div', { style: { minWidth: 0 } }, h('div', { style: { fontSize: 11, color: c.tertiary, marginBottom: 2 } }, L('最占 CPU', 'Top CPU')),
              data.procCpu.length ? data.procCpu.map((p) => barRow(p.name, p.name, `${p.pct}%`, p.pct / 100)) : empty(L('都很空闲', 'All idle'))),
            h('div', { style: { minWidth: 0 } }, h('div', { style: { fontSize: 11, color: c.tertiary, marginBottom: 2 } }, L('最占内存', 'Top memory')),
              data.procMem.length ? data.procMem.map((p) => barRow(p.name, p.name, fmtBytes(p.bytes), p.bytes / memTotal)) : empty('—'))) }))
      }
      // 端口：对外的和只在本机的分开列
      {
        const pub = data.ports.filter((p) => !p.local)
        const loc = data.ports.filter((p) => p.local)
        const portRow = (p) => h('div', { key: `${p.port}${p.local}`, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0', minWidth: 0 } },
          h('span', { style: { ...NUM, fontFamily: DS.code, fontSize: 11.5, fontWeight: 600, color: c.text, background: c.track, borderRadius: 5, padding: '1px 0', width: 46, textAlign: 'center', flex: '0 0 auto' } }, p.port),
          h('span', { style: { flex: 1, minWidth: 0, fontSize: 12, color: c.secondary, ...ellipsis } }, p.proc || (data.priv === 'none' ? L('（要 root 才看得到进程）', '(needs root to see the process)') : '—')))
        const group = (title, list, max) => (list.length ? h('div', { key: title }, sub(`${title} · ${list.length}`), list.slice(0, max).map(portRow), more(list.length - max)) : null)
        cards.push(card('ports', { icon: 'plug', title: L('端口', 'Ports'), right: data.ports.length ? L(`监听 ${data.ports.length} 个`, `${data.ports.length} listening`) : '', ai: ask && data.ports.length ? () => ask(askPorts(alias, data, at)) : null,
          body: data.ports.length
            ? h('div', { style: { marginTop: -6 } }, group(L('对外开放', 'Public'), pub, 8), group(L('只在本机', 'Local only'), loc, 6))
            : empty(L('没有监听的端口', 'No listening ports')) }))
      }
      // 防火墙：用的哪个、开没开、放行了哪些
      if (data.firewall) {
        const fw = data.firewall
        cards.push(card('fw', { icon: 'shield', title: L('防火墙', 'Firewall'), level: fw.type === 'unknown' ? 'na' : 'ok', right: fw.type === 'unknown' || fw.type === 'none' ? '' : fw.type, ai: ask && fw.type !== 'unknown' ? () => ask(askFirewall(alias, data, at)) : null,
          body: fw.type === 'unknown' ? empty(naText('root')) : fw.type === 'none'
            ? empty(L('没有检测到 ufw / firewalld / nftables / iptables 规则（可能用的是服务商的防火墙）', 'No ufw / firewalld / nftables / iptables rules found (your provider\'s firewall may be in use)'))
            : h('div', null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                dot(fw.active ? 'ok' : 'na', 7),
                h('span', { style: { fontSize: 12.5, fontWeight: 500, color: c.text } }, fw.active ? L('已启用', 'Active') : L('未启用', 'Inactive')),
                fw.allow.length ? h('span', { style: { ...NUM, fontSize: 11, color: c.tertiary } }, L(`放行 ${fw.allow.length} 条`, `${fw.allow.length} allowed`)) : null),
              fw.allow.length ? h('div', { style: { marginTop: 7 } }, chips(fw.allow.slice(0, 16), { mono: true }), more(fw.allow.length - 16)) : null) }))
      }
      // 计划任务：三个数，再加上次失败的
      cards.push(card('cron', { icon: 'clock', title: L('计划任务', 'Scheduled tasks'), level: levelOf('cron'),
        body: h('div', null,
          stats([['crontab', data.cron.lines !== null ? data.cron.lines : '—'], ['/etc/cron.d', data.cron.files !== null ? data.cron.files : '—'], [L('systemd 定时器', 'systemd timers'), data.timers !== null ? data.timers : '—']]),
          data.services?.timerFailed.length ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 7 } },
            h('span', { style: { fontSize: 11, color: c.tertiary } }, L('上次失败', 'Last run failed')),
            ...data.services.timerFailed.map((u) => h('span', { key: u }, tag(u.replace(/\.service$/, ''), 'warn')))) : null) }))
      // 证书：剩几天，下面一条细条是还剩多少有效期
      if (data.certs.length || data.certNoAccess) {
        // 级别由服务端算好（judged.certs）；老缓存没有就按 90 天证书的阈值估
        const certs = (judged.certs ?? data.certs.map((x) => {
          const days = x.expires ? Math.floor((Date.parse(x.expires) - Date.now()) / 86_400_000) : null
          return { name: x.name, days, level: days === null ? 'na' : days <= 3 ? 'danger' : days <= 14 ? 'warn' : 'ok' }
        })).slice().sort((a, b) => (a.level === 'stale') - (b.level === 'stale') || (a.days ?? 1e9) - (b.days ?? 1e9))
        const life = (name) => {
          const raw = data.certs.find((x) => x.name === name)
          const end = raw?.expires ? Date.parse(raw.expires) : NaN
          const start = raw?.starts ? Date.parse(raw.starts) : end - 90 * 86_400_000
          return Number.isFinite(end) && end > start ? Math.max(0, Math.min(1, (end - Date.now()) / (end - start))) : null
        }
        const certRow = (x) => {
          const stale = x.level === 'stale'
          const frac = stale ? 0 : life(x.name)
          const color = x.level === 'ok' ? c.ok : levelColor(c, x.level === 'stale' ? 'na' : x.level)
          return h('div', { key: x.name, style: { padding: '3px 0' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
              h('span', { title: x.name, style: { flex: 1, minWidth: 0, fontSize: 12, color: stale ? c.tertiary : c.text, ...ellipsis } }, x.name),
              x.days === null ? tag('?', 'na')
                : stale ? tag(L('已过期 · Caddy 已不用', 'expired · unused'), 'na')
                  : h('span', { style: { ...NUM, fontSize: 11.5, fontWeight: x.level === 'ok' ? 400 : 600, color: x.level === 'ok' ? c.tertiary : color, whiteSpace: 'nowrap' } }, x.days < 0 ? L(`已过期 ${-x.days} 天`, `expired ${-x.days}d`) : L(`剩 ${x.days} 天`, `${x.days} days left`))),
            frac === null || stale ? null : h('div', { style: { height: 3, borderRadius: 2, background: `color-mix(in srgb, ${color} 15%, transparent)`, marginTop: 3, overflow: 'hidden' } },
              h('div', { style: { width: `${Math.max(3, frac * 100)}%`, height: '100%', borderRadius: 2, background: color } })))
        }
        const live = certs.filter((x) => x.level !== 'stale').length
        cards.push(card('cert', { icon: 'lock', title: L('证书', 'Certificates'), level: levelOf('cert'), right: certs.length ? L(`${live} 张`, `${live}`) : '',
          body: certs.length ? h('div', null, certs.slice(0, 8).map(certRow), more(certs.length - 8)) : empty(naText('root')) }))
      }
      // 安全：四个数
      cards.push(card('sec', { icon: 'shieldCheck', title: L('安全', 'Security'), level: levelOf('security'), ai: ask ? () => ask(askSecurity(alias, data, at)) : null,
        body: stats([
          [L('待装安全更新', 'Security updates'), data.updatesSec !== null ? data.updatesSec : data.updates !== null ? L(`可升级 ${data.updates}`, `${data.updates} upgradable`) : '—', data.updatesSec > 0 ? 'warn' : 'ok'],
          [L('需要重启', 'Reboot required'), data.reboot ? L('是', 'Yes') : L('否', 'No'), data.reboot ? 'warn' : 'ok'],
          [L('24 小时登录失败', 'Failed logins (24 h)'), data.loginFail !== null ? data.loginFail : na, data.loginFail === null ? 'na' : data.loginFail >= 100 && !data.fail2ban ? 'warn' : 'ok'],
          ['fail2ban', data.fail2ban ? L('在跑', 'Running') : L('没有', 'Off'), data.fail2ban ? 'ok' : 'na'],
        ], 2) }))
      // 插件自己在服务器上的东西 + 正在跑的改动任务
      cards.push(card('plugin', { icon: 'archive', title: L('插件占用', 'Plugin data'), right: '~/.cache/dsh-vps',
        body: h('div', null,
          line(L('回收站', 'Trash'), h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { ...NUM, color: c.tertiary } }, data.plugin.trash !== null ? fmtBytes(data.plugin.trash) : '0 B'),
            entry ? smallBtn(L('打开', 'Open'), () => openInFiles(entry, { trash: true })) : null)),
          line(L('改文件前的备份', 'Backups before edits'), data.plugin.backups !== null ? fmtBytes(data.plugin.backups) : '0 B'),
          line(L('正在跑的改动任务', 'Change task running'), data.task
            ? tag(data.task.device ? L(`电脑 ${data.task.device}`, `computer ${data.task.device}`) : data.task.taskId, 'warn')
            : tag(L('无', 'none'), 'na'))) }))

      return h('div', null,
        tiles,
        disks,
        // 瀑布流：每张卡片多高就占多高，不被同一行最高的那张撑开
        h('div', { style: { columnWidth: 280, columnGap: 8 } }, cards))
    }

    // ——————————————————————— 右侧栏的「VPS 状态」———————————————————————
    // 用 DSH 自己的右侧栏（文件、文档预览、计划用的那一栏）：每个对话一份，开着就一直在，和对话并排。
    // 顶上一排编号方块选看哪台；选别的只是「看」，不改这个对话操作的机器

    const SIDEBAR_TAB_ID = 'dsh-vps-manager/status'
    const SIDEBAR_KIND = 'vps-manager-status'
    let sidebarRightApi = null
    function openStatusSidebar() {
      if (!sidebarRightApi?.openTab) throw new Error(L('这个版本的 DSH 没有右侧栏', 'This DSH version has no right sidebar'))
      sidebarRightApi.openTab(SIDEBAR_KIND)
    }
    // 没绑机器的对话：记住上次在右侧栏看的是哪台
    const sidebarViewKey = (sessionId) => `dsh-vps.sidebar-view.${sessionId}`
    function readSidebarView(sessionId) {
      try {
        return window.localStorage?.getItem(sidebarViewKey(sessionId)) || ''
      } catch {
        return ''
      }
    }
    function writeSidebarView(sessionId, alias) {
      try {
        window.localStorage?.setItem(sidebarViewKey(sessionId), alias)
      } catch {
        // 记不住就每次按默认来
      }
    }
    function SidebarGuideIcon() {
      return h(Icon, { name: 'activity', size: 22 })
    }

    /**
     * 右侧栏顶上的一个编号方块：颜色是这台自己的连接状态（没测过是灰），
     * 本对话那台下面一道线，上次看有需注意的右上角一个点
     */
    function MachineChip({ host, index, selected, bound, mark, c, onSelect }) {
      const reach = useReach(host.alias)
      const tone = reach?.state === 'ok' ? 'ok' : reach?.state === 'fail' ? 'fail' : reach?.state === 'checking' ? 'checking' : 'off'
      const k = { track: c.segTrack, on: c.segOn, edge: c.edge, text: c.text, idle: c.secondary }
      const markText = mark?.worst === 'danger' || mark?.worst === 'warn'
        ? L(`上次看（${fmtClock(mark.collectedAt)}）：需注意 ${mark.attention} 项`, `Last check (${fmtClock(mark.collectedAt)}): ${mark.attention} need attention`)
        : mark?.worst === 'ok' ? L(`上次看（${fmtClock(mark.collectedAt)}）：一切正常`, `Last check (${fmtClock(mark.collectedAt)}): all good`) : L('还没看过', 'Not checked yet')
      const title = [`${index + 1} · ${host.alias}${host.note ? ` · ${host.note}` : ''}`, bound ? L('这个对话操作的就是这台', 'This conversation operates this machine') : '', markText].filter(Boolean).join('\n')
      return h('button', {
        type: 'button',
        role: 'radio',
        'aria-checked': selected,
        'aria-label': `${index + 1} ${host.alias}`,
        title,
        onClick: () => onSelect(host.alias),
        style: { ...seg.item(k, selected, { height: 30, padding: '0 6px' }), flexDirection: 'column', justifyContent: 'center', gap: 2 },
      },
        h('span', { style: { position: 'relative', display: 'inline-block' } },
          h('span', {
            'data-vps-chip': tone,
            style: { display: 'inline-block', minWidth: 18, height: 18, padding: index >= 9 ? '0 3px' : 0, boxSizing: 'border-box', borderRadius: 4, background: CHIP_BG[tone], color: '#fff', fontSize: 10.5, lineHeight: '18px', fontWeight: 600, textAlign: 'center', opacity: tone === 'off' ? 0.55 : 1, animation: tone === 'checking' ? 'dshVpsPulse 1s ease-in-out infinite' : 'none' },
          }, ballLabel(index)),
          mark?.worst === 'danger' || mark?.worst === 'warn'
            ? h('span', { 'aria-hidden': 'true', style: { position: 'absolute', top: -3, right: -3, width: 7, height: 7, borderRadius: '50%', background: mark.worst === 'danger' ? c.danger : c.warn, boxShadow: `0 0 0 1.5px ${selected ? c.segOn : c.segTrack}` } })
            : null),
        h('span', { 'aria-hidden': 'true', style: { width: 10, height: 2, borderRadius: 1, background: bound ? c.accent : 'transparent' } }))
    }

    // ——————————————————————— 右侧栏的「VPS 终端」———————————————————————
    // 和输入框下方是同一个终端（每个对话一个），只是挂的地方不同：搬来搬去 shell 不断、屏幕内容还在。
    // 右侧栏自带拖宽度、分两栏、浮窗、全屏；这里只放标题栏和终端（文件页也能切），「状态」有自己的页签

    function TermGuideIcon() {
      return h(Icon, { name: 'terminal', size: 22 })
    }

    /** 右侧栏里终端那一块：标题栏 + 撑满的终端（或文件页） */
    function SidebarTermPanel({ entry, prefs, closeTab }) {
      const boxRef = useRef(null)
      const c = termChrome(prefs.theme)
      useTermMount(entry, boxRef)
      const tab = entry.tab === 'files' ? 'files' : 'terminal'
      const dotColor = entry.status === 'open' ? c.ok : entry.status === 'closed' ? c.danger : c.tertiary
      const textBtn = (label, onClick, title) => h('button', {
        type: 'button', onClick, title,
        onMouseEnter: (e) => { e.currentTarget.style.background = c.hover },
        onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
        style: { border: 'none', background: 'transparent', color: c.secondary, borderRadius: 8, padding: '0 8px', height: 24, fontSize: 12, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap', flex: '0 0 auto' },
      }, label)
      return h('div', {
        'data-vps-terminal-panel': 'sidebar',
        style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: c.bg, color: c.text },
      },
        h('div', {
          'data-vps-head': '',
          style: { display: 'flex', alignItems: 'center', gap: 8, height: 34, flex: '0 0 auto', padding: '0 8px 0 14px', borderBottom: `0.5px solid ${c.divider}`, fontSize: 13, minWidth: 0 },
        },
          h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: dotColor, flex: '0 0 auto' } }),
          h('span', { title: entry.alias, style: { fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 24, flex: '0 3 auto' } }, entry.alias),
          h('span', { 'data-vps-head-status': '', style: { color: c.tertiary, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, flex: '0 10 auto' } }, STATUS_TEXT[entry.status] ?? ''),
          h(PanelTabs, { entry, tab, c, keys: ['terminal', 'files'] }),
          h('span', { style: { flex: 1 } }),
          entry.status === 'closed' ? textBtn(L('重新连接', 'Reconnect'), () => reconnectTerminal(entry), entry.ended ? L('开一个新的 shell', 'Open a new shell') : L('接回服务器上的这个终端', 'Resume this terminal on the server')) : null,
          h(SidebarOpenButton, { c, icon: 'panelBottom', title: L('放回输入框下方', 'Put back below the input box'), onClick: () => moveTermToDock(entry, closeTab) }),
          h(Light, { kind: 'close', title: L('结束这个终端（服务器上的 shell 一起结束）', 'End this terminal (the shell on the server ends too)'), onClick: () => endTerminal(entry.sessionId) })),
        entry.note && tab === 'terminal' ? h('div', { style: { padding: '6px 14px', fontSize: 12, color: c.secondary, background: c.tip, flex: '0 0 auto' } }, entry.note) : null,
        h('div', { style: { flex: 1, minHeight: 0, position: 'relative' } },
          h('div', { ref: boxRef, style: { display: tab === 'terminal' ? 'block' : 'none', height: '100%', padding: '6px 4px 4px 12px', boxSizing: 'border-box' } }),
          entry.filesOpened ? h('div', { style: { display: tab === 'files' ? 'block' : 'none', height: '100%' } }, h(FileBrowser, { entry, c })) : null))
    }

    /** 右侧栏的「VPS 终端」页签：第一次看到时把这个对话的终端搬过来，还没开就开一个 */
    function VpsTerminalSidebar({ sessionId, useTabInfo }) {
      useLang()
      const sid = sessionId ? String(sessionId) : ''
      const info = useTabInfo ? useTabInfo() : null
      const visible = Boolean(info?.tab?.visible ?? true)
      const tabId = info?.tab?.id ?? null
      const { alias } = useBinding(sid)
      const entry = useTermState(sid)
      const prefs = useTermPrefs()
      const c = termChrome(prefs.theme)
      const claimed = useRef(false)
      const closeTab = info?.tab?.actions?.close ? () => info.tab.actions.close() : null
      useEffect(() => {
        if (!sid || !alias || !visible || claimed.current) return
        claimed.current = true
        restoreTerminal(sid, alias) // 刷新后：服务器上还留着就先接回
        const e = termStore.get(sid)
        if (e && e.alias === alias) {
          if (e.view !== 'sidebar') moveTermToSidebar(e, false) // 页签已经在眼前，不用再翻
        } else openTerminal(sid, alias, 'sidebar')
      }, [sid, alias, visible])
      useEffect(() => {
        if (entry && tabId) entry.sidebarTabId = tabId
      }, [entry, tabId])
      const here = entry && entry.alias === alias && entry.view === 'sidebar'
      if (here) return h(SidebarTermPanel, { key: entry.key, entry, prefs, closeTab })
      const box = (text, action) => h('div', { style: { height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, padding: 24, boxSizing: 'border-box', textAlign: 'center', color: DS.secondary, fontSize: 13, lineHeight: 1.6 } },
        h('span', { style: { color: DS.tertiary, display: 'inline-flex' } }, h(Icon, { name: 'terminal', size: 26 })),
        h('div', null, text),
        action)
      const btn = (label, onClick) => h('button', {
        type: 'button', onClick,
        style: { height: 28, padding: '0 14px', borderRadius: 8, border: 'none', background: c.accent ?? DS.accent, color: '#fff', fontSize: 13, fontWeight: 500, cursor: 'pointer' },
      }, label)
      if (!alias) return box(L('这个对话还没连服务器：先在对话顶部打开 VPS 开关，选一台机器。', 'This conversation is not connected to a server yet: turn on the VPS switch at the top of the conversation and pick a machine.'))
      if (entry && entry.alias === alias) return box(L('终端在输入框下方。', 'The terminal is below the input box.'), btn(L('移到这里', 'Move it here'), () => moveTermToSidebar(entry, false)))
      return box(L(`连 ${alias} 的终端。`, `A terminal on ${alias}.`), btn(L('打开终端', 'Open terminal'), () => openTerminal(sid, alias, 'sidebar')))
    }

    const SIDEBAR_CHIPS = 8 // 再多就收进「更多」
    /** 右侧栏里的整页：顶上选机器，下面是那台的状态 */
    function VpsStatusSidebar({ sessionId, useTabInfo }) {
      useLang()
      const sid = sessionId ? String(sessionId) : ''
      const info = useTabInfo ? useTabInfo() : null
      const docVisible = useDocVisible()
      const visible = Boolean(info?.tab?.visible ?? true) && docVisible
      const { alias: bound, bind } = useBinding(sid)
      const termEntry = useTermState(sid)
      const [hosts, setHosts] = useState(() => readCachedHosts())
      const [marks, setMarks] = useState({})
      const [picked, setPicked] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const c = DS

      useEffect(() => {
        api('overview', {}).then((res) => {
          const list = (res.hosts ?? []).filter((x) => !x.jumpOnly).map((x) => ({ alias: x.alias, note: x.note ?? '' })) // 和对话头部的编号方块一致
          cacheHosts(list)
          setHosts(list)
        }).catch(() => {})
      }, [])
      // 编号方块上的小点：每台上次看的结果（本机缓存）；哪台刷新了就重读一次
      useEffect(() => {
        let alive = true
        const load = () => api('status/overview', {}).then((res) => {
          if (alive) setMarks(Object.fromEntries((res.hosts ?? []).map((x) => [x.alias, x])))
        }).catch(() => {})
        load()
        const on = () => load()
        try {
          window.addEventListener(STATUS_EVENT, on)
        } catch {
          // 没有 DOM
        }
        return () => {
          alive = false
          try {
            window.removeEventListener(STATUS_EVENT, on)
          } catch {
            // 没有 DOM
          }
        }
      }, [])
      // 对话换了机器：右侧栏跟着看新的那台
      const prevBound = useRef(bound)
      useEffect(() => {
        if (bound !== prevBound.current) setPicked('')
        prevBound.current = bound
      }, [bound])

      const known = (a) => Boolean(a) && (hosts.length === 0 || hosts.some((x) => x.alias === a))
      // 默认看这个对话绑定的那台；没绑就看上次在这里看的那台；都没有就看 1 号
      const viewAlias = [picked, bound, readSidebarView(sid), hosts[0]?.alias].find(known) || ''
      const indexOf = (a) => hosts.findIndex((x) => x.alias === a)
      const viewIndex = indexOf(viewAlias)
      const select = (a) => {
        setError('')
        setPicked(a === bound ? '' : a)
        writeSidebarView(sid, a)
      }
      const useThis = async () => {
        setBusy(true)
        setError('')
        try {
          await switchMachine(sid, bind, viewAlias)
          setPicked('')
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy(false)
        }
      }

      if (!viewAlias) {
        return h('div', { style: { padding: 24, fontSize: 13, color: c.secondary, lineHeight: 1.7 } },
          L('还没有机器：DSH 设置 → VPS 管理 → 添加机器', 'No machines yet: DSH Settings → VPS Manager → Add machine'))
      }

      const k = { track: c.segTrack, on: c.segOn, edge: c.edge, text: c.text, idle: c.secondary }
      const shown = hosts.slice(0, SIDEBAR_CHIPS)
      const rest = hosts.slice(SIDEBAR_CHIPS)
      const viewHost = hosts[viewIndex]
      const bar = hosts.length
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px 0', minWidth: 0, flexWrap: 'wrap' } },
          h('span', { role: 'radiogroup', 'aria-label': L('看哪台机器', 'Machine to view'), style: seg.track(k) },
            shown.map((host, i) => h(MachineChip, { key: host.alias, host, index: i, selected: host.alias === viewAlias, bound: host.alias === bound, mark: marks[host.alias], c, onSelect: select }))),
          rest.length
            ? h('select', {
              value: viewIndex >= SIDEBAR_CHIPS ? viewAlias : '',
              onChange: (e) => e.target.value && select(e.target.value),
              'aria-label': L('更多机器', 'More machines'),
              style: { height: 28, borderRadius: 7, border: `0.5px solid ${c.field}`, background: 'transparent', color: c.secondary, fontSize: 12, padding: '0 6px', cursor: 'pointer' },
            }, h('option', { value: '' }, L(`更多（${rest.length}）`, `More (${rest.length})`)),
            rest.map((host, i) => h('option', { key: host.alias, value: host.alias }, `${SIDEBAR_CHIPS + i + 1} · ${host.alias}`)))
            : null,
          h('span', { style: { minWidth: 0, flex: '1 1 auto', display: 'inline-flex', alignItems: 'baseline', gap: 6, overflow: 'hidden' } },
            h('span', { style: { fontSize: 13, fontWeight: 500, color: c.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, viewHost ? `${viewIndex + 1} · ${viewAlias}` : viewAlias),
            viewHost?.note ? h('span', { style: { fontSize: 11.5, color: c.tertiary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, viewHost.note) : null))
        : null

      // 看的不是这个对话操作的那台：说清楚只是看，要换得自己点
      const boundIndex = indexOf(bound)
      const n = viewIndex + 1
      const hint = viewAlias !== bound
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '10px 16px 0', padding: '6px 6px 6px 10px', borderRadius: 8, background: c.tip, fontSize: 12, color: c.secondary, minWidth: 0 } },
          h(Icon, { name: 'alert', size: 13, style: { color: c.tertiary } }),
          h('span', { style: { flex: 1, minWidth: 0 } },
            bound
              ? L(`只是查看 ${n} 号 ${viewAlias}，这个对话操作的仍是 ${boundIndex + 1} 号 ${bound}`, `Only viewing #${n} ${viewAlias}; this conversation still operates #${boundIndex + 1} ${bound}`)
              : L(`只是查看 ${n} 号 ${viewAlias}，这个对话还没打开 VPS 开关`, `Only viewing #${n} ${viewAlias}; this conversation has not turned on the VPS switch`)),
          h('button', {
            type: 'button',
            onClick: useThis,
            disabled: busy || !sid,
            title: bound ? L('和点对话头部的方块一样：AI 和终端都改到这台，原来那台的终端会结束', 'Same as clicking the square in the conversation header: the AI and terminal move to this machine, and the old terminal ends') : undefined,
            style: { flex: '0 0 auto', height: 24, padding: '0 9px', borderRadius: 7, border: `0.5px solid ${c.edge}`, background: 'transparent', color: c.text, fontSize: 12, fontWeight: 500, cursor: busy ? 'default' : 'pointer', whiteSpace: 'nowrap' },
          }, bound ? L(`让这个对话改用 ${n} 号`, `Use #${n} here`) : L(`让这个对话用 ${n} 号`, `Use #${n} here`)))
        : null

      return h('div', { 'data-vps-sidebar': '', style: { height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, color: c.text, fontSize: 13 } },
        bar,
        hint,
        error ? h('div', { style: { margin: '8px 16px 0', fontSize: 12, color: c.danger } }, error) : null,
        h('div', { style: { flex: 1, minHeight: 0 } },
          h(StatusView, { key: viewAlias, sessionId: sid, alias: viewAlias, entry: termEntry, c, maximized: true, visible, mode: 'sidebar', canAct: Boolean(bound) && viewAlias === bound })))
    }

    // ——————————————————————— 文件管理器（终端面板的「文件」页）———————————————————————
    // 服务器上的访达：浏览、上传下载、新建改名、删到回收站、编辑文本、让 AI 看看这个文件。
    // 操作的是「这个对话绑定的那台机器」（服务端按对话查），和终端同一台。
    // 状态挂在 entry.files 上：切回终端、最小化再恢复，都还停在原来的目录。

    const FILE_EDIT_LIMIT = 1024 * 1024
    const DOWNLOAD_IN_PAGE_LIMIT = 1024 * 1024 * 1024 // 1 GB 以内由页面取回（见 download）
    // 删这些目录里的东西之前多提醒一句
    const SYSTEM_DIRS = /^\/(etc|boot|usr|bin|sbin|lib|lib32|lib64|var\/lib)(\/|$)/
    // 改错了可能连不上服务器的文件：编辑时顶部标黄
    const LOCKOUT_FILES = /sshd_config|sudoers|\/etc\/fstab$|\/etc\/(passwd|shadow|group|gshadow)$|authorized_keys$|\/etc\/(ufw|nftables|iptables|netplan|network)\//

    /** 2026-11-28 → 11 月 28 日 / Nov 28 */
    function fmtDay(ymd) {
      const [y, m, d] = String(ymd ?? '').split('-').map(Number)
      if (!y || !m || !d) return ''
      return lang() === 'zh' ? `${m} 月 ${d} 日` : new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en', { month: 'short', day: 'numeric', timeZone: 'UTC' })
    }

    /** 字节 / 秒 → 带宽的说法：12.3 Mbps、640 Kbps */
    function fmtBps(bytesPerSec) {
      if (bytesPerSec === null || bytesPerSec === undefined || !Number.isFinite(bytesPerSec)) return ''
      const bits = bytesPerSec * 8
      if (bits >= 1e9) return `${(bits / 1e9).toFixed(2)} Gbps`
      if (bits >= 1e6) return `${(bits / 1e6).toFixed(1)} Mbps`
      if (bits >= 1e3) return `${Math.round(bits / 1e3)} Kbps`
      return `${Math.round(bits)} bps`
    }

    function fmtBytes(n) {
      if (n === null || n === undefined || !Number.isFinite(n)) return ''
      if (n < 1024) return `${n} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let v = n / 1024
      let i = 0
      while (v >= 1024 && i < units.length - 1) {
        v /= 1024
        i += 1
      }
      return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
    }

    function fmtTime(sec) {
      if (!sec) return ''
      const d = new Date(sec * 1000)
      const pad = (x) => String(x).padStart(2, '0')
      const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      return d.getFullYear() === new Date().getFullYear() ? `${md} ${pad(d.getHours())}:${pad(d.getMinutes())}` : `${d.getFullYear()}-${md}`
    }

    function joinRemote(dir, name) {
      return dir === '/' ? `/${name}` : `${dir}/${name}`
    }

    function parentRemote(path) {
      const i = path.lastIndexOf('/')
      return i <= 0 ? '/' : path.slice(0, i)
    }

    function shellQ(s) {
      return `'${String(s).replaceAll("'", "'\\''")}'`
    }

    function isDirLike(e) {
      return e.type === 'dir' || (e.type === 'link' && e.target === 'dir')
    }

    /** 缩进习惯：文件里已经用 tab 就插 tab，否则插两个空格 */
    function indentUnit(text) {
      return /^\t/m.test(text) ? '\t' : '  '
    }

    function FileIcon({ kind, color }) {
      const box = { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true, style: { flex: '0 0 auto', display: 'block' } }
      if (kind === 'dir') {
        return h('svg', box, h('path', {
          d: 'M1.75 4.25c0-.83.67-1.5 1.5-1.5h2.9l1.4 1.4h5.2c.83 0 1.5.67 1.5 1.5v6.6c0 .83-.67 1.5-1.5 1.5H3.25c-.83 0-1.5-.67-1.5-1.5z',
          fill: color,
        }))
      }
      const stroke = { fill: 'none', stroke: color, strokeWidth: 1.2, strokeLinejoin: 'round', strokeLinecap: 'round' }
      return h('svg', box,
        h('path', { d: 'M4 1.75h5l3.25 3.25v9.25H4z', ...stroke }),
        h('path', { d: 'M9 1.75V5h3.25', ...stroke }),
        kind === 'link' ? h('path', { d: 'M6.2 11.3l3.1-3.1M7.2 8.2h2.1v2.1', ...stroke }) : null)
    }

    /** 上传一个文件：用 XHR 才拿得到上传进度。请求体就是文件本身 */
    function uploadOne({ sessionId, path, file, onProgress, abortRef }) {
      return new Promise((resolve) => {
        const xhr = new window.XMLHttpRequest()
        abortRef.current = () => xhr.abort()
        const q = new URLSearchParams({ sessionId, path, size: String(file.size) })
        xhr.open('POST', `/api-vps/files/upload?${q}`)
        xhr.setRequestHeader('content-type', 'application/octet-stream')
        xhr.setRequestHeader('x-dsh-vps-token', window.__DSH_VPS_TOKEN__ || '')
        xhr.setRequestHeader('x-dsh-vps-lang', lang())
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(e.loaded)
        }
        xhr.onload = () => {
          let data = null
          try {
            data = JSON.parse(xhr.responseText)
          } catch {
            // 不是 JSON：多半是旧版服务端没有这个接口
          }
          if (data?.ok) resolve({ ok: true, ...data })
          else if (xhr.status === 405) resolve({ ok: false, error: L('当前运行的插件还没有上传功能：DSH 运行期间装的新版本要重启 DSH 才生效', 'The running plugin cannot upload yet: a version installed while DSH was running takes effect after DSH restarts') })
          else if (/token/i.test(data?.error ?? '')) resolve({ ok: false, tokenStale: true, error: L('令牌对不上了（DSH 重启过）：刷新页面再试', 'Token mismatch (DSH restarted): reload the page and try again') })
          else resolve({ ok: false, error: data?.error || L(`上传失败（HTTP ${xhr.status}）`, `Upload failed (HTTP ${xhr.status})`) })
        }
        xhr.onerror = () => resolve({ ok: false, error: L('连不上 DSH，上传中断了', 'Cannot reach DSH; the upload was interrupted') })
        xhr.onabort = () => resolve({ ok: false, error: L('已取消', 'Cancelled'), cancelled: true })
        xhr.send(file)
      })
    }

    function FileBrowser({ entry, c }) {
      const sessionId = entry.sessionId
      if (!entry.files) entry.files = { cwd: '', back: [], fwd: [], hidden: false, view: 'dir', sort: 'name', desc: false }
      const st = entry.files
      const rootRef = useRef(null)
      const fileInput = useRef(null)
      const anchorRef = useRef(null)
      const [, rerender] = useState(0)
      const bump = () => rerender((n) => n + 1)
      const [places, setPlaces] = useState(null)
      const [data, setData] = useState(null)
      const [trash, setTrash] = useState(null)
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState(null)
      const [selected, setSelected] = useState(() => new Set())
      const [menu, setMenu] = useState(null)
      const [dialog, setDialog] = useState(null)
      const [editor, setEditor] = useState(null)
      const [uploads, setUploads] = useState([])
      const [drag, setDrag] = useState(false)
      const [pathDraft, setPathDraft] = useState(null)
      const call = (path, body = {}) => api(`files/${path}`, { sessionId, ...body })
      const inTrash = st.view === 'trash'

      const flash = (text, tone = 'ok') => setNotice({ text, tone, at: Date.now() })
      useEffect(() => {
        if (!notice) return undefined
        const t = setTimeout(() => setNotice(null), notice.tone === 'error' ? 12_000 : 6_000)
        return () => clearTimeout(t)
      }, [notice])

      /** 面板里的对话框（Electron 里 window.prompt 用不了）。返回：输入的文字 / true / 额外按钮的值 / null */
      const ask = (opts) => new Promise((resolve) => setDialog({ ...opts, value: opts.input ?? '', resolve }))

      const refreshPlaces = () => call('places').then(setPlaces).catch(() => {})

      async function openDir(path, { push = true } = {}) {
        setLoading(true)
        setError('')
        setMenu(null)
        try {
          const res = await call('list', { path })
          if (push && st.cwd && st.cwd !== res.path) {
            st.back.push(st.cwd)
            st.fwd = []
          }
          st.cwd = res.path
          st.view = 'dir'
          setData(res)
          setSelected(new Set())
          anchorRef.current = null
        } catch (e) {
          setError(e.message)
        } finally {
          setLoading(false)
        }
      }

      async function openTrash() {
        setLoading(true)
        setError('')
        setMenu(null)
        try {
          const res = await call('trash-list')
          st.view = 'trash'
          setTrash(res.items)
          setSelected(new Set())
          anchorRef.current = null
          refreshPlaces()
        } catch (e) {
          setError(e.message)
        } finally {
          setLoading(false)
        }
      }

      const refresh = () => (inTrash ? openTrash() : openDir(st.cwd || places?.home || '/', { push: false }))

      useEffect(() => {
        let alive = true
        ;(async () => {
          try {
            const p = await call('places')
            if (!alive) return
            setPlaces(p)
            if (st.view === 'trash') openTrash()
            else openDir(st.cwd || p.home || '/', { push: false })
          } catch (e) {
            if (alive) setError(e.message)
          }
        })()
        return () => {
          alive = false
        }
      }, [sessionId, entry.alias]) // eslint-disable-line react-hooks/exhaustive-deps

      // 从「状态」页签跳过来（磁盘快满 → 打开那个挂载点；回收站很大 → 打开回收站）
      const gotoRef = useRef(entry.filesGoto)
      useEffect(() => {
        if (!entry.filesGoto || entry.filesGoto === gotoRef.current) return
        gotoRef.current = entry.filesGoto
        if (st.view === 'trash') openTrash()
        else openDir(st.cwd || places?.home || '/', { push: false })
      }, [entry.filesGoto]) // eslint-disable-line react-hooks/exhaustive-deps

      const goBack = () => {
        const prev = st.back.pop()
        if (!prev) return
        st.fwd.push(st.cwd)
        openDir(prev, { push: false })
      }
      const goForward = () => {
        const next = st.fwd.pop()
        if (!next) return
        st.back.push(st.cwd)
        openDir(next, { push: false })
      }
      const goUp = () => {
        if (inTrash) return openDir(places?.home || '/')
        if (st.cwd && st.cwd !== '/') openDir(parentRemote(st.cwd))
      }

      // —— 列表 ——
      const entries = useMemo(() => {
        const list = (data?.entries ?? []).filter((e) => st.hidden || !e.name.startsWith('.'))
        const dir = st.desc ? -1 : 1
        const byName = (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
        const cmp = st.sort === 'size' ? (a, b) => a.size - b.size || byName(a, b)
          : st.sort === 'mtime' ? (a, b) => a.mtime - b.mtime || byName(a, b)
            : byName
        return [...list].sort((a, b) => (Number(isDirLike(b)) - Number(isDirLike(a))) || dir * cmp(a, b))
      }, [data, st.hidden, st.sort, st.desc])
      const rows = inTrash ? (trash ?? []) : entries
      const keyOf = (item) => (inTrash ? item.id : item.name)
      const selectedItems = rows.filter((r) => selected.has(keyOf(r)))

      const clickRow = (e, item, index) => {
        setMenu(null)
        const key = keyOf(item)
        if (e.shiftKey && anchorRef.current !== null) {
          const [a, b] = [anchorRef.current, index].sort((x, y) => x - y)
          setSelected(new Set(rows.slice(a, b + 1).map(keyOf)))
          return
        }
        if (e.metaKey || e.ctrlKey) {
          const next = new Set(selected)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          setSelected(next)
        } else {
          setSelected(new Set([key]))
        }
        anchorRef.current = index
      }

      const sortBy = (key) => {
        if (st.sort === key) st.desc = !st.desc
        else {
          st.sort = key
          st.desc = key !== 'name' // 大小、时间默认从大到小
        }
        bump()
      }

      // —— 动作 ——
      async function openFile(item, path) {
        if (item.size > FILE_EDIT_LIMIT) {
          const ok = await ask({ title: L('文件太大，不能在这里打开', 'Too large to open here'), message: L(`${item.name} 有 ${fmtBytes(item.size)}，超过 1 MB。要下载到电脑上看吗？`, `${item.name} is ${fmtBytes(item.size)}, over 1 MB. Download it to your computer instead?`), confirm: L('下载', 'Download') })
          if (ok) download(path)
          return
        }
        setLoading(true)
        try {
          const res = await call('read', { path })
          setEditor({ path: res.path, name: item.name, content: res.content, original: res.content, sha: res.sha, saving: false, error: '' })
        } catch (e) {
          setLoading(false) // 读已经结束了，别让状态栏在问话期间一直写「正在读取」
          if (/二进制|UTF-8|binary/i.test(e.message)) {
            const ok = await ask({ title: L('不能当文本打开', 'Cannot open as text'), message: L(`${e.message}。要下载到电脑上吗？`, `${e.message}. Download it to your computer?`), confirm: L('下载', 'Download') })
            if (ok) download(path)
          } else {
            flash(e.message, 'error')
          }
        } finally {
          setLoading(false)
        }
      }

      function activate(item) {
        if (inTrash) return undefined
        const path = joinRemote(st.cwd, item.name)
        if (item.lossy) return flash(L('这个名字不是 UTF-8 编码，这里操作不了它：用终端处理', 'This name is not UTF-8 encoded and cannot be handled here: use the terminal'), 'error')
        if (isDirLike(item)) return openDir(path)
        if (item.type === 'link' && item.target === 'broken') return flash(L('这个链接指向的东西已经不在了', 'What this link points to is gone'), 'error')
        if (item.type === 'other') return flash(L('这不是普通文件（可能是设备或管道），不能打开', 'Not a regular file (perhaps a device or a pipe); it cannot be opened'), 'error')
        return openFile(item, path)
      }

      /** 让浏览器把一个地址（blob: 或下载链接）存成文件 */
      function saveAs(href, name) {
        const a = document.createElement('a')
        a.href = href
        a.download = name
        a.rel = 'noopener'
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        a.remove()
      }

      // 下载由页面自己取回来再交给浏览器存：直接给浏览器一个下载链接的话，电脑上装的下载工具
      // （IDM、Folx 这类）会把下载截走、自己再请求一次，它没有 DSH 的登录状态，结果 403（用户实测）。
      // 页面自己取还能在底部显示进度、能取消。特别大的文件整个放进内存不合适，仍走下载链接
      async function download(path) {
        let res
        try {
          res = await call('download', { path })
        } catch (e) {
          return flash(e.message, 'error')
        }
        if (res.type === 'file' && res.size > DOWNLOAD_IN_PAGE_LIMIT) {
          saveAs(res.url, res.name)
          return flash(L(`${res.name} 有 ${fmtBytes(res.size)}，交给浏览器直接下载。下载工具要是截走了下不下来，把它对 DSH 的接管关掉再试`, `${res.name} is ${fmtBytes(res.size)}, so the browser downloads it directly. If a download manager takes it over and fails, turn off its interception for DSH and try again`))
        }
        const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`
        const abort = new AbortController()
        const abortRef = { current: () => abort.abort() }
        const total = res.type === 'file' ? res.size : 0 // 文件夹是边打包边传，事先不知道多大
        const update = (patch) => setUploads((u) => u.map((x) => (x.id === id ? { ...x, ...patch } : x)))
        setUploads((u) => [...u, { id, kind: 'download', name: res.name, total, loaded: 0, status: 'running', abortRef }])
        try {
          const r = await fetch(res.url, { credentials: 'same-origin', signal: abort.signal, headers: { 'x-dsh-vps-lang': lang() } })
          if (!r.ok) throw new Error((await r.text().catch(() => '')).trim() || L(`服务返回 HTTP ${r.status}`, `The server answered HTTP ${r.status}`))
          const chunks = []
          let got = 0
          let shown = 0
          const reader = r.body.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            got += value.length
            if (Date.now() - shown > 200) {
              shown = Date.now()
              update({ loaded: got })
            }
          }
          if (total && got !== total) throw new Error(L(`只收到 ${fmtBytes(got)}，文件有 ${fmtBytes(total)}，连接可能中断了`, `Only ${fmtBytes(got)} of ${fmtBytes(total)} arrived; the connection may have dropped`))
          const url = URL.createObjectURL(new Blob(chunks, { type: res.type === 'dir' ? 'application/gzip' : 'application/octet-stream' }))
          saveAs(url, res.name)
          setTimeout(() => URL.revokeObjectURL(url), 60_000)
          setUploads((u) => u.filter((x) => x.id !== id))
          flash(L(`已下载 ${res.name}（${fmtBytes(got)}），在浏览器或系统的「下载」里`, `Downloaded ${res.name} (${fmtBytes(got)}); it is in your browser's or system's Downloads`))
        } catch (e) {
          const cancelled = abort.signal.aborted
          update({ status: cancelled ? 'cancelled' : 'failed', error: e.message })
          if (!cancelled) flash(L(`${res.name} 没下载下来：${e.message}`, `${res.name} did not download: ${e.message}`), 'error')
        }
      }

      // 让 AI 看看：文件内容（打码后）先交给插件，再替用户在输入框发一句，AI 马上开始看。
      // 只附上、等用户自己发话的话，用户点完什么都没发生，以为功能坏了（用户实测）
      async function share(path, name) {
        // 刚交过的同一个文件：AI 正在看，再点只会多排一条一样的问题（停掉后那条还留在队里）
        const last = entry.lastShare
        if (last && last.path === path && Date.now() - last.at < 60_000) {
          flash(L(`${name} 刚交给 AI 了，结果在上面的对话里。要再看一遍，在输入框里说一句就行`, `${name} was just given to the AI; the answer is in the conversation above. To look again, just say so in the input box`))
          return
        }
        try {
          const res = await call('share', { path })
          const note = res.truncated ? L(`（文件有 ${fmtBytes(res.size)}，只给了最后 ${fmtBytes(res.bytes)}）`, ` (the file is ${fmtBytes(res.size)}; only the last ${fmtBytes(res.bytes)} was shared)`) : ''
          const r = await sendToChat(sessionId, L(`请看看这个服务器文件：${path}（内容已附上）。说说它是做什么的，有没有需要注意的问题`, `Please take a look at this server file: ${path} (its content is attached). What is it for, and is there anything to watch out for?`))
          entry.lastShare = { path, at: Date.now() }
          if (r === 'sent') flash(L(`已把 ${name} 交给 AI${note}，它正在看，结果在上面的对话里`, `Gave ${name} to the AI${note}; it is looking now, and the answer appears in the conversation above`))
          else if (r === 'queued') flash(L(`${name} 的问题已经在排队了，AI 忙完这一轮就会看`, `The question about ${name} is already queued; the AI looks at it after the current turn`))
          else if (r === 'draft') flash(L(`已把 ${name} 附上${note}。输入框里有你还没发出去的话，发出去时 AI 会一起看到这个文件`, `Attached ${name}${note}. The input box holds a message you have not sent; when you send it, the AI sees the file along with it`))
          else flash(L(`已把 ${name} 附上${note}，敏感内容已打码。在上面的输入框说一句（比如「看看这个文件有没有问题」）并发送，AI 就会看`, `Attached ${name}${note}, with secrets masked. Say something in the input box above (e.g. "check this file for problems") and send it, and the AI will look`))
        } catch (e) {
          flash(e.message, 'error')
        }
      }

      function cdInTerminal(dir) {
        if (entry.socket?.readyState !== 1) return flash(L('终端还没连上，稍等一下再试', 'The terminal is not connected yet; try again in a moment'), 'error')
        setTab(entry, 'terminal')
        sendTerm(entry, { t: 'i', d: `cd ${shellQ(dir)}\r` })
        return undefined
      }

      async function copyPath(path) {
        try {
          await navigator.clipboard.writeText(path)
          flash(L(`已复制：${path}`, `Copied: ${path}`))
        } catch {
          flash(path) // 复制不了就把路径亮出来
        }
      }

      async function newFolder() {
        const name = await ask({ title: L('新建文件夹', 'New folder'), input: L('新建文件夹', 'New folder'), confirm: L('新建', 'Create') })
        if (!name) return
        try {
          await call('mkdir', { dir: st.cwd, name })
          await openDir(st.cwd, { push: false })
          setSelected(new Set([name]))
        } catch (e) {
          flash(e.message, 'error')
        }
      }

      async function rename(item) {
        const to = await ask({ title: L('改名', 'Rename'), input: item.name, confirm: L('改名', 'Rename') })
        if (!to || to === item.name) return
        try {
          await call('rename', { dir: st.cwd, from: item.name, to })
          await openDir(st.cwd, { push: false })
          setSelected(new Set([to]))
        } catch (e) {
          flash(e.message, 'error')
        }
      }

      async function trashItems(items) {
        if (!items.length) return
        const paths = items.map((i) => joinRemote(st.cwd, i.name))
        const names = items.slice(0, 3).map((i) => i.name).join(L('、', ', ')) + (items.length > 3 ? L(` 等 ${items.length} 项`, ` and ${items.length - 3} more`) : '')
        const system = paths.some((p) => SYSTEM_DIRS.test(p))
        const ok = await ask({
          title: L('移到回收站？', 'Move to the trash?'),
          message: L(`${names} 会移到服务器上的回收站，随时可以在左边「回收站」里还原。${system ? '这是系统目录里的东西，删掉可能让服务或系统出问题，确认你知道它是做什么的。' : ''}`, `${names} will move to the trash on the server; you can restore it any time from "Trash" on the left. ${system ? 'This is inside a system folder; deleting it may break services or the system, so make sure you know what it does.' : ''}`),
          confirm: L('移到回收站', 'Move to trash'),
          danger: system,
        })
        if (!ok) return
        try {
          const res = await call('trash', { paths })
          if (res.failed?.length) flash(L(`${res.failed.length} 项没删成：${res.failed[0].reason}`, `${res.failed.length} items were not deleted: ${res.failed[0].reason}`), 'error')
          else flash(L(`已移到回收站 ${res.moved.length} 项`, `Moved ${res.moved.length} items to the trash`))
          await openDir(st.cwd, { push: false })
          refreshPlaces()
        } catch (e) {
          flash(e.message, 'error')
        }
      }

      async function restore(items) {
        if (!items.length) return
        try {
          const res = await call('restore', { ids: items.map((i) => i.id) })
          if (res.failed?.length) flash(res.failed[0].reason, 'error')
          else flash(L(`已还原 ${res.restored.length} 项到原来的位置`, `Restored ${res.restored.length} items to where they were`))
          await openTrash()
        } catch (e) {
          flash(e.message, 'error')
        }
      }

      async function purge(items, all = false) {
        const ok = await ask({
          title: all ? L('清空回收站？', 'Empty the trash?') : L('彻底删除？', 'Delete permanently?'),
          message: all ? L(`回收站里的 ${trash?.length ?? 0} 项会从服务器上永久删除，不能再还原。回收站在服务器上，其他电脑上的插件删的东西也在里面。`, `The ${trash?.length ?? 0} items in the trash will be deleted from the server for good and cannot be restored. The trash lives on the server and also holds what the plugin on other computers deleted.`) : L(`${items.length} 项会从服务器上永久删除，不能再还原。`, `${items.length} items will be deleted from the server for good and cannot be restored.`),
          confirm: all ? L('清空', 'Empty') : L('彻底删除', 'Delete permanently'),
          danger: true,
        })
        if (!ok) return
        try {
          await call('purge', all ? { all: true } : { ids: items.map((i) => i.id) })
          flash(all ? L('回收站已清空', 'The trash is empty') : L('已彻底删除', 'Deleted permanently'))
          await openTrash()
        } catch (e) {
          flash(e.message, 'error')
        }
      }

      async function startUpload(fileList) {
        const list = [...(fileList ?? [])]
        if (!list.length) return
        if (inTrash || !data) {
          flash(L('先进入一个文件夹再上传', 'Open a folder first, then upload'), 'error')
          return
        }
        if (!data.writable) {
          flash(L('这个文件夹没有写权限，传不进去', 'No write permission for this folder, so nothing can be uploaded'), 'error')
          return
        }
        const dir = st.cwd
        const existing = new Set(data.entries.map((e) => e.name))
        const clash = list.filter((f) => existing.has(f.name))
        if (clash.length) {
          const ok = await ask({
            title: L(`覆盖 ${clash.length} 个同名文件？`, `Overwrite ${clash.length} files with the same name?`),
            message: L(`${clash.slice(0, 3).map((f) => f.name).join('、')}${clash.length > 3 ? ' 等' : ''} 已经在这个文件夹里了。覆盖前会先把原文件备份到服务器的 ~/.cache/dsh-vps/backups/，权限和属主保持不变。`, `${clash.slice(0, 3).map((f) => f.name).join(', ')}${clash.length > 3 ? ' and more' : ''} already exist in this folder. Before overwriting, the originals are backed up to ~/.cache/dsh-vps/backups/ on the server, keeping their mode and owner.`),
            confirm: L('覆盖', 'Overwrite'),
          })
          if (!ok) return
        }
        let done = 0
        for (const file of list) {
          const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`
          const abortRef = { current: null }
          setUploads((u) => [...u, { id, name: file.name, total: file.size, loaded: 0, status: 'running', abortRef }])
          const send = () => uploadOne({
            sessionId,
            path: joinRemote(dir, file.name),
            file,
            abortRef,
            onProgress: (loaded) => setUploads((u) => u.map((x) => (x.id === id ? { ...x, loaded } : x))),
          })
          let res = await send()
          if (res.tokenStale && (await refreshToken())) res = await send() // 令牌过期：换新的再传一次
          if (res.ok) {
            done += 1
            setUploads((u) => u.filter((x) => x.id !== id))
          } else {
            setUploads((u) => u.map((x) => (x.id === id ? { ...x, status: res.cancelled ? 'cancelled' : 'failed', error: res.error } : x)))
            if (!res.cancelled) flash(L(`${file.name} 没传上去：${res.error}`, `${file.name} did not upload: ${res.error}`), 'error')
          }
        }
        if (done) flash(L(`已上传 ${done} 个文件`, `Uploaded ${done} files`))
        if (st.view === 'dir' && st.cwd === dir) openDir(dir, { push: false })
      }

      function onDrop(e) {
        e.preventDefault()
        e.stopPropagation()
        setDrag(false)
        const dt = e.dataTransfer
        if (!dt) return
        const dirs = [...(dt.items ?? [])].filter((it) => it.webkitGetAsEntry?.()?.isDirectory).length
        const list = [...(dt.files ?? [])].filter((f, i) => !dt.items?.[i]?.webkitGetAsEntry?.()?.isDirectory)
        if (dirs) flash(L('文件夹暂时不能直接上传：先压缩成一个文件再传', 'Folders cannot be uploaded directly yet: compress it into one file first'), 'error')
        startUpload(list)
      }

      // —— 编辑器 ——
      const dirty = editor ? editor.content !== editor.original : false

      async function reloadEditor() {
        if (!editor) return
        try {
          const res = await call('read', { path: editor.path })
          setEditor((ed) => ({ ...ed, content: res.content, original: res.content, sha: res.sha, error: '' }))
          flash(L('已重新加载最新内容', 'Reloaded the latest content'))
        } catch (e) {
          flash(e.message, 'error')
        }
      }

      async function saveEditor(force = false) {
        if (!editor || editor.saving) return
        const { path, content, sha } = editor
        setEditor((ed) => ({ ...ed, saving: true, error: '' }))
        try {
          const res = await call('save', { path, content, expectSha: sha, force })
          if (res.conflict) {
            setEditor((ed) => ({ ...ed, saving: false }))
            const choice = await ask({ title: L('文件被改过', 'The file has changed'), message: res.error, confirm: L('仍然覆盖', 'Overwrite anyway'), danger: true, extra: [{ label: L('重新加载', 'Reload'), value: 'reload' }] })
            if (choice === true) return saveEditor(true)
            if (choice === 'reload') return reloadEditor()
            return undefined
          }
          setEditor((ed) => ({ ...ed, saving: false, original: content, sha: res.sha || '' }))
          flash(L(`已保存${res.backupPath ? '，原文件已备份' : ''}`, `Saved${res.backupPath ? '; the original was backed up' : ''}`))
          if (st.view === 'dir') openDir(st.cwd, { push: false })
        } catch (e) {
          setEditor((ed) => ({ ...ed, saving: false, error: e.message }))
        }
        return undefined
      }

      async function closeEditor() {
        if (dirty) {
          const ok = await ask({ title: L('放弃修改？', 'Discard changes?'), message: L('改动还没保存，关掉就没了。', 'The changes are not saved; closing loses them.'), confirm: L('放弃修改', 'Discard changes'), danger: true })
          if (!ok) return
        }
        setEditor(null)
      }

      function editorKey(e) {
        e.stopPropagation()
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
          e.preventDefault()
          saveEditor()
        } else if (e.key === 'Tab' && !e.shiftKey) {
          e.preventDefault()
          const ta = e.currentTarget
          const unit = indentUnit(editor.content)
          const { selectionStart: a, selectionEnd: b, value } = ta
          const next = value.slice(0, a) + unit + value.slice(b)
          setEditor((ed) => ({ ...ed, content: next }))
          requestAnimationFrame(() => {
            ta.selectionStart = ta.selectionEnd = a + unit.length
          })
        } else if (e.key === 'Escape') {
          closeEditor()
        }
      }

      // —— 键盘：面板里的按键不交给 DSH（它的快捷键会抢走） ——
      function onKeyDown(e) {
        e.stopPropagation()
        if (dialog || editor) return
        const tag = e.target?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA') return
        if (e.key === 'Escape') setMenu(null)
        else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedItems.length) {
          e.preventDefault()
          if (inTrash) purge(selectedItems)
          else trashItems(selectedItems)
        } else if (e.key === 'Enter' && selectedItems.length === 1) {
          e.preventDefault()
          activate(selectedItems[0])
        } else if (e.key === 'F2' && selectedItems.length === 1 && !inTrash) {
          e.preventDefault()
          rename(selectedItems[0])
        } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
          e.preventDefault()
          setSelected(new Set(rows.map(keyOf)))
        }
      }

      // —— 右键菜单 ——
      function openMenu(e, item, index) {
        e.preventDefault()
        e.stopPropagation()
        if (item && !selected.has(keyOf(item))) {
          setSelected(new Set([keyOf(item)]))
          anchorRef.current = index
        }
        const box = rootRef.current?.getBoundingClientRect()
        setMenu({ x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0), item: item ?? null })
      }

      function menuItems() {
        if (!menu) return []
        if (inTrash) {
          const items = selectedItems.length ? selectedItems : menu.item ? [menu.item] : []
          if (!items.length) return [[L('清空回收站', 'Empty trash'), () => purge([], true), { danger: true, disabled: !trash?.length }]]
          return [
            [L(`还原${items.length > 1 ? ` ${items.length} 项` : ''}`, `Restore${items.length > 1 ? ` ${items.length} items` : ''}`), () => restore(items)],
            null,
            [L(`彻底删除${items.length > 1 ? ` ${items.length} 项` : ''}`, `Delete permanently${items.length > 1 ? ` ${items.length} items` : ''}`), () => purge(items), { danger: true }],
          ]
        }
        const item = menu.item
        if (!item) {
          return [
            [L('新建文件夹', 'New folder'), newFolder, { disabled: !data?.writable }],
            [L('上传文件…', 'Upload files…'), () => fileInput.current?.click(), { disabled: !data?.writable }],
            [L('刷新', 'Refresh'), refresh],
            null,
            [L('在终端打开此目录', 'Open this folder in the terminal'), () => cdInTerminal(st.cwd)],
            [L('复制路径', 'Copy path'), () => copyPath(st.cwd)],
          ]
        }
        if (selectedItems.length > 1) {
          return [[L(`移到回收站（${selectedItems.length} 项）`, `Move to trash (${selectedItems.length} items)`), () => trashItems(selectedItems), { danger: true }]]
        }
        const path = joinRemote(st.cwd, item.name)
        if (item.lossy) return [[L('在终端打开此目录', 'Open this folder in the terminal'), () => cdInTerminal(st.cwd)]]
        if (isDirLike(item)) {
          return [
            [L('打开', 'Open'), () => openDir(path)],
            [L('下载（打包成 .tar.gz）', 'Download (as .tar.gz)'), () => download(path)],
            [L('在终端打开此目录', 'Open this folder in the terminal'), () => cdInTerminal(path)],
            null,
            [L('改名', 'Rename'), () => rename(item)],
            [L('复制路径', 'Copy path'), () => copyPath(path)],
            null,
            [L('移到回收站', 'Move to trash'), () => trashItems([item]), { danger: true }],
          ]
        }
        const file = item.type === 'file' || (item.type === 'link' && item.target === 'file')
        return [
          [L('编辑', 'Edit'), () => openFile(item, path), { disabled: !file || item.size > FILE_EDIT_LIMIT }],
          [L('下载', 'Download'), () => download(path), { disabled: !file }],
          [L('让 AI 看看这个文件', 'Let the AI look at this file'), () => share(path, item.name), { disabled: !file, accent: true }],
          [L('在终端打开所在目录', 'Open its folder in the terminal'), () => cdInTerminal(st.cwd)],
          null,
          [L('改名', 'Rename'), () => rename(item)],
          [L('复制路径', 'Copy path'), () => copyPath(path)],
          null,
          [L('移到回收站', 'Move to trash'), () => trashItems([item]), { danger: true }],
        ]
      }

      // —— 样式小零件 ——
      const btn = (label, onClick, { title, disabled, primary, danger, active, width } = {}) => h('button', {
        type: 'button',
        title,
        disabled,
        onClick: (e) => {
          e.stopPropagation()
          onClick(e)
        },
        onMouseEnter: (e) => {
          if (!disabled && !primary) e.currentTarget.style.background = c.hover
        },
        onMouseLeave: (e) => {
          if (!primary) e.currentTarget.style.background = active ? c.hover : 'transparent'
        },
        style: {
          border: primary ? 'none' : `0.5px solid ${active ? c.border : 'transparent'}`,
          background: primary ? c.accent : active ? c.hover : 'transparent',
          color: primary ? '#fff' : danger ? c.danger : c.secondary,
          borderRadius: 7, height: 26, minWidth: width ?? 26, padding: '0 8px', fontSize: 12, fontWeight: 500,
          cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.4 : 1, whiteSpace: 'nowrap', flex: '0 0 auto',
        },
      }, label)

      const placeRow = (label, path, active, onClick, extra) => h('button', {
        key: label,
        type: 'button',
        onClick,
        title: path,
        style: {
          display: 'flex', alignItems: 'center', gap: 6, width: '100%', border: 'none', textAlign: 'left',
          background: active ? c.selected : 'transparent', color: active ? c.text : c.secondary,
          borderRadius: 7, padding: '5px 8px', fontSize: 12, cursor: 'pointer',
        },
      }, h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
      extra ? h('span', { style: { color: c.tertiary, fontSize: 11 } }, extra) : null)

      // 面包屑：点哪一段就去哪；点空白处直接输入路径
      const crumbs = () => {
        const parts = (st.cwd || '/').split('/').filter(Boolean)
        const out = [h('button', { key: '/', type: 'button', onClick: (e) => { e.stopPropagation(); openDir('/') }, style: crumbStyle(parts.length === 0) }, '/')]
        parts.forEach((p, i) => {
          const path = `/${parts.slice(0, i + 1).join('/')}`
          if (i) out.push(h('span', { key: `s${i}`, style: { color: c.tertiary, padding: '0 1px' } }, '›'))
          out.push(h('button', { key: path, type: 'button', onClick: (e) => { e.stopPropagation(); openDir(path) }, style: crumbStyle(i === parts.length - 1) }, p))
        })
        return out
      }
      function crumbStyle(last) {
        return {
          border: 'none', background: 'transparent', padding: '0 3px', fontSize: 12, cursor: 'pointer',
          color: last ? c.text : c.secondary, fontWeight: last ? 500 : 400, whiteSpace: 'nowrap',
        }
      }

      const inputStyle = {
        width: '100%', boxSizing: 'border-box', height: 26, borderRadius: 7, border: `0.5px solid ${c.field}`,
        background: 'transparent', color: c.text, padding: '0 8px', fontSize: 12, fontFamily: c.code, outline: 'none',
      }

      // —— 区块 ——
      const toolbar = inTrash
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, padding: '0 10px', height: 38, borderBottom: `0.5px solid ${c.divider}` } },
          btn('‹', goUp, { title: L('回到家目录', 'Back to home') }),
          h('span', { style: { fontWeight: 500, fontSize: 12, marginLeft: 4 } }, L('回收站', 'Trash')),
          h('span', { style: { color: c.tertiary, fontSize: 12 } }, L('· 删掉的东西都在这里，服务器上的 ~/.cache/dsh-vps/trash', '· everything deleted is here, ~/.cache/dsh-vps/trash on the server')),
          h('span', { style: { flex: 1 } }),
          btn('↻', refresh, { title: L('刷新', 'Refresh') }),
          btn(L('还原', 'Restore'), () => restore(selectedItems), { disabled: !selectedItems.length }),
          btn(L('彻底删除', 'Delete permanently'), () => purge(selectedItems), { disabled: !selectedItems.length, danger: true }),
          btn(L('清空回收站', 'Empty trash'), () => purge([], true), { disabled: !trash?.length, danger: true }))
        : h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, padding: '0 10px', height: 38, borderBottom: `0.5px solid ${c.divider}` } },
          btn('‹', goBack, { title: L('后退', 'Back'), disabled: !st.back.length }),
          btn('›', goForward, { title: L('前进', 'Forward'), disabled: !st.fwd.length }),
          btn('↑', goUp, { title: L('上一级', 'Up one level'), disabled: !st.cwd || st.cwd === '/' }),
          pathDraft !== null
            ? h('input', {
              autoFocus: true,
              value: pathDraft,
              onChange: (e) => setPathDraft(e.target.value),
              onBlur: () => setPathDraft(null),
              onKeyDown: (e) => {
                e.stopPropagation()
                if (e.key === 'Enter') {
                  const target = pathDraft.trim()
                  setPathDraft(null)
                  if (target) openDir(target.startsWith('~') ? `${places?.home ?? ''}${target.slice(1)}` : target)
                } else if (e.key === 'Escape') setPathDraft(null)
              },
              style: { ...inputStyle, flex: 1, minWidth: 0, margin: '0 4px' },
            })
            : h('div', {
              title: L('点空白处可以直接输入路径', 'Click the empty space to type a path'),
              onClick: () => setPathDraft(st.cwd),
              style: {
                flex: 1, minWidth: 0, margin: '0 4px', height: 26, display: 'flex', alignItems: 'center', gap: 0,
                border: `0.5px solid ${c.field}`, borderRadius: 7, padding: '0 4px', overflow: 'hidden', cursor: 'text',
              },
            }, h('div', { style: { display: 'flex', alignItems: 'center', overflow: 'hidden', direction: 'rtl' } },
              h('div', { style: { display: 'flex', alignItems: 'center', direction: 'ltr' } }, crumbs()))),
          btn('↻', refresh, { title: L('刷新', 'Refresh') }),
          btn(L('新建文件夹', 'New folder'), newFolder, { disabled: !data?.writable, title: data?.writable === false ? L('这个文件夹没有写权限', 'No write permission for this folder') : undefined }),
          btn(st.hidden ? L('✓ 显示隐藏文件', '✓ Show hidden files') : L('显示隐藏文件', 'Show hidden files'), () => { st.hidden = !st.hidden; bump() }, { active: st.hidden, title: L('以 . 开头的文件，比如 .env、.htaccess', 'Files starting with ., such as .env and .htaccess') }),
          btn(L('上传', 'Upload'), () => fileInput.current?.click(), { primary: true, disabled: !data?.writable, title: data?.writable === false ? L('这个文件夹没有写权限', 'No write permission for this folder') : L('也可以把文件直接拖进来', 'You can also drag files straight in') }))

      const home = places?.home || ''
      const sidebar = h('div', { style: { width: 132, flex: '0 0 auto', borderRight: `0.5px solid ${c.divider}`, padding: '8px 6px', overflowY: 'auto', boxSizing: 'border-box' } },
        h('div', { style: { color: c.tertiary, fontSize: 11, padding: '2px 8px 6px' } }, L('常用位置', 'Places')),
        placeRow(L('家目录', 'Home'), home, !inTrash && st.cwd === home, () => openDir(home || '/')),
        places?.web ? placeRow(L('网站', 'Websites'), places.web, !inTrash && st.cwd === places.web, () => openDir(places.web)) : null,
        placeRow(L('配置 /etc', 'Config /etc'), '/etc', !inTrash && st.cwd === '/etc', () => openDir('/etc')),
        placeRow(L('日志 /var/log', 'Logs /var/log'), '/var/log', !inTrash && st.cwd === '/var/log', () => openDir('/var/log')),
        placeRow(L('根目录 /', 'Root /'), '/', !inTrash && st.cwd === '/', () => openDir('/')),
        h('div', { style: { height: 1, background: c.divider, margin: '6px 8px' } }),
        placeRow(L('回收站', 'Trash'), '~/.cache/dsh-vps/trash', inTrash, openTrash, places?.trash ? String(places.trash) : ''))

      const th = (label, key, width, align = 'left') => h('div', {
        role: 'button',
        onClick: key ? () => sortBy(key) : undefined,
        style: { width, flex: width ? '0 0 auto' : 1, textAlign: align, cursor: key ? 'pointer' : 'default', color: st.sort === key ? c.secondary : c.tertiary, whiteSpace: 'nowrap', overflow: 'hidden' },
      }, label, key && st.sort === key ? (st.desc ? ' ↓' : ' ↑') : '')

      const cell = (text, width, align = 'left', color = c.secondary) => h('div', {
        style: { width, flex: '0 0 auto', textAlign: align, color, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', fontVariantNumeric: 'tabular-nums' },
      }, text)

      const header = inTrash
        ? h('div', { style: { display: 'flex', gap: 12, padding: '6px 12px', fontSize: 11, borderBottom: `0.5px solid ${c.divider}` } },
          th(L('名称', 'Name')), th(L('原来的位置', 'Original location'), null, 220), th(L('删除时间', 'Deleted'), null, 96), th(L('大小', 'Size'), null, 64, 'right'))
        : h('div', { style: { display: 'flex', gap: 12, padding: '6px 12px', fontSize: 11, borderBottom: `0.5px solid ${c.divider}` } },
          th(L('名称', 'Name'), 'name'), th(L('大小', 'Size'), 'size', 64, 'right'), th(L('修改时间', 'Modified'), 'mtime', 96), th(L('权限', 'Mode'), null, 40), th(L('所有者', 'Owner'), null, 56))

      const rowView = (item, index) => {
        const key = keyOf(item)
        const isSel = selected.has(key)
        const kind = inTrash ? (item.type === 'dir' ? 'dir' : 'file') : isDirLike(item) ? 'dir' : item.type === 'link' ? 'link' : 'file'
        const iconColor = kind === 'dir' ? c.accent : c.tertiary
        return h('div', {
          key,
          onClick: (e) => {
            e.stopPropagation() // 不然冒泡到列表空白处，刚选中的又被清掉
            clickRow(e, item, index)
          },
          onDoubleClick: () => activate(item),
          onContextMenu: (e) => openMenu(e, item, index),
          onMouseEnter: (e) => {
            if (!isSel) e.currentTarget.style.background = c.hover
          },
          onMouseLeave: (e) => {
            if (!isSel) e.currentTarget.style.background = 'transparent'
          },
          style: {
            display: 'flex', alignItems: 'center', gap: 12, padding: '0 12px', height: 28, fontSize: 12.5, cursor: 'default',
            background: isSel ? c.selected : 'transparent', userSelect: 'none',
          },
        },
          h('div', { style: { flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 } },
            h(FileIcon, { kind, color: iconColor }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: item.name.startsWith('.') ? c.secondary : c.text } }, item.name),
            item.type === 'link' ? h('span', { style: { color: item.target === 'broken' ? c.danger : c.tertiary, fontSize: 11, flex: '0 0 auto' } }, item.target === 'broken' ? L('链接已失效', 'broken link') : L('链接', 'link')) : null),
          inTrash
            ? [cell(item.origin, 220, 'left', c.tertiary), cell(fmtTime(item.deletedAt), 96), cell(item.type === 'dir' ? '—' : fmtBytes(item.size), 64, 'right')]
            : [cell(isDirLike(item) ? '—' : fmtBytes(item.size), 64, 'right'), cell(fmtTime(item.mtime), 96), cell(item.mode, 40, 'left', c.tertiary), cell(item.owner, 56, 'left', c.tertiary)])
      }

      const empty = (text) => h('div', { style: { padding: '28px 12px', textAlign: 'center', color: c.tertiary, fontSize: 12 } }, text)

      const listArea = h('div', {
        onClick: () => {
          setSelected(new Set())
          setMenu(null)
        },
        onContextMenu: (e) => openMenu(e, null, -1),
        style: { flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' },
      },
        error
          ? h('div', { style: { padding: '24px 16px', fontSize: 12.5, color: c.danger, lineHeight: 1.6 } },
            error,
            h('div', { style: { marginTop: 10, display: 'flex', gap: 6 } },
              btn(L('重试', 'Retry'), refresh, { active: true }),
              home ? btn(L('回到家目录', 'Back to home'), () => openDir(home), { active: true }) : null))
          : !rows.length
            ? empty(loading ? L('正在读取…', 'Reading…') : inTrash ? L('回收站是空的', 'The trash is empty') : L('这个文件夹是空的。把电脑上的文件拖进来就能上传', 'This folder is empty. Drag files from your computer here to upload them'))
            : rows.map(rowView))

      const statusText = inTrash
        ? L(`${rows.length} 项${selectedItems.length ? ` · 已选 ${selectedItems.length} 项` : ''}`, `${rows.length} items${selectedItems.length ? ` · ${selectedItems.length} selected` : ''}`)
        : data
          ? [
            L(`${rows.length} 项${data.entries.length !== rows.length ? `（另有 ${data.entries.length - rows.length} 个隐藏文件）` : ''}`, `${rows.length} items${data.entries.length !== rows.length ? ` (plus ${data.entries.length - rows.length} hidden)` : ''}`),
            selectedItems.length ? L(`已选 ${selectedItems.length} 项`, `${selectedItems.length} selected`) : '',
            data.truncated ? L('只显示前 3000 项', 'showing the first 3000 only') : '',
            data.writable ? '' : L('只读', 'read-only'),
          ].filter(Boolean).join(' · ')
          : ''

      const uploadRows = uploads.map((u) => h('div', { key: u.id, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 12px', fontSize: 12, borderTop: `0.5px solid ${c.divider}` } },
        h('span', { style: { color: u.status === 'failed' ? c.danger : c.secondary, flex: '0 0 auto' } },
          u.status === 'running' ? (u.kind === 'download' ? L('下载', 'Download') : L('上传', 'Upload')) : u.status === 'cancelled' ? L('已取消', 'Cancelled') : L('失败', 'Failed')),
        h('span', { style: { maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, u.name),
        h('span', { style: { flex: 1, height: 4, borderRadius: 2, background: c.divider, overflow: 'hidden' } },
          h('span', { style: { display: 'block', height: '100%', width: `${u.total ? Math.round((u.loaded / u.total) * 100) : 100}%`, background: u.status === 'failed' ? c.danger : c.accent, opacity: u.total || u.status !== 'running' ? 1 : 0.4 } })),
        h('span', { style: { color: c.tertiary, fontVariantNumeric: 'tabular-nums', flex: '0 0 auto' } }, u.total ? `${fmtBytes(u.loaded)} / ${fmtBytes(u.total)}` : fmtBytes(u.loaded)),
        u.status === 'running'
          ? btn(L('取消', 'Cancel'), () => u.abortRef.current?.(), {})
          : btn('×', () => setUploads((list) => list.filter((x) => x.id !== u.id)), { title: L('关掉', 'Dismiss') })))

      const noticeRow = notice ? h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', fontSize: 12, lineHeight: 1.5,
          borderTop: `0.5px solid ${c.divider}`, background: c.tip, color: notice.tone === 'error' ? c.danger : c.secondary,
        },
      }, h('span', { style: { flex: 1 } }, notice.text), btn('×', () => setNotice(null), { title: L('关掉', 'Dismiss') })) : null

      const status = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px', height: 26, fontSize: 11, color: c.tertiary, borderTop: `0.5px solid ${c.divider}` } },
        h('span', { style: { flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, loading ? L('正在读取…', 'Reading…') : statusText),
        !inTrash && data?.freeBytes !== null && data?.freeBytes !== undefined ? h('span', null, L(`磁盘剩余 ${fmtBytes(data.freeBytes)}`, `${fmtBytes(data.freeBytes)} free`)) : null)

      // —— 浮层：右键菜单、对话框、编辑器、拖放提示 ——
      const menuView = menu ? (() => {
        const items = menuItems()
        const box = rootRef.current?.getBoundingClientRect()
        const width = 190
        const height = items.length * 28 + 8
        const left = Math.max(4, Math.min(menu.x, (box?.width ?? 600) - width - 4))
        const top = Math.max(4, Math.min(menu.y, (box?.height ?? 400) - height - 4))
        return h('div', {
          onClick: (e) => e.stopPropagation(),
          onContextMenu: (e) => e.preventDefault(),
          style: {
            position: 'absolute', left, top, width, zIndex: 5, padding: 4, borderRadius: 10, boxSizing: 'border-box',
            background: c.bg, border: `0.5px solid ${c.border}`, boxShadow: '0 8px 24px rgba(0,0,0,0.16)',
          },
        }, items.map((it, i) => (it === null
          ? h('div', { key: `sep${i}`, style: { height: 1, background: c.divider, margin: '4px 6px' } })
          : h('button', {
            key: it[0],
            type: 'button',
            disabled: it[2]?.disabled,
            onClick: () => {
              setMenu(null)
              it[1]()
            },
            onMouseEnter: (e) => {
              if (!it[2]?.disabled) e.currentTarget.style.background = c.hover
            },
            onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
            style: {
              display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'transparent', borderRadius: 6,
              height: 28, padding: '0 10px', fontSize: 12.5, cursor: it[2]?.disabled ? 'default' : 'pointer',
              color: it[2]?.danger ? c.danger : it[2]?.accent ? c.accent : c.text, opacity: it[2]?.disabled ? 0.4 : 1,
            },
          }, it[0]))))
      })() : null

      const closeDialog = (value) => {
        dialog?.resolve(value)
        setDialog(null)
      }
      const dialogView = dialog ? h('div', {
        onClick: (e) => {
          e.stopPropagation()
          closeDialog(null)
        },
        style: { position: 'absolute', inset: 0, zIndex: 8, background: 'rgba(0,0,0,0.28)', display: 'flex', alignItems: 'center', justifyContent: 'center' },
      }, h('div', {
        onClick: (e) => e.stopPropagation(),
        style: { width: 380, maxWidth: '90%', background: c.bg, color: c.text, borderRadius: 12, border: `0.5px solid ${c.border}`, padding: 16, boxShadow: '0 12px 32px rgba(0,0,0,0.2)' },
      },
        h('div', { style: { fontWeight: 600, fontSize: 14, marginBottom: 8 } }, dialog.title),
        dialog.message ? h('div', { style: { fontSize: 12.5, color: c.secondary, lineHeight: 1.6, marginBottom: 12 } }, dialog.message) : null,
        dialog.input !== undefined ? h('input', {
          autoFocus: true,
          value: dialog.value,
          onFocus: (e) => {
            const v = e.target.value
            const dot = v.lastIndexOf('.')
            e.target.setSelectionRange(0, dot > 0 ? dot : v.length) // 改名时先选中不带扩展名的部分
          },
          onChange: (e) => setDialog((d) => ({ ...d, value: e.target.value })),
          onKeyDown: (e) => {
            e.stopPropagation()
            if (e.key === 'Enter' && dialog.value.trim()) closeDialog(dialog.value.trim())
            if (e.key === 'Escape') closeDialog(null)
          },
          style: { ...inputStyle, height: 30, fontFamily: 'inherit', fontSize: 13, marginBottom: 14 },
        }) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
          btn(L('取消', 'Cancel'), () => closeDialog(null), { active: true }),
          ...(dialog.extra ?? []).map((x) => btn(x.label, () => closeDialog(x.value), { active: true })),
          h('button', {
            type: 'button',
            autoFocus: dialog.input === undefined,
            disabled: dialog.input !== undefined && !dialog.value.trim(),
            onClick: () => closeDialog(dialog.input !== undefined ? dialog.value.trim() : true),
            onKeyDown: (e) => e.stopPropagation(),
            style: {
              border: 'none', borderRadius: 7, height: 26, padding: '0 12px', fontSize: 12, fontWeight: 500, cursor: 'pointer',
              background: dialog.danger ? c.danger : c.accent, color: '#fff',
            },
          }, dialog.confirm ?? L('确定', 'OK'))))) : null

      const editorView = editor ? h('div', {
        onClick: (e) => e.stopPropagation(),
        style: { position: 'absolute', inset: 0, zIndex: 6, background: c.bg, display: 'flex', flexDirection: 'column' },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '0 10px 0 12px', height: 38, borderBottom: `0.5px solid ${c.divider}` } },
          h(FileIcon, { kind: 'file', color: c.tertiary }),
          h('span', { style: { fontWeight: 500, fontSize: 12.5 } }, editor.name),
          h('span', { style: { color: c.tertiary, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 } }, editor.path),
          dirty ? h('span', { style: { color: c.secondary, fontSize: 12, flex: '0 0 auto' } }, L('● 未保存', '● unsaved')) : null,
          btn(L('让 AI 看看', 'Let the AI look'), () => share(editor.path, editor.name), { title: L('把保存在服务器上的版本交给 AI', 'Give the version saved on the server to the AI') }),
          btn(editor.saving ? L('保存中…', 'Saving…') : L('保存', 'Save'), () => saveEditor(), { primary: true, disabled: !dirty || editor.saving, title: L('⌘S / Ctrl+S；保存前会自动备份原文件', '⌘S / Ctrl+S; the original is backed up before saving') }),
          btn(L('关闭', 'Close'), closeEditor, { active: true })),
        LOCKOUT_FILES.test(editor.path)
          ? h('div', { style: { padding: '6px 12px', fontSize: 12, background: c.tip, color: c.danger, lineHeight: 1.5 } },
            L('这个文件改错了可能导致连不上服务器或登录不了。保存前会自动备份；如果要重启服务让它生效，建议让 AI 来做（它会先设好连不上时的自动恢复）。', 'A mistake in this file can cut you off from the server or stop logins. It is backed up before saving; if a service must restart for it to take effect, let the AI do it (it sets up an automatic restore first in case the connection is lost).'))
          : null,
        editor.error ? h('div', { style: { padding: '6px 12px', fontSize: 12, background: c.tip, color: c.danger } }, editor.error) : null,
        h('textarea', {
          value: editor.content,
          spellCheck: false,
          autoFocus: true,
          wrap: 'off',
          onChange: (e) => {
            const content = e.target.value
            setEditor((ed) => ({ ...ed, content }))
          },
          onKeyDown: editorKey,
          style: {
            flex: 1, minHeight: 0, resize: 'none', border: 'none', outline: 'none', padding: '10px 12px', margin: 0,
            background: 'transparent', color: c.text, fontFamily: c.code, fontSize: 12.5, lineHeight: 1.55, tabSize: 4,
            whiteSpace: 'pre', overflow: 'auto', boxSizing: 'border-box',
          },
        })) : null

      const dropView = drag ? h('div', {
        style: {
          position: 'absolute', inset: 6, zIndex: 4, borderRadius: 10, border: `1.5px dashed ${c.accent}`, background: c.selected,
          display: 'flex', alignItems: 'center', justifyContent: 'center', color: c.accent, fontSize: 13, fontWeight: 500, pointerEvents: 'none',
        },
      }, L(`松手就上传到 ${st.cwd || '这里'}`, `Drop to upload to ${st.cwd || 'here'}`)) : null

      return h('div', {
        ref: rootRef,
        tabIndex: -1,
        onKeyDown,
        onDragOver: (e) => {
          if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return
          e.preventDefault()
          e.stopPropagation()
          if (!inTrash && data?.writable && !editor) setDrag(true)
        },
        onDragLeave: (e) => {
          if (!rootRef.current?.contains(e.relatedTarget)) setDrag(false)
        },
        onDrop,
        onClick: () => setMenu(null),
        style: {
          position: 'relative', height: '100%', display: 'flex', flexDirection: 'column', outline: 'none',
          background: c.bg, color: c.text, fontSize: 12.5,
        },
      },
        toolbar,
        h('div', { style: { flex: 1, minHeight: 0, display: 'flex' } },
          sidebar,
          h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' } }, header, listArea)),
        uploadRows,
        noticeRow,
        status,
        h('input', {
          ref: fileInput,
          type: 'file',
          multiple: true,
          style: { display: 'none' },
          onChange: (e) => {
            const list = [...(e.target.files ?? [])]
            e.target.value = ''
            startUpload(list)
          },
        }),
        dropView,
        menuView,
        editorView,
        dialogView)
    }

    /** 输入框下方：终端（打开时）+ 状态提醒（有事时） */
    function VpsDock(props) {
      useLang()
      const sessionId = props?.sessionId ? String(props.sessionId) : ''
      const { alias } = useBinding(sessionId)
      const entry = useTermState(sessionId)
      const prefs = useTermPrefs()
      useEffect(() => {
        if (sessionId && alias) restoreTerminal(sessionId, alias)
      }, [sessionId, alias])
      const alert = h(VpsAlert, { key: 'alert', ...props })
      if (!alias || !entry || entry.alias !== alias) return alert
      const view = entry.view === 'minimized'
        ? h(TerminalBar, { key: `bar:${entry.key}`, entry, prefs })
        : entry.view === 'sidebar'
          ? h(TerminalSidebarBar, { key: `side:${entry.key}`, entry, prefs })
          : h(TerminalPanel, { key: `panel:${entry.key}`, entry, prefs })
      return h(React.Fragment, null, view, alert)
    }

    // —— 设置 → VPS 管理 → 界面（原来叫「终端」）——

    function Segmented({ value, options, onChange }) {
      const k = { track: T.segTrack, on: T.segOn, edge: T.border, text: T.text, idle: T.secondary }
      return h('span', { role: 'radiogroup', style: seg.track(k) }, options.map((o) => {
        const on = o.value === value
        return h('button', {
          key: String(o.value),
          type: 'button',
          role: 'radio',
          'aria-checked': on,
          onClick: () => { if (!on) onChange(o.value) },
          ...seg.hover(k, on),
          style: seg.item(k, on, { height: 26, padding: '0 12px', fontSize: 13 }),
        }, o.label)
      }))
    }

    function TerminalSettingsCard({ settings, setSettings }) {
      const [msg, setMsg] = useState('')
      const [error, setError] = useState('')
      const prefs = normalizeTermPrefs(settings.terminal)
      const save = async (patch) => {
        setError('')
        const next = { ...settings, ...patch }
        setSettings(next)
        try {
          await api('settings/save', { settings: patch })
          if (patch.terminal) writeTermPrefs(patch.terminal)
          setMsg(L('已保存', 'Saved'))
        } catch (e) {
          setError(e.message)
        }
      }
      const setPref = (key, value) => save({ terminal: { ...prefs, [key]: value } })
      const row = (label, control, hint) => h('div', { style: { display: 'flex', gap: 12, padding: '8px 0', alignItems: 'flex-start' } },
        h('div', { style: { width: 96, flex: '0 0 auto', fontSize: 13, paddingTop: 4 } }, label),
        h('div', { style: { flex: 1, minWidth: 0 } },
          control,
          hint ? h('div', { style: { ...S.muted, fontSize: 11, marginTop: 4 } }, hint) : null))

      const labelOf = (list, value) => list.find((o) => o.value === value)?.label ?? String(value)
      const summary = [labelOf(TERM_THEMES, prefs.theme), `${prefs.fontSize} px`, L(`断线保留 ${labelOf(TERM_KEEP, prefs.keepMinutes)}`, `kept ${labelOf(TERM_KEEP, prefs.keepMinutes)} after disconnect`), settings.allowTerminalRemote ? L('允许其他设备打开', 'other devices allowed') : '', prefs.sidebarEntry ? L('右侧栏有入口', 'sidebar entry shown') : ''].filter(Boolean).join(' · ')
      return h(FoldCard, {
        id: 'interface',
        title: L('界面', 'Interface'),
        summary,
        right: msg ? h('span', { style: { ...S.muted, fontSize: 11 } }, msg) : null,
      },
        h(ErrorBar, { error }),
        row(L('颜色方案', 'Colour scheme'),
          h(Segmented, { value: prefs.theme, options: TERM_THEMES, onChange: (v) => setPref('theme', v) }),
          L('跟随系统：和 DSH 的外观保持一致（DSH 外观设成跟随系统时，就跟着电脑的深浅色走）', 'Follow system: matches DSH\'s appearance (when DSH follows the system, it follows your computer\'s light or dark mode)')),
        row(L('字号', 'Font size'),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
            h(Btn, { disabled: prefs.fontSize <= 11, onClick: () => setPref('fontSize', prefs.fontSize - 1), title: L('减小字号', 'Smaller') }, '−'),
            h('span', { style: { minWidth: 36, textAlign: 'center' } }, `${prefs.fontSize} px`),
            h(Btn, { disabled: prefs.fontSize >= 20, onClick: () => setPref('fontSize', prefs.fontSize + 1), title: L('增大字号', 'Larger') }, '+'))),
        row(L('断线后保留', 'Keep after disconnect'),
          h(Segmented, { value: prefs.keepMinutes, options: TERM_KEEP, onChange: (v) => setPref('keepMinutes', v) }),
          L('刷新页面或网络断开后，服务器上的终端保留多久。这段时间内回来会自动接上，断开期间的输出也补回来', 'How long the terminal on the server is kept after a reload or network drop. Come back within that time and it reconnects, replaying the output you missed')),
        row(L('其他设备', 'Other devices'),
          h('label', { style: S.row },
            h('input', {
              type: 'checkbox',
              checked: Boolean(settings.allowTerminalRemote),
              onChange: (e) => save({ allowTerminalRemote: e.target.checked }),
            }),
            h('span', null, L('允许从其他设备打开 VPS 终端', 'Allow opening the VPS terminal from other devices'))),
          L('终端等于服务器的完整操作权限。默认只能在运行 DSH 的这台电脑上打开；用局域网地址或反向代理访问 DSH 时才需要勾选', 'The terminal is full control of the server. By default it only opens on the computer running DSH; tick this only when you reach DSH through a LAN address or a reverse proxy')),
        row(L('右侧栏入口', 'Sidebar entry'),
          h('label', { style: S.row },
            h('input', {
              type: 'checkbox',
              checked: prefs.sidebarEntry,
              onChange: (e) => setPref('sidebarEntry', e.target.checked),
            }),
            h('span', null, L('在右侧栏开始页显示「VPS 终端」', 'Show "VPS terminal" on the right sidebar\'s start page'))),
          L('不勾也能用：点输入框下方终端标题栏的「扩展到右侧栏」小图标，终端就搬过去', 'Not needed to use it: the "Expand to the right sidebar" icon in the terminal\'s title bar below the input box moves it there')))
    }

    // ——————————————————————— 注册 ———————————————————————

    const name = 'vps-manager-client'
    const inject = ['slots']

    function injectStyles() {
      try {
        if (document.getElementById('dsh-vps-styles')) return
        const style = document.createElement('style')
        style.id = 'dsh-vps-styles'
        style.textContent = [
          '@keyframes dshVpsPulse{0%,100%{opacity:1}50%{opacity:.4}}',
          '@keyframes dshVpsSpin{to{transform:rotate(360deg)}}',
          // DSH 0.1.7 起，输入框下面那一栏是「居中、不换行」的一行，里面除了插件插槽
          // 还有 DSH 自己的用量显示（轮次 / token / 上下文占比）。终端面板挤在那一行里，
          // 会把用量显示推到两边、互相压着（用户实测截图）。这里让那一栏可以换行，
          // 并把我们的东西排到最后：用量显示留在原来那行，我们另起一行。
          // 插槽外层是 display:contents，所以真正排版的是「爷爷」那一层，两层都写上；
          // 真正的兜底在 claimOwnRow（运行时往上找那一层），CSS 只是让首帧就不错位。
          // 宽度 100%：那一栏原本随内容伸缩，终端按它适配会越缩越窄（见 claimOwnRow）
          'div:has(> [data-vps-dock]),div:has(> * > [data-vps-dock]){flex-wrap:wrap;width:100%}',
          '[data-vps-dock]{order:1}',
          // 终端面板标题栏：对话区被右侧栏挤窄时，「终端 | 文件 | 状态」只留图标（文字在悬停提示里），连接状态文字也收起
          '[data-vps-head]{container-type:inline-size}',
          '@container (max-width:470px){[data-vps-tab-label]{display:none}[data-vps-head-status]{display:none}}',
        ].join('')
        document.head.appendChild(style)
      } catch {
        // 没有 document（测试环境）
      }
    }

    /** 界面自己出的错报给插件记下来（打码后存在本机，反馈时附上）；报不出去就算了 */
    function reportClientError(where, error) {
      try {
        api('diag/client-error', { where, message: String(error?.stack ?? error?.message ?? error).slice(0, 1000) }).catch(() => {})
      } catch {
        // 连报错都报不出去：什么也不做
      }
    }

    // 对话输入框：DSH 0.1.7 起每个对话的输入框能放文字、能发送（DSH 自带的插件也这么用）。
    // 「让 AI 看看这个文件」靠它替用户把话发出去；拿不到（老版本 DSH）就退回提示用户自己发
    let composerOf = null
    function composerFor(sessionId) {
      try {
        return (sessionId && composerOf?.(sessionId)) || null
      } catch {
        return null
      }
    }
    /** 这个对话里排着队、还没轮到的消息（只取文字） */
    function queuedTexts(input) {
      try {
        const queue = input.snapshot?.queue ?? input.state?.get?.()?.queue ?? []
        return queue.map((m) => (m.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim())
      } catch {
        return []
      }
    }
    /** 输入框里还没发出去的文字 */
    function composerDraft(input) {
      try {
        return String(input.snapshot?.draft ?? input.state?.get?.()?.draft ?? '').trim()
      } catch {
        return ''
      }
    }

    function apply(ctx) {
      injectStyles()
      try {
        ctx.inject?.(['locale'], (scope) => {
          const svc = scope.locale ?? scope.get?.('locale')
          if (!svc) return
          const setup = () => {
            localeSvc = svc
            langChanged()
            const off = svc.subscribe?.(langChanged)
            return () => {
              off?.()
              if (localeSvc === svc) localeSvc = null
              langChanged()
            }
          }
          if (typeof scope.effect === 'function') scope.effect(setup, 'vps-manager: locale')
          else setup()
        })
      } catch (error) {
        console.warn('[dsh-vps-manager] 拿不到 DSH 的语言服务，按网页语言显示', error)
      }
      try {
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
          new MutationObserver(langChanged).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
        }
      } catch {
        // 没有 DOM（测试环境）
      }
      try {
        // 可选服务：有才用，没有不影响其他功能
        ctx.inject?.(['sessions', 'conversation'], (scope) => {
          const sessions = scope.get?.('sessions') ?? scope.sessions
          const reader = (sessionId) => {
            const actx = sessions?.scope?.(sessionId)
            const input = actx?.get?.('conversation')?.input?.for?.(actx)
            return input && typeof input.setDraft === 'function' && typeof input.submit === 'function' ? input : null
          }
          composerOf = reader
          scope.effect?.(() => () => {
            if (composerOf === reader) composerOf = null
          }, 'vps-manager: composer')
        })
      } catch (error) {
        console.warn('[dsh-vps-manager] 拿不到对话输入框', error)
      }
      try {
        // DSH 的右侧栏（0.2 起）：「VPS 状态」作为右侧栏的一种页签；没有这个服务就不显示「在右侧栏打开」
        ctx.inject?.(['sidebarRight', 'sidebarRightTabs'], (scope) => {
          const right = scope.get?.('sidebarRight') ?? scope.sidebarRight
          const tabs = scope.get?.('sidebarRightTabs') ?? scope.sidebarRightTabs
          if (!right?.openTab || !tabs?.register) return
          const effect = (fn, label) => (scope.effect ? scope.effect(fn, label) : fn())
          effect(() => tabs.register({
            id: SIDEBAR_TAB_ID,
            kind: SIDEBAR_KIND,
            priority: 'extension',
            keepMounted: true,
            title: () => L('VPS 状态', 'VPS status'),
            guide: [{
              id: 'vps-status',
              order: 60,
              title: () => L('VPS 状态', 'VPS status'),
              description: () => L('服务器的状态，一直开着，边聊边看', 'Your server\'s status, kept open beside the chat'),
              icon: SidebarGuideIcon,
            }],
          }), 'vps-manager: sidebar type')
          const slots = scope.slots ?? ctx.slots
          const body = () => slots.register({ name: 'sidebar.right.pane.tab', key: SIDEBAR_TAB_ID }, VpsStatusSidebar)
          effect(() => (slots.inject ? slots.inject('sidebar.right.pane.tab', body) : body()), 'vps-manager: sidebar body')
          // 「VPS 终端」：输入框下方的终端扩展到右侧栏。关掉页签终端不结束，回到输入框下方。
          // 开始页的入口按设置来（默认不放）：设置变了就撤掉重新登记这种页签，入口跟着出现或消失
          let disposeTermType = null
          let termGuide = null
          const registerTermType = () => {
            const want = readTermPrefs().sidebarEntry
            if (disposeTermType && termGuide === want) return
            disposeTermType?.()
            termGuide = want
            disposeTermType = tabs.register({
              id: TERM_TAB_ID,
              kind: TERM_KIND,
              priority: 'extension',
              keepMounted: true,
              title: () => L('VPS 终端', 'VPS terminal'),
              ...(want ? {
                guide: [{
                  id: 'vps-terminal',
                  order: 61,
                  title: () => L('VPS 终端', 'VPS terminal'),
                  description: () => L('这个对话连着的服务器，在右侧栏用，地方大', 'The server this conversation uses, with room to work'),
                  icon: TermGuideIcon,
                }],
              } : {}),
            })
          }
          effect(() => {
            registerTermType()
            const on = () => registerTermType()
            try {
              window.addEventListener(TERM_PREFS_EVENT, on)
            } catch {
              // 没有 DOM（测试环境）
            }
            refreshTermPrefs() // 设置存在插件那边：拿到后若和本地缓存不一样，会触发上面重新登记
            return () => {
              try {
                window.removeEventListener(TERM_PREFS_EVENT, on)
              } catch {
                // 没有 DOM
              }
              disposeTermType?.()
              disposeTermType = null
            }
          }, 'vps-manager: sidebar terminal type')
          const termBody = () => slots.register({ name: 'sidebar.right.pane.tab', key: TERM_TAB_ID }, VpsTerminalSidebar)
          effect(() => (slots.inject ? slots.inject('sidebar.right.pane.tab', termBody) : termBody()), 'vps-manager: sidebar terminal body')
          if (typeof right.registerCloseHandler === 'function') effect(() => right.registerCloseHandler(TERM_KIND, (sessionId) => onTermTabClosed(sessionId)), 'vps-manager: sidebar terminal close')
          sidebarRightApi = right
          effect(() => () => {
            if (sidebarRightApi === right) sidebarRightApi = null
          }, 'vps-manager: sidebar api')
        })
      } catch (error) {
        console.warn('[dsh-vps-manager] 拿不到右侧栏', error)
      }
      // 插槽注册失败只降级：命令与 AI 工具不依赖界面
      try {
        // 对话头部：VPS 开关（打开 = 这个对话在操作这台机器）
        ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register({ name: 'conversation.session.header.actions', id: 'vps-manager', order: 40 }, VpsToggle))
      } catch (error) {
        console.warn('[dsh-vps-manager] 对话头部开关注册失败', error)
        reportClientError('对话头部开关注册失败', error)
      }
      try {
        // 输入框下方：平时不渲染，只有「不说你不知道」的事才冒一行；点开终端时放终端
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'vps-manager', order: 40 }, VpsDock))
      } catch (error) {
        console.warn('[dsh-vps-manager] 输入框状态条注册失败', error)
        reportClientError('输入框状态条注册失败', error)
      }
      try {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'vps-manager', order: 30, label: () => L('VPS 管理', 'VPS Manager') }, SettingsSection))
      } catch (error) {
        console.warn('[dsh-vps-manager] 设置页注册失败', error)
        reportClientError('设置页注册失败', error)
      }
    }

    // 给测试用的内部句柄（浏览器里没人碰它）
    module.exports = { name, inject, apply, __test: { api, streamOrigin, updateView, netStateOf, speedStore, candStore, intrStore, askIntrusion, askNet, askSpeed, askPick, askPorts, askFirewall, askSecurity, AiChip, FoldCard, SisterCard, lang, langChanged, StatusView, PanelTabs, VpsStatusSidebar, MachineChip, SidebarOpenButton, StarLink, trendStore, VpsTerminalSidebar, TerminalSidebarBar, moveTermToSidebar, moveTermToDock, onTermTabClosed, termStore, ipStore, ipLookStore, refreshWait, termChrome, describeItem, sendToChat, waitingLabel, alertsFor, readBinding, writeBinding, ballLabel, chipTone, terminalUrl, normalizeTermPrefs, termChrome, minutesSince, routeStore, askRoute, RouteLine, ViaEditor, ProxyModeSelect, RouteCheck, JumpLockCard } }
    return module.exports
  },
})
