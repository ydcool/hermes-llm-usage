/**
 * DS Usage — Hermes Desktop status-bar tool.
 *
 * Shows DeepSeek 用量（当日 / 近7日）与余额 for the selected model:
 *   - statusbar chip (STATUSBAR_AREAS.right) with a click menu
 *   - detail page at /ds-usage (route + sidebar nav + palette command)
 *   - Settings → Plugins → DS Usage (model + refresh interval)
 *
 * Data comes from this plugin's own Python backend (ctx.rest → /api/plugins/ds-usage/):
 *   GET  /summary?model=&fresh=1
 *   POST /token  { token }
 *
 * Token update without external CDP: "打开 DeepSeek 登录页" opens the platform
 * page in the app's own preview browser (persist:hermes-preview partition).
 * After login the plugin reads `localStorage.userToken` through the sanctioned
 * `ctx.preview.executeJavaScript` door (declared capability + per-origin consent)
 * and posts it to the backend, which verifies and saves it to ~/.cache/ds-web-token.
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

const ID = 'ds-usage'
const STORAGE_KEY = 'config'
const LOGIN_URL = 'https://platform.deepseek.com/usage'
const REFRESH_OPTIONS = [30, 60, 120, 300]
const DEFAULT_CONFIG = { model: '', refreshSeconds: 60 }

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

function updateConfig(ctx, patch) {
  const current = configStore.get()
  const next = {
    model: patch.model !== undefined ? String(patch.model || '') : current.model,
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

function fmtMoney(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return `¥${n.toFixed(2)}`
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
  if (!s) return 'auto'
  return s.replace(/^deepseek[-_]/i, '')
}

function fmtUpdated(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = n => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function primaryBalance(balance) {
  if (!balance || !Array.isArray(balance.infos) || balance.infos.length === 0) return null
  return balance.infos[0]
}

function balanceText(balance) {
  const info = primaryBalance(balance)
  if (!info) return '—'
  const symbol = info.currency === 'USD' ? '$' : info.currency === 'EUR' ? '€' : info.currency === 'CNY' ? '¥' : `${info.currency} `
  return `${symbol}${Number(info.total).toFixed(2)}`
}

// -- data hook ------------------------------------------------------------------

function useSummary(ctx, model, refreshSeconds) {
  const query = useQuery({
    queryKey: [ID, 'summary', model || ''],
    queryFn: () =>
      ctx.rest(`/summary${model ? `?model=${encodeURIComponent(model)}` : ''}`),
    refetchInterval: Math.max(10, normalizeSeconds(refreshSeconds)) * 1000,
    retry: false
  })
  const failed = query.isError === true || query.isRefetchError === true
  return { query, data: failed ? null : query.data, failed }
}

function useRefreshSummary(ctx, qc, model) {
  return useCallback(async () => {
    try {
      const data = await ctx.rest(
        `/summary?fresh=1${model ? `&model=${encodeURIComponent(model)}` : ''}`
      )
      qc.setQueryData([ID, 'summary', model || ''], data)
      return data
    } catch (err) {
      host.notifyError(err, 'DS Usage 刷新失败')
      return null
    }
  }, [ctx, qc, model])
}

// -- token helpers ----------------------------------------------------------------

const TOKEN_EXPR =
  "(() => { try { const raw = localStorage.getItem('userToken'); if (!raw) return ''; const parsed = JSON.parse(raw); if (typeof parsed === 'string') return parsed; return (parsed && parsed.value) || ''; } catch (e) { return ''; } })()"

function openDeepSeekLogin() {
  try {
    openPreview({ kind: 'url', label: 'DeepSeek 登录', source: LOGIN_URL, url: LOGIN_URL })
  } catch (err) {
    host.notifyError(err, '无法打开 DeepSeek 登录页')
  }
}

async function readPreviewToken(ctx) {
  if (!ctx.preview || typeof ctx.preview.isAvailable !== 'function' || !ctx.preview.isAvailable()) {
    return { ok: false, reason: 'no_preview' }
  }
  const raw = await ctx.preview.executeJavaScript(TOKEN_EXPR)
  const token = typeof raw === 'string' ? raw.trim() : ''
  if (!token) return { ok: false, reason: 'no_token' }
  return { ok: true, token }
}

async function postToken(ctx, qc, token) {
  const res = await ctx.rest('/token', { method: 'POST', body: { token } })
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
 * Poll the preview browser for `userToken` after opening the login page.
 * First executeJavaScript call raises the app's per-origin consent dialog;
 * a refusal stops the watch. Saves + notifies once a token shows up.
 */
function startLoginWatch(ctx, qc) {
  stopLoginWatch()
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
      const read = await readPreviewToken(ctx)
      if (read.ok) {
        const saved = await postToken(ctx, qc, read.token)
        if (saved.ok) {
          stopLoginWatch()
          host.notify({ kind: 'success', message: 'DeepSeek Token 已更新并生效' })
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

function manualReadToken(ctx, qc) {
  void (async () => {
    try {
      const read = await readPreviewToken(ctx)
      if (!read.ok) {
        host.notify({
          kind: 'warning',
          message:
            read.reason === 'no_preview'
              ? '先在右侧预览打开 DeepSeek 页面（菜单 → 打开 DeepSeek 登录页）'
              : '页面里还没找到登录 Token，先完成登录再读取'
        })
        return
      }
      const saved = await postToken(ctx, qc, read.token)
      if (saved.ok) host.notify({ kind: 'success', message: 'DeepSeek Token 已保存并验证通过' })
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
  const { data, failed } = useSummary(ctx, cfg.model, cfg.refreshSeconds)
  const refreshFresh = useRefreshSummary(ctx, qc, cfg.model)

  const models = Array.isArray(data?.models) ? data.models : []
  const model = data?.model || cfg.model || ''
  const today = data?.today || null
  const last7 = data?.last7 || null
  const balance = data?.balance || null
  const token = data?.token || null
  const tokenBad = !!(token && token.valid === false)
  const usageErr = data?.errors?.usage || null

  const tooltip = failed
    ? 'DS Usage: 数据不可用'
    : data
      ? `${model || 'auto'} · 今日 ${fmtMoney(today?.cost)} · 近7日 ${fmtMoney(last7?.cost)} · 余额 ${balanceText(balance)}`
      : 'DS Usage'

  const chipChildren = failed
    ? [jsx('span', { style: MUTED, children: 'DS n/a' }, 'n/a')]
    : [
        jsx('span', { style: MUTED, children: 'DS' }, 'tag'),
        jsx('span', { style: { ...SECONDARY, maxWidth: '7rem', overflow: 'hidden', textOverflow: 'ellipsis' }, children: modelShort(model) }, 'model'),
        jsx('span', { style: TERTIARY, children: `今日 ${fmtMoney(today?.cost)}` }, 'today'),
        jsx('span', { style: SECONDARY, children: `余 ${balanceText(balance)}` }, 'bal')
      ]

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
          jsx('span', { children: 'DeepSeek 用量' }, 'title'),
          jsx('span', { style: { textTransform: 'none', letterSpacing: 'normal' }, children: model || '—' }, 'model')
        ]
      },
      'header'
    )
  )

  if (failed) {
    menu.push(jsx(DropdownMenuItem, { onSelect: e => e.preventDefault(), children: jsx('span', { style: MUTED, children: '后端不可用 — 确认 ds-usage 插件已启用' }) }, 'failed'))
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
              jsx('span', { style: SECONDARY, children: `${fmtMoney(today?.cost)} · ${fmtTokens(today?.tokens)} tok · ${fmtCount(today?.requests)} req` }, 'v')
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
              jsx('span', { style: SECONDARY, children: `${fmtMoney(last7?.cost)} · ${fmtTokens(last7?.tokens)} tok · ${fmtCount(last7?.requests)} req` }, 'v')
            ]
          })
        },
        'last7'
      )
    )
    const info = primaryBalance(balance)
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
                children: info
                  ? `${balanceText(balance)}（充值 ${fmtMoney(info.topped_up)} · 赠送 ${fmtMoney(info.granted)}）`
                  : (data.errors && data.errors.balance) || '—'
              }, 'v')
            ]
          })
        },
        'balance'
      )
    )
    if (tokenBad || usageErr) {
      menu.push(
        jsx(
          DropdownMenuItem,
          {
            onSelect: () => host.navigate('/ds-usage'),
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

  // Model switcher — one click selects a model for every surface.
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
  menu.push(
    jsx(DropdownMenuItem, {
      onSelect: () => {
        openDeepSeekLogin()
        startLoginWatch(ctx, qc)
        host.notify({ kind: 'info', message: '已打开 DeepSeek 登录页，登录后自动检测 Token' })
      },
      children: '打开 DeepSeek 登录页 / 更新 Token'
    }, 'login')
  )
  menu.push(
    jsx(DropdownMenuItem, {
      onSelect: () => manualReadToken(ctx, qc),
      children: '读取页面 Token（已登录）'
    }, 'read-token')
  )
  menu.push(
    jsx(DropdownMenuItem, {
      onSelect: () => host.navigate('/ds-usage'),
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
        style: { minWidth: '21rem' },
        children: menu
      })
    ]
  })
}

// -- detail page -------------------------------------------------------------------

function ModelButtons({ ctx, data, cfg }) {
  const models = Array.isArray(data?.models) ? data.models : []
  const active = data?.model || cfg.model || ''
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

function DailyBars({ last7 }) {
  const days = Array.isArray(last7?.days) ? last7.days : []
  if (days.length === 0) return jsx('div', { style: MUTED, children: '暂无数据' })
  const maxTokens = Math.max(1, ...days.map(d => Number(d.tokens) || 0))
  return jsx('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '4px' },
    children: days.map(d => {
      const pct = Math.max(2, Math.round(((Number(d.tokens) || 0) / maxTokens) * 100))
      return jsxs(
        'div',
        {
          style: { display: 'grid', gridTemplateColumns: '6.5rem minmax(0, 1fr) 8.5rem', alignItems: 'center', gap: '8px', fontSize: '12px' },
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
            jsx('span', { style: { ...SECONDARY, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }, children: `${fmtMoney(d.cost)} · ${fmtTokens(d.tokens)}` }, 'v')
          ]
        },
        d.date
      )
    })
  })
}

function DsPage({ ctx }) {
  const cfg = useConfig()
  const qc = useQueryClient()
  const { data, failed } = useSummary(ctx, cfg.model, cfg.refreshSeconds)
  const refreshFresh = useRefreshSummary(ctx, qc, cfg.model)
  const [busy, setBusy] = useState(false)

  const onRefresh = () => {
    setBusy(true)
    Promise.resolve(refreshFresh()).finally(() => setBusy(false))
  }

  const today = data?.today || null
  const last7 = data?.last7 || null
  const balance = data?.balance || null
  const info = primaryBalance(balance)
  const token = data?.token || null
  const tokenBad = !!(token && token.valid === false)
  const usageErr = data?.errors?.usage || null

  const rootStyle = { height: '100%', overflow: 'auto', padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: '16px', fontSize: '13px' }

  return jsxs('div', {
    style: rootStyle,
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
        children: [
          jsx('h2', { style: { fontSize: '16px', fontWeight: 600, margin: 0 }, children: 'DeepSeek 用量' }, 'title'),
          jsx('span', { style: { ...TERTIARY, fontSize: '11px' }, children: data?.updated_at ? `更新于 ${fmtUpdated(data.updated_at)}` : '' }, 'upd'),
          jsx('span', { style: { flex: '1 1 auto' } }, 'spacer'),
          jsx('button', { type: 'button', style: BTN_STYLE, onClick: onRefresh, disabled: busy, children: busy ? '刷新中…' : '立即刷新' }, 'refresh')
        ]
      }, 'header'),

      failed
        ? jsx('div', { style: { ...CARD_STYLE, color: 'var(--ui-accent)' }, children: '后端不可用：确认 ds-usage 插件已在 plugins.enabled 中并已加载。' }, 'failed')
        : null,

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: '模型' }, 'k'),
        jsx(ModelButtons, { ctx, data, cfg }, 'btns')
      ] }, 'models'),

      jsxs('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }, children: [
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: '余额' }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: balanceText(balance) }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: info ? `充值 ${fmtMoney(info.topped_up)} · 赠送 ${fmtMoney(info.granted)}` : ((data?.errors && data.errors.balance) || '—') }, 'd')
        ] }, 'bal'),
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: '今日' }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: fmtMoney(today?.cost) }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: `${fmtTokens(today?.tokens)} tok · ${fmtCount(today?.requests)} req` }, 'd')
        ] }, 'today'),
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: '近7日' }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: fmtMoney(last7?.cost) }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: last7 ? `${last7.start} ~ ${last7.end} · ${fmtTokens(last7.tokens)} tok · ${fmtCount(last7.requests)} req` : '—' }, 'd')
        ] }, 'last7')
      ] }, 'cards'),

      jsxs('div', { style: CARD_STYLE, children: [
        jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '8px' }, children: '近7日每日用量' }, 't'),
        jsx(DailyBars, { last7 }, 'bars')
      ] }, 'daily'),

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: '刷新间隔' }, 'k'),
        jsx(IntervalButtons, { ctx, cfg }, 'btns')
      ] }, 'interval'),

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', flexDirection: 'column', gap: '8px' }, children: [
        jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }, children: [
          jsx('span', { style: TERTIARY, children: 'DeepSeek Token' }, 'k'),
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
              openDeepSeekLogin()
              startLoginWatch(ctx, qc)
              host.notify({
                kind: 'info',
                message: '已在当前会话右侧预览打开 DeepSeek 登录页；切回对话标签页登录，插件会自动检测 Token'
              })
            },
            children: '打开 DeepSeek 登录页（当前会话右侧预览）'
          }, 'login'),
          jsx('button', { type: 'button', style: BTN_STYLE, onClick: () => manualReadToken(ctx, qc), children: '读取页面 Token' }, 'read')
        ] }, 'actions'),
        jsx('div', {
          style: { ...TERTIARY, fontSize: '11px', lineHeight: 1.6 },
          children: '在内置预览浏览器打开 platform.deepseek.com 并登录（手机号验证码 / 扫码），插件会自动读取页面里的 userToken 并交给后端校验、保存到 ~/.cache/ds-web-token。无需外部 CDP；首次读取会弹出该站点的脚本授权确认，允许一次即可。'
        }, 'hint'),
        usageErr ? jsx('div', { style: { ...TERTIARY, fontSize: '11px' }, children: `用量接口: ${usageErr}` }, 'err') : null
      ] }, 'token')
    ]
  })
}

// -- settings page ------------------------------------------------------------------

function DsSettings({ ctx }) {
  const cfg = useConfig()
  const { data } = useSummary(ctx, cfg.model, cfg.refreshSeconds)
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
        jsx('div', { style: labelStyle, children: '展示模型' }, 'l'),
        jsx('select', {
          style: selectStyle,
          value: cfg.model,
          onChange: e => updateConfig(ctx, { model: e.target.value }),
          children: [
            jsx('option', { value: '', children: '自动（近7日用量最高）' }, 'auto'),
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
      jsx('div', { style: { ...TERTIARY, fontSize: '11px', lineHeight: 1.6 }, children: 'Token 更新：回到聊天视图，点状态栏 DS 条目 →「打开 DeepSeek 登录页 / 更新 Token」，在内置预览里登录后自动读取。' }, 'hint')
    ]
  })
}

// -- plugin contract ----------------------------------------------------------------

export default {
  id: ID, // must match the folder name
  name: 'DS Usage',
  capabilities: ['preview.executeJavaScript'],
  register(ctx) {
    // Load persisted config once per plugin load.
    try {
      const saved = ctx.storage.get(STORAGE_KEY, null)
      if (saved && typeof saved === 'object') {
        configStore.set({
          model: typeof saved.model === 'string' ? saved.model : '',
          refreshSeconds: normalizeSeconds(saved.refreshSeconds)
        })
      }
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
      data: { path: '/ds-usage' },
      render: () => jsx(DsPage, { ctx })
    })

    ctx.register({
      id: 'nav',
      area: SIDEBAR_NAV_AREA,
      data: { path: '/ds-usage', label: 'DS 用量', codicon: 'graph' }
    })

    ctx.register({
      id: 'palette-open',
      area: PALETTE_AREA,
      data: {
        id: 'ds-usage.open',
        label: 'DS Usage: 打开用量详情',
        keywords: ['ds', 'deepseek', 'usage', 'balance', '用量', '余额'],
        run: () => host.navigate('/ds-usage')
      }
    })

    ctx.register({
      id: 'palette-refresh',
      area: PALETTE_AREA,
      data: {
        id: 'ds-usage.refresh',
        label: 'DS Usage: 立即刷新',
        keywords: ['ds', 'deepseek', 'refresh', '刷新'],
        run: () => {
          try {
            void ctx.rest(`/summary?fresh=1${configStore.get().model ? `&model=${encodeURIComponent(configStore.get().model)}` : ''}`)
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
        id: 'ds-usage.login',
        label: 'DS Usage: 打开 DeepSeek 登录页',
        keywords: ['ds', 'deepseek', 'login', 'token', '登录'],
        run: () => openDeepSeekLogin()
      }
    })

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'settings',
        title: 'DS Usage',
        icon: 'graph',
        order: 60,
        render: () => jsx(DsSettings, { ctx })
      })
    }

    ctx.onDispose(() => stopLoginWatch())
  }
}
