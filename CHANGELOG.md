# Changelog

本项目遵循语义化版本（`plugin.yaml` / `dashboard/manifest.json` / 本文三处同步）。

## 2.4.1 — 2026-12-19

- 修正 LongCat 每日免费额度未读取：余额改为「每日免费模型额度 + Token 资源包」合并
  - `GET /api/pay/commercial/free-model/access` → `data.models[].totalQuota / remainingQuota`
  - `token-packs/summary` 无资源包时 `currentLot: null` 不再导致余额空白
- 余额详情增加「每日免费 x / y」「资源包 x / y」「每日 00:00（北京时间）重置」；i18n 同步
- AGENTS / README / version 2.4.1

## 2.4.0 — 2026-12-18

- 新增 Aliyun DashScope（百炼）服务商：账户余额（可用/现金/信控）与代金券余额，
  走阿里云 BSS OpenAPI `QueryAccountBalance` + `QueryCashCoupons`（RPC HMAC-SHA1 签名）
- 新增 `access_key` 鉴权类型：RAM AccessKey 对（`ALIBABA_CLOUD_ACCESS_KEY_ID` /
  `ALIBABA_CLOUD_ACCESS_KEY_SECRET`），需只读 BSS 权限；DashScope 的 `sk-` API Key
  本身没有余额/用量查询接口，详情页会明确提示
- 余额卡片在原有「充值/赠送」后追加代金券合计与张数（i18n `balance.coupons`）
- README / AGENTS 同步；version 2.4.0

## 2.3.1 — 2026-12-16

- 修复 LongCat「读取页面 Token」一直取不到：`passport_token_key` 是 HttpOnly，
  `document.cookie` 读不到。读取器改为在已登录的 `longcat.chat` 页面内
  `fetch('/api/v1/user-current?includeAccountInfo=true')` 取 `data.token`，Cookie 正则仅兜底；
  校验 `location.hostname` 防在别的预览页误读
- 详情页 LongCat Token 区新增提示（含手动复制 `passport_token_key` 兜底说明）；
  i18n 新增 `token.longcatHint`（en/zh）
- 文档（README / AGENTS）同步 LongCat 鉴权说明

## 2.3.0 — 2026-12-15

- 状态栏 chip 以声明式 `StatusbarItem`（`data: {id, render, toggleLabel}`）注册，右击状态栏的
  显示/隐藏菜单里出现「模型用量 / Model usage」复选框；隐藏偏好由 app 自身持久化
  （`$statusbarHiddenIds`），隐藏时 chip 卸载、不再轮询
- i18n 新增 `chip.toggleLabel`（en/zh）

## 2.2.0 — 2026-12-15

- 桌面端补全 i18n：`ctx.i18n.register` 注册 en + zh 两套语言包（各 98 个键），组件用
  `usePluginI18n('llm-usage')` 响应式渲染，非组件助手走 `tr()`；后端机器码
  （`no_api_key` / `no_token` / `no_login` / `token_invalid`）在前端按当前语言展示；其他语言
  回退英文；侧边栏 / 命令面板标签在注册时按活动语言取
- 文档面向插件市场：README.md 改为英文主文档（含完整 Disclosure），新增 README.zh-CN.md；
  plugin.yaml description 改英文
- AGENTS.md 补充 i18n 规则与市场准入 checklist

## 2.1.0 — 2026-12-15

- 服务商扩展到 10 家，新增：
  - **Nous Portal（Hermes 平台）**：复用 Hermes 自身 Nous 登录（公开插件 API 取令牌 →
    `/api/oauth/account` 额度快照），USD credits 余额，不保存令牌
  - **OpenRouter**：`/api/v1/key`（今日花费/限额）、`/api/v1/credits`（账户余额）、
    `/api/v1/activity`（分日/分模型明细，管理密钥）；普通 key 退回今日花费
  - **Moonshot / Kimi**：`/v1/users/me/balance`（`.cn` CNY / `.ai` USD 自动择一）
  - **SiliconFlow**：`/v1/user/info`（`.cn` CNY / `.com` USD 自动择一）
  - **OpenAI**：Admin Key → `/v1/organization/costs` 按日 USD 花费
  - **Anthropic**：Admin Key → `/v1/organizations/cost_report` 按日 USD 花费（美分换算）
- 凭据类型扩展为 `web` / `api_key` / `admin` / `oauth`；`PROVIDER_META` 增加 `env` 字段下发
  前端；`_PROVIDER_API_KEYS` 支持候选密钥名元组
- 详情页 / 状态栏适配「只有余额」与「只有花费」两类服务商：`_usage → None` 保留固定 schema；
  `usageParts` 零 token 省略、`DailyBars` 无 token 时按花费绘图、金额按 `data.currency` 格式化
- 新增 `optional_env`：`OPENROUTER_API_KEY`、`OPENROUTER_MANAGEMENT_KEY`、`MOONSHOT_API_KEY`、
  `SILICONFLOW_API_KEY`、`OPENAI_ADMIN_KEY`、`ANTHROPIC_ADMIN_KEY`
- README / AGENTS 同步服务商矩阵、域名披露、公开 API 约束与排查项

## 2.0.0 — 2026-12-15

- 重命名插件 / 仓库为 `llm-usage` / `hermes-llm-usage`（旧 `hermes-ds-usage` 链接 301 重定向）
- 服务商扩展为四家，一键切换：DeepSeek（按模型金额/Token/请求数）、LongCat（账号级 Token，
  资源包剩余/到期）、BigModel（按模型 Token/调用数，资源包剩余）、MiMo（官方 OpenAPI，
  按模型金额 + 余额）
- 后端改为 provider 注册表 + 统一 `/summary` 契约；`/token` 支持多服务商；全部适配器
  统一错误分类（`token_invalid` / 缺 key / 上游错误）
- 桌面端 chip 菜单与详情页支持服务商一键切换（切换时重置模型）、按服务商映射的页面
  Token 读取脚本、手动粘贴 Token 兜底
- `plugin.yaml` 以 `optional_env` 声明 `DEEPSEEK_API_KEY`、`XIAOMI_API_KEY`
- 修复详情页顶部与窗口控制按钮重叠（顶部 padding 改用核心 token `--portal-page-top`）
- 新增 `AGENTS.md`、`CHANGELOG.md`；README 补充 API 契约、数据口径、新增服务商指南、排障

## 1.0.1 — 2026-12-15

- `plugin.yaml` 声明 `DEEPSEEK_API_KEY` 为 `requires_env`，`requires_hermes` 对齐当前版本
- 更新 README 安装与配置说明

## 1.0.0 — 2026-12-15

- 首个版本：Hermes Desktop 状态栏 chip + 菜单 + 详情页 + 设置页；DeepSeek 用量与余额
- 后端 `GET /summary`、`GET/POST /token`；Token 更新经 Hermes 内置预览浏览器，不依赖外部 CDP
- 通过 `hermes plugins validate`（含 desktop surface / security scan）
