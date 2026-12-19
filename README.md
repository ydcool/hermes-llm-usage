# hermes-llm-usage

[English](README.md) | [简体中文](README.zh-CN.md)

Hermes Desktop plugin (`id: llm-usage`) that shows **LLM provider usage and balance** in the
status bar — today / last 7 days, one-click provider and model switching, configurable refresh
interval. Web tokens are updated by signing in inside Hermes' own preview browser
(`ctx.preview.executeJavaScript`); no external CDP, no browser profile reads, no telemetry.

> Requirements: Hermes Agent `>= 1.0.4` (gateway + desktop with the plugin SDK's `statusBar`,
> `routes`, `preview.executeJavaScript` and `i18n` surfaces). The UI ships English and
> Simplified Chinese strings; other app locales fall back to English.

![detail page](docs/screenshot.png)

Right-click the status bar to toggle the chip ("Model usage"):

![status bar menu](docs/screenshot-menu.png)

## Supported providers

| Provider | Credential | Usage | Balance | Limits |
|---|---|---|---|---|
| **DeepSeek** | Platform web token (`~/.cache/ds-web-token`) | per model: cost + tokens + requests (billing basis) | `DEEPSEEK_API_KEY` → `api.deepseek.com/user/balance` (topped-up / granted) | Model list reflects the account's usage records |
| **LongCat** | session token via in-page `/api/v1/user-current` probe (`data.token`), saved to `~/.cache/longcat-passport-token`; `passport_token_key` cookie is HttpOnly (manual paste fallback) | account-level tokens, last 7 days (**no per-model split**) | daily free model quota (`/api/pay/commercial/free-model/access`) + token packs: remaining / total / expiry, combined | — |
| **BigModel (Zhipu)** | console `bigmodel_token` (`~/.cache/z-web-token`) | per model: tokens + calls | resource packs: remaining tokens (no cash-balance API) | usage endpoint `/api/monitor/usage/*` requires a Coding Plan account |
| **Aliyun DashScope (百炼)** | RAM AccessKey pair `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET` (read-only BSS) | — (the `sk-` API key has no usage/billing API) | BSS `QueryAccountBalance`: available / cash / credit; `QueryCashCoupons`: available coupons | a DashScope `sk-` key cannot query any balance; only an Aliyun AccessKey with `bss:DescribeAcccount` + `bss:DescribeCoupons` can |
| **MiMo (Xiaomi)** | `XIAOMI_API_KEY` | per model: cost + tokens + requests (official OpenAPI) | `api.xiaomimimo.com/v1/platform/balance` | official API only keeps recent usage; shows 0 when there is none |
| **Nous Portal (Hermes platform)** | reuses Hermes' own Nous OAuth sign-in (`hermes login`); the plugin never stores the token | — (the account API only exposes credit snapshots) | `paid_service_access` from `/api/oauth/account` (USD: total usable / subscription / purchased) | requires a signed-in Nous Portal account (anonymous/free tier not usable) |
| **OpenRouter** | `OPENROUTER_API_KEY`; optional `OPENROUTER_MANAGEMENT_KEY` | management key: `/api/v1/activity` per-day per-model (USD + tokens + requests); plain key: `usage_daily` from `/api/v1/key` | management key `/api/v1/credits` (remaining = credits − usage); plain key falls back to `/api/v1/key` `limit_remaining` | a plain key only exposes today's cost, no per-day/per-model detail |
| **Moonshot / Kimi** | `MOONSHOT_API_KEY` | — | `/v1/users/me/balance` (`.cn`=CNY / `.ai`=USD, picked automatically) | no public per-day usage API |
| **SiliconFlow** | `SILICONFLOW_API_KEY` | — | `/v1/user/info` (`.cn`=CNY / `.com`=USD, picked automatically) | no public per-day usage API |
| **OpenAI** | `OPENAI_ADMIN_KEY` (Admin Key, `sk-admin-…`) | `/v1/organization/costs` per-day USD cost (no tokens) | — (no prepaid balance API) | needs an organization Admin Key |
| **Anthropic** | `ANTHROPIC_ADMIN_KEY` (`sk-ant-admin-…`) | `/v1/organizations/cost_report` per-day USD cost (`amount` is in cents) | — (no prepaid balance API) | needs an organization Admin Key |

## Features

| Surface | What you get |
|---|---|
| Status-bar chip | `<provider> [model] Today <usage> Left <balance>`; hover for the full summary (today / 7 days / balance); **right-click the status bar to show/hide it** (checkbox "Model usage" in the app's status-bar menu) |
| Chip menu | Today / Last 7 days / Balance rows, **one-click provider switch**, model switch (`✓` current), refresh interval cycle (30/60/120/300 s), refresh now, open current provider login page, read page token, open details page |
| Details page `/llm-usage` | provider buttons, model buttons, balance / today / 7-day cards, 7-day daily bar chart, refresh interval, token status + login / read / manual paste |
| Settings page | Settings → Plugins → LLM Usage: default provider, displayed model, refresh rate (default 60 s) |
| Backend `plugin_api.py` | `GET /summary?provider=&model=&fresh=1`, `GET /token?provider=&fresh=1`, `POST /token {provider, token}` |

## Install

### One-click install link (Hermes Desktop)

```html
<a href="hermes://plugin/install?repo=ydcool/hermes-llm-usage&enable=1">Install in Hermes</a>
```

### Manual install (WSL / remote gateway + desktop app)

```bash
# 1) agent half: on the WSL / Linux host that runs the gateway
git clone https://github.com/ydcool/hermes-llm-usage.git ~/.hermes/plugins/llm-usage
hermes plugins enable llm-usage

# 2) desktop half: the desktop app copies it itself for a unified package; for a hand-installed
#    desktop-only copy put desktop/plugin.js under the desktop plugins dir (<id>/plugin.js)
```

The desktop half hot-reloads within seconds of saving; if it does not show up, press `⌘K` →
**Reload desktop plugins**. Editing backend code (`plugin_api.py`) requires restarting the
dashboard/gateway process that hosts the plugin API.

## Configuration

### API keys (declared in `plugin.yaml` → `optional_env`, `secret: true`)

All read through Hermes' secret scope (`agent.secret_scope.get_secret`, falling back to the process
environment):

- **DEEPSEEK_API_KEY** — DeepSeek balance; without it only the balance cell is empty.
- **XIAOMI_API_KEY** — MiMo usage and balance.
- **OPENROUTER_API_KEY** — OpenRouter today's cost and key limit.
- **OPENROUTER_MANAGEMENT_KEY** (optional) — OpenRouter account credits (`/credits`) and
  per-day / per-model activity (`/activity`).
- **MOONSHOT_API_KEY** — Moonshot / Kimi balance (`.cn` and `.ai` keys are not interchangeable; the
  plugin tries `.cn` first, then `.ai`).
- **SILICONFLOW_API_KEY** — SiliconFlow balance (`.cn` / `.com` picked automatically).
- **OPENAI_ADMIN_KEY** — OpenAI organization per-day cost (Admin Key).
- **ANTHROPIC_ADMIN_KEY** — Anthropic organization per-day cost (Admin Key).

Nous Portal (Hermes platform) does not use an API key: the plugin reuses Hermes' own Nous sign-in
(`hermes login` / `/login`) and never reads or stores its token.

### Web tokens (DeepSeek / LongCat / BigModel)

1. Open the chip menu → "Open `<provider>` login page / update token" (or the details page button).
2. The plugin opens the provider console in the app's built-in preview browser
   (`persist:hermes-preview` partition, so the login persists).
3. Sign in.
4. The plugin reads the page credential via the declared `preview.executeJavaScript` capability
   (the first read asks for a per-origin script permission — allow once): DeepSeek reads
   `localStorage.userToken`, BigModel reads cookie `bigmodel_token`, LongCat calls the console's
   own `/api/v1/user-current` probe inside the signed-in page and takes `data.token` (its
   `passport_token_key` cookie is HttpOnly and invisible to `document.cookie`; the cookie regex
   stays as a fallback). It POSTs the token to the backend, which validates it and saves it with
   mode `0600` to a cache file.
5. If the page credential is an HttpOnly cookie the script cannot read, use "paste a token
   manually" on the details page.
6. Aliyun DashScope does not use a page token: set the RAM AccessKey pair
   (`ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET`) in Hermes' `.env`.
   DashScope's own `sk-` API key has no balance or usage endpoint.

Storage: provider / model / refresh interval live in the plugin's `ctx.storage`. Web tokens live in
`~/.cache/{ds-web-token,longcat-passport-token,z-web-token}` and can be overridden with
`DS_WEB_TOKEN` / `DS_WEB_TOKEN_FILE`, `LONGCAT_TOKEN` / `LONGCAT_TOKEN_FILE`,
`Z_WEB_TOKEN` / `Z_WEB_TOKEN_FILE`.

## Backend API contract

Three routes, fixed schema (empty fields stay `null` / `[]`):

```jsonc
// GET /summary?provider=deepseek&model=&fresh=1
{
  "ok": true,
  "provider": "deepseek",            // unknown provider falls back to deepseek
  "label": "DeepSeek", "short": "DS", "auth": "web",   // auth: "web" | "api_key" | "admin" | "oauth"
  "login_url": "https://platform.deepseek.com/usage",
  "supports_cost": true,
  "model": "deepseek-flash", "models": ["deepseek-flash", "..."],  // sorted by tokens desc
  "providers": [{"id": "...", "label": "...", "short": "...", "auth": "...", "env": "...",
                 "login_url": "...", "supports_cost": true, "configured": true}],
  "balance": { "available": true, "infos": [{"currency": "CNY", "total": 0,
                 "topped_up": 0, "granted": 0}], "tokens": null },
  // LongCat / BigModel: balance = {"available": null, "infos": [], "tokens": {...}}
  "today": {"date": "YYYY-MM-DD", "cost": 0.1, "tokens": 1000, "requests": 10},
  "last7": {"start": "YYYY-MM-DD", "end": "YYYY-MM-DD", "cost": 1.2,
            "tokens": 12000, "requests": 120, "days": [{"date": "...", "cost": ...}]},
  "currency": "CNY",                 // null when the provider reports no cost
  "token": {"present": true, "valid": true, "auth": "web"},
  "errors": {"usage": "token_invalid: ...", "balance": "no_api_key"},
  "updated_at": "YYYY-MM-DDTHH:MM:SS"
}
```

- Error codes: missing/expired credentials are `token_invalid` / `no_token` / `no_api_key` /
  `no_login`; upstream failures are free text. The frontend localizes the known codes and never
  parses upstream payloads.
- `GET /token?provider=` → `{present, valid, auth[, error]}`.
- `POST /token {provider, token}` → `{ok[, error]}` (web credentials only; length ≥ 16, single line;
  validated before saving).
- Backend in-memory cache: 25 s TTL, `fresh=1` bypasses it. Nothing is logged.

## Layout

```
hermes-llm-usage/
├── plugin.yaml              # manifest (id / version / optional_env)
├── __init__.py              # agent-half entrypoint (registers no agent capabilities)
├── dashboard/
│   ├── manifest.json        # dashboard manifest {name, label, version, api}
│   └── plugin_api.py        # FastAPI router + 10 provider adapters + registry
├── desktop/
│   └── plugin.js            # Hermes Desktop plugin (status bar / route / settings / i18n en+zh)
├── docs/screenshot.png      # README screenshot
├── README.md                # this file
├── README.zh-CN.md          # Chinese README
├── CHANGELOG.md
└── AGENTS.md                # contributor / AI-agent conventions, i18n rules, catalog checklist
```

## Development

```bash
hermes plugins validate . --install-deps                   # same gate catalog CI runs (must be warning-free)
node scripts/check-i18n.mjs                                # en/zh key sets match + no hard-coded UI strings outside MESSAGES
python3 -m py_compile dashboard/plugin_api.py
cp desktop/plugin.js /tmp/chk.mjs && node --check /tmp/chk.mjs
```

- **i18n**: every user-visible string lives in the `MESSAGES` bundles at the top of
  `desktop/plugin.js` (`en` + `zh`). Components read `usePluginI18n('llm-usage')`; module-level
  helpers use `tr()`. Keep both bundles in sync; unknown locales fall back to English.
- Adding a provider: follow the repository's contributor checklist (registry entry with `auth`/`env`, adapter,
  `optional_env`, `FALLBACK_PROVIDERS`, README matrix + disclosure), then verify in Hermes Desktop.
- Details-page padding must use `var(--portal-page-top, 3rem)` so the top-right control never sits
  under the window buttons.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No chip in the status bar | Run `hermes plugins validate .`; confirm the plugin is enabled under Settings → Plugins |
| Details page says the token is invalid | Open the login page, sign in, "Read page token", or paste the token manually |
| LongCat token not found | The reader needs the preview tab signed in at `longcat.chat` (focus it, then "Read page token"). It fetches `data.token` from `/api/v1/user-current` because `passport_token_key` is HttpOnly; if the returned token is rejected, copy `passport_token_key` from a console request's Cookie header and paste it manually |
| DashScope shows not configured | Set both `ALIBABA_CLOUD_ACCESS_KEY_ID` and `ALIBABA_CLOUD_ACCESS_KEY_SECRET` (RAM user with `AliyunBSSReadOnlyAccess`); a DashScope `sk-` key cannot query balance |
| BigModel usage empty | `/api/monitor/usage/*` needs a Coding Plan account; balance only covers resource packs |
| MiMo shows 0 | The official OpenAPI only keeps recent usage; balance comes from `platform/balance` |
| Nous Portal shows not signed in | Sign in to Nous Portal through Hermes (`hermes login` / `/login`); the plugin only reuses that session |
| OpenRouter shows today's cost only | A plain API key cannot read `/activity` or `/credits`; set `OPENROUTER_MANAGEMENT_KEY` |
| Backend changes not visible | The dashboard/gateway process cached the old module; restart it |
| `plugin.js` changes not visible | Reload desktop plugins (`⌘K` → Reload desktop plugins) or rebuild the plugin folder |

## Privacy & network disclosure

- Third-party hosts contacted (only for the currently selected provider; no telemetry; no shell):

  | Host | Purpose |
  |---|---|
  | `api.deepseek.com` | DeepSeek balance (API key) |
  | `platform.deepseek.com` | DeepSeek usage (web token) |
  | `longcat.chat` | LongCat usage and token packs (cookie) |
  | `open.bigmodel.cn` | BigModel usage and resource packs (web token) |
  | `api.xiaomimimo.com` | MiMo usage and balance (API key) |
  | `portal.nousresearch.com` | Nous Portal account credits (reuses Hermes' own sign-in) |
  | `openrouter.ai` | OpenRouter credits / key / activity (API key / management key) |
  | `api.moonshot.cn` / `api.moonshot.ai` | Moonshot / Kimi balance (API key) |
  | `api.siliconflow.cn` / `api.siliconflow.com` | SiliconFlow balance (API key) |
  | `api.openai.com` | OpenAI organization cost report (Admin key) |
  | `api.anthropic.com` | Anthropic organization cost report (Admin key) |

- Credentials: API/Admin keys come through Hermes' secret scope (`agent.secret_scope.get_secret`).
  Web tokens are read from the preview browser page after you sign in (SDK
  `preview.executeJavaScript`, per-origin consent) and stored in the plugin's own cache files under
  `~/.cache/` with mode `0600`. The Nous Portal token is never read or stored by this plugin —
  Hermes makes the Portal request through `hermes_cli.auth` public helpers and the plugin only sees
  the account JSON.
- Files: the plugin writes only its config in `ctx.storage` and the three token cache files above.
  It reads no `.env`, `auth.json`, browser profile or other CLI's token store.
- No tools, hooks, middleware, shell commands, subprocesses, background processes besides
  React Query polling and the login watch timer, or self-updater.

## License

MIT
