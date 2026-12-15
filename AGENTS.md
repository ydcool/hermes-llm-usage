# AGENTS.md — 协作约定（AI agent / 人类贡献者通用）

本文件说明仓库结构、约定、校验方式与硬性红线。修改代码前先读本文件。

## 项目一句话

Hermes Desktop 插件（id: `llm-usage`）：在 Hermes Desktop 状态栏显示多家 LLM 服务商的用量
（当日 / 近 7 日）与余额，提供详情页 `/llm-usage` 与设置页。
两半结构：**agent 半**（`dashboard/plugin_api.py`，FastAPI router，跑在 Hermes 网关进程）+
**desktop 半**（`desktop/plugin.js`，Hermes Desktop 渲染进程，状态栏 / 路由 / 设置页）。

## 目录与职责

```
hermes-llm-usage/
├── plugin.yaml              # 插件清单：id/version/optional_env/tags（改版本号要同步）
├── __init__.py              # agent 半入口；本插件不注册 tool/hook，保持空注册
├── dashboard/
│   ├── manifest.json        # dashboard 清单 {name, label, version, api}
│   └── plugin_api.py        # 服务商注册表 + adapter + 路由：GET /summary、GET/POST /token
├── desktop/
│   └── plugin.js            # 状态栏 chip、chip 菜单、ROUTES_AREA 详情页、设置页、TOKEN_SCRIPTS
├── docs/screenshot.png      # README 截图（脱敏后）
├── README.md                # 面向用户：安装 / 配置 / 数据口径 / 排障
├── CHANGELOG.md             # 版本变更
└── AGENTS.md                # 本文件
```

### 后端（dashboard/plugin_api.py）要点

- `PROVIDER_META` 是唯一服务商注册表（`id/label/short/auth/login_url/supports_cost/env`），
  `checks` 与前端都从它来。**不要**在别处新增硬编码的服务商列表。
  `auth` 四种：`web`（页面 Token 缓存文件）、`api_key`（Hermes secret）、`admin`（管理员
  Key，同样走 secret）、`oauth`（复用 Hermes 自身登录，如 Nous Portal）。
- `_TOKEN_SPECS`：web 类 token 的缓存文件名 + `*_TOKEN` / `*_TOKEN_FILE` 环境变量覆盖。
- `_PROVIDER_API_KEYS`：api_key/admin 类服务商 → secret 名（字符串或候选名元组，经
  `_secret()` / Hermes secret scope 解析）。`_PROVIDER_META[i]["env"]` 同步下发给前端做提示。
- 只返回余额、无公开分日用量的服务商：`_usage()` 返回 `None`（summary 会跳过 today/last7
  并保持固定 schema），金额/币种从 `balance.infos` 取。
- **仅使用公开插件 API**（`hermes_cli/data/plugin_api.json`）：例如 Nous 余额走
  `hermes_cli.auth:get_provider_auth_state / resolve_nous_access_token /
  nous_portal_base_url` 拿到 Hermes 登录态后访问 Portal `/api/oauth/account`；不要 import
  `hermes_cli.nous_account` 这类未列出的内部模块（`hermes plugins validate` 的 catalog
  rule 9 会点名告警）。
- 路由契约（前端依赖，改字段要同步改 `desktop/plugin.js` 与 README「API 契约」）：
  - `GET /summary?provider=&model=&fresh=1` → 固定 schema（`ok/provider/label/models/providers/
    balance/today/last7/currency/token/errors/updated_at`，不省略空字段）。
  - `GET /token?provider=&fresh=1` → `{present, valid, auth[, error]}`。
  - `POST /token {provider, token}` → `{ok[, error]}`；仅 web 类，长度 >= 16 且无换行，
    先 `_validate_web_token()` 再 0600 落盘，清空内存缓存。
- 未知 provider 一律回退 `deepseek`；不要抛 500。
- 第三方错误分三类：`AuthError`（凭据缺失/过期）、`ProviderError`（上游/解析错误）、
  其它异常。前端靠 `errors.usage` / `errors.balance` 的 `token_invalid:` 前缀区分。
- 内存缓存 `_CACHE_TTL = 25s`（`fresh=1` 强制穿透）；不落盘、不打日志。
- **禁止**打印/记录 token、API key 或完整响应体；日志里不要出现凭据片段。
- 不读 `~/.hermes/.env` 自行解析——secret 统一走 `_secret()`（`agent.secret_scope`）。

### 前端（desktop/plugin.js）要点

- 只依赖 Hermes Desktop 注入的插件 SDK 面（`ctx.register` / `ctx.rest` / `ctx.storage` /
  `ctx.statusBar` / `ctx.preview` / `ctx.registerSettingsPage` / `ctx.setInterval` /
  `ctx.onDispose`）。`hermes plugins validate` 会拒绝越界用法（no core override）。
- 状态栏 chip 放在 `ctx.statusBar`，详情页注册在 `ROUTES_AREA`（路径 `/llm-usage`），
  菜单项用 `onSelect` 回调；切换服务商时**重置模型**（模型属于服务商）。
- **路由页顶部 padding 必须用 `var(--portal-page-top, 3rem)`**：portal shell 中内容区
  `--titlebar-height` 为 0，窗口控制条占 34px（`--window-native-top`），否则右上角按钮会
  压在最小化/最大化/关闭按钮下面。
- Web Token 读取走 `TOKEN_SCRIPTS`（按 provider id 映射到 `preview.executeJavaScript`
  的单行脚本文本），必须保留「手动粘贴 Token」输入兜底（HttpOnly cookie 场景）。
- 配置存 `ctx.storage`：`{provider, model, refreshSeconds}`；默认 `deepseek / "" / 60`。
- 不引入构建步骤、外部依赖或全局样式注入；`plugin.js` 是单文件 ESM。

## 新增服务商 checklist

1. `dashboard/plugin_api.py`：在 `PROVIDER_META` 加一项（选定 `auth`：web / api_key / admin /
   oauth，填 `env`）；写 `_usage_<id>()` / `_balance_<id>()`，在 `_usage()` / `_balance()` /
   `_validate_web_token()` 分派；web 类加到 `_TOKEN_SPECS`，api_key/admin 类加到
   `_PROVIDER_API_KEYS`（支持候选名元组）；只有余额的返回 `_usage → None`。
2. `plugin.yaml`：api_key/admin 类服务商在 `optional_env` 声明（`secret: true`）；版本号同步。
3. `desktop/plugin.js`：`FALLBACK_PROVIDERS` 同步新增一项（含 `env`）；web 类在 `TOKEN_SCRIPTS`
   加读取脚本；登录 URL 走 `PROVIDER_META.login_url`（后端下发，前端不重复写死）；非 web 类的
   凭据提示由 `meta.env` / `meta.auth` 驱动，不要写死某个环境变量名；确认金额币种走
   `data.currency`（`usageParts(row, currency)`）。
4. `README.md`：服务商矩阵、访问域名表、数据口径与限制、故障排查。
5. 按「校验」一节跑全量检查；用 mock monkeypatch `_http_json` 验证解析逻辑（见
   `scratch/test_llm_usage.py` 的写法），再在 Hermes Desktop 里实际切到该服务商验证
   chip / 详情页 / 设置页（后端改完需重启 `hermes-dashboard` 才会加载新代码）。

## 校验（每次提交前必跑）

```bash
hermes plugins validate .        # 清单 / 入口 / 工具碰撞 / 安全扫描 / desktop SDK 面 / core override
python3 -m py_compile dashboard/plugin_api.py
cp desktop/plugin.js /tmp/chk.mjs && node --check /tmp/chk.mjs
# 重新生成：版本号三处同步（plugin.yaml、dashboard/manifest.json、CHANGELOG.md）
```

> 本仓库**不提供自动化单测**；第三方接口契约随上游变化，回归靠真实环境手工验证，
> 验证结果写进提交信息或 PR 描述（不要贴 token/账号信息）。

桌面端热加载：`desktop/plugin.js` 保存后几秒内生效；若在 WSL/远程写 Windows 侧的
`desktop-plugins/` 目录，fs watch 可能收不到事件——删除并重建插件文件夹（等 5s 轮询），
或在 Hermes Desktop 里 `⌘K` → **Reload desktop plugins**。

## 脱敏红线（公开仓库，违反即返工）

1. **禁止**出现个人/机器路径：`C:\Users\<name>`、`/mnt/c/...`、`/root/...`、`/data/...`、
   真实家目录、真实主机名。文档与注释只用 `~`、`%LOCALAPPDATA%`、`$HERMES_HOME` 等通用写法。
2. **禁止**出现真实邮箱、内网 IP、内网域名、主机编号、员工/账号名、会话标题。
   git 身份固定：`Alice <alice@users.noreply.github.com>`（仓库局部 `git config user.email`
   覆盖全局）。**写提交前先确认** `git config user.email` 输出的是这个地址。
3. **禁止**把 token / API key / cookie 提交进仓库或贴进提交信息、issue、截图。
   代码示例用 `sk-xxxx`、`eyJ...` 之类明显占位符。
4. 截图：只截插件页面区域，确认无侧边栏会话标题、用户名、路径、邮箱、内网地址后再入库。
5. 提交信息里不要写本机绝对路径；描述用仓库相对路径或功能名。

## 提交与版本

- 提交信息用**中文**：`<type>: <一句话>`，`type ∈ feat/fix/docs/chore/refactor`，正文列要点。
- 非人类/AI 参与的提交保留尾部 trailer：

  ```
  Model: <model-name>
  Provider: <provider-name>
  ```

- 发版：`plugin.yaml` version + `dashboard/manifest.json` version + `CHANGELOG.md` 三处同步，
  git tag `vX.Y.Z`。

## 已知坑（改代码前先看）

| 现象 | 原因 / 处理 |
|---|---|
| 详情页右上角按钮被窗口按钮盖住 | portal shell `--titlebar-height`=0；用 `var(--portal-page-top, 3rem)` |
| BigModel 详情显示 token 失效 | 控制台 token 过期，需重新登录/粘贴；`/api/monitor/usage/*` 仅 Coding Plan 账号可用 |
| LongCat 读不到 cookie | 可能是 HttpOnly；用详情页「手动粘贴 Token」 |
| MiMo 用显示 0 | 官方 OpenAPI 仅统计近期调用；无调用即 0，余额来自 `platform/balance` |
| chip 不出现 | `plugin.yaml` 版本/字段不合法被拒；跑 `hermes plugins validate .` |
| 改了 plugin.js 不生效 | 热加载未触发；重建插件目录或 `⌘K → Reload desktop plugins` |
| 改了 plugin_api.py 后端不生效 | dashboard/gateway 进程缓存旧模块；`systemctl restart hermes-dashboard` |
| Nous Portal 显示未登录 | Hermes 自身未登录 Nous（`hermes login` / `/login`）；插件只复用登录态 |
| OpenRouter 只有今日花费 | 普通 key 无 `/activity`、`/credits` 权限；配置 `OPENROUTER_MANAGEMENT_KEY` |
| validate 报 private core imports | 改用 `hermes_cli/data/plugin_api.json` 里的公开入口，别 import 未列出的内部模块 |
