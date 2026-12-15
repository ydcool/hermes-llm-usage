# Changelog

本项目遵循语义化版本（`plugin.yaml` / `dashboard/manifest.json` / 本文三处同步）。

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
