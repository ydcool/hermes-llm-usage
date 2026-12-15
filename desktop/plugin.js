/**
 * LLM Usage — Hermes Desktop status-bar tool (multi-provider).
 *
 * Shows 用量（当日 / 近7日）与余额 for a selected provider + model:
 *   - statusbar chip (STATUSBAR_AREAS.right) with a click menu
 *   - detail page at /llm-usage (route + sidebar nav + palette command)
 *   - Settings → Plugins → LLM Usage (provider / model / refresh interval)
 *
 * Providers (all served by this plugin's own Python backend via ctx.rest →
 * /api/plugins/llm-usage/):
 *   GET  /summary?provider=<id>&model=<id>&fresh=1
 *   GET  /token?provider=<id>&fresh=1
 *   POST /token  { provider, token }
 *
 *   deepseek (web token)  longcat (web token)  bigmodel (web token)  mimo (API key)
 *
 * Token update without external CDP: "打开登录页" opens the provider's console
 * page in the app's own preview browser (persist:hermes-preview partition).
 * After login the plugin reads the token through the sanctioned
 * `ctx.preview.executeJavaScript` door (declared capability + per-origin consent)
 * and posts it to the backend, which verifies and saves it to the provider's
 * cache file. Manual paste is offered as a fallback.
 *
 * Plain ESM, loaded uncompiled — UI is jsx() calls, not JSX syntax.
 * Only @hermes/plugin-sdk, react, react/jsx-runtime resolve.
 */

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  host,
  openPreview,
  useQuery,
  useQueryClient
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useCallback, useState, useSyncExternalStore } from 'react'

const ID = 'llm-usage'
const ROUTE = '/llm-usage'
const STORAGE_KEY = 'config'
const REFRESH_OPTIONS = [30, 60, 120, 300]
const DEFAULT_CONFIG = { provider: 'deepseek', model: '', refreshSeconds: 60 }

// Fallback provider list if the backend has not answered yet.
const FALLBACK_PROVIDERS = [
  { id: 'deepseek', label: 'DeepSeek', short: 'DS', auth: 'web', login_url: 'https://platform.deepseek.com/usage', supports_cost: true, env: 'DEEPSEEK_API_KEY' },
  { id: 'longcat', label: 'LongCat', short: 'LC', auth: 'web', login_url: 'https://longcat.chat/platform/usage', supports_cost: false, env: null },
  { id: 'bigmodel', label: 'BigModel', short: 'GLM', auth: 'web', login_url: 'https://open.bigmodel.cn/finance-center/finance/overview', supports_cost: false, env: null },
  { id: 'mimo', label: 'MiMo', short: 'MiMo', auth: 'api_key', login_url: null, supports_cost: true, env: 'XIAOMI_API_KEY' },
  { id: 'nous', label: 'Nous Portal', short: 'Nous', auth: 'oauth', login_url: 'https://portal.nousresearch.com/billing', supports_cost: true, env: null },
  { id: 'openrouter', label: 'OpenRouter', short: 'OR', auth: 'api_key', login_url: null, supports_cost: true, env: 'OPENROUTER_API_KEY' },
  { id: 'moonshot', label: 'Moonshot / Kimi', short: 'Kimi', auth: 'api_key', login_url: null, supports_cost: false, env: 'MOONSHOT_API_KEY' },
  { id: 'siliconflow', label: 'SiliconFlow', short: 'SF', auth: 'api_key', login_url: null, supports_cost: false, env: 'SILICONFLOW_API_KEY' },
  { id: 'openai', label: 'OpenAI', short: 'OAI', auth: 'admin', login_url: null, supports_cost: true, env: 'OPENAI_ADMIN_KEY' },
  { id: 'anthropic', label: 'Anthropic', short: 'Anth', auth: 'admin', login_url: null, supports_cost: true, env: 'ANTHROPIC_ADMIN_KEY' }
]

// How to pull the login token out of the provider's console page (preview browser).
const TOKEN_SCRIPTS = {
  deepseek:
    "(() => { try { const raw = localStorage.getItem('userToken'); if (!raw) return ''; const parsed = JSON.parse(raw); if (typeof parsed === 'string') return parsed; return (parsed && parsed.value) || ''; } catch (e) { return ''; } })()",
  bigmodel:
    "(() => { try { const m = document.cookie.match(/(?:^|;\\s*)bigmodel_token=([^;]+)/); return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; } })()",
  longcat:
    "(() => { try { const m = document.cookie.match(/(?:^|;\\s*)passport_token_key=([^;]+)/); if (m) return decodeURIComponent(m[1]); const keys = Object.keys(localStorage); for (const k of keys) { if (/passport|token/i.test(k)) { const v = localStorage.getItem(k) || ''; if (v.length >= 16 && v.length < 4096) { try { const j = JSON.parse(v); if (j && typeof j === 'object') { for (const vv of Object.values(j)) { if (typeof vv === 'string' && vv.length >= 16) return vv; } } else if (typeof j === 'string') return j; } catch (e) { return v; } } } } return ''; } catch (e) { return ''; } })()"
}

// Shared chrome styling for interactive statusbar items (matches core).
const CHIP_CLASS =
  'inline-flex h-full items-center gap-1 whitespace-nowrap rounded-none px-1.5 text-[0.6875rem] text-(--ui-text-tertiary) transition-colors hover:bg-(--chrome-action-hover) hover:text-foreground'

const FOOTER_ROW = {
  display: 'inline-flex',
  flexDirection: 'row',
  alignItems: 'center',
  whiteSpace: 'nowrap'
}

const CARD_STYLE = {
  border: '1px solid var(--ui-stroke-secondary)',
  borderRadius: '8px',
  padding: '12px 14px',
  minWidth: 0
}

const BTN_STYLE = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  padding: '3px 10px',
  borderRadius: '6px',
  border: '1px solid var(--ui-stroke-secondary)',
  background: 'transparent',
  color: 'var(--ui-text-secondary)',
  fontSize: '12px',
  cursor: 'pointer',
  lineHeight: 1.6
}

const ACTIVE_BTN_STYLE = {
  ...BTN_STYLE,
  borderColor: 'var(--ui-accent)',
  color: 'var(--ui-accent)'
}

const MUTED = { color: 'var(--ui-text-quaternary)' }
const SECONDARY = { color: 'var(--ui-text-secondary)' }
const TERTIARY = { color: 'var(--ui-text-tertiary)' }

// -- tiny external store for config -------------------------------------------

function createStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    get: () => state,
    set: value => {
      state = typeof value === 'function' ? value(state) : value
      for (const fn of [...listeners]) {
        try {
          fn()
        } catch {
          // a broken subscriber must not break the store
        }
      }
    },
    subscribe: fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    }
  }
}

const configStore = createStore({ ...DEFAULT_CONFIG })

function useConfig() {
  return useSyncExternalStore(configStore.subscribe, configStore.get)
}

function normalizeSeconds(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_CONFIG.refreshSeconds
  return Math.max(10, Math.min(3600, Math.round(n)))
}

function normalizeConfig(saved) {
  if (!saved || typeof saved !== 'object') return { ...DEFAULT_CONFIG }
  return {
    provider: typeof saved.provider === 'string' && saved.provider ? saved.provider : DEFAULT_CONFIG.provider,
    model: typeof saved.model === 'string' ? saved.model : '',
    refreshSeconds: normalizeSeconds(saved.refreshSeconds)
  }
}

function updateConfig(ctx, patch) {
  const current = configStore.get()
  const providerChanged = patch.provider !== undefined && String(patch.provider || '') !== current.provider
  const next = {
    provider: patch.provider !== undefined ? String(patch.provider || DEFAULT_CONFIG.provider) : current.provider,
    // A model belongs to one provider: switching provider resets the model.
    model: providerChanged ? '' : patch.model !== undefined ? String(patch.model || '') : current.model,
    refreshSeconds:
      patch.refreshSeconds !== undefined ? normalizeSeconds(patch.refreshSeconds) : current.refreshSeconds
  }
  configStore.set(next)
  try {
    ctx.storage.set(STORAGE_KEY, next)
  } catch {
    // storage unavailable: keep the in-memory value
  }
}

// -- format helpers ------------------------------------------------------------

function fmtMoney(value, currency) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return '—'
  const cur = String(currency || 'CNY')
  const symbol = cur === 'USD' ? '$' : cur === 'EUR' ? '€' : cur === 'CNY' ? '¥' : `${cur} `
  return `${symbol}${n.toFixed(2)}`
}

function fmtTokens(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(Math.round(n))
}

function fmtCount(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return n.toLocaleString('en-US')
}

function modelShort(name) {
  const s = String(name || '').trim()
  if (!s) return ''
  return s.replace(/^deepseek[-_]/i, '')
}

function fmtUpdated(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = n => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function currencyOf(balance) {
  const info = balance && Array.isArray(balance.infos) && balance.infos.length ? balance.infos[0] : null
  return info ? info.currency || 'CNY' : 'CNY'
}

/** Normalized balance view: money infos first, else token packs. */
function balanceView(balance) {
  if (!balance) return { main: '—', detail: '' }
  const info = Array.isArray(balance.infos) && balance.infos.length ? balance.infos[0] : null
  if (info) {
    const cur = info.currency || 'CNY'
    return {
      main: fmtMoney(info.total, cur),
      detail: `充值 ${fmtMoney(info.topped_up, cur)} · 赠送 ${fmtMoney(info.granted, cur)}`,
      short: fmtMoney(info.total, cur)
    }
  }
  const t = balance.tokens
  if (t && (t.remaining !== null || t.total !== null)) {
    const parts = []
    if (t.total) parts.push(`总额 ${fmtTokens(t.total)}`)
    else if (t.source) parts.push(String(t.source))
    if (t.expire) parts.push(`到期 ${String(t.expire).slice(0, 16)}`)
    if (t.daily_avg) parts.push(`日均 ${fmtTokens(t.daily_avg)}`)
    if (t.exhausted_days !== null && t.exhausted_days !== undefined) parts.push(`约 ${t.exhausted_days} 天`)
    return {
      main: `剩 ${fmtTokens(t.remaining)} tok`,
      detail: parts.join(' · '),
      short: `余 ${fmtTokens(t.remaining)} tok`
    }
  }
  return { main: '—', detail: '', short: '—' }
}

/** One-line usage row: money (when the provider reports cost) + tokens + requests. */
function usageParts(row, currency) {
  if (!row) return { main: '—', sub: '' }
  const parts = []
  if (row.cost !== null && row.cost !== undefined) parts.push(fmtMoney(row.cost, currency))
  const tok = Number(row.tokens) || 0
  if (tok > 0) parts.push(`${fmtTokens(tok)} tok`)
  const sub = []
  if (row.requests !== null && row.requests !== undefined) sub.push(`${fmtCount(row.requests)} req`)
  if (parts.length === 0) return { main: '—', sub: sub.join(' · ') }
  return { main: parts.join(' · '), sub: sub.join(' · ') }
}

function providersOf(data) {
  return data && Array.isArray(data.providers) && data.providers.length ? data.providers : FALLBACK_PROVIDERS
}

function providerMeta(data, providerId) {
  const list = providersOf(data)
  return list.find(p => p.id === providerId) || list[0] || FALLBACK_PROVIDERS[0]
}

// -- data hook -----------------------------------------------------------------

function useSummary(ctx, provider, model, refreshSeconds) {
  const query = useQuery({
    queryKey: [ID, 'summary', provider, model || ''],
    queryFn: () => {
      const params = new URLSearchParams({ provider })
      if (model) params.set('model', model)
      return ctx.rest(`/summary?${params.toString()}`)
    },
    refetchInterval: Math.max(10, normalizeSeconds(refreshSeconds)) * 1000,
    retry: false
  })
  const failed = query.isError === true || query.isRefetchError === true
  return { query, data: failed ? null : query.data, failed }
}

function useRefreshSummary(ctx, qc, provider, model) {
  return useCallback(async () => {
    try {
      const params = new URLSearchParams({ provider, fresh: '1' })
      if (model) params.set('model', model)
      const data = await ctx.rest(`/summary?${params.toString()}`)
      qc.setQueryData([ID, 'summary', provider, model || ''], data)
      return data
    } catch (err) {
      host.notifyError(err, 'LLM Usage 刷新失败')
      return null
    }
  }, [ctx, qc, provider, model])
}

// -- token helpers ----------------------------------------------------------------

function openProviderLogin(providerId, loginUrl) {
  if (!loginUrl) return false
  try {
    openPreview({ kind: 'url', label: `${providerId} 登录`, source: loginUrl, url: loginUrl })
    return true
  } catch (err) {
    host.notifyError(err, '无法打开登录页')
    return false
  }
}

async function readPreviewToken(ctx, providerId) {
  const expr = TOKEN_SCRIPTS[providerId]
  if (!expr) return { ok: false, reason: 'no_script' }
  if (!ctx.preview || typeof ctx.preview.isAvailable !== 'function' || !ctx.preview.isAvailable()) {
    return { ok: false, reason: 'no_preview' }
  }
  const raw = await ctx.preview.executeJavaScript(expr)
  const token = typeof raw === 'string' ? raw.trim() : ''
  if (!token) return { ok: false, reason: 'no_token' }
  return { ok: true, token }
}

async function postToken(ctx, qc, provider, token) {
  const res = await ctx.rest('/token', { method: 'POST', body: { provider, token } })
  if (res && res.ok) {
    try {
      qc?.invalidateQueries({ queryKey: [ID] })
    } catch {
      // ignore
    }
    return { ok: true }
  }
  return { ok: false, error: (res && res.error) || '未知错误' }
}

let loginWatchDispose = null

function stopLoginWatch() {
  if (loginWatchDispose) {
    try {
      loginWatchDispose()
    } catch {
      // ignore
    }
    loginWatchDispose = null
  }
}

/**
 * Poll the preview browser for the provider's login token after opening its
 * console page. First executeJavaScript call raises the app's per-origin consent
 * dialog; a refusal stops the watch. Saves + notifies once a token shows up.
 */
function startLoginWatch(ctx, qc, providerId) {
  stopLoginWatch()
  const meta = providerMeta(null, providerId)
  const deadline = Date.now() + 5 * 60 * 1000
  let busy = false

  const tick = async () => {
    if (busy) return
    if (Date.now() > deadline) {
      stopLoginWatch()
      return
    }
    if (!ctx.preview || typeof ctx.preview.isAvailable !== 'function' || !ctx.preview.isAvailable()) {
      return
    }
    busy = true
    try {
      const read = await readPreviewToken(ctx, providerId)
      if (read.ok) {
        const saved = await postToken(ctx, qc, providerId, read.token)
        if (saved.ok) {
          stopLoginWatch()
          host.notify({ kind: 'success', message: `${meta.label} Token 已更新并生效` })
        } else {
          stopLoginWatch()
          host.notify({ kind: 'error', message: `Token 校验失败: ${saved.error}` })
        }
      }
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err)
      // Consent refused / origin changed: stop. Transient "no page" keeps waiting.
      if (/not allowed|refused|origin|undeclared/i.test(msg)) {
        stopLoginWatch()
        host.notify({ kind: 'warning', message: `读取页面被拒绝：${msg}` })
      }
    } finally {
      busy = false
    }
  }

  loginWatchDispose = ctx.setInterval(() => {
    void tick()
  }, 3000)
  void tick()
}

function manualReadToken(ctx, qc, providerId) {
  const meta = providerMeta(null, providerId)
  void (async () => {
    try {
      const read = await readPreviewToken(ctx, providerId)
      if (!read.ok) {
        host.notify({
          kind: 'warning',
          message:
            read.reason === 'no_preview'
              ? '先在右侧预览打开该服务商的控制台（菜单 → 打开登录页）'
              : '页面里还没找到登录 Token，先完成登录再读取'
        })
        return
      }
      const saved = await postToken(ctx, qc, providerId, read.token)
      if (saved.ok) host.notify({ kind: 'success', message: `${meta.label} Token 已保存并验证通过` })
      else host.notify({ kind: 'error', message: `Token 校验失败: ${saved.error}` })
    } catch (err) {
      host.notifyError(err, '读取页面 Token 失败')
    }
  })()
}

// -- statusbar chip ---------------------------------------------------------------

function withTooltip(trigger, label) {
  return jsx(TooltipProvider, {
    delayDuration: 0,
    children: jsxs(Tooltip, {
      children: [
        jsx(TooltipTrigger, { asChild: true, children: trigger }),
        jsx(TooltipContent, { children: label })
      ]
    })
  })
}

function cycleInterval(ctx, currentSeconds) {
  const idx = REFRESH_OPTIONS.indexOf(Number(currentSeconds))
  const next = REFRESH_OPTIONS[(idx + 1) % REFRESH_OPTIONS.length]
  updateConfig(ctx, { refreshSeconds: next })
}

function UsageChip({ ctx }) {
  const cfg = useConfig()
  const qc = useQueryClient()
  const { data, failed } = useSummary(ctx, cfg.provider, cfg.model, cfg.refreshSeconds)
  const refreshFresh = useRefreshSummary(ctx, qc, cfg.provider, cfg.model)

  const providers = providersOf(data)
  const activeMeta = providerMeta(data, data?.provider || cfg.provider)
  const models = Array.isArray(data?.models) ? data.models : []
  const model = data?.model || cfg.model || ''
  const today = data?.today || null
  const last7 = data?.last7 || null
  const balance = data?.balance || null
  const token = data?.token || null
  const tokenBad = !!(token && token.valid === false)
  const usageErr = data?.errors?.usage || null
  const loginUrl = data?.login_url || activeMeta.login_url
  const isWeb = (data?.auth || activeMeta.auth) === 'web'

  const bv = balanceView(balance)
  const cur = data?.currency || currencyOf(balance)
  const todayView = usageParts(today, cur)
  const last7View = usageParts(last7, cur)

  const tooltip = failed
    ? 'LLM Usage: 数据不可用'
    : data
      ? `${activeMeta.label}${model ? ` · ${model}` : ''} · 今日 ${todayView.main} · 近7日 ${last7View.main} · 余额 ${bv.main}`
      : 'LLM Usage'

  const chipChildren = failed
    ? [jsx('span', { style: MUTED, children: `${activeMeta.short} n/a` }, 'n/a')]
    : [
        jsx('span', { style: MUTED, children: activeMeta.short }, 'tag'),
        model
          ? jsx('span', { style: { ...SECONDARY, maxWidth: '7rem', overflow: 'hidden', textOverflow: 'ellipsis' }, children: modelShort(model) }, 'model')
          : null,
        jsx('span', { style: TERTIARY, children: `今日 ${todayView.main}` }, 'today'),
        jsx('span', { style: SECONDARY, children: `余 ${bv.short || bv.main}` }, 'bal')
      ].filter(Boolean)

  const trigger = jsx(DropdownMenuTrigger, {
    asChild: true,
    children: jsx('button', {
      type: 'button',
      className: CHIP_CLASS,
      style: { ...FOOTER_ROW, gap: '0.375rem' },
      'aria-label': tooltip,
      children: chipChildren
    })
  })

  const menu = []

  menu.push(
    jsx(
      'div',
      {
        className: 'px-2 pt-1 pb-0.5 text-[0.625rem] font-medium uppercase tracking-wide',
        style: { ...MUTED, ...FOOTER_ROW, gap: '6px' },
        children: [
          jsx('span', { children: activeMeta.label }, 'title'),
          model ? jsx('span', { style: { textTransform: 'none', letterSpacing: 'normal' }, children: model }, 'model') : null
        ].filter(Boolean)
      },
      'header'
    )
  )

  if (failed) {
    menu.push(jsx(DropdownMenuItem, { onSelect: e => e.preventDefault(), children: jsx('span', { style: MUTED, children: '后端不可用 — 确认 llm-usage 插件已启用' }) }, 'failed'))
  } else if (!data) {
    menu.push(jsx(DropdownMenuItem, { onSelect: e => e.preventDefault(), children: jsx('span', { style: MUTED, children: '加载中…' }) }, 'loading'))
  } else {
    menu.push(
      jsx(
        DropdownMenuItem,
        {
          onSelect: e => e.preventDefault(),
          children: jsxs('div', {
            className: 'flex w-full items-center justify-between gap-4',
            children: [
              jsx('span', { style: TERTIARY, children: '今日' }, 'k'),
              jsx('span', { style: SECONDARY, children: todayView.sub ? `${todayView.main} · ${todayView.sub}` : todayView.main }, 'v')
            ]
          })
        },
        'today'
      )
    )
    menu.push(
      jsx(
        DropdownMenuItem,
        {
          onSelect: e => e.preventDefault(),
          children: jsxs('div', {
            className: 'flex w-full items-center justify-between gap-4',
            children: [
              jsx('span', { style: TERTIARY, children: '近7日' }, 'k'),
              jsx('span', { style: SECONDARY, children: last7View.sub ? `${last7View.main} · ${last7View.sub}` : last7View.main }, 'v')
            ]
          })
        },
        'last7'
      )
    )
    const balErr = data.errors && data.errors.balance
    menu.push(
      jsx(
        DropdownMenuItem,
        {
          onSelect: e => e.preventDefault(),
          children: jsxs('div', {
            className: 'flex w-full items-center justify-between gap-4',
            children: [
              jsx('span', { style: TERTIARY, children: '余额' }, 'k'),
              jsx('span', {
                style: SECONDARY,
                children: bv.main !== '—' ? (bv.detail ? `${bv.main}（${bv.detail}）` : bv.main) : (balErr || '—')
              }, 'v')
            ]
          })
        },
        'balance'
      )
    )
    if (isWeb && (tokenBad || usageErr)) {
      menu.push(
        jsx(
          DropdownMenuItem,
          {
            onSelect: () => host.navigate(ROUTE),
            children: jsx('span', { style: { color: 'var(--ui-accent)' }, children: 'Token 需要更新 — 打开登录页获取' })
          },
          'token-warn'
        )
      )
    }
    if (data.updated_at) {
      menu.push(
        jsx(DropdownMenuItem, { onSelect: e => e.preventDefault(), children: jsx('span', { style: { ...MUTED, fontSize: '10px' }, children: `更新于 ${fmtUpdated(data.updated_at)} · 每 ${cfg.refreshSeconds}s` }) }, 'updated')
      )
    }
  }

  // Provider switcher — one click switches the whole status-bar tool.
  menu.push(jsx(DropdownMenuSeparator, {}, 'sep-providers'))
  for (const p of providers) {
    const active = p.id === (data?.provider || cfg.provider)
    menu.push(
      jsx(
        DropdownMenuItem,
        {
          onSelect: () => updateConfig(ctx, { provider: p.id }),
          children: jsxs('span', {
            style: active ? { color: 'var(--ui-accent)' } : SECONDARY,
            children: [
              `${active ? '✓ ' : '　'}${p.label}`,
              p.configured === false
                ? jsx('span', { style: { ...MUTED, fontSize: '10px' }, children: '  （未配置凭据）' }, 'cfg')
                : null
            ].filter(Boolean)
          })
        },
        `provider:${p.id}`
      )
    )
  }

  // Model switcher — only providers that report models.
  const modelChoices = models.length > 0 ? models : cfg.model ? [cfg.model] : []
  if (modelChoices.length > 0) {
    menu.push(jsx(DropdownMenuSeparator, {}, 'sep-models'))
    for (const m of modelChoices) {
      const active = m === (data?.model || cfg.model)
      menu.push(
        jsx(
          DropdownMenuItem,
          {
            onSelect: () => updateConfig(ctx, { model: m }),
            children: jsx('span', { style: active ? { color: 'var(--ui-accent)' } : SECONDARY, children: `${active ? '✓ ' : '　'}${m}` })
          },
          `model:${m}`
        )
      )
    }
  }

  menu.push(jsx(DropdownMenuSeparator, {}, 'sep-actions'))
  menu.push(
    jsx(DropdownMenuItem, {
      onSelect: () => cycleInterval(ctx, cfg.refreshSeconds),
      children: `刷新间隔：${cfg.refreshSeconds}s（切换为 ${REFRESH_OPTIONS[(REFRESH_OPTIONS.indexOf(Number(cfg.refreshSeconds)) + 1) % REFRESH_OPTIONS.length]}s）`
    }, 'interval')
  )
  menu.push(
    jsx(DropdownMenuItem, {
      onSelect: () => {
        void refreshFresh()
      },
      children: '立即刷新'
    }, 'refresh')
  )
  if (isWeb) {
    menu.push(
      jsx(DropdownMenuItem, {
        onSelect: () => {
          if (openProviderLogin(activeMeta.label, loginUrl)) {
            startLoginWatch(ctx, qc, data?.provider || cfg.provider)
            host.notify({ kind: 'info', message: `已打开 ${activeMeta.label} 登录页，登录后自动检测 Token` })
          }
        },
        children: `打开 ${activeMeta.label} 登录页 / 更新 Token`
      }, 'login')
    )
    menu.push(
      jsx(DropdownMenuItem, {
        onSelect: () => manualReadToken(ctx, qc, data?.provider || cfg.provider),
        children: '读取页面 Token（已登录）'
      }, 'read-token')
    )
  } else {
    const credLabel =
      activeMeta.auth === 'oauth'
        ? 'Hermes 登录（Nous Portal）'
        : activeMeta.auth === 'admin'
          ? `Admin Key（${activeMeta.env || '—'}）`
          : `API Key（${activeMeta.env || '—'}）`
    menu.push(
      jsx(DropdownMenuItem, {
        onSelect: e => e.preventDefault(),
        children: jsx('span', { style: MUTED, children: `${activeMeta.label} 使用 ${credLabel}` })
      }, 'api-key')
    )
  }
  menu.push(
    jsx(DropdownMenuItem, {
      onSelect: () => host.navigate(ROUTE),
      children: '打开详情页'
    }, 'page')
  )

  return jsxs(DropdownMenu, {
    children: [
      withTooltip(trigger, tooltip),
      jsx(DropdownMenuContent, {
        align: 'end',
        side: 'top',
        sideOffset: 8,
        style: { minWidth: '22rem' },
        children: menu
      })
    ]
  })
}

// -- detail page -------------------------------------------------------------------

function ProviderButtons({ ctx, data, cfg }) {
  const providers = providersOf(data)
  const active = data?.provider || cfg.provider
  return jsx('div', {
    style: { display: 'flex', flexWrap: 'wrap', gap: '6px' },
    children: providers.map(p =>
      jsx(
        'button',
        {
          type: 'button',
          style: p.id === active ? ACTIVE_BTN_STYLE : BTN_STYLE,
          onClick: () => updateConfig(ctx, { provider: p.id }),
          children: p.configured === false ? `${p.label}（未配置）` : p.label
        },
        p.id
      )
    )
  })
}

function ModelButtons({ ctx, data, cfg }) {
  const models = Array.isArray(data?.models) ? data.models : []
  const active = data?.model || cfg.model || ''
  if (models.length === 0) return jsx('span', { style: TERTIARY, children: '该服务商无分模型用量' })
  if (models.length <= 1 && !cfg.model) {
    return jsx('span', { style: TERTIARY, children: active || '—' })
  }
  return jsx('div', {
    style: { display: 'flex', flexWrap: 'wrap', gap: '6px' },
    children: models.map(m =>
      jsx(
        'button',
        {
          type: 'button',
          style: m === active ? ACTIVE_BTN_STYLE : BTN_STYLE,
          onClick: () => updateConfig(ctx, { model: m }),
          children: m
        },
        m
      )
    )
  })
}

function IntervalButtons({ ctx, cfg }) {
  return jsx('div', {
    style: { display: 'flex', flexWrap: 'wrap', gap: '6px' },
    children: REFRESH_OPTIONS.map(sec =>
      jsx(
        'button',
        {
          type: 'button',
          style: Number(cfg.refreshSeconds) === sec ? ACTIVE_BTN_STYLE : BTN_STYLE,
          onClick: () => updateConfig(ctx, { refreshSeconds: sec }),
          children: `${sec}s`
        },
        String(sec)
      )
    )
  })
}

function DailyBars({ last7, currency }) {
  const days = Array.isArray(last7?.days) ? last7.days : []
  if (days.length === 0) return jsx('div', { style: MUTED, children: '暂无数据' })
  // Cost-only providers (OpenAI / Anthropic / OpenRouter) have tokens=0; chart by cost.
  const metric = d => {
    const tok = Number(d.tokens) || 0
    return tok > 0 ? tok : Number(d.cost) || 0
  }
  const maxValue = Math.max(1, ...days.map(metric))
  return jsx('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '4px' },
    children: days.map(d => {
      const pct = Math.max(2, Math.round((metric(d) / maxValue) * 100))
      return jsxs(
        'div',
        {
          style: { display: 'grid', gridTemplateColumns: '6.5rem minmax(0, 1fr) 10rem', alignItems: 'center', gap: '8px', fontSize: '12px' },
          children: [
            jsx('span', { style: TERTIARY, children: String(d.date || '').slice(5) }, 'date'),
            jsx(
              'span',
              {
                style: { height: '8px', borderRadius: '2px', background: 'var(--ui-stroke-secondary)', overflow: 'hidden', display: 'block' },
                children: jsx('span', {
                  style: { display: 'block', height: '100%', width: `${pct}%`, background: 'var(--ui-accent)', opacity: 0.75 }
                })
              },
              'bar'
            ),
            jsx('span', { style: { ...SECONDARY, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }, children: usageParts(d, currency).main }, 'v')
          ]
        },
        d.date
      )
    })
  })
}

function TokenPanel({ ctx, qc, data, cfg }) {
  const [manual, setManual] = useState('')
  const [saving, setSaving] = useState(false)
  const providerId = data?.provider || cfg.provider
  const meta = providerMeta(data, providerId)
  const token = data?.token || null
  const tokenBad = !!(token && token.valid === false)
  const loginUrl = data?.login_url || meta.login_url
  const isWeb = (data?.auth || meta.auth) === 'web'

  const saveManual = () => {
    const value = manual.trim()
    if (!value) return
    setSaving(true)
    void (async () => {
      try {
        const res = await postToken(ctx, qc, providerId, value)
        if (res.ok) {
          host.notify({ kind: 'success', message: `${meta.label} Token 已保存并验证通过` })
          setManual('')
        } else {
          host.notify({ kind: 'error', message: `Token 校验失败: ${res.error}` })
        }
      } catch (err) {
        host.notifyError(err, '保存 Token 失败')
      } finally {
        setSaving(false)
      }
    })()
  }

  if (!isWeb) {
    const isOauth = meta.auth === 'oauth'
    const isAdmin = meta.auth === 'admin'
    const envName = meta.env || ''
    const present = !!(token && token.present)
    const kindLabel = isOauth ? '账号' : isAdmin ? 'Admin Key' : 'API Key'
    const statusText = isOauth
      ? present
        ? '已登录（Hermes OAuth）'
        : '未登录'
      : present
        ? '已配置（Hermes secret scope）'
        : '未配置'
    const extra = meta.id === 'openrouter' ? ' 另可配置 OPENROUTER_MANAGEMENT_KEY 获取账户余额与分日/分模型明细。' : ''
    const hint = isOauth
      ? '使用 Hermes 自带的 Nous Portal 登录（hermes login / /login）；凭据由 Hermes 管理，插件不读取也不保存。'
      : present
        ? `该服务商使用 ${envName || kindLabel} 查询用量/余额，无需登录。${extra}`
        : `在 Hermes 的 .env 中配置 ${envName}${meta.id === 'openrouter' ? '（或 OPENROUTER_MANAGEMENT_KEY）' : ''} 后重启 gateway。`
    return jsxs('div', { style: { ...CARD_STYLE, display: 'flex', flexDirection: 'column', gap: '8px' }, children: [
      jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: `${meta.label} ${kindLabel}` }, 'k'),
        jsx('span', { style: present ? SECONDARY : { color: 'var(--ui-accent)' }, children: statusText }, 'status')
      ] }, 'row'),
      jsx('div', { style: { ...TERTIARY, fontSize: '11px', lineHeight: 1.6 }, children: hint }, 'hint')
    ] })
  }

  const inputStyle = {
    ...SECONDARY,
    flex: '1 1 18rem',
    minWidth: '12rem',
    fontSize: '12px',
    padding: '4px 8px',
    borderRadius: '6px',
    border: '1px solid var(--ui-stroke-secondary)',
    background: 'transparent'
  }

  return jsxs('div', { style: { ...CARD_STYLE, display: 'flex', flexDirection: 'column', gap: '8px' }, children: [
    jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }, children: [
      jsx('span', { style: TERTIARY, children: `${meta.label} Token` }, 'k'),
      jsx('span', {
        style: tokenBad ? { color: 'var(--ui-accent)' } : SECONDARY,
        children: tokenBad ? '无效 / 已过期' : token && token.valid ? '有效' : token && token.present ? '未校验' : '未设置'
      }, 'status')
    ] }, 'row'),
    jsxs('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' }, children: [
      jsx('button', {
        type: 'button',
        style: BTN_STYLE,
        onClick: () => {
          if (openProviderLogin(meta.label, loginUrl)) {
            startLoginWatch(ctx, qc, providerId)
            host.notify({
              kind: 'info',
              message: `已在当前会话右侧预览打开 ${meta.label} 登录页；切回对话标签页登录，插件会自动检测 Token`
            })
          }
        },
        children: `打开 ${meta.label} 登录页（当前会话右侧预览）`
      }, 'login'),
      jsx('button', { type: 'button', style: BTN_STYLE, onClick: () => manualReadToken(ctx, qc, providerId), children: '读取页面 Token' }, 'read')
    ] }, 'actions'),
    jsxs('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }, children: [
      jsx('input', {
        type: 'password',
        style: inputStyle,
        placeholder: '或手动粘贴 Token…',
        value: manual,
        onChange: e => setManual(e.target.value)
      }, 'input'),
      jsx('button', { type: 'button', style: BTN_STYLE, disabled: saving || !manual.trim(), onClick: saveManual, children: saving ? '校验中…' : '保存 Token' }, 'save')
    ] }, 'manual'),
    jsx('div', {
      style: { ...TERTIARY, fontSize: '11px', lineHeight: 1.6 },
      children: `在内置预览浏览器打开 ${loginUrl || meta.login_url || ''} 并登录，插件会自动读取页面里的登录凭据并交给后端校验、保存到缓存文件。无需外部 CDP；首次读取会弹出该站点的脚本授权确认，允许一次即可。`
    }, 'hint'),
    data?.errors?.usage ? jsx('div', { style: { ...TERTIARY, fontSize: '11px' }, children: `用量接口: ${data.errors.usage}` }, 'err') : null
  ] })
}

function LlmPage({ ctx }) {
  const cfg = useConfig()
  const qc = useQueryClient()
  const { data, failed } = useSummary(ctx, cfg.provider, cfg.model, cfg.refreshSeconds)
  const refreshFresh = useRefreshSummary(ctx, qc, cfg.provider, cfg.model)
  const [busy, setBusy] = useState(false)

  const onRefresh = () => {
    setBusy(true)
    Promise.resolve(refreshFresh()).finally(() => setBusy(false))
  }

  const meta = providerMeta(data, data?.provider || cfg.provider)
  const today = data?.today || null
  const last7 = data?.last7 || null
  const balance = data?.balance || null
  const bv = balanceView(balance)
  const cur = data?.currency || currencyOf(balance)
  const todayView = usageParts(today, cur)
  const last7View = usageParts(last7, cur)

  // The titlebar band (where the window controls and tab strip live) is published
  // on <html> as --titlebar-band-height; --titlebar-height is zeroed inside this
  // shell's content. Core pages start at --portal-page-top (3rem) so their title
  // sits below the 34px window-controls bar; use the same token (fallback 3rem)
  // so page controls never sit under min/max/close.
  const rootStyle = {
    height: '100%',
    overflow: 'auto',
    padding: 'var(--portal-page-top, 3rem) 22px 20px',
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    fontSize: '13px'
  }

  return jsxs('div', {
    style: rootStyle,
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
        children: [
          jsx('h2', { style: { fontSize: '16px', fontWeight: 600, margin: 0 }, children: `${meta.label} 用量` }, 'title'),
          jsx('span', { style: { ...TERTIARY, fontSize: '11px' }, children: data?.updated_at ? `更新于 ${fmtUpdated(data.updated_at)}` : '' }, 'upd'),
          jsx('span', { style: { flex: '1 1 auto' } }, 'spacer'),
          jsx('button', { type: 'button', style: BTN_STYLE, onClick: onRefresh, disabled: busy, children: busy ? '刷新中…' : '立即刷新' }, 'refresh')
        ]
      }, 'header'),

      failed
        ? jsx('div', { style: { ...CARD_STYLE, color: 'var(--ui-accent)' }, children: '后端不可用：确认 llm-usage 插件已在 plugins.enabled 中并已加载。' }, 'failed')
        : null,

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: '服务商' }, 'k'),
        jsx(ProviderButtons, { ctx, data, cfg }, 'btns')
      ] }, 'providers'),

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: '模型' }, 'k'),
        jsx(ModelButtons, { ctx, data, cfg }, 'btns')
      ] }, 'models'),

      jsxs('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }, children: [
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: '余额' }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: bv.main }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: bv.main !== '—' ? (bv.detail || '—') : ((data?.errors && data.errors.balance) || '—') }, 'd')
        ] }, 'bal'),
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: '今日' }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: todayView.main }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: todayView.sub || '—' }, 'd')
        ] }, 'today'),
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: '近7日' }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: last7View.main }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: last7 ? `${last7.start} ~ ${last7.end}${last7View.sub ? ` · ${last7View.sub}` : ''}` : '—' }, 'd')
        ] }, 'last7')
      ] }, 'cards'),

      jsxs('div', { style: CARD_STYLE, children: [
        jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '8px' }, children: '近7日每日用量' }, 't'),
        jsx(DailyBars, { last7, currency: cur }, 'bars')
      ] }, 'daily'),

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: '刷新间隔' }, 'k'),
        jsx(IntervalButtons, { ctx, cfg }, 'btns')
      ] }, 'interval'),

      jsx(TokenPanel, { ctx, qc, data, cfg }, 'token')
    ]
  })
}

// -- settings page ------------------------------------------------------------------

function LlmSettings({ ctx }) {
  const cfg = useConfig()
  const { data } = useSummary(ctx, cfg.provider, cfg.model, cfg.refreshSeconds)
  const providers = providersOf(data)
  const models = Array.isArray(data?.models) ? data.models : []

  const labelStyle = { ...TERTIARY, fontSize: '12px', marginBottom: '4px' }
  const selectStyle = {
    ...SECONDARY,
    fontSize: '12px',
    padding: '4px 8px',
    borderRadius: '6px',
    border: '1px solid var(--ui-stroke-secondary)',
    background: 'transparent'
  }

  return jsxs('div', {
    style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '18px', maxWidth: '520px' },
    children: [
      jsxs('div', { children: [
        jsx('div', { style: labelStyle, children: '默认服务商' }, 'l'),
        jsx('select', {
          style: selectStyle,
          value: cfg.provider,
          onChange: e => updateConfig(ctx, { provider: e.target.value }),
          children: providers.map(p => jsx('option', { value: p.id, children: p.configured === false ? `${p.label}（未配置凭据）` : p.label }, p.id))
        }, 's')
      ] }, 'provider'),
      jsxs('div', { children: [
        jsx('div', { style: labelStyle, children: '展示模型' }, 'l'),
        jsx('select', {
          style: selectStyle,
          value: cfg.model,
          onChange: e => updateConfig(ctx, { model: e.target.value }),
          children: [
            jsx('option', { value: '', children: models.length ? '自动（近7日用量最高）' : '自动' }, 'auto'),
            ...models.map(m => jsx('option', { value: m, children: m }, m))
          ]
        }, 's')
      ] }, 'model'),
      jsxs('div', { children: [
        jsx('div', { style: labelStyle, children: '刷新频率' }, 'l'),
        jsx('select', {
          style: selectStyle,
          value: String(cfg.refreshSeconds),
          onChange: e => updateConfig(ctx, { refreshSeconds: Number(e.target.value) }),
          children: [
            jsx('option', { value: '30', children: '30 秒' }, '30'),
            jsx('option', { value: '60', children: '1 分钟（默认）' }, '60'),
            jsx('option', { value: '120', children: '2 分钟' }, '120'),
            jsx('option', { value: '300', children: '5 分钟' }, '300')
          ]
        }, 's')
      ] }, 'interval'),
      jsx('div', { style: { ...TERTIARY, fontSize: '11px', lineHeight: 1.6 }, children: 'Token 更新 / 登录：回到聊天视图，点状态栏 LLM Usage 条目 →「打开登录页 / 更新 Token」。也可在详情页手动粘贴 Token。' }, 'hint')
    ]
  })
}

// -- plugin contract ----------------------------------------------------------------

export default {
  id: ID, // must match the folder name
  name: 'LLM Usage',
  capabilities: ['preview.executeJavaScript'],
  register(ctx) {
    // Load persisted config once per plugin load.
    try {
      const saved = ctx.storage.get(STORAGE_KEY, null)
      if (saved) configStore.set(normalizeConfig(saved))
    } catch {
      // keep defaults
    }

    ctx.register({
      id: 'chip',
      area: STATUSBAR_AREAS.right,
      order: 160,
      render: () => jsx(UsageChip, { ctx })
    })

    ctx.register({
      id: 'page',
      area: ROUTES_AREA,
      data: { path: ROUTE },
      render: () => jsx(LlmPage, { ctx })
    })

    ctx.register({
      id: 'nav',
      area: SIDEBAR_NAV_AREA,
      data: { path: ROUTE, label: '模型用量', codicon: 'graph' }
    })

    ctx.register({
      id: 'palette-open',
      area: PALETTE_AREA,
      data: {
        id: 'llm-usage.open',
        label: 'LLM Usage: 打开用量详情',
        keywords: ['llm', 'usage', 'balance', '用量', '余额', 'deepseek', 'longcat', 'bigmodel', 'mimo', 'nous', 'openrouter', 'moonshot', 'kimi', 'siliconflow', 'openai', 'anthropic', 'claude'],
        run: () => host.navigate(ROUTE)
      }
    })

    ctx.register({
      id: 'palette-refresh',
      area: PALETTE_AREA,
      data: {
        id: 'llm-usage.refresh',
        label: 'LLM Usage: 立即刷新',
        keywords: ['llm', 'usage', 'refresh', '刷新'],
        run: () => {
          try {
            const cur = configStore.get()
            const params = new URLSearchParams({ provider: cur.provider, fresh: '1' })
            if (cur.model) params.set('model', cur.model)
            void ctx.rest(`/summary?${params.toString()}`)
          } catch {
            // ignore
          }
        }
      }
    })

    ctx.register({
      id: 'palette-login',
      area: PALETTE_AREA,
      data: {
        id: 'llm-usage.login',
        label: 'LLM Usage: 打开当前服务商登录页',
        keywords: ['llm', 'usage', 'login', 'token', '登录'],
        run: () => {
          const cur = configStore.get()
          const meta = providerMeta(null, cur.provider)
          if (meta.auth === 'web' && meta.login_url) openProviderLogin(meta.label, meta.login_url)
        }
      }
    })

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'settings',
        title: 'LLM Usage',
        icon: 'graph',
        order: 60,
        render: () => jsx(LlmSettings, { ctx })
      })
    }

    ctx.onDispose(() => stopLoginWatch())
  }
}
