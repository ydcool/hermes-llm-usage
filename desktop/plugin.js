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
  usePluginI18n,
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

// -- i18n ---------------------------------------------------------------------
// Plugin-scoped locale bundles (ctx.i18n.register). Resolution: app locale →
// our `en` bundle → raw key. Components read the reactive `usePluginI18n(ID)`;
// module-level helpers use `tr()` (ctx.i18n.t after register). Other app
// locales (ja/de/fr/…) fall back to English.
const MESSAGES = {
  en: {
    common: {
      unknownError: 'Unknown error',
      noData: 'No data',
      loading: 'Loading…',
      backendDown: 'Backend unavailable — check that the llm-usage plugin is enabled in plugins.enabled and loaded.'
    },
    balance: {
      topupGranted: (topped, granted) => `Top-up ${topped} · Granted ${granted}`,
      total: v => `Total ${v}`,
      frozen: v => `Frozen ${v}`,
      coupons: (total, count) => `Coupons ${total} · ${count}`,
      freeQuota: (remaining, total) => `Daily free ${remaining} / ${total}`,
      packQuota: (remaining, total) => `Token packs ${remaining} / ${total}`,
      resetDaily: 'Free quota resets 00:00 (UTC+8)',
      expire: v => `Expires ${v}`,
      dailyAvg: v => `Daily avg ${v}`,
      exhaustedDays: n => `~${n} days left`,
      remaining: v => `Left ${v} tok`,
      remainingShort: v => `Left ${v} tok`
    },
    notify: {
      refreshFailed: 'LLM Usage refresh failed',
      loginOpened: label => `${label} login page opened — the token is detected automatically after you sign in`,
      openLoginFailed: 'Could not open the login page',
      tokenUpdated: label => `${label} token updated and active`,
      tokenInvalid: err => `Token check failed: ${err}`,
      readRejected: msg => `Page read was refused: ${msg}`,
      tokenSaved: label => `${label} token saved and verified`,
      readFailed: 'Failed to read the page token',
      saveFailed: 'Failed to save the token',
      pageOpenedRight: label =>
        `${label} login page opened in the right-hand preview of this session; switch back to the chat tab to sign in — the token is detected automatically`
    },
    preview: { loginLabel: id => `${id} login` },
    read: {
      noPreview: 'Open the provider console in the preview pane first (menu → Open login page)',
      noToken: 'No login token found on the page yet — finish signing in, then read again'
    },
    chip: {
      unavailable: 'LLM Usage: data unavailable',
      tooltip: (label, model, today, last7, balance) =>
        `${label}${model ? ` · ${model}` : ''} · Today ${today} · 7d ${last7} · Balance ${balance}`,
      today: v => `Today ${v}`,
      balance: v => `Left ${v}`,
      toggleLabel: 'Model usage'
    },
    menu: {
      today: 'Today',
      last7: 'Last 7 days',
      balance: 'Balance',
      backendDown: 'Backend unavailable — check that the llm-usage plugin is enabled',
      tokenWarn: 'Token needs updating — open the login page to refresh',
      updatedAt: (when, secs) => `Updated ${when} · every ${secs}s`,
      notConfigured: ' (no credentials)',
      interval: (cur, next) => `Refresh interval: ${cur}s (switch to ${next}s)`,
      refreshNow: 'Refresh now',
      openLogin: label => `Open ${label} login page / update token`,
      readPageToken: 'Read page token (already signed in)',
      credOauth: 'Hermes sign-in (Nous Portal)',
      credAdmin: env => `Admin Key (${env})`,
      credApiKey: env => `API Key (${env})`,
      credUsing: (label, cred) => `${label} uses ${cred}`,
      openDetail: 'Open details page'
    },
    providers: {
      notConfigured: label => `${label} (not configured)`,
      notConfiguredCred: label => `${label} (no credentials)`
    },
    models: { nonePerModel: 'No per-model usage for this provider' },
    token: {
      label: label => `${label} Token`,
      kindAccessKey: 'AccessKey',
      kindAccount: 'Account',
      loggedIn: 'Signed in (Hermes OAuth)',
      notLoggedIn: 'Not signed in',
      configured: 'Configured (Hermes secret scope)',
      notConfigured: 'Not configured',
      orExtra: ' You can also set OPENROUTER_MANAGEMENT_KEY for account balance and per-day/per-model activity.',
      hintOauth:
        "Uses Hermes' own Nous Portal sign-in (hermes login / /login); Hermes manages the credential — this plugin neither reads nor stores it.",
      hintConfigured: (env, extra) => `This provider uses ${env} for usage/balance — no login needed.${extra}`,
      hintMissing: (env, orKey) => `Set ${env}${orKey} in Hermes' .env and restart the gateway.`,
      akHint: (id, secret) => `Set both ${id} and ${secret} in Hermes' .env (a RAM user with read-only BSS access), then restart the gateway. A DashScope sk- key has no balance API.`,
      orKey: ' (or OPENROUTER_MANAGEMENT_KEY)',
      statusInvalid: 'Invalid / expired',
      statusValid: 'Valid',
      statusUnverified: 'Not verified',
      statusUnset: 'Not set',
      openLoginBtn: label => `Open ${label} login page (right-hand preview of this session)`,
      readPageToken: 'Read page token',
      pastePlaceholder: 'Or paste a token manually…',
      validating: 'Checking…',
      save: 'Save token',
      loginHint: url =>
        `Sign in at ${url} in the in-app preview browser; the plugin reads the page credential and the backend validates and saves it to a cache file. No external CDP needed; the first read asks for script permission on that site (allow once).`,
      longcatHint:
        'LongCat: the session cookie is HttpOnly, so the reader calls the console\'s own /api/v1/user-current probe inside the page and takes its token. If it still fails, copy passport_token_key from a console request\'s Cookie header (browser DevTools → Network) and paste it above.',
      usageApiError: err => `Usage API: ${err}`
    },
    page: {
      title: label => `${label} usage`,
      updated: when => `Updated ${when}`,
      refreshing: 'Refreshing…',
      refresh: 'Refresh now',
      provider: 'Provider',
      model: 'Model',
      balance: 'Balance',
      today: 'Today',
      last7: 'Last 7 days',
      dailyTitle: 'Daily usage (last 7 days)',
      interval: 'Refresh interval'
    },
    settings: {
      defaultProvider: 'Default provider',
      displayModel: 'Displayed model',
      auto: 'Auto',
      autoHighest: 'Auto (highest 7-day usage)',
      refreshRate: 'Refresh rate',
      sec30: '30 seconds',
      min1: '1 minute (default)',
      min2: '2 minutes',
      min5: '5 minutes',
      hint: 'Token update / login: go back to the chat view, click the LLM Usage status-bar item → "Open login page / update token". You can also paste a token on the details page.'
    },
    nav: { label: 'Model usage' },
    palette: {
      open: 'LLM Usage: Open usage details',
      refresh: 'LLM Usage: Refresh now',
      login: 'LLM Usage: Open current provider login page'
    },
    errors: {
      noApiKey: "Not configured — set this provider's API / Admin key",
      noToken: 'No web token — sign in via the login page',
      noLogin: 'Not signed into Nous Portal (hermes login)',
      tokenInvalid: 'Token invalid or expired — open the login page to refresh'
    }
  },
  zh: {
    common: {
      unknownError: '未知错误',
      noData: '暂无数据',
      loading: '加载中…',
      backendDown: '后端不可用：确认 llm-usage 插件已在 plugins.enabled 中并已加载。'
    },
    balance: {
      topupGranted: (topped, granted) => `充值 ${topped} · 赠送 ${granted}`,
      total: v => `总额 ${v}`,
      frozen: v => `冻结 ${v}`,
      coupons: (total, count) => `代金券 ${total} · ${count} 张`,
      freeQuota: (remaining, total) => `每日免费 ${remaining} / ${total}`,
      packQuota: (remaining, total) => `资源包 ${remaining} / ${total}`,
      resetDaily: '免费额度每日 00:00（北京时间）重置',
      expire: v => `到期 ${v}`,
      dailyAvg: v => `日均 ${v}`,
      exhaustedDays: n => `约 ${n} 天`,
      remaining: v => `剩 ${v} tok`,
      remainingShort: v => `余 ${v} tok`
    },
    notify: {
      refreshFailed: 'LLM Usage 刷新失败',
      loginOpened: label => `已打开 ${label} 登录页，登录后自动检测 Token`,
      openLoginFailed: '无法打开登录页',
      tokenUpdated: label => `${label} Token 已更新并生效`,
      tokenInvalid: err => `Token 校验失败: ${err}`,
      readRejected: msg => `读取页面被拒绝：${msg}`,
      tokenSaved: label => `${label} Token 已保存并验证通过`,
      readFailed: '读取页面 Token 失败',
      saveFailed: '保存 Token 失败',
      pageOpenedRight: label => `已在当前会话右侧预览打开 ${label} 登录页；切回对话标签页登录，插件会自动检测 Token`
    },
    preview: { loginLabel: id => `${id} 登录` },
    read: {
      noPreview: '先在右侧预览打开该服务商的控制台（菜单 → 打开登录页）',
      noToken: '页面里还没找到登录 Token，先完成登录再读取'
    },
    chip: {
      unavailable: 'LLM Usage: 数据不可用',
      tooltip: (label, model, today, last7, balance) =>
        `${label}${model ? ` · ${model}` : ''} · 今日 ${today} · 近7日 ${last7} · 余额 ${balance}`,
      today: v => `今日 ${v}`,
      balance: v => `余 ${v}`,
      toggleLabel: '模型用量'
    },
    menu: {
      today: '今日',
      last7: '近7日',
      balance: '余额',
      backendDown: '后端不可用 — 确认 llm-usage 插件已启用',
      tokenWarn: 'Token 需要更新 — 打开登录页获取',
      updatedAt: (when, secs) => `更新于 ${when} · 每 ${secs}s`,
      notConfigured: '  （未配置凭据）',
      interval: (cur, next) => `刷新间隔：${cur}s（切换为 ${next}s）`,
      refreshNow: '立即刷新',
      openLogin: label => `打开 ${label} 登录页 / 更新 Token`,
      readPageToken: '读取页面 Token（已登录）',
      credOauth: 'Hermes 登录（Nous Portal）',
      credAdmin: env => `Admin Key（${env}）`,
      credApiKey: env => `API Key（${env}）`,
      credUsing: (label, cred) => `${label} 使用 ${cred}`,
      openDetail: '打开详情页'
    },
    providers: {
      notConfigured: label => `${label}（未配置）`,
      notConfiguredCred: label => `${label}（未配置凭据）`
    },
    models: { nonePerModel: '该服务商无分模型用量' },
    token: {
      label: label => `${label} Token`,
      kindAccessKey: 'AccessKey',
      kindAccount: '账号',
      loggedIn: '已登录（Hermes OAuth）',
      notLoggedIn: '未登录',
      configured: '已配置（Hermes secret scope）',
      notConfigured: '未配置',
      orExtra: ' 另可配置 OPENROUTER_MANAGEMENT_KEY 获取账户余额与分日/分模型明细。',
      hintOauth: '使用 Hermes 自带的 Nous Portal 登录（hermes login / /login）；凭据由 Hermes 管理，插件不读取也不保存。',
      hintConfigured: (env, extra) => `该服务商使用 ${env} 查询用量/余额，无需登录。${extra}`,
      hintMissing: (env, orKey) => `在 Hermes 的 .env 中配置 ${env}${orKey} 后重启 gateway。`,
      akHint: (id, secret) => `在 Hermes 的 .env 中同时配置 ${id} 与 ${secret}（RAM 用户，只读 BSS 权限）后重启 gateway。DashScope 的 sk- Key 没有余额接口。`,
      orKey: '（或 OPENROUTER_MANAGEMENT_KEY）',
      statusInvalid: '无效 / 已过期',
      statusValid: '有效',
      statusUnverified: '未校验',
      statusUnset: '未设置',
      openLoginBtn: label => `打开 ${label} 登录页（当前会话右侧预览）`,
      readPageToken: '读取页面 Token',
      pastePlaceholder: '或手动粘贴 Token…',
      validating: '校验中…',
      save: '保存 Token',
      loginHint: url =>
        `在内置预览浏览器打开 ${url} 并登录，插件会自动读取页面里的登录凭据并交给后端校验、保存到缓存文件。无需外部 CDP；首次读取会弹出该站点的脚本授权确认，允许一次即可。`,
      longcatHint:
        'LongCat：会话 cookie（passport_token_key）是 HttpOnly，前端读不到，所以读取器在页面内调用控制台自带的 /api/v1/user-current 探针并取其 token。若仍失败，可在浏览器 DevTools → Network 里从控制台请求的 Cookie 头复制 passport_token_key，粘贴到上方手动保存。',
      usageApiError: err => `用量接口: ${err}`
    },
    page: {
      title: label => `${label} 用量`,
      updated: when => `更新于 ${when}`,
      refreshing: '刷新中…',
      refresh: '立即刷新',
      provider: '服务商',
      model: '模型',
      balance: '余额',
      today: '今日',
      last7: '近7日',
      dailyTitle: '近7日每日用量',
      interval: '刷新间隔'
    },
    settings: {
      defaultProvider: '默认服务商',
      displayModel: '展示模型',
      auto: '自动',
      autoHighest: '自动（近7日用量最高）',
      refreshRate: '刷新频率',
      sec30: '30 秒',
      min1: '1 分钟（默认）',
      min2: '2 分钟',
      min5: '5 分钟',
      hint: 'Token 更新 / 登录：回到聊天视图，点状态栏 LLM Usage 条目 →「打开登录页 / 更新 Token」。也可在详情页手动粘贴 Token。'
    },
    nav: { label: '模型用量' },
    palette: {
      open: 'LLM Usage: 打开用量详情',
      refresh: 'LLM Usage: 立即刷新',
      login: 'LLM Usage: 打开当前服务商登录页'
    },
    errors: {
      noApiKey: '未配置凭据 — 需设置该服务商的 API/Admin Key',
      noToken: '没有 Web Token — 请通过登录页登录',
      noLogin: '未登录 Nous Portal（hermes login）',
      tokenInvalid: 'Token 无效或已过期 — 打开登录页重新获取'
    }
  }
}

let pluginCtx = null

function lookupMessage(bundle, key) {
  return String(key)
    .split('.')
    .reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), bundle)
}

/** Module-level translator (handlers / notifications); React components use usePluginI18n. */
function tr(key, ...args) {
  if (pluginCtx && pluginCtx.i18n && typeof pluginCtx.i18n.t === 'function') {
    const out = pluginCtx.i18n.t(key, ...args)
    if (out !== key) return out
  }
  const fallback = lookupMessage(MESSAGES.en, key)
  if (typeof fallback === 'function') return String(fallback(...args))
  return fallback === undefined ? key : String(fallback)
}

// Fallback provider list if the backend has not answered yet.
const FALLBACK_PROVIDERS = [
  { id: 'deepseek', label: 'DeepSeek', short: 'DS', auth: 'web', login_url: 'https://platform.deepseek.com/usage', supports_cost: true, env: 'DEEPSEEK_API_KEY' },
  { id: 'longcat', label: 'LongCat', short: 'LC', auth: 'web', login_url: 'https://longcat.chat/platform/usage', supports_cost: false, env: null },
  { id: 'bigmodel', label: 'BigModel', short: 'GLM', auth: 'web', login_url: 'https://open.bigmodel.cn/finance-center/finance/overview', supports_cost: false, env: null },
  { id: 'dashscope', label: 'Aliyun DashScope', short: 'Ali', auth: 'access_key', login_url: 'https://bailian.console.aliyun.com/', supports_cost: false, env: 'ALIBABA_CLOUD_ACCESS_KEY_ID', env2: 'ALIBABA_CLOUD_ACCESS_KEY_SECRET' },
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
  // LongCat's session cookie (passport_token_key) is HttpOnly, so document.cookie
  // cannot see it. The platform's own auth probe /api/v1/user-current returns a
  // JS-readable session token (data.token) for the signed-in page; the cookie
  // fallback stays for setups where the cookie is readable.
  longcat:
    "(async () => { try { if (!/longcat\\.(chat|ai)$/i.test(location.hostname)) return ''; const r = await fetch('/api/v1/user-current?includeAccountInfo=true', { credentials: 'include', cache: 'no-store', headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' } }); if (r.ok) { const j = await r.json(); const d = (j && (j.data || j.result)) || {}; for (const t of [d.token, d.accountInfo && d.accountInfo.token]) { if (typeof t === 'string' && t.length >= 16 && t.length < 4096) return t; } } } catch (e) {} try { const m = document.cookie.match(/(?:^|;\\s*)passport_token_key=([^;]+)/); if (m) return decodeURIComponent(m[1]); } catch (e) {} return ''; })()"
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
function balanceView(balance, t) {
  if (!balance) return { main: '—', detail: '', short: '—' }
  const info = Array.isArray(balance.infos) && balance.infos.length ? balance.infos[0] : null
  if (info) {
    const cur = info.currency || 'CNY'
    const parts = [t('balance.topupGranted', fmtMoney(info.topped_up, cur), fmtMoney(info.granted, cur))]
    const coupons = balance.coupons
    if (coupons && coupons.total !== null && coupons.total !== undefined) {
      parts.push(t('balance.coupons', fmtMoney(coupons.total, cur), coupons.count || 0))
    }
    return {
      main: fmtMoney(info.total, cur),
      detail: parts.join(' · '),
      short: fmtMoney(info.total, cur)
    }
  }
  const tokens = balance.tokens
  if (tokens && (tokens.remaining !== null || tokens.total !== null)) {
    const parts = []
    if (tokens.free) {
      parts.push(t('balance.freeQuota', fmtTokens(tokens.free.remaining), fmtTokens(tokens.free.total)))
    }
    if (tokens.pack) {
      parts.push(t('balance.packQuota', fmtTokens(tokens.pack.remaining), fmtTokens(tokens.pack.total)))
    }
    if (tokens.total) parts.push(t('balance.total', fmtTokens(tokens.total)))
    else if (tokens.source) parts.push(String(tokens.source))
    if (tokens.free) parts.push(t('balance.resetDaily'))
    if (tokens.expire) parts.push(t('balance.expire', String(tokens.expire).slice(0, 16)))
    if (tokens.daily_avg) parts.push(t('balance.dailyAvg', fmtTokens(tokens.daily_avg)))
    if (tokens.exhausted_days !== null && tokens.exhausted_days !== undefined) {
      parts.push(t('balance.exhaustedDays', tokens.exhausted_days))
    }
    return {
      main: t('balance.remaining', fmtTokens(tokens.remaining)),
      detail: parts.join(' · '),
      short: t('balance.remainingShort', fmtTokens(tokens.remaining))
    }
  }
  return { main: '—', detail: '', short: '—' }
}

/** Localize the backend's machine-ish error codes (`no_api_key`, `token_invalid: ...`). */
function errText(t, raw) {
  const s = String(raw || '')
  if (!s) return '—'
  if (s === 'no_api_key') return t('errors.noApiKey')
  if (s === 'no_token') return t('errors.noToken')
  if (s === 'no_login') return t('errors.noLogin')
  if (s.startsWith('token_invalid')) {
    const detail = s.includes(':') ? s.slice(s.indexOf(':') + 1).trim() : ''
    return detail ? `${t('errors.tokenInvalid')} (${detail})` : t('errors.tokenInvalid')
  }
  return s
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
      host.notifyError(err, tr('notify.refreshFailed'))
      return null
    }
  }, [ctx, qc, provider, model])
}

// -- token helpers ----------------------------------------------------------------

function openProviderLogin(providerId, loginUrl) {
  if (!loginUrl) return false
  try {
    openPreview({ kind: 'url', label: tr('preview.loginLabel', providerId), source: loginUrl, url: loginUrl })
    return true
  } catch (err) {
    host.notifyError(err, tr('notify.openLoginFailed'))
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
  return { ok: false, error: (res && res.error) || tr('common.unknownError') }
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
          host.notify({ kind: 'success', message: tr('notify.tokenUpdated', meta.label) })
        } else {
          stopLoginWatch()
          host.notify({ kind: 'error', message: tr('notify.tokenInvalid', saved.error) })
        }
      }
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err)
      // Consent refused / origin changed: stop. Transient "no page" keeps waiting.
      if (/not allowed|refused|origin|undeclared/i.test(msg)) {
        stopLoginWatch()
        host.notify({ kind: 'warning', message: tr('notify.readRejected', msg) })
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
          message: read.reason === 'no_preview' ? tr('read.noPreview') : tr('read.noToken')
        })
        return
      }
      const saved = await postToken(ctx, qc, providerId, read.token)
      if (saved.ok) host.notify({ kind: 'success', message: tr('notify.tokenSaved', meta.label) })
      else host.notify({ kind: 'error', message: tr('notify.tokenInvalid', saved.error) })
    } catch (err) {
      host.notifyError(err, tr('notify.readFailed'))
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
  const t = usePluginI18n(ID)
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

  const bv = balanceView(balance, t)
  const cur = data?.currency || currencyOf(balance)
  const todayView = usageParts(today, cur)
  const last7View = usageParts(last7, cur)

  const tooltip = failed
    ? t('chip.unavailable')
    : data
      ? t('chip.tooltip', activeMeta.label, model, todayView.main, last7View.main, bv.main)
      : 'LLM Usage'

  const chipChildren = failed
    ? [jsx('span', { style: MUTED, children: `${activeMeta.short} n/a` }, 'n/a')]
    : [
        jsx('span', { style: MUTED, children: activeMeta.short }, 'tag'),
        model
          ? jsx('span', { style: { ...SECONDARY, maxWidth: '7rem', overflow: 'hidden', textOverflow: 'ellipsis' }, children: modelShort(model) }, 'model')
          : null,
        jsx('span', { style: TERTIARY, children: t('chip.today', todayView.main) }, 'today'),
        jsx('span', { style: SECONDARY, children: t('chip.balance', bv.short || bv.main) }, 'bal')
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
    menu.push(jsx(DropdownMenuItem, { onSelect: e => e.preventDefault(), children: jsx('span', { style: MUTED, children: t('menu.backendDown') }) }, 'failed'))
  } else if (!data) {
    menu.push(jsx(DropdownMenuItem, { onSelect: e => e.preventDefault(), children: jsx('span', { style: MUTED, children: t('common.loading') }) }, 'loading'))
  } else {
    menu.push(
      jsx(
        DropdownMenuItem,
        {
          onSelect: e => e.preventDefault(),
          children: jsxs('div', {
            className: 'flex w-full items-center justify-between gap-4',
            children: [
              jsx('span', { style: TERTIARY, children: t('menu.today') }, 'k'),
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
              jsx('span', { style: TERTIARY, children: t('menu.last7') }, 'k'),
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
              jsx('span', { style: TERTIARY, children: t('menu.balance') }, 'k'),
              jsx('span', {
                style: SECONDARY,
                children: bv.main !== '—' ? (bv.detail ? `${bv.main}（${bv.detail}）` : bv.main) : (balErr ? errText(t, balErr) : '—')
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
            children: jsx('span', { style: { color: 'var(--ui-accent)' }, children: t('menu.tokenWarn') })
          },
          'token-warn'
        )
      )
    }
    if (data.updated_at) {
      menu.push(
        jsx(DropdownMenuItem, { onSelect: e => e.preventDefault(), children: jsx('span', { style: { ...MUTED, fontSize: '10px' }, children: t('menu.updatedAt', fmtUpdated(data.updated_at), cfg.refreshSeconds) }) }, 'updated')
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
                ? jsx('span', { style: { ...MUTED, fontSize: '10px' }, children: t('menu.notConfigured') }, 'cfg')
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
      children: t('menu.interval', cfg.refreshSeconds, REFRESH_OPTIONS[(REFRESH_OPTIONS.indexOf(Number(cfg.refreshSeconds)) + 1) % REFRESH_OPTIONS.length])
    }, 'interval')
  )
  menu.push(
    jsx(DropdownMenuItem, {
      onSelect: () => {
        void refreshFresh()
      },
      children: t('menu.refreshNow')
    }, 'refresh')
  )
  if (isWeb) {
    menu.push(
      jsx(DropdownMenuItem, {
        onSelect: () => {
          if (openProviderLogin(activeMeta.label, loginUrl)) {
            startLoginWatch(ctx, qc, data?.provider || cfg.provider)
            host.notify({ kind: 'info', message: tr('notify.loginOpened', activeMeta.label) })
          }
        },
        children: t('menu.openLogin', activeMeta.label)
      }, 'login')
    )
    menu.push(
      jsx(DropdownMenuItem, {
        onSelect: () => manualReadToken(ctx, qc, data?.provider || cfg.provider),
        children: t('menu.readPageToken')
      }, 'read-token')
    )
  } else {
    const credLabel =
      activeMeta.auth === 'oauth'
        ? t('menu.credOauth')
        : activeMeta.auth === 'admin'
          ? t('menu.credAdmin', activeMeta.env || '—')
          : t('menu.credApiKey', activeMeta.env || '—')
    menu.push(
      jsx(DropdownMenuItem, {
        onSelect: e => e.preventDefault(),
        children: jsx('span', { style: MUTED, children: t('menu.credUsing', activeMeta.label, credLabel) })
      }, 'api-key')
    )
  }
  menu.push(
    jsx(DropdownMenuItem, {
      onSelect: () => host.navigate(ROUTE),
      children: t('menu.openDetail')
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
  const t = usePluginI18n(ID)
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
          children: p.configured === false ? t('providers.notConfigured', p.label) : p.label
        },
        p.id
      )
    )
  })
}

function ModelButtons({ ctx, data, cfg }) {
  const t = usePluginI18n(ID)
  const models = Array.isArray(data?.models) ? data.models : []
  const active = data?.model || cfg.model || ''
  if (models.length === 0) return jsx('span', { style: TERTIARY, children: t('models.nonePerModel') })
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
  const t = usePluginI18n(ID)
  const days = Array.isArray(last7?.days) ? last7.days : []
  if (days.length === 0) return jsx('div', { style: MUTED, children: t('common.noData') })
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
  const t = usePluginI18n(ID)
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
          host.notify({ kind: 'success', message: tr('notify.tokenSaved', meta.label) })
          setManual('')
        } else {
          host.notify({ kind: 'error', message: tr('notify.tokenInvalid', res.error) })
        }
      } catch (err) {
        host.notifyError(err, tr('notify.saveFailed'))
      } finally {
        setSaving(false)
      }
    })()
  }

  if (!isWeb) {
    const isOauth = meta.auth === 'oauth'
    const isAdmin = meta.auth === 'admin'
    const isAccessKey = meta.auth === 'access_key'
    const envName = meta.env || ''
    const envName2 = meta.env2 || ''
    const present = !!(token && token.present)
    const kindLabel = isOauth
      ? t('token.kindAccount')
      : isAccessKey
        ? t('token.kindAccessKey')
        : isAdmin
          ? 'Admin Key'
          : 'API Key'
    const statusText = isOauth
      ? present
        ? t('token.loggedIn')
        : t('token.notLoggedIn')
      : present
        ? t('token.configured')
        : t('token.notConfigured')
    const extra = meta.id === 'openrouter' ? t('token.orExtra') : ''
    const hint = isOauth
      ? t('token.hintOauth')
      : isAccessKey
        ? t('token.akHint', envName, envName2)
        : present
          ? t('token.hintConfigured', envName || kindLabel, extra)
          : t('token.hintMissing', envName, meta.id === 'openrouter' ? t('token.orKey') : '')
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
      jsx('span', { style: TERTIARY, children: t('token.label', meta.label) }, 'k'),
      jsx('span', {
        style: tokenBad ? { color: 'var(--ui-accent)' } : SECONDARY,
        children: tokenBad
          ? t('token.statusInvalid')
          : token && token.valid
            ? t('token.statusValid')
            : token && token.present
              ? t('token.statusUnverified')
              : t('token.statusUnset')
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
              message: tr('notify.pageOpenedRight', meta.label)
            })
          }
        },
        children: t('token.openLoginBtn', meta.label)
      }, 'login'),
      jsx('button', { type: 'button', style: BTN_STYLE, onClick: () => manualReadToken(ctx, qc, providerId), children: t('token.readPageToken') }, 'read')
    ] }, 'actions'),
    jsxs('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }, children: [
      jsx('input', {
        type: 'password',
        style: inputStyle,
        placeholder: t('token.pastePlaceholder'),
        value: manual,
        onChange: e => setManual(e.target.value)
      }, 'input'),
      jsx('button', { type: 'button', style: BTN_STYLE, disabled: saving || !manual.trim(), onClick: saveManual, children: saving ? t('token.validating') : t('token.save') }, 'save')
    ] }, 'manual'),
    jsx('div', {
      style: { ...TERTIARY, fontSize: '11px', lineHeight: 1.6 },
      children: t('token.loginHint', loginUrl || meta.login_url || '')
    }, 'hint'),
    providerId === 'longcat'
      ? jsx('div', { style: { ...TERTIARY, fontSize: '11px', lineHeight: 1.6 }, children: t('token.longcatHint') }, 'lchint')
      : null,
    data?.errors?.usage ? jsx('div', { style: { ...TERTIARY, fontSize: '11px' }, children: t('token.usageApiError', errText(t, data.errors.usage)) }, 'err') : null
  ] })
}

function LlmPage({ ctx }) {
  const t = usePluginI18n(ID)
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
  const bv = balanceView(balance, t)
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
          jsx('h2', { style: { fontSize: '16px', fontWeight: 600, margin: 0 }, children: t('page.title', meta.label) }, 'title'),
          jsx('span', { style: { ...TERTIARY, fontSize: '11px' }, children: data?.updated_at ? t('page.updated', fmtUpdated(data.updated_at)) : '' }, 'upd'),
          jsx('span', { style: { flex: '1 1 auto' } }, 'spacer'),
          jsx('button', { type: 'button', style: BTN_STYLE, onClick: onRefresh, disabled: busy, children: busy ? t('page.refreshing') : t('page.refresh') }, 'refresh')
        ]
      }, 'header'),

      failed
        ? jsx('div', { style: { ...CARD_STYLE, color: 'var(--ui-accent)' }, children: t('common.backendDown') }, 'failed')
        : null,

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: t('page.provider') }, 'k'),
        jsx(ProviderButtons, { ctx, data, cfg }, 'btns')
      ] }, 'providers'),

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: t('page.model') }, 'k'),
        jsx(ModelButtons, { ctx, data, cfg }, 'btns')
      ] }, 'models'),

      jsxs('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }, children: [
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: t('page.balance') }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: bv.main }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: bv.main !== '—' ? (bv.detail || '—') : (data?.errors && data.errors.balance ? errText(t, data.errors.balance) : '—') }, 'd')
        ] }, 'bal'),
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: t('page.today') }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: todayView.main }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: todayView.sub || '—' }, 'd')
        ] }, 'today'),
        jsxs('div', { style: CARD_STYLE, children: [
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '6px' }, children: t('page.last7') }, 't'),
          jsx('div', { style: { fontSize: '22px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }, children: last7View.main }, 'v'),
          jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginTop: '6px' }, children: last7 ? `${last7.start} ~ ${last7.end}${last7View.sub ? ` · ${last7View.sub}` : ''}` : '—' }, 'd')
        ] }, 'last7')
      ] }, 'cards'),

      jsxs('div', { style: CARD_STYLE, children: [
        jsx('div', { style: { ...TERTIARY, fontSize: '11px', marginBottom: '8px' }, children: t('page.dailyTitle') }, 't'),
        jsx(DailyBars, { last7, currency: cur }, 'bars')
      ] }, 'daily'),

      jsxs('div', { style: { ...CARD_STYLE, display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }, children: [
        jsx('span', { style: TERTIARY, children: t('page.interval') }, 'k'),
        jsx(IntervalButtons, { ctx, cfg }, 'btns')
      ] }, 'interval'),

      jsx(TokenPanel, { ctx, qc, data, cfg }, 'token')
    ]
  })
}

// -- settings page ------------------------------------------------------------------

function LlmSettings({ ctx }) {
  const t = usePluginI18n(ID)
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
        jsx('div', { style: labelStyle, children: t('settings.defaultProvider') }, 'l'),
        jsx('select', {
          style: selectStyle,
          value: cfg.provider,
          onChange: e => updateConfig(ctx, { provider: e.target.value }),
          children: providers.map(p => jsx('option', { value: p.id, children: p.configured === false ? t('providers.notConfiguredCred', p.label) : p.label }, p.id))
        }, 's')
      ] }, 'provider'),
      jsxs('div', { children: [
        jsx('div', { style: labelStyle, children: t('settings.displayModel') }, 'l'),
        jsx('select', {
          style: selectStyle,
          value: cfg.model,
          onChange: e => updateConfig(ctx, { model: e.target.value }),
          children: [
            jsx('option', { value: '', children: models.length ? t('settings.autoHighest') : t('settings.auto') }, 'auto'),
            ...models.map(m => jsx('option', { value: m, children: m }, m))
          ]
        }, 's')
      ] }, 'model'),
      jsxs('div', { children: [
        jsx('div', { style: labelStyle, children: t('settings.refreshRate') }, 'l'),
        jsx('select', {
          style: selectStyle,
          value: String(cfg.refreshSeconds),
          onChange: e => updateConfig(ctx, { refreshSeconds: Number(e.target.value) }),
          children: [
            jsx('option', { value: '30', children: t('settings.sec30') }, '30'),
            jsx('option', { value: '60', children: t('settings.min1') }, '60'),
            jsx('option', { value: '120', children: t('settings.min2') }, '120'),
            jsx('option', { value: '300', children: t('settings.min5') }, '300')
          ]
        }, 's')
      ] }, 'interval'),
      jsx('div', { style: { ...TERTIARY, fontSize: '11px', lineHeight: 1.6 }, children: t('settings.hint') }, 'hint')
    ]
  })
}

// -- plugin contract ----------------------------------------------------------------

export default {
  id: ID, // must match the folder name
  name: 'LLM Usage',
  capabilities: ['preview.executeJavaScript'],
  register(ctx) {
    pluginCtx = ctx
    // Register our own locale bundles (en + zh; other app locales fall back to en).
    try {
      ctx.i18n.register(MESSAGES)
    } catch {
      // older builds without plugin i18n: `tr()`/`t()` fall back to the en bundle
    }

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
      // Registered as a declarative StatusbarItem (data) rather than a bare
      // render contribution: panes.tsx's render branch only forwards
      // {id, render} and would drop `toggleLabel`. With toggleLabel set, the
      // app's status-bar right-click menu lists this chip with a show/hide
      // checkbox (preference stored by the app in $statusbarHiddenIds). The
      // item id must match the scoped contribution id (pluginId:contributionId).
      data: {
        id: `${ID}:chip`,
        render: () => jsx(UsageChip, { ctx }),
        toggleLabel: tr('chip.toggleLabel')
      }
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
      data: { path: ROUTE, label: tr('nav.label'), codicon: 'graph' }
    })

    ctx.register({
      id: 'palette-open',
      area: PALETTE_AREA,
      data: {
        id: 'llm-usage.open',
        label: tr('palette.open'),
        keywords: ['llm', 'usage', 'balance', '用量', '余额', 'deepseek', 'longcat', 'bigmodel', 'mimo', 'nous', 'openrouter', 'moonshot', 'kimi', 'siliconflow', 'openai', 'anthropic', 'claude'],
        run: () => host.navigate(ROUTE)
      }
    })

    ctx.register({
      id: 'palette-refresh',
      area: PALETTE_AREA,
      data: {
        id: 'llm-usage.refresh',
        label: tr('palette.refresh'),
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
        label: tr('palette.login'),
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
