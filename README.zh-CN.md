# hermes-llm-usage

[English](README.md) | 简体中文

Hermes Desktop 插件（id: `llm-usage`）：在状态栏显示多家 **LLM 服务商** 的用量（当日 / 近 7 日）与余额，服务商 / 模型一键切换，刷新间隔可配；Web Token 通过 Hermes 内置预览浏览器登录更新，**不依赖外部 CDP**。界面文案内置英文 / 简体中文（`ctx.i18n.register`，跟随应用语言，其他语言回退英文）。

> 要求：Hermes Agent `>= 1.0.4`（网关 + 桌面端均需支持插件 SDK 的 `statusBar` /
> `preview.executeJavaScript` 能力）。本仓库不含任何个人路径、账号或凭据。

![detail page](docs/screenshot.png)

右击状态栏可在显示/隐藏菜单里勾选「模型用量」：

![状态栏右键菜单](docs/screenshot-menu.png)

## 支持的服务商

| 服务商 | 鉴权 | 用量口径 | 余额口径 | 限制 |
|---|---|---|---|---|
| **DeepSeek** | 平台 Web Token（`~/.cache/ds-web-token`） | 按模型：金额 + tokens + 请求数（官方计费口径） | `DEEPSEEK_API_KEY` → `api.deepseek.com/user/balance`（充值/赠送分项） | 模型取决于账户实际用量记录 |
| **LongCat** | 页面内 `/api/v1/user-current` 探针取 `data.token`（存 `~/.cache/longcat-passport-token`）；`passport_token_key` 是 HttpOnly（可手动粘贴兜底） | 账号级 tokens（近 7 日，**无分模型**） | 每日免费模型额度（`/api/pay/commercial/free-model/access`）+ token 资源包剩余 / 总额 / 到期，合计展示 | — |
| **BigModel（智谱）** | 控制台 `bigmodel_token`（`~/.cache/z-web-token`） | 按模型 tokens + 调用次数 | 资源包剩余 tokens（无现金余额接口） | 用量接口 `/api/monitor/usage/*` 仅 Coding Plan 账号可用 |
| **Aliyun DashScope（百炼）** | RAM AccessKey 对 `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET`（只读 BSS） | —（`sk-` API Key 没有用量/账单接口） | BSS `QueryAccountBalance`（可用 / 现金 / 信控）+ `QueryCashCoupons`（可用代金券） | DashScope 的 `sk-` Key 查不到余额；需阿里云 AccessKey 且具备 `bss:DescribeAcccount` + `bss:DescribeCoupons` |
| **MiMo（小米）** | `XIAOMI_API_KEY` | 按模型：金额 + tokens + 请求数（官方 OpenAPI） | `api.xiaomimimo.com/v1/platform/balance` | 官方仅保留近期调用记录，无调用即显示 0 |
| **Nous Portal（Hermes 平台）** | 复用 Hermes 自己的 Nous OAuth 登录（`hermes login`），插件不保存令牌 | 无分日用量（Portal 账户接口只有额度快照） | `/api/oauth/account` 的 `paid_service_access`（USD：总可用 / 订阅 / 充值） | 需 Hermes 已登录 Nous Portal 账号（匿名/免费层不可用） |
| **OpenRouter** | `OPENROUTER_API_KEY`；可选 `OPENROUTER_MANAGEMENT_KEY` | 管理密钥：`/api/v1/activity` 分日分模型（USD 花费 + tokens + 请求数）；普通 key：`/api/v1/key` 的今日花费 | 管理密钥 `/api/v1/credits`（剩余 = 充值 - 已用）；普通 key 退回 `/api/v1/key` 的 `limit_remaining` | 普通 key 只能拿到今日花费，没有分日/模型明细 |
| **Moonshot / Kimi** | `MOONSHOT_API_KEY` | — | `/v1/users/me/balance`（`.cn`=CNY / `.ai`=USD；现金 + 代金券） | 无公开分日用量接口 |
| **SiliconFlow** | `SILICONFLOW_API_KEY` | — | `/v1/user/info`（`.cn`=CNY / `.com`=USD；充值 + 赠送） | 无公开分日用量接口 |
| **OpenAI** | `OPENAI_ADMIN_KEY`（Admin Key，`sk-admin-…`） | `/v1/organization/costs` 按日 USD 花费（无 tokens） | —（无预付余额接口） | 需组织 Admin Key |
| **Anthropic** | `ANTHROPIC_ADMIN_KEY`（`sk-ant-admin-…`） | `/v1/organizations/cost_report` 按日 USD 花费（`amount` 为美分） | —（无预付余额接口） | 需组织 Admin Key |

## 功能

| 位置 | 内容 |
|---|---|
| 状态栏 chip | `<服务商> [模型] 今日 <用量> 余 <余额>`；悬停看完整摘要（今日 / 近7日 / 余额）；**右击状态栏**可在应用自带的显示/隐藏菜单里用「模型用量」复选框开关 |
| chip 菜单 | 今日 / 近 7 日 / 余额摘要、**服务商一键切换**、模型切换（`✓` 当前）、刷新间隔循环（30/60/120/300s）、立即刷新、打开当前服务商登录页、读取页面 Token、打开详情页 |
| 详情页 `/llm-usage` | 服务商按钮、模型按钮、余额 / 今日 / 近 7 日卡片、近 7 日每日用量条形图、刷新间隔、Token 状态 + 登录 / 读取 / 手动粘贴 |
| 设置页 | Settings → Plugins → LLM Usage：默认服务商、默认模型、刷新频率（默认 60s） |
| 后端 `plugin_api.py` | `GET /summary?provider=&model=&fresh=1`、`GET /token?provider=&fresh=1`、`POST /token {provider, token}` |

## 安装

### 一键安装链接（Hermes Desktop）

```html
<a href="hermes://plugin/install?repo=ydcool/hermes-llm-usage&enable=1">Install in Hermes</a>
```

### 手动安装（WSL / 远程网关 + 桌面 app）

```bash
# 1) agent 半：网关所在的 WSL / Linux 主机
git clone https://github.com/ydcool/hermes-llm-usage.git ~/.hermes/plugins/llm-usage
hermes plugins enable llm-usage

# 2) desktop 半：桌面 app 所在机器的 plugins 目录（默认 %LOCALAPPDATA%\hermes\desktop-plugins\）
#    新建 llm-usage\plugin.js，内容为仓库里的 desktop/plugin.js
```

desktop 半保存后几秒内热加载；如果没有出现，`⌘K` → **Reload desktop plugins**。
> 从 WSL 写 Windows 侧 `desktop-plugins/` 时 fs watch 可能收不到事件：删除并重建
> `llm-usage` 文件夹（等 5s 轮询）或手动 Reload，即可加载。

## 配置

### API Key（secret，不落盘到本仓库）

均通过 Hermes 的 `agent.secret_scope.get_secret` 读取（`~/.hermes/.env` 或进程环境）：

- **DEEPSEEK_API_KEY** — DeepSeek 余额；未配置时只影响余额一栏。
- **XIAOMI_API_KEY** — MiMo 的用量与余额（未配置则 MiMo 两项都不可用）。
- **OPENROUTER_API_KEY** — OpenRouter 今日花费与密钥限额。
- **OPENROUTER_MANAGEMENT_KEY**（可选）— OpenRouter 账户余额（`/credits`）与分日/分模型明细（`/activity`）。
- **MOONSHOT_API_KEY** — Moonshot / Kimi 余额（`.cn` 与 `.ai` 的 key 互不通用，自动择一）。
- **SILICONFLOW_API_KEY** — SiliconFlow 余额（`.cn` / `.com` 自动择一）。
- **OPENAI_ADMIN_KEY** — OpenAI 组织按日花费（Admin Key）。
- **ANTHROPIC_ADMIN_KEY** — Anthropic 组织按日花费（Admin Key）。

以上均在 `plugin.yaml` 的 `optional_env` 中声明（`secret: true`）。Nous Portal（Hermes 平台）
不使用 API Key：直接复用 Hermes 自身的 Nous 登录（`hermes login` / `/login`），插件不读取、
不保存其令牌。

### Web Token（DeepSeek / LongCat / BigModel）

由插件在 Hermes 内更新：

1. 点击状态栏 chip →「打开 `<服务商>` 登录页」/「更新 Token」（或在详情页点「打开登录页」）
2. 插件用 `ctx.preview.openPreview()` 把服务商控制台开在 app 内置预览浏览器
   （`persist:hermes-preview` 分区，登录态持久保存）
3. 在页面里完成登录
4. 插件以声明的 `preview.executeJavaScript` capability 读取页面凭据（首次会弹该站点的脚本
   授权，允许一次即可）——DeepSeek 读 `localStorage.userToken`，BigModel 读 Cookie
   `bigmodel_token`，LongCat 在已登录页面内调用控制台自己的 `/api/v1/user-current` 探针取
   `data.token`（其 `passport_token_key` Cookie 是 HttpOnly，`document.cookie` 读不到；保留
   Cookie 正则兜底）——检测到后 `POST /token` 交给后端校验，通过后以 `0600` 保存到缓存文件
5. 若页面凭据是 HttpOnly Cookie 读不到，可在详情页「手动粘贴 Token」保存
6. Aliyun DashScope 不走页面 Token：在 Hermes 的 `.env` 配置 RAM AccessKey 对
   （`ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET`）。DashScope 的
   `sk-` API Key 没有余额/用量接口，只有 BSS 能查

存储位置：服务商 / 模型 / 刷新间隔存于插件命名空间 `ctx.storage`；Web Token 存于
`~/.cache/{ds-web-token,longcat-passport-token,z-web-token}`，可分别用
`DS_WEB_TOKEN` / `DS_WEB_TOKEN_FILE`、`LONGCAT_TOKEN` / `LONGCAT_TOKEN_FILE`、
`Z_WEB_TOKEN` / `Z_WEB_TOKEN_FILE` 覆盖。

## 后端 API 契约

详情页与 chip 只依赖以下三个路由（后端返回固定 schema，空字段保留为 `null` / `[]`）：

```jsonc
// GET /summary?provider=deepseek&model=&fresh=1
{
  "ok": true,
  "provider": "deepseek",            // 未知 provider 回退 deepseek
  "label": "DeepSeek", "short": "DS", "auth": "web",   // auth: "web" | "api_key" | "admin" | "oauth"
  "login_url": "https://platform.deepseek.com/usage",
  "supports_cost": true,
  "model": "deepseek-flash", "models": ["deepseek-flash", "..."],  // 按 tokens 降序
  "providers": [{"id": "...", "label": "...", "short": "...", "auth": "...",
                 "login_url": "...", "supports_cost": true, "configured": true}],
  "balance": { "available": true, "infos": [{"currency": "CNY", "total": 0,
                 "topped_up": 0, "granted": 0}], "tokens": null },
  // LongCat / BigModel: balance = {"available": null, "infos": [], "tokens": {...}}
  "today": {"date": "YYYY-MM-DD", "cost": 0.1, "tokens": 1000, "requests": 10},
  "last7": {"start": "YYYY-MM-DD", "end": "YYYY-MM-DD", "cost": 1.2,
            "tokens": 12000, "requests": 120, "days": [{"date": "...", "cost": ...}]},
  "currency": "CNY",                 // supports_cost=false 时为 null
  "token": {"present": true, "valid": true, "auth": "web"},
  "errors": {"usage": "token_invalid: ...", "balance": "no_api_key"},
  "updated_at": "YYYY-MM-DDTHH:MM:SS"
}
```

- 错误约定：凭据缺失/过期记 `token_invalid` / `no_token` / `no_api_key`；上游异常记文本。
  前端只根据 `errors` + `token.valid` 渲染状态，不解析上游原始响应。
- `GET /token?provider=` → `{present, valid, auth[, error]}`。
- `POST /token {provider, token}` → `{ok[, error]}`（仅 web 类；长度 >= 16 且无换行；先校验后落盘）。
- 后端内存缓存 25s TTL；`fresh=1` 穿透。不落盘、不打日志、不发送任何遥测。

## 目录结构

```
hermes-llm-usage/
├── plugin.yaml              # 插件清单（id / version / optional_env）
├── __init__.py              # agent 半入口（本插件不注册 agent 能力）
├── dashboard/
│   ├── manifest.json        # dashboard 插件清单 {name, label, version, api}
│   └── plugin_api.py        # FastAPI router + 4 个 provider adapter
├── desktop/
│   └── plugin.js            # Hermes Desktop 插件（状态栏 / 路由 / 设置页 / Token 脚本）
├── docs/screenshot.png      # README 截图
├── README.md                # English README
├── README.zh-CN.md          # 本文件
├── CHANGELOG.md
└── AGENTS.md                # 协作约定、i18n 规则、脱敏红线、新增服务商 checklist
```

## 开发

```bash
hermes plugins validate . --install-deps                   # 清单 / 入口 / 安全扫描 / desktop SDK 面（必须零 warning）
node scripts/check-i18n.mjs                                # i18n：en/zh 键集合一致 + MESSAGES 外无硬编码用户文案
python3 -m py_compile dashboard/plugin_api.py
cp desktop/plugin.js /tmp/chk.mjs && node --check /tmp/chk.mjs
```

- 新增服务商：按 `AGENTS.md` 的 checklist（后端注册表 + adapter、`optional_env`、前端
  `TOKEN_SCRIPTS`、README 矩阵与域名披露）改动，并在真实 Hermes Desktop 中验证。
- 详情页顶部 padding 必须用 `var(--portal-page-top, 3rem)`，避免被窗口控制按钮覆盖。
- 提交信息用中文，保留 `Model:` / `Provider:` trailer；提交前确认 `git config user.email`
  已脱敏（提交身份见 AGENTS.md），详见 `AGENTS.md`。

## 故障排查

| 现象 | 处理 |
|---|---|
| 状态栏没有 chip | 跑 `hermes plugins validate .` 看清单/入口是否合法；确认插件在 Settings → Plugins 中已启用 |
| 详情页显示 Token 失效 | 点「打开登录页」重新登录后「读取页面 Token」，或「手动粘贴 Token」 |
| LongCat 读不到 Token | 需要预览页停在已登录的 `longcat.chat`（聚焦该 tab 后点「读取页面 Token」）。读取器通过 `/api/v1/user-current` 取 `data.token`（`passport_token_key` 是 HttpOnly）；若返回的 token 被后端判无效，可从控制台请求的 Cookie 头复制 `passport_token_key` 手动粘贴 |
| DashScope 显示未配置 | 同时配置 `ALIBABA_CLOUD_ACCESS_KEY_ID` 与 `ALIBABA_CLOUD_ACCESS_KEY_SECRET`（RAM 用户挂 `AliyunBSSReadOnlyAccess`）；DashScope 的 `sk-` Key 查不了余额 |
| BigModel 用量为空 | `/api/monitor/usage/*` 仅 Coding Plan 账号可用；余额只取资源包 |
| MiMo 显示 0 | 官方 OpenAPI 只统计近期调用，无调用即 0；余额看 `platform/balance` |
| Nous Portal 显示未登录 | 先在 Hermes 里登录 Nous Portal（`hermes login` / `/login`）；插件复用该登录态 |
| OpenRouter 只有今日花费 | 普通 API Key 无权读 `/activity` 与 `/credits`；配置 `OPENROUTER_MANAGEMENT_KEY` 后才有分日/分模型明细与账户余额 |
| 改 backend 后接口没变化 | dashboard/gateway 进程缓存了旧插件代码；重启 `hermes-dashboard` / gateway |
| 改了 plugin.js 不生效 | 重建插件目录或 `⌘K → Reload desktop plugins` |

## 行为披露（隐私 / 网络）

- 访问的第三方域名：

  | 域名 | 用途 |
  |---|---|
  | `api.deepseek.com` | DeepSeek 余额（API Key） |
  | `platform.deepseek.com` | DeepSeek 用量（Web Token） |
  | `longcat.chat` | LongCat 用量与资源包（Cookie） |
  | `open.bigmodel.cn` | BigModel 用量与资源包（Web Token） |
  | `api.xiaomimimo.com` | MiMo 用量与余额（API Key） |
  | `portal.nousresearch.com` | Nous Portal 账户额度（复用 Hermes 自身登录态） |
  | `openrouter.ai` | OpenRouter 余额 / 限额 / 活动（API Key / 管理密钥） |
  | `api.moonshot.cn` / `api.moonshot.ai` | Moonshot / Kimi 余额（API Key） |
  | `api.siliconflow.cn` / `api.siliconflow.com` | SiliconFlow 余额（API Key） |
  | `api.openai.com` | OpenAI 组织按日花费（Admin Key） |
  | `api.anthropic.com` | Anthropic 组织按日花费（Admin Key） |

  只访问当前选中的服务商对应的接口；不发送任何遥测；不执行 shell 命令。
- 凭据：API Key 经 Hermes secret scope 读取；Web Token 由用户在 Hermes 内置预览浏览器登录后，
  经 SDK 读取页面（`localStorage` / `document.cookie`）并保存到上述缓存文件（0600）。
- 后端内存缓存 25s TTL，避免 1 分钟轮询时重复打第三方接口。

## 许可

MIT
