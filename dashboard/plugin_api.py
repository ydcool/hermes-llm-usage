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
* ``mimo``     — ``XIAOMI_API_KEY`` for the official MiMo OpenAPI
  ``api.xiaomimimo.com/v1/platform/{balance,usage/daily}``.  Has money cost.

Every API key is resolved through ``agent.secret_scope.get_secret`` (falling back
to ``os.environ``).  Web tokens are validated and saved by ``POST /token``; the
desktop half reads them out of the in-app preview browser after the user logs in
there.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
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
    },
    {
        "id": "longcat",
        "label": "LongCat",
        "short": "LC",
        "auth": "web",
        "login_url": "https://longcat.chat/platform/usage",
        "supports_cost": False,
    },
    {
        "id": "bigmodel",
        "label": "BigModel",
        "short": "GLM",
        "auth": "web",
        "login_url": "https://open.bigmodel.cn/finance-center/finance/overview",
        "supports_cost": False,
    },
    {
        "id": "mimo",
        "label": "MiMo",
        "short": "MiMo",
        "auth": "api_key",
        "login_url": None,
        "supports_cost": True,
    },
]

_PROVIDER_IDS = {m["id"] for m in PROVIDER_META}

_TOKEN_SPECS: dict[str, dict[str, str]] = {
    "deepseek": {"env": "DS_WEB_TOKEN", "file_env": "DS_WEB_TOKEN_FILE", "default": "ds-web-token"},
    "longcat": {"env": "LONGCAT_TOKEN", "file_env": "LONGCAT_TOKEN_FILE", "default": "longcat-passport-token"},
    "bigmodel": {"env": "Z_WEB_TOKEN", "file_env": "Z_WEB_TOKEN_FILE", "default": "z-web-token"},
}

_PROVIDER_API_KEYS = {
    "deepseek": "DEEPSEEK_API_KEY",
    "mimo": "XIAOMI_API_KEY",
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
    env_name = _PROVIDER_API_KEYS.get(provider)
    return _secret(env_name) if env_name else ""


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
    tokens = None
    if isinstance(lot, dict) and lot:
        tokens = {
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
    raise ProviderError(f"未知服务商: {provider}")


def _balance(provider: str, token: str, fresh: bool) -> dict[str, Any]:
    if provider == "deepseek":
        return _balance_deepseek(token, fresh)
    if provider == "longcat":
        return _balance_longcat(token, fresh)
    if provider == "bigmodel":
        return _balance_bigmodel(token, fresh)
    if provider == "mimo":
        return _balance_mimo(token, fresh)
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


def _providers_status() -> list[dict[str, Any]]:
    out = []
    for meta in PROVIDER_META:
        if meta["auth"] == "api_key":
            configured = bool(_api_key_for(meta["id"]))
        else:
            configured = bool(_load_token(meta["id"]))
        out.append({**meta, "configured": configured})
    return out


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

    token = _api_key_for(provider) if meta["auth"] == "api_key" else _load_token(provider)
    out["token"]["present"] = bool(token)

    if not token:
        out["token"]["valid"] = False
        if meta["auth"] == "api_key":
            out["errors"]["usage"] = "no_api_key"
            out["errors"]["balance"] = "no_api_key"
            return out
        # DeepSeek's balance uses its API key, so it can still work without the web token.
        if provider == "deepseek":
            try:
                out["balance"] = _balance(provider, token, force)
            except Exception as exc:  # noqa: BLE001 - surfaced to the UI
                out["errors"]["balance"] = str(exc)
        else:
            out["errors"]["balance"] = "no_token"
        out["errors"]["usage"] = "no_token"
        return out

    try:
        out["balance"] = _balance(provider, token, force)
    except AuthError as exc:
        out["errors"]["balance"] = f"token_invalid: {exc}" if str(exc) else "token_invalid"
    except Exception as exc:  # noqa: BLE001
        out["errors"]["balance"] = str(exc)

    try:
        daymap, models, currency = _usage(provider, token, window, force)
    except AuthError as exc:
        out["token"]["valid"] = False
        out["errors"]["usage"] = f"token_invalid: {exc}" if str(exc) else "token_invalid"
        return out
    except Exception as exc:  # noqa: BLE001
        out["errors"]["usage"] = str(exc)
        return out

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
    if meta["auth"] == "api_key":
        token = _api_key_for(provider)
        return {"present": bool(token), "valid": bool(token), "auth": "api_key"}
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
        return {"ok": False, "error": f"{meta['label']} 使用 API Key，无需 Web Token"}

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
