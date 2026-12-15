# hermes-ds-usage

Hermes Desktop 插件：在状态栏显示 **DeepSeek 开放平台** 的用量（当日 / 近 7 日）与账户余额。

- 状态栏右侧 chip + 点击菜单
- 详情页 `/ds-usage`（侧栏入口 + 命令面板）
- 设置页：Settings → Plugins → DS Usage
- Token 通过 Hermes 内置预览浏览器登录更新，**不依赖外部 CDP**

![detail page](docs/screenshot.png)

## 功能

| 位置 | 内容 |
|---|---|
| 状态栏 chip | `DS <model> 今日 ¥x.xx 余 ¥y.yy`，悬停显示完整摘要（今日 / 近 7 日 / 余额） |
| chip 菜单 | 今日 / 近 7 日 / 余额摘要、模型切换（`✓` 当前）、刷新间隔循环（30/60/120/300s）、立即刷新、打开 DeepSeek 登录页、读取页面 Token、打开详情页 |
| 详情页 `/ds-usage` | 余额 / 今日 / 近 7 日卡片、近 7 日每日用量条形图、模型按钮、刷新间隔、Token 状态与登录入口 |
| 设置页 | 默认模型、刷新间隔（默认 60s） |
| 后端 `plugin_api.py` | `GET /summary?model=&fresh=1`、`GET /token`、`POST /token` |

模型列表来自账户用量数据（`/api/v0/usage/{cost,amount}` 中出现的模型），当前账户通常只有 `deepseek-flash`。

## 目录结构

```
hermes-ds-usage/
├── plugin.yaml              # 插件清单
├── __init__.py              # agent 半入口（本插件不注册 agent 能力）
├── dashboard/
│   ├── manifest.json        # dashboard 插件清单 {name, api}
│   └── plugin_api.py        # FastAPI router：/summary, /token
├── desktop/
│   └── plugin.js            # Hermes Desktop 插件（状态栏 / 路由 / 设置页）
└── docs/screenshot.png
```

## 安装

### 一键安装链接（Hermes Desktop）

```html
<a href="hermes://plugin/install?repo=ydcool/hermes-ds-usage&enable=1">Install in Hermes</a>
```

### 手动安装（WSL / 远程网关 + Windows 桌面 app）

```bash
# agent 半：网关所在的 WSL / Linux 主机
git clone https://github.com/ydcool/hermes-ds-usage.git ~/.hermes/plugins/ds-usage
hermes plugins enable ds-usage

# desktop 半：桌面 app 所在的 Windows 机器
# 复制 desktop/plugin.js 到
#   %LOCALAPPDATA%\hermes\desktop-plugins\ds-usage\plugin.js
```

desktop 半保存后几秒内热加载；如果没有出现，⌘K → **Reload desktop plugins**。

## 配置

- **DEEPSEEK_API_KEY** — 查询余额（`https://api.deepseek.com/user/balance`）。通过 Hermes 的 `agent.secret_scope.get_secret` 读取（`~/.hermes/.env` 或进程环境），未配置时只显示用量、余额一栏报错，不影响使用。
- **平台 Web Token** — 查询用量（`https://platform.deepseek.com/api/v0/usage/{cost,amount}`）。由插件在 Hermes 内更新：
  1. 点击状态栏 chip →「打开 DeepSeek 登录页 / 更新 Token」（或在详情页点「打开 DeepSeek 登录页」）
  2. 插件用 `openPreview()` 把 `platform.deepseek.com/usage` 开在 app 的内置预览浏览器（`persist:hermes-preview` 分区，登录态持久保存）
  3. 在页面里用手机号验证码 / 扫码登录
  4. 插件以声明的 `preview.executeJavaScript` capability 读取页面 `localStorage.userToken`（首次会弹该站点的脚本授权，允许一次即可），检测到后 `POST /token` 给后端校验并保存到 `~/.cache/ds-web-token`（0600）
- 存储位置：模型与刷新间隔存于插件命名空间 `ctx.storage`；Web Token 存于 `~/.cache/ds-web-token`（可用 `DS_WEB_TOKEN_FILE` 覆盖）。

## 行为披露（隐私 / 网络）

- 仅访问两个第三方域名：`api.deepseek.com`（余额，带 API Key）与 `platform.deepseek.com`（用量，带平台 Web Token）。
- 不发送任何遥测；不访问其他文件；不执行 shell 命令。
- 凭据：`DEEPSEEK_API_KEY` 经 Hermes secret scope 读取；平台 Web Token 由用户在 Hermes 内置预览浏览器登录后，经 SDK 读取页面 `localStorage` 并保存到上述缓存文件。
- 后端缓存：内存内 25s TTL，避免 1 分钟轮询时重复打第三方接口。

## 许可

MIT
