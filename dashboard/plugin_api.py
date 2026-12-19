"""LLM Usage — multi-provider usage (today / last 7 days) and balance for Hermes Desktop.

Routes (mounted at ``/api/plugins/llm-usage/``):

    GET  /summary?provider=deepseek&model=&fresh=1
    GET  /token?provider=deepseek&fresh=1
    POST /token {"provider": "deepseek", "token": "..."}

Providers:

* ``deepseek`` — platform web token (``~/.cache/ds-web-token``) for
  ``platform.deepseek.com/api/v0/usage/{cost,amount}``; balance from
  ``api.deepseek.com/user/balance`` (``DEEPSEEK_API_KEY``).  Has money cost.
* ``longcat``  — ``passport_token_key`` cookie (``~/.cache/longcat-passport-token``)
  for ``longcat.chat/api/pay/quota/metering/*`` (account-wide token usage and
  token-pack balance; no money cost, no per-model split).
* ``bigmodel`` — console token ``bigmodel_token`` (``~/.cache/z-web-token``) for
  ``open.bigmodel.cn/api/monitor/usage/model-usage`` and
  ``/api/biz/tokenAccounts/list/my`` (resource packages; token balance).
* ``dashscope`` — 阿里云百炼 / DashScope：RAM AccessKey 对
  (``ALIBABA_CLOUD_ACCESS_KEY_ID`` / ``..._SECRET``) → BSS OpenAPI
  ``QueryAccountBalance`` + ``QueryCashCoupons``（账户余额/代金券）。DashScope 的
  ``sk-`` API Key 没有余额/用量接口；分日用量需要控制台登录态，暂不伪造。
* ``mimo``     — ``XIAOMI_API_KEY`` for the official MiMo OpenAPI
  ``api.xiaomimimo.com/v1/platform/{balance,usage/daily}``.  Has money cost.
* ``nous``     — Hermes 平台（Nous Portal）：复用 Hermes 自己的 OAuth 登录与
  ``hermes_cli.nous_account.get_nous_portal_account_info`` 额度快照（USD credits）
  余额；插件不读取也不保存 Nous 令牌。无分日用量。
* ``openrouter`` — ``OPENROUTER_API_KEY``（``/api/v1/key``：今日花费与密钥限额，
  ``/api/v1/credits``：账户余额，``/api/v1/activity``：分日/分模型明细，后两者需要
  可选的管理密钥 ``OPENROUTER_MANAGEMENT_KEY``）。USD。
* ``moonshot`` — ``MOONSHOT_API_KEY`` → ``api.moonshot.cn`` / ``api.moonshot.ai``
  ``/v1/users/me/balance``（CNY / USD 余额）；无公开分日用量。
* ``siliconflow`` — ``SILICONFLOW_API_KEY`` → ``api.siliconflow.cn`` /
  ``api.siliconflow.com`` ``/v1/user/info``（余额）；无公开分日用量。
* ``openai``   — ``OPENAI_ADMIN_KEY`` → ``/v1/organization/costs``（按日 USD 花费，
  无余额、无 tokens）。
* ``anthropic`` — ``ANTHROPIC_ADMIN_KEY`` → ``/v1/organizations/cost_report``
  （按日 USD 花费，amount 为美分；无余额、无 tokens）。

每类凭据：``web`` 走 ``POST /token`` + 缓存文件；``api_key`` / ``admin`` 走 Hermes
secret scope（``optional_env``）；``oauth`` 复用 Hermes 的 Nous 登录。Every API key is resolved through ``agent.secret_scope.get_secret`` (falling back
to ``os.environ``).  Web tokens are validated and saved by ``POST /token``; the
desktop half reads them out of the in-app preview browser after the user logs in
there.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import uuid
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Query

router = APIRouter()

_USER_AGENT = "Mozilla/5.0"
_TIMEOUT = 15.0
_CACHE_TTL = 25.0

_cache_lock = threading.Lock()
_cache: dict[str, tuple[float, Any]] = {}


class ProviderError(Exception):
    """A provider returned an error (surfaced to the UI)."""


class AuthError(ProviderError):
    """The provider credential is missing / rejected (expired, logged out)."""


# -- provider registry ---------------------------------------------------------

PROVIDER_META: list[dict[str, Any]] = [
    {
        "id": "deepseek",
        "label": "DeepSeek",
        "short": "DS",
        "auth": "web",
        "login_url": "https://platform.deepseek.com/usage",
        "supports_cost": True,
        "env": "DEEPSEEK_API_KEY",
    },
    {
        "id": "longcat",
        "label": "LongCat",
        "short": "LC",
        "auth": "web",
        "login_url": "https://longcat.chat/platform/usage",
        "supports_cost": False,
        "env": None,
    },
    {
        "id": "bigmodel",
        "label": "BigModel",
        "short": "GLM",
        "auth": "web",
        "login_url": "https://open.bigmodel.cn/finance-center/finance/overview",
        "supports_cost": False,
        "env": None,
    },
    {
        "id": "dashscope",
        "label": "Aliyun DashScope",
        "short": "Ali",
        "auth": "access_key",
        "login_url": "https://bailian.console.aliyun.com/",
        "supports_cost": False,
        "env": "ALIBABA_CLOUD_ACCESS_KEY_ID",
        "env2": "ALIBABA_CLOUD_ACCESS_KEY_SECRET",
    },
    {
        "id": "mimo",
        "label": "MiMo",
        "short": "MiMo",
        "auth": "api_key",
        "login_url": None,
        "supports_cost": True,
        "env": "XIAOMI_API_KEY",
    },
    {
        "id": "nous",
        "label": "Nous Portal",
        "short": "Nous",
        "auth": "oauth",
        "login_url": "https://portal.nousresearch.com/billing",
        "supports_cost": True,
        "env": None,
    },
    {
        "id": "openrouter",
        "label": "OpenRouter",
        "short": "OR",
        "auth": "api_key",
        "login_url": None,
        "supports_cost": True,
        "env": "OPENROUTER_API_KEY",
    },
    {
        "id": "moonshot",
        "label": "Moonshot / Kimi",
        "short": "Kimi",
        "auth": "api_key",
        "login_url": None,
        "supports_cost": False,
        "env": "MOONSHOT_API_KEY",
    },
    {
        "id": "siliconflow",
        "label": "SiliconFlow",
        "short": "SF",
        "auth": "api_key",
        "login_url": None,
        "supports_cost": False,
        "env": "SILICONFLOW_API_KEY",
    },
    {
        "id": "openai",
        "label": "OpenAI",
        "short": "OAI",
        "auth": "admin",
        "login_url": None,
        "supports_cost": True,
        "env": "OPENAI_ADMIN_KEY",
    },
    {
        "id": "anthropic",
        "label": "Anthropic",
        "short": "Anth",
        "auth": "admin",
        "login_url": None,
        "supports_cost": True,
        "env": "ANTHROPIC_ADMIN_KEY",
    },
]

_PROVIDER_IDS = {m["id"] for m in PROVIDER_META}

_TOKEN_SPECS: dict[str, dict[str, str]] = {
    "deepseek": {"env": "DS_WEB_TOKEN", "file_env": "DS_WEB_TOKEN_FILE", "default": "ds-web-token"},
    "longcat": {"env": "LONGCAT_TOKEN", "file_env": "LONGCAT_TOKEN_FILE", "default": "longcat-passport-token"},
    "bigmodel": {"env": "Z_WEB_TOKEN", "file_env": "Z_WEB_TOKEN_FILE", "default": "z-web-token"},
}

# api_key / admin 类服务商的凭据环境变量；列表表示按顺序尝试多个候选名。
_PROVIDER_API_KEYS: dict[str, Any] = {
    "deepseek": "DEEPSEEK_API_KEY",
    "mimo": "XIAOMI_API_KEY",
    "openrouter": ("OPENROUTER_API_KEY", "OPENROUTER_MANAGEMENT_KEY"),
    "moonshot": "MOONSHOT_API_KEY",
    "siliconflow": "SILICONFLOW_API_KEY",
    "openai": "OPENAI_ADMIN_KEY",
    "anthropic": "ANTHROPIC_ADMIN_KEY",
}

# access_key 类服务商：一对 RAM AccessKey（ID + Secret），供 BSS OpenAPI 签名。
_AK_PAIRS: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "dashscope": (
        ("ALIBABA_CLOUD_ACCESS_KEY_ID", "ALIYUN_ACCESS_KEY_ID"),
        ("ALIBABA_CLOUD_ACCESS_KEY_SECRET", "ALIYUN_ACCESS_KEY_SECRET"),
    ),
}


def _meta(provider: str) -> dict[str, Any]:
    for item in PROVIDER_META:
        if item["id"] == provider:
            return item
    return PROVIDER_META[0]


def _sha(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


# -- secrets / token files -----------------------------------------------------


def _secret(name: str) -> str:
    """Resolve an env secret via Hermes's secret scope (falls back to os.environ)."""
    try:
        from agent.secret_scope import get_secret

        value = (get_secret(name) or "").strip()
        if value:
            return value
    except Exception:  # noqa: BLE001 - outside Hermes (e.g. unit tests)
        pass
    return (os.environ.get(name) or "").strip()


def _api_key_for(provider: str) -> str:
    env_names = _PROVIDER_API_KEYS.get(provider)
    if not env_names:
        return ""
    if isinstance(env_names, str):
        env_names = (env_names,)
    for name in env_names:
        value = _secret(name)
        if value:
            return value
    return ""


def _ak_for(provider: str) -> tuple[str, str]:
    spec = _AK_PAIRS.get(provider)
    if not spec:
        return "", ""
    for env_id, env_secret in zip(*spec):
        ak_id = _secret(env_id)
        ak_secret = _secret(env_secret)
        if ak_id and ak_secret:
            return ak_id, ak_secret
    return "", ""


def _token_file(provider: str) -> Path:
    spec = _TOKEN_SPECS[provider]
    raw = (os.environ.get(spec["file_env"]) or "").strip()
    if raw:
        return Path(raw).expanduser()
    return Path.home() / ".cache" / spec["default"]


def _load_token(provider: str) -> str:
    spec = _TOKEN_SPECS.get(provider)
    if not spec:
        return ""
    env_val = (os.environ.get(spec["env"]) or "").strip()
    if env_val:
        return env_val
    try:
        return _token_file(provider).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _save_token(provider: str, token: str) -> None:
    path = _token_file(provider)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(token, encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)


# -- HTTP / cache helpers ------------------------------------------------------


def _http_json(url: str, headers: dict[str, str], data: bytes | None = None) -> tuple[int, Any]:
    req = urllib.request.Request(url, headers=headers, data=data)
    try:
        with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:
            raw = resp.read().decode("utf-8", "replace")
            try:
                return resp.status, json.loads(raw)
            except ValueError:
                return resp.status, None
    except urllib.error.HTTPError as exc:
        raw = ""
        try:
            raw = exc.read().decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            pass
        try:
            payload = json.loads(raw) if raw else None
        except ValueError:
            payload = None
        return exc.code, payload


def _cache_get(key: str) -> Any:
    with _cache_lock:
        hit = _cache.get(key)
        if hit and time.time() - hit[0] < _CACHE_TTL:
            return hit[1]
    return None


def _cache_put(key: str, value: Any) -> None:
    with _cache_lock:
        _cache[key] = (time.time(), value)


def _to_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _to_int(value: Any, default: int = 0) -> int:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return default


def _usage_sum(usage: Any, *, skip_request: bool) -> float:
    total = 0.0
    if not isinstance(usage, list):
        return total
    for item in usage:
        if not isinstance(item, dict):
            continue
        if skip_request and str(item.get("type") or "") == "REQUEST":
            continue
        total += _to_float(item.get("amount"))
    return total


def _usage_requests(usage: Any) -> int:
    if not isinstance(usage, list):
        return 0
    for item in usage:
        if isinstance(item, dict) and str(item.get("type") or "") == "REQUEST":
            return int(_to_float(item.get("amount")))
    return 0


# ====================================================================== DeepSeek

_DS_PLATFORM = "https://platform.deepseek.com"
_DS_BALANCE_API = "https://api.deepseek.com/user/balance"


def _ds_platform_get(path: str, params: dict[str, Any], token: str, fresh: bool) -> Any:
    """GET a platform.deepseek.com API; returns ``payload['data']``."""
    query = urllib.parse.urlencode(params)
    url = f"{_DS_PLATFORM}{path}?{query}"
    key = f"deepseek:{path}:{query}:{_sha(token)}"
    if not fresh:
        cached = _cache_get(key)
        if cached is not None:
            return cached

    status, payload = _http_json(
        url,
        {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if not isinstance(payload, dict):
        raise ProviderError(f"DeepSeek 平台返回了无法解析的响应 (HTTP {status})")
    code = payload.get("code")
    if code != 0:
        msg = str(payload.get("msg") or payload.get("biz_msg") or f"code={code}")
        if code in (40001, 40002, 40003, 401) or "Authorization" in msg or "登录" in msg:
            raise AuthError(msg)
        raise ProviderError(f"DeepSeek 平台错误: {msg} (code={code})")
    data = payload.get("data")
    if data is None:
        raise ProviderError("DeepSeek 平台返回空数据")
    _cache_put(key, data)
    return data


def _iter_day_entries(biz_data: Any):
    """Yield day entries ({date, data: [...]}) from either API's biz_data."""
    containers: list[Any] = []
    if isinstance(biz_data, list):
        containers = biz_data
    elif isinstance(biz_data, dict):
        containers = [biz_data]
    for container in containers:
        if not isinstance(container, dict):
            continue
        days = container.get("days")
        if isinstance(days, list):
            for day in days:
                if isinstance(day, dict):
                    yield day


def _ds_merge_month(
    cost_data: Any,
    amount_data: Any,
    daymap: dict[str, dict[str, dict[str, Any]]],
    models: set[str],
) -> None:
    cost_biz = cost_data.get("biz_data") if isinstance(cost_data, dict) else None
    for day in _iter_day_entries(cost_biz):
        date_str = day.get("date")
        if not isinstance(date_str, str):
            continue
        row = daymap.setdefault(date_str, {})
        for item in day.get("data") or []:
            if not isinstance(item, dict):
                continue
            model = item.get("model")
            if not isinstance(model, str) or not model:
                continue
            models.add(model)
            entry = row.setdefault(model, {"cost": 0.0, "tokens": 0, "requests": 0})
            entry["cost"] += _usage_sum(item.get("usage"), skip_request=True)

    amount_biz = amount_data.get("biz_data") if isinstance(amount_data, dict) else None
    for day in _iter_day_entries(amount_biz):
        date_str = day.get("date")
        if not isinstance(date_str, str):
            continue
        row = daymap.setdefault(date_str, {})
        for item in day.get("data") or []:
            if not isinstance(item, dict):
                continue
            model = item.get("model")
            if not isinstance(model, str) or not model:
                continue
            models.add(model)
            entry = row.setdefault(model, {"cost": 0.0, "tokens": 0, "requests": 0})
            entry["tokens"] += int(round(_usage_sum(item.get("usage"), skip_request=True)))
            entry["requests"] += _usage_requests(item.get("usage"))


def _usage_deepseek(token: str, window: list[date], fresh: bool):
    daymap: dict[str, dict[str, dict[str, Any]]] = {}
    models: set[str] = set()
    for year, month in sorted({(d.year, d.month) for d in window}, reverse=True):
        cost_data = _ds_platform_get("/api/v0/usage/cost", {"month": month, "year": year}, token, fresh)
        amount_data = _ds_platform_get("/api/v0/usage/amount", {"month": month, "year": year}, token, fresh)
        _ds_merge_month(cost_data, amount_data, daymap, models)
    return daymap, models, "CNY"


def _balance_deepseek(token: str, fresh: bool) -> dict[str, Any]:
    key = "deepseek:balance"
    if not fresh:
        cached = _cache_get(key)
        if cached is not None:
            return cached
    api_key = _api_key_for("deepseek")
    if not api_key:
        raise ProviderError("未配置 DEEPSEEK_API_KEY")

    status, payload = _http_json(
        _DS_BALANCE_API,
        {
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    if status != 200 or not isinstance(payload, dict):
        raise ProviderError(f"余额接口 HTTP {status}")
    infos = []
    for info in payload.get("balance_infos") or []:
        if not isinstance(info, dict):
            continue
        infos.append(
            {
                "currency": str(info.get("currency") or "CNY"),
                "total": _to_float(info.get("total_balance")),
                "topped_up": _to_float(info.get("topped_up_balance")),
                "granted": _to_float(info.get("granted_balance")),
            }
        )
    result: dict[str, Any] = {
        "available": bool(payload.get("is_available")),
        "infos": infos,
        "tokens": None,
    }
    _cache_put(key, result)
    return result


# ======================================================================== LongCat

_LCAT_BASE = "https://longcat.chat"


def _lcat_post(path: str, token: str, fresh: bool, body: dict[str, Any] | None = None) -> Any:
    url = f"{_LCAT_BASE}{path}"
    key = f"longcat:{path}:{_sha(token)}"
    if not fresh:
        cached = _cache_get(key)
        if cached is not None:
            return cached
    payload_bytes = json.dumps(body or {}).encode("utf-8")
    status, payload = _http_json(
        url,
        {
            "Cookie": f"passport_token_key={token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
        data=payload_bytes,
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if not isinstance(payload, dict):
        raise ProviderError(f"LongCat 返回了无法解析的响应 (HTTP {status})")
    code = payload.get("code")
    if code != 0:
        msg = str(payload.get("msg") or f"code={code}")
        low = msg.lower()
        if code in (401, 403) or "登录" in msg or "token" in low or "passport" in low:
            raise AuthError(msg)
        raise ProviderError(f"LongCat 平台错误: {msg}")
    data = payload.get("data")
    if data is None:
        raise ProviderError("LongCat 平台返回空数据")
    _cache_put(key, data)
    return data


def _lcat_get(path: str, token: str, fresh: bool, params: dict[str, Any] | None = None) -> Any:
    query = urllib.parse.urlencode(params) if params else ""
    url = f"{_LCAT_BASE}{path}" + (f"?{query}" if query else "")
    key = f"longcat:GET:{path}:{query}:{_sha(token)}"
    if not fresh:
        cached = _cache_get(key)
        if cached is not None:
            return cached
    status, payload = _http_json(
        url,
        {
            "Cookie": f"passport_token_key={token}",
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if not isinstance(payload, dict):
        raise ProviderError(f"LongCat 返回了无法解析的响应 (HTTP {status})")
    code = payload.get("code")
    if code != 0:
        msg = str(payload.get("msg") or f"code={code}")
        low = msg.lower()
        if code in (401, 403) or "登录" in msg or "token" in low or "passport" in low:
            raise AuthError(msg)
        raise ProviderError(f"LongCat 平台错误: {msg}")
    data = payload.get("data")
    if data is None:
        raise ProviderError("LongCat 平台返回空数据")
    _cache_put(key, data)
    return data


def _usage_longcat(token: str, window: list[date], fresh: bool):
    data = _lcat_post("/api/pay/quota/metering/token-usage/overview", token, fresh)
    daymap: dict[str, dict[str, dict[str, Any]]] = {}
    for item in data.get("series") or []:
        if not isinstance(item, dict):
            continue
        date_str = item.get("date")
        if not isinstance(date_str, str) or not date_str:
            continue
        daymap.setdefault(date_str, {})[""] = {
            "cost": None,
            "tokens": _to_int(item.get("totalTokens")),
            "requests": None,
        }
    return daymap, set(), None


def _balance_longcat(token: str, fresh: bool) -> dict[str, Any]:
    data = _lcat_post("/api/pay/quota/metering/token-packs/summary", token, fresh)
    lot = data.get("currentLot") if isinstance(data, dict) else None
    estimate = data.get("estimate") if isinstance(data, dict) else None
    pack = None
    if isinstance(lot, dict) and lot:
        pack = {
            "remaining": _to_int(lot.get("remainingToken")),
            "total": _to_int(lot.get("totalToken")),
            "consumed": _to_int(lot.get("consumedToken")),
            "expire": lot.get("expireTime"),
            "source": lot.get("source"),
            "status": lot.get("status"),
            "daily_avg": (
                _to_int(estimate.get("dailyAverageToken"))
                if isinstance(estimate, dict) and estimate.get("dailyAverageToken") is not None
                else None
            ),
            "exhausted_days": (
                estimate.get("exhaustedAfterDays")
                if isinstance(estimate, dict) and estimate.get("exhaustedAfterDays") is not None
                else None
            ),
        }

    free = None
    try:
        fdata = _lcat_get("/api/pay/commercial/free-model/access", token, fresh)
        models = []
        for item in (fdata.get("models") or []) if isinstance(fdata, dict) else []:
            if not isinstance(item, dict):
                continue
            total = _to_int(item.get("totalQuota"))
            remaining = _to_int(item.get("remainingQuota"))
            if total is None and remaining is None:
                continue
            models.append(
                {
                    "model": str(item.get("modelId") or ""),
                    "total": total,
                    "remaining": remaining,
                }
            )
        if models:
            free = {
                "total": sum(m["total"] or 0 for m in models),
                "remaining": sum(m["remaining"] or 0 for m in models),
                "models": models,
            }
    except AuthError:
        raise
    except Exception:  # noqa: BLE001 - free quota is optional; keep pack data
        free = None

    if not free and not pack:
        return {"available": None, "infos": [], "tokens": None}

    free_total = (free or {}).get("total") or 0
    free_remaining = (free or {}).get("remaining") or 0
    pack_total = (pack or {}).get("total") or 0
    pack_remaining = (pack or {}).get("remaining") or 0
    total = free_total + pack_total
    remaining = free_remaining + pack_remaining
    tokens = {
        "remaining": remaining,
        "total": total,
        "consumed": max(total - remaining, 0),
        "expire": (pack or {}).get("expire"),
        "source": None,
        "status": (pack or {}).get("status"),
        "daily_avg": (pack or {}).get("daily_avg"),
        "exhausted_days": (pack or {}).get("exhausted_days"),
        "free": free,
        "pack": pack,
    }
    return {"available": None, "infos": [], "tokens": tokens}


# ======================================================================= BigModel

_BIGMODEL_BASE = "https://open.bigmodel.cn"


def _bm_get(path: str, params: dict[str, Any] | None, token: str, fresh: bool) -> Any:
    query = urllib.parse.urlencode(params) if params else ""
    url = f"{_BIGMODEL_BASE}{path}" + (f"?{query}" if query else "")
    key = f"bigmodel:{path}:{query}:{_sha(token)}"
    if not fresh:
        cached = _cache_get(key)
        if cached is not None:
            return cached
    status, payload = _http_json(
        url,
        {
            "Authorization": token,
            "Accept": "application/json",
            "Accept-Language": "en-US,en",
            "Content-Type": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if not isinstance(payload, dict):
        raise ProviderError(f"BigModel 返回了无法解析的响应 (HTTP {status})")
    code = payload.get("code")
    if code not in (0, 200, "0", "200", None):
        msg = str(payload.get("msg") or f"code={code}")
        low = msg.lower()
        if code in (401, "401") or "过期" in msg or "登录" in msg or "token" in low:
            raise AuthError(msg)
        raise ProviderError(f"BigModel 平台错误: {msg}")
    data = payload.get("data")
    return data if data is not None else payload


def _usage_bigmodel(token: str, window: list[date], fresh: bool):
    params = {
        "startTime": f"{window[0].isoformat()} 00:00:00",
        "endTime": f"{window[-1].isoformat()} 23:59:59",
    }
    data = _bm_get("/api/monitor/usage/model-usage", params, token, fresh)
    entries: list[Any] | None = None
    if isinstance(data, list):
        entries = data
    elif isinstance(data, dict):
        for k in ("list", "rows", "records", "items", "modelUsage"):
            v = data.get(k)
            if isinstance(v, list):
                entries = v
                break
    if entries is None:
        raise ProviderError("BigModel 用量接口返回了无法识别的结构")

    daymap: dict[str, dict[str, dict[str, Any]]] = {}
    models: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        model = str(entry.get("model") or entry.get("name") or "")
        fallback_date = str(entry.get("date") or entry.get("day") or "")[:10]
        for usage in entry.get("usage") or []:
            if not isinstance(usage, dict):
                continue
            date_str = str(usage.get("date") or usage.get("day") or fallback_date)[:10]
            if not date_str:
                continue
            if model:
                models.add(model)
            row = daymap.setdefault(date_str, {})
            cell = row.setdefault(model, {"cost": None, "tokens": 0, "requests": 0})
            utype = str(usage.get("type") or "").upper()
            amount = _to_float(usage.get("amount"))
            if "REQUEST" in utype:
                cell["requests"] += int(amount)
            else:
                cell["tokens"] += int(round(amount))
    return daymap, models, None


def _balance_bigmodel(token: str, fresh: bool) -> dict[str, Any]:
    data = _bm_get(
        "/api/biz/tokenAccounts/list/my",
        {"pageNum": 1, "pageSize": 50, "filterEnabled": "false"},
        token,
        fresh,
    )
    rows: list[Any] = []
    if isinstance(data, dict):
        for k in ("rows", "list", "records"):
            v = data.get(k)
            if isinstance(v, list):
                rows = v
                break
    elif isinstance(data, list):
        rows = data
    remaining = 0
    total = 0
    for pkg in rows:
        if not isinstance(pkg, dict):
            continue
        available = _to_int(pkg.get("availableBalance"))
        remaining += available
        if available > 0:
            total += _to_int(pkg.get("tokensMagnitude"))
    tokens = None
    if rows:
        tokens = {
            "remaining": remaining,
            "total": total,
            "consumed": max(total - remaining, 0),
            "expire": None,
            "source": "资源包",
            "status": None,
            "daily_avg": None,
            "exhausted_days": None,
        }
    return {"available": None, "infos": [], "tokens": tokens}


# ==================================================================== DashScope
# 阿里云百炼 / DashScope：sk- API Key 没有余额接口，账务只能走 BSS OpenAPI。
# 这里用一对 RAM AccessKey（只读 BSS）查账户可用额度、现金/信控与代金券余额。
# 分日用量/免费额度需要控制台登录态（bl/qianwen CLI），当前不伪造。

_ALIYUN_BSS_ENDPOINT = "https://business.aliyuncs.com"
_ALIYUN_BSS_VERSION = "2017-12-14"


def _rpc_encode(value: Any) -> str:
    return urllib.parse.quote(str(value), safe="~")


def _bss_get(action: str, params: dict[str, Any], ak_id: str, ak_secret: str, fresh: bool) -> dict[str, Any]:
    key = f"dashscope:bss:{action}:{json.dumps(params, sort_keys=True)}:{_sha(ak_id)}"
    if not fresh:
        cached = _cache_get(key)
        if cached is not None:
            return cached
    query: dict[str, Any] = {
        "AccessKeyId": ak_id,
        "Action": action,
        "Format": "JSON",
        "SignatureMethod": "HMAC-SHA1",
        "SignatureNonce": str(uuid.uuid4()),
        "SignatureVersion": "1.0",
        "Timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "Version": _ALIYUN_BSS_VERSION,
    }
    for k, v in params.items():
        if v is not None and v != "":
            query[k] = v
    canonical = "&".join(f"{_rpc_encode(k)}={_rpc_encode(query[k])}" for k in sorted(query))
    string_to_sign = "GET&%2F&" + _rpc_encode(canonical)
    signature = base64.b64encode(
        hmac.new(f"{ak_secret}&".encode("utf-8"), string_to_sign.encode("utf-8"), hashlib.sha1).digest()
    ).decode("ascii")
    url = f"{_ALIYUN_BSS_ENDPOINT}/?{canonical}&Signature={_rpc_encode(signature)}"
    status, payload = _http_json(
        url,
        {
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if not isinstance(payload, dict):
        raise ProviderError(f"BSS 返回了无法解析的响应 (HTTP {status})")
    if payload.get("Success") is False or payload.get("success") is False:
        code = str(payload.get("Code") or payload.get("code") or "")
        msg = str(payload.get("Message") or payload.get("message") or code or "request refused")
        low = f"{code} {msg}".lower()
        if (
            "invalidaccesskey" in low
            or "signaturedoesnotmatch" in low
            or "nopermission" in low
            or "notauthorized" in low
            or "forbidden" in low
            or "denied" in low
        ):
            raise AuthError(msg)
        raise ProviderError(f"BSS 平台错误: {msg}")
    data = payload.get("Data")
    if data is None:
        data = payload.get("data")
    out = {"request_id": payload.get("RequestId") or payload.get("requestId"), "data": data if isinstance(data, dict) else {}}
    _cache_put(key, out)
    return out


def _balance_dashscope(ak_id: str, ak_secret: str, fresh: bool) -> dict[str, Any]:
    balance = _bss_get("QueryAccountBalance", {}, ak_id, ak_secret, fresh)["data"]
    infos = [
        {
            "currency": str(balance.get("Currency") or "CNY"),
            "total": _to_float(balance.get("AvailableAmount")),
            "topped_up": _to_float(balance.get("AvailableCashAmount")),
            "granted": _to_float(balance.get("CreditAmount")),
            "frozen": 0.0,
        }
    ]
    coupons: dict[str, Any] | None = None
    try:
        data = _bss_get("QueryCashCoupons", {}, ak_id, ak_secret, fresh)["data"]
        raw = data.get("CashCoupon") or data.get("CashCoupons") or data.get("Coupon") or []
        items = raw if isinstance(raw, list) else [raw]
        available = [
            c
            for c in items
            if isinstance(c, dict) and str(c.get("Status") or "").lower() == "available"
        ]
        if available:
            coupons = {
                "total": round(sum(_to_float(c.get("Balance")) for c in available), 6),
                "count": len(available),
            }
    except Exception:  # noqa: BLE001 - coupons are optional; keep the account balance
        coupons = None
    return {"available": True, "infos": infos, "tokens": None, "coupons": coupons}


# =========================================================================== MiMo

_MIMO_BASE = "https://api.xiaomimimo.com"


def _mimo_get(path: str, params: dict[str, Any] | None, key: str, fresh: bool) -> Any:
    query = urllib.parse.urlencode(params) if params else ""
    url = f"{_MIMO_BASE}{path}" + (f"?{query}" if query else "")
    cache_key = f"mimo:{path}:{query}:{_sha(key)}"
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return cached
    status, payload = _http_json(
        url,
        {
            "Authorization": f"Bearer {key}",
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if status != 200 or not isinstance(payload, dict):
        raise ProviderError(f"MiMo 接口 HTTP {status}")
    _cache_put(cache_key, payload)
    return payload


def _usage_mimo(key: str, window: list[date], fresh: bool):
    payload = _mimo_get(
        "/v1/platform/usage/daily",
        {"start_date": window[0].isoformat(), "end_date": window[-1].isoformat()},
        key,
        fresh,
    )
    daymap: dict[str, dict[str, dict[str, Any]]] = {}
    models: set[str] = set()
    for row in payload.get("data") or []:
        if not isinstance(row, dict):
            continue
        rtype = row.get("resource_type")
        if rtype is not None and str(rtype).lower() != "model":
            continue
        date_str = row.get("date")
        if not isinstance(date_str, str) or not date_str:
            continue
        name = str(row.get("name") or "")
        if name:
            models.add(name)
        cell = daymap.setdefault(date_str, {}).setdefault(
            name, {"cost": 0.0, "tokens": 0, "requests": 0}
        )
        cell["cost"] += _to_float(row.get("consumed_amount"))
        cell["tokens"] += _to_int(row.get("total_tokens"))
        cell["requests"] += _to_int(row.get("request_count"))
    return daymap, models, "CNY"


def _balance_mimo(key: str, fresh: bool) -> dict[str, Any]:
    payload = _mimo_get("/v1/platform/balance", None, key, fresh)
    infos = []
    for info in payload.get("balance_infos") or []:
        if not isinstance(info, dict):
            continue
        infos.append(
            {
                "currency": str(info.get("currency") or "CNY"),
                "total": _to_float(info.get("total_available")),
                "topped_up": _to_float(info.get("cash_balance")),
                "granted": _to_float(info.get("gift_balance")),
                "frozen": _to_float(info.get("frozen_balance")),
                "credit": _to_float(info.get("credit_available")),
            }
        )
    return {"available": bool(payload.get("is_available")), "infos": infos, "tokens": None}


# =================================================================== Nous Portal
# Hermes 平台（Nous Portal）：复用 Hermes 自己的 OAuth 登录（公开插件 API
# hermes_cli.auth.get_provider_auth_state / resolve_nous_access_token /
# nous_portal_base_url），向 Portal 的 /api/oauth/account 查额度快照。
# 插件不存储任何 Nous 令牌。


def _nous_auth_state() -> dict[str, Any]:
    try:
        from hermes_cli.auth import get_provider_auth_state

        state = get_provider_auth_state("nous")
        return state if isinstance(state, dict) else {}
    except Exception:  # noqa: BLE001 - 旧版 Hermes / 独立测试
        return {}


def _nous_configured() -> bool:
    """Hermes 自带的 Nous Portal 是否已登录（只看本地 auth 状态，不发网络请求）。"""
    state = _nous_auth_state()
    if not state:
        return False
    if str(state.get("account_tier") or "").strip().lower() == "anonymous":
        return False
    return bool(state.get("access_token") or state.get("refresh_token"))


def _nous_fetch_account(fresh: bool) -> dict[str, Any]:
    cache_key = "nous:account"
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return cached
    try:
        from hermes_cli.auth import nous_portal_base_url, resolve_nous_access_token
    except Exception as exc:  # noqa: BLE001
        raise ProviderError("当前 Hermes 版本不支持 Nous Portal 查询") from exc
    if not _nous_configured():
        raise AuthError("未登录 Nous Portal（hermes login）")
    try:
        access_token = resolve_nous_access_token()
        base = nous_portal_base_url(_nous_auth_state()) or "https://portal.nousresearch.com"
    except Exception as exc:  # noqa: BLE001
        msg = str(exc) or "未登录 Nous Portal"
        low = msg.lower()
        if "not logged" in low or "auth_missing" in low or "no access token" in low:
            raise AuthError("未登录 Nous Portal（hermes login）") from exc
        raise ProviderError(f"Nous Portal 登录状态不可用: {msg}") from exc
    status, payload = _http_json(
        f"{str(base).rstrip('/')}/api/oauth/account",
        {"Authorization": f"Bearer {access_token}", "Accept": "application/json", "User-Agent": _USER_AGENT},
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if status != 200 or not isinstance(payload, dict):
        raise ProviderError(f"Nous Portal 账户接口 HTTP {status}")
    if isinstance(payload.get("error"), str):
        raise ProviderError(f"Nous Portal 错误: {payload['error']}")
    if str(payload.get("account_tier") or "").strip().lower() == "anonymous":
        raise AuthError("未登录 Nous Portal 账号")
    _cache_put(cache_key, payload)
    return payload


def _balance_nous(token: str, fresh: bool) -> dict[str, Any]:
    account = _nous_fetch_account(fresh)
    raw_access = account.get("paid_service_access")
    access: dict[str, Any] = raw_access if isinstance(raw_access, dict) else {}
    raw_sub = account.get("subscription")
    sub: dict[str, Any] = raw_sub if isinstance(raw_sub, dict) else {}
    paid_access = access.get("allowed") if access.get("allowed") is not None else access.get("paid_access")
    total = access.get("total_usable_credits")
    sub_rem = access.get("subscription_credits_remaining")
    pur_rem = access.get("purchased_credits_remaining")
    if total is None and sub.get("credits_remaining") is not None:
        total = _to_float(sub.get("credits_remaining")) + _to_float(sub.get("rollover_credits"))
    if total is None and sub_rem is not None:
        total = _to_float(sub_rem) + _to_float(pur_rem)
    infos: list[dict[str, Any]] = []
    if total is not None:
        infos.append(
            {
                "currency": "USD",
                "total": round(_to_float(total), 6),
                "topped_up": round(_to_float(pur_rem), 6),
                "granted": round(_to_float(sub_rem), 6),
            }
        )
    return {
        "available": paid_access if isinstance(paid_access, bool) else None,
        "infos": infos,
        "tokens": None,
    }


# ==================================================================== OpenRouter

_OPENROUTER_BASE = "https://openrouter.ai/api/v1"


def _openrouter_get(path: str, params: dict[str, Any] | None, key: str, fresh: bool) -> dict[str, Any]:
    query = urllib.parse.urlencode(params) if params else ""
    url = f"{_OPENROUTER_BASE}{path}" + (f"?{query}" if query else "")
    cache_key = f"openrouter:{path}:{query}:{_sha(key)}"
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return cached
    status, payload = _http_json(
        url,
        {"Authorization": f"Bearer {key}", "Accept": "application/json", "User-Agent": _USER_AGENT},
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if status != 200 or not isinstance(payload, dict):
        raise ProviderError(f"OpenRouter 接口 HTTP {status}")
    _cache_put(cache_key, payload)
    return payload


def _or_management_key(api_key: str) -> str:
    return _secret("OPENROUTER_MANAGEMENT_KEY") or api_key


def _usage_openrouter(key: str, window: list[date], fresh: bool):
    allowed = {d.isoformat() for d in window}
    try:
        payload = _openrouter_get("/activity", None, _or_management_key(key), fresh)
        rows = payload.get("data")
        if not isinstance(rows, list):
            raise ProviderError("OpenRouter activity 返回了无法识别的结构")
        daymap: dict[str, dict[str, dict[str, Any]]] = {}
        models: set[str] = set()
        for row in rows:
            if not isinstance(row, dict):
                continue
            date_str = str(row.get("date") or "")[:10]
            if date_str not in allowed:
                continue
            model = str(row.get("model") or "")
            if model:
                models.add(model)
            cell = daymap.setdefault(date_str, {}).setdefault(
                model, {"cost": 0.0, "tokens": 0, "requests": 0}
            )
            cell["cost"] += _to_float(row.get("usage"))
            cell["tokens"] += _to_int(row.get("prompt_tokens")) + _to_int(row.get("completion_tokens"))
            cell["requests"] += _to_int(row.get("requests"))
        return daymap, models, "USD"
    except Exception:  # noqa: BLE001 - 普通 key 无权读 activity，退回 /key 的今日花费
        pass
    data = _openrouter_get("/key", None, key, fresh).get("data")
    if not isinstance(data, dict):
        raise ProviderError("OpenRouter /key 返回了无法识别的结构")
    today = datetime.now().date().isoformat()
    today_cost = data.get("usage_daily")
    daymap = {
        today: {
            "": {
                "cost": _to_float(today_cost) if today_cost is not None else 0.0,
                "tokens": 0,
                "requests": None,
            }
        }
    }
    return daymap, set(), "USD"


def _balance_openrouter(key: str, fresh: bool) -> dict[str, Any]:
    infos: list[dict[str, Any]] = []
    available: bool | None = None
    try:
        credits = _openrouter_get("/credits", None, _or_management_key(key), fresh).get("data")
        if isinstance(credits, dict) and credits.get("total_credits") is not None:
            total_credits = _to_float(credits.get("total_credits"))
            total_usage = _to_float(credits.get("total_usage"))
            remaining = total_credits - total_usage
            infos.append(
                {
                    "currency": "USD",
                    "total": round(remaining, 6),
                    "topped_up": round(total_credits, 6),
                    "granted": 0.0,
                }
            )
            available = remaining > 0
    except Exception:  # noqa: BLE001 - /credits 需要账户级/管理密钥；普通 key 退回 /key 限额
        pass
    if not infos:
        data = _openrouter_get("/key", None, key, fresh).get("data")
        if isinstance(data, dict) and data.get("limit_remaining") is not None:
            remaining = _to_float(data.get("limit_remaining"))
            infos.append(
                {
                    "currency": "USD",
                    "total": round(remaining, 6),
                    "topped_up": round(_to_float(data.get("limit")), 6),
                    "granted": 0.0,
                }
            )
            available = remaining > 0
    return {"available": available, "infos": infos, "tokens": None}


# ================================================================ Moonshot / Kimi

# .cn 与 .ai 的 key 互不通用；余额单位分别是 CNY / USD。先试 .cn，401 时试 .ai。
_MOONSHOT_HOSTS = (("https://api.moonshot.cn", "CNY"), ("https://api.moonshot.ai", "USD"))


def _balance_moonshot(key: str, fresh: bool) -> dict[str, Any]:
    cache_key = f"moonshot:balance:{_sha(key)}"
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return cached
    last_status = 0
    for base, currency in _MOONSHOT_HOSTS:
        status, payload = _http_json(
            f"{base}/v1/users/me/balance",
            {"Authorization": f"Bearer {key}", "Accept": "application/json", "User-Agent": _USER_AGENT},
        )
        last_status = status
        if status in (401, 403):
            continue
        if status != 200 or not isinstance(payload, dict):
            raise ProviderError(f"Moonshot 余额接口 HTTP {status}")
        if payload.get("status") is False or payload.get("code") not in (0, "0", None):
            raise ProviderError(f"Moonshot 平台错误: {payload.get('code')}")
        data = payload.get("data")
        if not isinstance(data, dict):
            raise ProviderError("Moonshot 余额接口返回空数据")
        available = _to_float(data.get("available_balance"))
        result = {
            "available": available > 0,
            "infos": [
                {
                    "currency": currency,
                    "total": available,
                    "topped_up": _to_float(data.get("cash_balance")),
                    "granted": _to_float(data.get("voucher_balance")),
                }
            ],
            "tokens": None,
        }
        _cache_put(cache_key, result)
        return result
    raise AuthError(f"HTTP {last_status or 401}")


# ================================================================== SiliconFlow

# .cn / .com 各自独立的账号与币种；先试 .cn，401 时试 .com。
_SILICONFLOW_HOSTS = (("https://api.siliconflow.cn", "CNY"), ("https://api.siliconflow.com", "USD"))


def _balance_siliconflow(key: str, fresh: bool) -> dict[str, Any]:
    cache_key = f"siliconflow:balance:{_sha(key)}"
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return cached
    last_status = 0
    for base, currency in _SILICONFLOW_HOSTS:
        status, payload = _http_json(
            f"{base}/v1/user/info",
            {"Authorization": f"Bearer {key}", "Accept": "application/json", "User-Agent": _USER_AGENT},
        )
        last_status = status
        if status in (401, 403):
            continue
        if status != 200 or not isinstance(payload, dict):
            raise ProviderError(f"SiliconFlow 接口 HTTP {status}")
        if payload.get("code") != 20000 or payload.get("status") is False:
            raise ProviderError(f"SiliconFlow 平台错误: {payload.get('message') or payload.get('code')}")
        data = payload.get("data")
        if not isinstance(data, dict):
            raise ProviderError("SiliconFlow 返回空数据")
        total = _to_float(data.get("totalBalance"))
        result = {
            "available": total > 0,
            "infos": [
                {
                    "currency": currency,
                    "total": total,
                    "topped_up": _to_float(data.get("chargeBalance")),
                    "granted": _to_float(data.get("balance")),
                }
            ],
            "tokens": None,
        }
        _cache_put(cache_key, result)
        return result
    raise AuthError(f"HTTP {last_status or 401}")


# ======================================================= OpenAI (Admin/Usage API)
# 需要 Admin Key（sk-admin-...）；只提供按日花费，不提供预付余额与 tokens。

_OPENAI_BASE = "https://api.openai.com"


def _usage_openai(key: str, window: list[date], fresh: bool):
    start = int(datetime.combine(window[0], datetime.min.time(), tzinfo=timezone.utc).timestamp())
    end = int(datetime.combine(window[-1] + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc).timestamp())
    params = {"start_time": start, "end_time": end, "bucket_width": "1d", "limit": 31}
    query = urllib.parse.urlencode(params)
    cache_key = f"openai:costs:{query}:{_sha(key)}"
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return cached
    status, payload = _http_json(
        f"{_OPENAI_BASE}/v1/organization/costs?{query}",
        {"Authorization": f"Bearer {key}", "Accept": "application/json", "User-Agent": _USER_AGENT},
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if status != 200 or not isinstance(payload, dict):
        raise ProviderError(f"OpenAI costs 接口 HTTP {status}")
    daymap: dict[str, dict[str, dict[str, Any]]] = {}
    currency = "USD"
    for bucket in payload.get("data") or []:
        if not isinstance(bucket, dict):
            continue
        start_time = bucket.get("start_time")
        if not isinstance(start_time, (int, float)):
            continue
        date_str = datetime.fromtimestamp(start_time, tz=timezone.utc).date().isoformat()
        total = 0.0
        for row in bucket.get("results") or []:
            if not isinstance(row, dict):
                continue
            amount = row.get("amount")
            if isinstance(amount, dict):
                total += _to_float(amount.get("value"))
                if amount.get("currency"):
                    currency = str(amount.get("currency")).upper()
        cell = daymap.setdefault(date_str, {}).setdefault("", {"cost": 0.0, "tokens": 0, "requests": None})
        cell["cost"] += total
    result = (daymap, set(), currency)
    _cache_put(cache_key, result)
    return result


# ==================================================== Anthropic (Admin/Cost API)
# 需要 Admin Key（sk-ant-admin-...）；cost_report 的 amount 是辅币单位（美分）字符串。

_ANTHROPIC_BASE = "https://api.anthropic.com"


def _usage_anthropic(key: str, window: list[date], fresh: bool):
    params = {
        "starting_at": f"{window[0].isoformat()}T00:00:00Z",
        "ending_at": f"{(window[-1] + timedelta(days=1)).isoformat()}T00:00:00Z",
        "bucket_width": "1d",
        "limit": 31,
    }
    query = urllib.parse.urlencode(params)
    cache_key = f"anthropic:cost:{query}:{_sha(key)}"
    if not fresh:
        cached = _cache_get(cache_key)
        if cached is not None:
            return cached
    status, payload = _http_json(
        f"{_ANTHROPIC_BASE}/v1/organizations/cost_report?{query}",
        {
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    if status in (401, 403):
        raise AuthError(f"HTTP {status}")
    if status != 200 or not isinstance(payload, dict):
        raise ProviderError(f"Anthropic cost_report 接口 HTTP {status}")
    daymap: dict[str, dict[str, dict[str, Any]]] = {}
    currency = "USD"
    for bucket in payload.get("data") or []:
        if not isinstance(bucket, dict):
            continue
        date_str = str(bucket.get("starting_at") or "")[:10]
        if not date_str:
            continue
        total = 0.0
        for row in bucket.get("results") or []:
            if not isinstance(row, dict):
                continue
            total += _to_float(row.get("amount")) / 100.0
            if row.get("currency"):
                currency = str(row.get("currency")).upper()
        cell = daymap.setdefault(date_str, {}).setdefault("", {"cost": 0.0, "tokens": 0, "requests": None})
        cell["cost"] += total
    result = (daymap, set(), currency)
    _cache_put(cache_key, result)
    return result


# -- dispatch ------------------------------------------------------------------


def _usage(provider: str, token: str, window: list[date], fresh: bool):
    if provider == "deepseek":
        return _usage_deepseek(token, window, fresh)
    if provider == "longcat":
        return _usage_longcat(token, window, fresh)
    if provider == "bigmodel":
        return _usage_bigmodel(token, window, fresh)
    if provider == "mimo":
        return _usage_mimo(token, window, fresh)
    if provider == "openrouter":
        return _usage_openrouter(token, window, fresh)
    if provider == "openai":
        return _usage_openai(token, window, fresh)
    if provider == "anthropic":
        return _usage_anthropic(token, window, fresh)
    if provider in ("nous", "moonshot", "siliconflow", "dashscope"):
        return None  # 只提供余额，没有公开的分日用量接口
    raise ProviderError(f"未知服务商: {provider}")


def _balance(provider: str, token: str, fresh: bool) -> dict[str, Any]:
    if provider == "deepseek":
        return _balance_deepseek(token, fresh)
    if provider == "longcat":
        return _balance_longcat(token, fresh)
    if provider == "bigmodel":
        return _balance_bigmodel(token, fresh)
    if provider == "dashscope":
        ak_id, ak_secret = _ak_for(provider)
        return _balance_dashscope(ak_id, ak_secret, fresh)
    if provider == "mimo":
        return _balance_mimo(token, fresh)
    if provider == "nous":
        return _balance_nous(token, fresh)
    if provider == "openrouter":
        return _balance_openrouter(token, fresh)
    if provider == "moonshot":
        return _balance_moonshot(token, fresh)
    if provider == "siliconflow":
        return _balance_siliconflow(token, fresh)
    if provider in ("openai", "anthropic"):
        return {"available": None, "infos": [], "tokens": None}
    raise ProviderError(f"未知服务商: {provider}")


def _validate_web_token(provider: str, token: str, fresh: bool) -> None:
    now = datetime.now()
    if provider == "deepseek":
        _ds_platform_get("/api/v0/usage/cost", {"month": now.month, "year": now.year}, token, fresh)
    elif provider == "longcat":
        _lcat_post("/api/pay/quota/metering/token-usage/overview", token, fresh)
    elif provider == "bigmodel":
        month_start = now.replace(day=1, hour=0, minute=0, second=0)
        _bm_get(
            "/api/monitor/usage/model-usage",
            {
                "startTime": month_start.strftime("%Y-%m-%d %H:%M:%S"),
                "endTime": now.strftime("%Y-%m-%d %H:%M:%S"),
            },
            token,
            fresh,
        )
    else:
        raise ProviderError(f"{provider} 不使用 Web Token")


def _configured(meta: dict[str, Any]) -> bool:
    auth = meta.get("auth")
    if auth in ("api_key", "admin"):
        return bool(_api_key_for(meta["id"]))
    if auth == "access_key":
        ak_id, ak_secret = _ak_for(meta["id"])
        return bool(ak_id and ak_secret)
    if auth == "oauth":
        return _nous_configured()
    return bool(_load_token(meta["id"]))


def _providers_status() -> list[dict[str, Any]]:
    return [{**meta, "configured": _configured(meta)} for meta in PROVIDER_META]


# -- routes --------------------------------------------------------------------


@router.get("/summary")
def summary(
    provider: str = Query(default="deepseek"),
    model: str = Query(default=""),
    fresh: int = Query(default=0),
) -> dict[str, Any]:
    provider = (provider or "deepseek").strip().lower()
    if provider not in _PROVIDER_IDS:
        provider = "deepseek"
    meta = _meta(provider)
    now = datetime.now()
    today = now.date()
    window = [today - timedelta(days=offset) for offset in range(6, -1, -1)]
    force = bool(fresh)

    out: dict[str, Any] = {
        "ok": True,
        "provider": provider,
        "label": meta["label"],
        "short": meta["short"],
        "auth": meta["auth"],
        "login_url": meta["login_url"],
        "supports_cost": meta["supports_cost"],
        "model": model or "",
        "models": [],
        "providers": _providers_status(),
        "balance": None,
        "today": None,
        "last7": None,
        "currency": None,
        "token": {"present": False, "valid": None, "auth": meta["auth"]},
        "errors": {},
        "updated_at": now.isoformat(timespec="seconds"),
    }

    auth = meta["auth"]
    if auth in ("api_key", "admin"):
        token = _api_key_for(provider)
    elif auth == "access_key":
        ak_id, ak_secret = _ak_for(provider)
        token = ak_id if (ak_id and ak_secret) else ""
    elif auth == "oauth":
        token = "oauth" if _nous_configured() else ""
    else:
        token = _load_token(provider)
    out["token"]["present"] = bool(token)

    if not token:
        out["token"]["valid"] = False
        missing = "no_api_key" if auth in ("api_key", "admin", "access_key") else ("no_login" if auth == "oauth" else "no_token")
        out["errors"]["usage"] = missing
        if provider != "deepseek":
            out["errors"]["balance"] = missing
            return out
        # DeepSeek's balance uses its API key, so it can still work without the web token.
        try:
            out["balance"] = _balance(provider, token, force)
        except Exception as exc:  # noqa: BLE001 - surfaced to the UI
            out["errors"]["balance"] = str(exc)
        return out

    balance_auth_failed = False
    try:
        out["balance"] = _balance(provider, token, force)
    except AuthError as exc:
        balance_auth_failed = True
        out["errors"]["balance"] = f"token_invalid: {exc}" if str(exc) else "token_invalid"
    except Exception as exc:  # noqa: BLE001
        out["errors"]["balance"] = str(exc)

    try:
        usage_result = _usage(provider, token, window, force)
    except AuthError as exc:
        out["token"]["valid"] = False
        out["errors"]["usage"] = f"token_invalid: {exc}" if str(exc) else "token_invalid"
        return out
    except Exception as exc:  # noqa: BLE001
        out["errors"]["usage"] = str(exc)
        return out

    if usage_result is None:
        # 只有余额的服务商（Nous / Moonshot / SiliconFlow）：没有分日用量
        out["token"]["valid"] = not balance_auth_failed
        bal = out.get("balance")
        if isinstance(bal, dict) and isinstance(bal.get("infos"), list) and bal["infos"]:
            out["currency"] = bal["infos"][0].get("currency")
        return out

    daymap, models, currency = usage_result
    out["token"]["valid"] = True
    out["currency"] = currency

    def totals(mname: str) -> dict[str, Any]:
        cost = 0.0
        has_cost = False
        tokens = 0
        requests = 0
        has_requests = False
        for day in window:
            rec = daymap.get(day.isoformat(), {}).get(mname)
            if not rec:
                continue
            if rec.get("cost") is not None:
                cost += float(rec["cost"])
                has_cost = True
            tokens += int(round(rec.get("tokens") or 0))
            if rec.get("requests") is not None:
                requests += int(rec["requests"])
                has_requests = True
        return {
            "cost": round(cost, 6) if has_cost else None,
            "tokens": tokens,
            "requests": requests if has_requests else None,
        }

    ranked = sorted(models, key=lambda m: (-totals(m)["tokens"], m)) if models else []
    out["models"] = ranked
    chosen = model if model else (ranked[0] if ranked else "")

    days_out: list[dict[str, Any]] = []
    total_cost = 0.0
    has_cost = False
    total_tokens = 0
    total_requests = 0
    has_requests = False
    for day in window:
        date_str = day.isoformat()
        rec = daymap.get(date_str, {}).get(chosen) or {}
        row_cost = rec.get("cost")
        if row_cost is not None:
            has_cost = True
        row_requests = rec.get("requests")
        if row_requests is not None:
            has_requests = True
        row = {
            "date": date_str,
            "cost": round(float(row_cost), 6) if row_cost is not None else None,
            "tokens": int(round(rec.get("tokens") or 0)),
            "requests": int(row_requests) if row_requests is not None else None,
        }
        days_out.append(row)
        if row["cost"] is not None:
            total_cost += row["cost"]
        total_tokens += row["tokens"]
        if row["requests"] is not None:
            total_requests += row["requests"]

    out["model"] = chosen
    out["today"] = dict(days_out[-1])
    out["last7"] = {
        "start": days_out[0]["date"],
        "end": days_out[-1]["date"],
        "cost": round(total_cost, 6) if has_cost else None,
        "tokens": total_tokens,
        "requests": total_requests if has_requests else None,
        "days": days_out,
    }
    return out


@router.get("/token")
def token_status(provider: str = Query(default="deepseek"), fresh: int = Query(default=0)) -> dict[str, Any]:
    provider = (provider or "deepseek").strip().lower()
    if provider not in _PROVIDER_IDS:
        provider = "deepseek"
    meta = _meta(provider)
    auth = meta["auth"]
    if auth in ("api_key", "admin"):
        token = _api_key_for(provider)
        return {"present": bool(token), "valid": bool(token), "auth": auth}
    if auth == "access_key":
        ak_id, ak_secret = _ak_for(provider)
        ok = bool(ak_id and ak_secret)
        return {"present": ok, "valid": ok, "auth": auth}
    if auth == "oauth":
        ok = _nous_configured()
        return {"present": ok, "valid": ok, "auth": "oauth"}
    token = _load_token(provider)
    if not token:
        return {"present": False, "valid": False, "auth": "web"}
    try:
        _validate_web_token(provider, token, bool(fresh))
    except AuthError:
        return {"present": True, "valid": False, "auth": "web"}
    except Exception as exc:  # noqa: BLE001
        return {"present": True, "valid": None, "error": str(exc), "auth": "web"}
    return {"present": True, "valid": True, "auth": "web"}


@router.post("/token")
def save_token(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    provider = str(body.get("provider") or "deepseek").strip().lower()
    if provider not in _PROVIDER_IDS:
        return {"ok": False, "error": f"未知服务商: {provider}"}
    meta = _meta(provider)
    if meta["auth"] != "web":
        kind = {
            "api_key": "API Key",
            "admin": "Admin Key",
            "oauth": "OAuth 登录",
            "access_key": "AccessKey 对",
        }.get(meta["auth"], str(meta["auth"]))
        return {"ok": False, "error": f"{meta['label']} 使用 {kind}，无需 Web Token"}

    token = str(body.get("token") or "").strip()
    if len(token) < 16 or "\n" in token:
        return {"ok": False, "error": "Token 为空或格式不正确"}

    try:
        _validate_web_token(provider, token, True)
    except AuthError as exc:
        return {"ok": False, "error": f"Token 校验失败: {exc or '已过期'}"}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"Token 校验请求失败: {exc}"}

    try:
        _save_token(provider, token)
    except OSError as exc:
        return {"ok": False, "error": f"写入 token 文件失败: {exc}"}

    with _cache_lock:
        _cache.clear()
    return {"ok": True}
