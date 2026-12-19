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
│   └── plugin.js            # 状态栏 chip、chip 菜单、ROUTES_AREA 详情页、设置页、TOKEN_SCRIPTS、i18n 语言包
├── docs/
│   ├── screenshot.png       # README 截图：详情页（脱敏后）
│   └── screenshot-menu.png  # README 截图：状态栏右键菜单「模型用量」复选框
├── scripts/
│   ├── gen-icon.js          # 图标生成辅助脚本
│   └── check-i18n.mjs       # i18n 键一致性检查（提交前必跑）
├── README.md                # English README（插件市场展示用，含 Disclosure）
├── README.zh-CN.md          # 中文 README（与 README.md 同步维护）
├── CHANGELOG.md             # 版本变更
└── AGENTS.md                # 本文件
```

### 后端（dashboard/plugin_api.py）要点

- `PROVIDER_META` 是唯一服务商注册表（`id/label/short/auth/login_url/supports_cost/env`），
  `checks` 与前端都从它来。**不要**在别处新增硬编码的服务商列表。
  `auth` 五种：`web`（页面 Token 缓存文件）、`api_key`（Hermes secret）、`admin`（管理员
  Key，同样走 secret）、`access_key`（一对 RAM AccessKey，如 DashScope 走 BSS）、`oauth`
  （复用 Hermes 自身登录，如 Nous Portal）。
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
- 状态栏 chip 以**声明式 `StatusbarItem`**（`data: {id: "${ID}:chip", render, toggleLabel}`）注册，
  这样应用自带的状态栏右键菜单「在状态栏中显示」会列出复选框（`toggleLabel` 是 opt-in 标记，
  缺省不出现在菜单里）。不要退回只传顶层 `render`：`panes.tsx` 的 render 分支只透传
  `{id, render}`，会丢掉 `toggleLabel`。`data.id` 必须等于作用域后的贡献 id
  （`<pluginId>:<contributionId>`，即 `llm-usage:chip`），app 的 `$statusbarHiddenIds`
  和 `contributed` 集合都按 `StatusbarItem.id` 记；隐藏偏好由 app 持久化，隐藏后 chip 卸载、
  轮询停止，插件不另存隐藏状态。
- 详情页注册在 `ROUTES_AREA`（路径 `/llm-usage`），
  菜单项用 `onSelect` 回调；切换服务商时**重置模型**（模型属于服务商）。
- **i18n**：所有面向用户的文案都在 `desktop/plugin.js` 顶部 `MESSAGES`（`en` + `zh` 两套，
  键集合必须完全一致，`node scripts/check-i18n.mjs` 会校验）。组件里 `const t = usePluginI18n(ID)`，
  模块级助手（通知、preview 标签、非组件回调）用 `tr(key, ...args)`（无 i18n 上下文时回退 en）；
  `register(ctx)` 里 `ctx.i18n.register(MESSAGES)` 包 try（兼容没有 plugin i18n 的旧 build）。
  **不要**新增硬编码的用户可见字符串；其他 app 语言未覆盖时回退英文。
  侧边栏 / 命令面板 label 在注册时取当前语言（切换语言后需重载插件生效）。
  后端只回机器码/简述（`no_api_key` / `no_token` / `no_login` / `token_invalid: <detail>` 等），
  前端经 `errText(t, raw)` 按当前语言渲染；新增错误码要同步加 `errors.*` 键。
- **路由页顶部 padding 必须用 `var(--portal-page-top, 3rem)`**：portal shell 中内容区
  `--titlebar-height` 为 0，窗口控制条占 34px（`--window-native-top`），否则右上角按钮会
  压在最小化/最大化/关闭按钮下面。
- Web Token 读取走 `TOKEN_SCRIPTS`（按 provider id 映射到 `preview.executeJavaScript`
  的单行脚本文本），必须保留「手动粘贴 Token」输入兜底（HttpOnly cookie 场景）。
- LongCat 的 `passport_token_key` 是 HttpOnly，`document.cookie` 读不到：读取器在已登录的
  `longcat.chat` 页面里 `fetch('/api/v1/user-current?includeAccountInfo=true')` 取
  `data.token`（脚本为 async IIFE，Electron executeJavaScript 会 await），Cookie 正则仅兜底；
  必须先校验 `location.hostname` 匹配 `longcat.chat`，否则在别的预览页上会静默取不到。
- 配置存 `ctx.storage`：`{provider, model, refreshSeconds}`；默认 `deepseek / "" / 60`。
- 不引入构建步骤、外部依赖或全局样式注入；`plugin.js` 是单文件 ESM。

## 新增服务商 checklist

1. `dashboard/plugin_api.py`：在 `PROVIDER_META` 加一项（选定 `auth`：web / api_key / admin / access_key /
   oauth，填 `env`）；写 `_usage_<id>()` / `_balance_<id>()`，在 `_usage()` / `_balance()` /
   `_validate_web_token()` 分派；web 类加到 `_TOKEN_SPECS`，api_key/admin 类加到
   `_PROVIDER_API_KEYS`（支持候选名元组）；只有余额的返回 `_usage → None`。
2. `plugin.yaml`：api_key/admin 类服务商在 `optional_env` 声明（`secret: true`）；版本号同步。
3. `desktop/plugin.js`：`FALLBACK_PROVIDERS` 同步新增一项（含 `env`）；web 类在 `TOKEN_SCRIPTS`
   加读取脚本；登录 URL 走 `PROVIDER_META.login_url`（后端下发，前端不重复写死）；非 web 类的
   凭据提示由 `meta.env` / `meta.auth` 驱动，不要写死某个环境变量名；确认金额币种走
   `data.currency`（`usageParts(row, currency)`）。同时补 `MESSAGES.en` / `MESSAGES.zh`
   里新增的可见文案（键数保持一致）。
4. `README.md` 与 `README.zh-CN.md` 同步更新：服务商矩阵、`optional_env`、访问域名 / Disclosure、
   数据口径与限制、故障排查；`plugin.yaml` / `dashboard/manifest.json` 的 `description` 保持英文。
5. 按「校验」一节跑全量检查；用 mock monkeypatch `_http_json` 验证解析逻辑（见
   `scratch/test_llm_usage.py` 的写法），再在 Hermes Desktop 里实际切到该服务商验证
   chip / 详情页 / 设置页（后端改完需重启 `hermes-dashboard` 才会加载新代码）。

## 校验（每次提交前必跑）

```bash
hermes plugins validate .        # 清单 / 入口 / 工具碰撞 / 安全扫描 / desktop SDK 面 / core override
node scripts/check-i18n.mjs      # en/zh 键集合一致 + t()/tr() 键齐全 + MESSAGES 外无硬编码中文
python3 -m py_compile dashboard/plugin_api.py
cp desktop/plugin.js /tmp/chk.mjs && node --check /tmp/chk.mjs
# 重新生成：版本号三处同步（plugin.yaml、dashboard/manifest.json、CHANGELOG.md）
```

提交前还要确认 `hermes plugins validate . --install-deps` 输出 **零 warning**（`--install-deps`
是目录 CI 实际跑的命令；出现 `security scan caution` 也按失败处理）。

> 本仓库**不提供自动化单测**；第三方接口契约随上游变化，回归靠真实环境手工验证，
> 验证结果写进提交信息或 PR 描述（不要贴 token/账号信息）。

桌面端热加载：`desktop/plugin.js` 保存后几秒内生效；若在 WSL/远程写 Windows 侧的
`desktop-plugins/` 目录，fs watch 可能收不到事件——删除并重建插件文件夹（等 5s 轮询），
或在 Hermes Desktop 里 `⌘K` → **Reload desktop plugins**。

## 插件市场准入 checklist（向 hermes-agent 提 catalog PR 前）

提交目标：`NousResearch/hermes-agent` 仓库 `plugin-catalog/<name>.yaml` 一条 entry（PR 由
repo owner / maintainer 提交，描述里要重复 Disclosure）。规则以对方 `plugin-catalog/README.md`
与 `docs/.../catalog-submission.md` 为准，以下是本插件落地时的逐项核对：

1. **repo 形态**：仓库根即插件包（`plugin.yaml` / `__init__.py` / `desktop/plugin.js`），
   不加 `subdir`；非 fork、非改名重发；名称 `llm-usage` 在 catalog 中唯一。
2. **CI 复现**：`hermes plugins validate . --install-deps --catalog-entry <entry.yaml>`
   在 pinned sha 上通过且无 warning；`node scripts/check-i18n.mjs` 通过。
3. **公开面**：只用 `hermes_cli/data/plugin_api.json` 列出的公开入口（无 private core imports
   warning）；无 core override、无自更新器；凭据走 Hermes secret scope / 内置登录；不读
   `.env` / `auth.json` / 浏览器 profile；不抓 token 以外的凭据。
4. **entry 字段**（全部必填项）：
   - `name`、`title`、`repo`（https）、`sha`（**40 位 commit SHA**，不可变 tag/分支）、
     `tier: community`、`category: desktop`、`maintainer`、`docs_url`、`description`（英文）、
     `readme: true`、`version`（与 `plugin.yaml` 同步，纯 semver 字符串）、
     `requires_hermes`（`">=1.0.4"`，不低于当前 Hermes 版本）、`platforms: []`
   - `screenshots[]`：`https://raw.githubusercontent.com/<owner>/<repo>/<sha>/docs/....png`，
     **pin 到同一个 sha**、可访问、内容为当前版本 UI 且无敏感信息
   - `capabilities`：`provides_tools: []` / `provides_hooks: []` / `provides_middleware: []` /
     `requires_env`（列 `plugin.yaml` `optional_env` 的 8 个环境变量名，UPPER_SNAKE）
   - `description` 里写清数据口径（来自各厂商计费/用量 API）+ 完整 **Disclosure**：
     出站 HTTPS 域名列表、凭据来源（`agent.secret_scope` / preview 页面读取）、token 缓存
     位置（`~/.cache/*`，0600）、不读 `.env`/`auth.json`/浏览器 profile、无 shell、
     无 tool/hook/middleware、无遥测、无自更新、界面语言（en + zh）
5. **README**：`README.md` 为英文主文档并含 Disclosure 一节；`README.zh-CN.md` 中文版同步；
   `plugin.yaml` / `dashboard/manifest.json` `description` 英文。
6. **发布后更新**：每次 push 新 commit 后要更新 entry 的 `sha` 与 `screenshots` URL 的 pin，
   并在 PR 里重跑 `--catalog-entry` 校验。catalog 草稿放仓库外（scratch），不入库。
7. **措辞雷区**：verify 的安全扫描会在 README 里匹配
   `(update|modify|edit|write|change|append|add to) ... AGENTS.md|CLAUDE.md|.cursorrules`，
   命中即报 `security scan caution: agent_config_mod`（误报也算 caution）。README 里引用
   contributor 约定时别出现 `AGENTS.md` 字样。

## 脱敏红线（公开仓库，违反即返工）

1. **禁止**出现个人/机器路径：`C:\Users\<name>`、`/mnt/c/...`、`/root/...`、`/data/...`、
   真实家目录、真实主机名。文档与注释只用 `~`、`%LOCALAPPDATA%`、`$HERMES_HOME` 等通用写法。
2. **禁止**出现真实邮箱、内网 IP、内网域名、主机编号、员工/账号名、会话标题。
   git 提交身份例外：固定为 GitHub 默认身份（`Dominic Yin` + GitHub 公开邮箱；仓库局部
   `git config user.name` / `user.email` 覆盖全局，以 `git config --local -l` 当前值为准）。
   **写提交前先确认**两者输出正确；不得出现带主机名 / 工号片段 / `.wsl` 后缀的邮箱。
   该邮箱不要写进仓库里的文档、代码或示例。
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
| LongCat 余额显示旧资源包 | 现在余额 = 每日免费模型额度（`GET /api/pay/commercial/free-model/access`，`data.models[].totalQuota/remainingQuota`）+ token 资源包；`token-packs/summary` 无包时 `currentLot` 为 null |
| LongCat 读不到 cookie | `passport_token_key` 是 HttpOnly；用 `/api/v1/user-current` 的 `data.token`（需预览页在 longcat.chat 并已登录），兜底手动粘贴 |
| MiMo 用显示 0 | 官方 OpenAPI 仅统计近期调用；无调用即 0，余额来自 `platform/balance` |
| chip 不出现 | `plugin.yaml` 版本/字段不合法被拒；跑 `hermes plugins validate .` |
| 改了 plugin.js 不生效 | 热加载未触发；重建插件目录或 `⌘K → Reload desktop plugins` |
| 改了 plugin_api.py 后端不生效 | dashboard/gateway 进程缓存旧模块；`systemctl restart hermes-dashboard` |
| Nous Portal 显示未登录 | Hermes 自身未登录 Nous（`hermes login` / `/login`）；插件只复用登录态 |
| OpenRouter 只有今日花费 | 普通 key 无 `/activity`、`/credits` 权限；配置 `OPENROUTER_MANAGEMENT_KEY` |
| validate 报 private core imports | 改用 `hermes_cli/data/plugin_api.json` 里的公开入口，别 import 未列出的内部模块 |
| 右击状态栏菜单里没有「模型用量」 | chip 未带 `toggleLabel`（或用了顶层 render 注册导致字段被丢）；改成 `data: {id: "${ID}:chip", render, toggleLabel}` |
| 右击菜单勾选隐藏后 chip 不消失 / 菜单里对不上 | `data.id` 没写成作用域后的贡献 id（应为 `<pluginId>:<contributionId>`，本插件 `llm-usage:chip`） |
| validate 报 `security scan caution: agent_config_mod` | README / 文档里出现了「update/modify/edit … AGENTS.md（或 CLAUDE.md/.cursorrules）」措辞，改写句子避开 |
| 新增文案后英文界面夹杂中文 | 漏了 `MESSAGES.en` 的键或后端新错误码没接 `errText`；跑 `node scripts/check-i18n.mjs` |
