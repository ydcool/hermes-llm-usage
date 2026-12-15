# hermes-llm-usage

Hermes Desktop 插件：在状态栏显示多家 **LLM 服务商** 的用量（当日 / 近 7 日）与余额，服务商 / 模型一键切换，刷新间隔可配；Web Token 通过 Hermes 内置预览浏览器登录更新，**不依赖外部 CDP**。

支持的服务商：

| 服务商 | 鉴权 | 用量 | 余额 |
|---|---|---|---|
| **DeepSeek** | 平台 Web Token（`~/.cache/ds-web-token`） | 按模型，金额 + tokens + 请求数（官方计费口径） | `DEEPSEEK_API_KEY` → `api.deepseek.com/user/balance` |
| **LongCat** | `passport_token_key` Cookie（`~/.cache/longcat-passport-token`） | 账号级 tokens（近 7 日） | token 资源包剩余 / 总额 / 到期 |
| **BigModel（智谱）** | 控制台 `bigmodel_token`（`~/.cache/z-web-token`） | 按模型 tokens + 调用次数 | 资源包剩余 tokens |
| **MiMo（小米）** | `XIAOMI_API_KEY` | 按模型，金额 + tokens + 请求数（官方 OpenAPI） | `api.xiaomimimo.com/v1/platform/balance` |

![detail page](docs/screenshot.png)

## 功能

| 位置 | 内容 |
|---|---|
| 状态栏 chip | `<服务商> [模型] 今日 <用量> 余 <余额>`，悬停显示完整摘要（今日 / 近 7 日 / 余额） |
| chip 菜单 | 今日 / 近 7 日 / 余额摘要、**服务商一键切换**、模型切换（`✓` 当前）、刷新间隔循环（30/60/120/300s）、立即刷新、打开当前服务商登录页、读取页面 Token、打开详情页 |
| 详情页 `/llm-usage` | 服务商按钮、模型按钮、余额 / 今日 / 近 7 日卡片、近 7 日每日用量条形图、刷新间隔、Token 状态 + 登录 / 读取 / 手动粘贴 |
| 设置页 | Settings → Plugins → LLM Usage：默认服务商、默认模型、刷新频率（默认 60s） |
| 后端 `plugin_api.py` | `GET /summary?provider=&model=&fresh=1`、`GET /token?provider=`、`POST /token {provider, token}` |

模型列表来自各服务商的账户用量数据（当前 DeepSeek 账户通常只有 `deepseek-flash`；LongCat 无分模型用量）。

## 目录结构

```
hermes-llm-usage/
├── plugin.yaml              # 插件清单
├── __init__.py              # agent 半入口（本插件不注册 agent 能力）
├── dashboard/
│   ├── manifest.json        # dashboard 插件清单 {name, api}
│   └── plugin_api.py        # FastAPI router + 4 个 provider adapter
├── desktop/
│   └── plugin.js            # Hermes Desktop 插件（状态栏 / 路由 / 设置页）
└── docs/screenshot.png
```

## 安装

### 一键安装链接（Hermes Desktop）

```html
<a href="hermes://plugin/install?repo=ydcool/hermes-llm-usage&enable=1">Install in Hermes</a>
```

### 手动安装（WSL / 远程网关 + Windows 桌面 app）

```bash
# agent 半：网关所在的 WSL / Linux 主机
git clone https://github.com/ydcool/hermes-llm-usage.git ~/.hermes/plugins/llm-usage
hermes plugins enable llm-usage

# desktop 半：桌面 app 所在的 Windows 机器
# 复制 desktop/plugin.js 到
#   %LOCALAPPDATA%\hermes\desktop-plugins\llm-usage\plugin.js
```

desktop 半保存后几秒内热加载；如果没有出现，⌘K → **Reload desktop plugins**。

## 配置

API Key 均通过 Hermes 的 `agent.secret_scope.get_secret` 读取（`~/.hermes/.env` 或进程环境）：

- **DEEPSEEK_API_KEY** — DeepSeek 余额；未配置时只影响余额一栏。
- **XIAOMI_API_KEY** — MiMo 的用量与余额。

Web Token（DeepSeek / LongCat / BigModel）由插件在 Hermes 内更新：

1. 点击状态栏 chip →「打开 `<服务商>` 登录页 / 更新 Token」（或在详情页点「打开登录页」）
2. 插件用 `openPreview()` 把服务商控制台开在 app 的内置预览浏览器（`persist:hermes-preview` 分区，登录态持久保存）
3. 在页面里完成登录
4. 插件以声明的 `preview.executeJavaScript` capability 读取页面凭据（首次会弹该站点的脚本授权，允许一次即可）——DeepSeek 读 `localStorage.userToken`，BigModel 读 Cookie `bigmodel_token`，LongCat 读 Cookie `passport_token_key`（并尝试 `localStorage`）——检测到后 `POST /token` 交给后端校验并保存到对应缓存文件（0600）
5. 若页面凭据是 HttpOnly Cookie 读不到，可在详情页「手动粘贴 Token」保存

存储位置：服务商 / 模型 / 刷新间隔存于插件命名空间 `ctx.storage`；Web Token 存于 `~/.cache/{ds-web-token,longcat-passport-token,z-web-token}`（可分别用 `DS_WEB_TOKEN_FILE` / `LONGCAT_TOKEN_FILE` / `Z_WEB_TOKEN_FILE` 覆盖）。

## 行为披露（隐私 / 网络）

- 访问的第三方域名：

  | 域名 | 用途 |
  |---|---|
  | `api.deepseek.com` | DeepSeek 余额（API Key） |
  | `platform.deepseek.com` | DeepSeek 用量（Web Token） |
  | `longcat.chat` | LongCat 用量与资源包（Cookie） |
  | `open.bigmodel.cn` | BigModel 用量与资源包（Web Token） |
  | `api.xiaomimimo.com` | MiMo 用量与余额（API Key） |

  只访问当前选中的服务商对应的接口；不发送任何遥测；不执行 shell 命令。
- 凭据：API Key 经 Hermes secret scope 读取；Web Token 由用户在 Hermes 内置预览浏览器登录后，经 SDK 读取页面（`localStorage` / `document.cookie`）并保存到上述缓存文件。
- 后端内存缓存 25s TTL，避免 1 分钟轮询时重复打第三方接口。

## 许可

MIT
