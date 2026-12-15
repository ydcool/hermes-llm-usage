"""DS Usage — DeepSeek 用量与余额 backend for Hermes Desktop.

Routes (mounted at ``/api/plugins/ds-usage/``):

    GET  /summary?model=&fresh=1   balance + today + last7 + models + token status
    GET  /token?fresh=1            web-token presence/validity
    POST /token {"token": "..."}   validate and save the web token

Data sources:

* balance  — ``https://api.deepseek.com/user/balance`` with ``DEEPSEEK_API_KEY``
             (resolved through ``agent.secret_scope.get_secret``)
* usage    — ``https://platform.deepseek.com/api/v0/usage/{cost,amount}``
             with the platform web token (``userToken.value`` from the site's
             localStorage).

The web token is read from ``DS_WEB_TOKEN`` env, else the plugin cache file
``~/.cache/ds-web-token``. The desktop half writes it through ``POST /token``
after reading it out of the in-app preview browser.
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

_PLATFORM = "https://platform.deepseek.com"
_BALANCE_API = "https://api.deepseek.com/user/balance"
_USER_AGENT = "Mozilla/5.0"
_TIMEOUT = 15.0
_CACHE_TTL = 25.0

_cache_lock = threading.Lock()
_cache: dict[str, tuple[float, Any]] = {}


class TokenInvalid(Exception):
    """The DeepSeek platform web token is rejected (expired / logged out)."""


# -- config / token files ------------------------------------------------------


def _api_key() -> str:
    """DEEPSEEK_API_KEY via Hermes's secret scope (falls back to os.environ)."""
    try:
        from agent.secret_scope import get_secret

        value = (get_secret("DEEPSEEK_API_KEY") or "").strip()
        if value:
            return value
    except Exception:  # noqa: BLE001 - outside Hermes (e.g. unit tests)
        pass
    return (os.environ.get("DEEPSEEK_API_KEY") or "").strip()


def _token_file() -> Path:
    raw = (os.environ.get("DS_WEB_TOKEN_FILE") or "").strip()
    if raw:
        return Path(raw).expanduser()
    return Path.home() / ".cache" / "ds-web-token"


def _load_token() -> str:
    env_val = (os.environ.get("DS_WEB_TOKEN") or "").strip()
    if env_val:
        return env_val
    try:
        return _token_file().read_text(encoding="utf-8").strip()
    except OSError:
        return ""


# -- HTTP helpers ---------------------------------------------------------------


def _http_json(url: str, headers: dict[str, str]) -> tuple[int, Any]:
    req = urllib.request.Request(url, headers=headers)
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
        except Exception:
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


def _platform_get(path: str, params: dict[str, Any], token: str, fresh: bool) -> Any:
    """GET a platform.deepseek.com API; returns ``payload['data']``."""
    query = urllib.parse.urlencode(params)
    url = f"{_PLATFORM}{path}?{query}"
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]
    key = f"platform:{path}:{query}:{token_hash}"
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
        raise TokenInvalid(f"HTTP {status}")
    if not isinstance(payload, dict):
        raise RuntimeError(f"DeepSeek 平台返回了无法解析的响应 (HTTP {status})")
    code = payload.get("code")
    if code != 0:
        msg = str(payload.get("msg") or payload.get("biz_msg") or f"code={code}")
        if code in (40001, 40002, 40003, 401) or "Authorization" in msg or "登录" in msg:
            raise TokenInvalid(msg)
        raise RuntimeError(f"DeepSeek 平台错误: {msg} (code={code})")
    data = payload.get("data")
    if data is None:
        raise RuntimeError("DeepSeek 平台返回空数据")
    _cache_put(key, data)
    return data


def _to_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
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


def _merge_month(
    cost_data: Any,
    amount_data: Any,
    daymap: dict[str, dict[str, dict[str, float]]],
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
            entry = row.setdefault(model, {"cost": 0.0, "tokens": 0.0, "requests": 0})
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
            entry = row.setdefault(model, {"cost": 0.0, "tokens": 0.0, "requests": 0})
            entry["tokens"] += _usage_sum(item.get("usage"), skip_request=True)
            entry["requests"] += _usage_requests(item.get("usage"))


# -- balance -----------------------------------------------------------------------


def _fetch_balance(fresh: bool) -> dict[str, Any]:
    if not fresh:
        cached = _cache_get("balance")
        if cached is not None:
            return cached
    api_key = _api_key()
    if not api_key:
        raise RuntimeError("未配置 DEEPSEEK_API_KEY")

    status, payload = _http_json(
        _BALANCE_API,
        {
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    if status != 200 or not isinstance(payload, dict):
        raise RuntimeError(f"余额接口 HTTP {status}")
    if not payload.get("is_available"):
        # Still return the infos when present (account could be out of credit).
        pass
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
    result = {"available": bool(payload.get("is_available")), "infos": infos}
    _cache_put("balance", result)
    return result


# -- routes ------------------------------------------------------------------------


@router.get("/summary")
def summary(
    model: str = Query(default=""),
    fresh: int = Query(default=0),
) -> dict[str, Any]:
    now = datetime.now()
    today = now.date()
    window = [today - timedelta(days=offset) for offset in range(6, -1, -1)]
    force = bool(fresh)

    out: dict[str, Any] = {
        "ok": True,
        "model": model or "",
        "models": [],
        "balance": None,
        "today": None,
        "last7": None,
        "token": {"present": False, "valid": None},
        "errors": {},
        "updated_at": now.isoformat(timespec="seconds"),
    }

    try:
        out["balance"] = _fetch_balance(force)
    except Exception as exc:  # noqa: BLE001 - surfaced to the UI
        out["errors"]["balance"] = str(exc)

    token = _load_token()
    out["token"]["present"] = bool(token)
    if not token:
        out["token"]["valid"] = False
        out["errors"]["usage"] = "no_token"
        return out

    try:
        daymap: dict[str, dict[str, dict[str, float]]] = {}
        models: set[str] = set()
        months = sorted({(d.year, d.month) for d in window}, reverse=True)
        for year, month in months:
            cost_data = _platform_get("/api/v0/usage/cost", {"month": month, "year": year}, token, force)
            amount_data = _platform_get("/api/v0/usage/amount", {"month": month, "year": year}, token, force)
            _merge_month(cost_data, amount_data, daymap, models)
    except TokenInvalid as exc:
        out["token"]["valid"] = False
        out["errors"]["usage"] = f"token_invalid: {exc}" if str(exc) else "token_invalid"
        return out
    except Exception as exc:  # noqa: BLE001
        out["errors"]["usage"] = str(exc)
        return out

    out["token"]["valid"] = True

    def window_totals(mname: str) -> dict[str, float]:
        cost = 0.0
        tokens = 0.0
        requests = 0
        for day in window:
            rec = daymap.get(day.isoformat(), {}).get(mname)
            if rec:
                cost += rec["cost"]
                tokens += rec["tokens"]
                requests += int(rec["requests"])
        return {"cost": cost, "tokens": tokens, "requests": requests}

    ranked = sorted(models, key=lambda m: (-window_totals(m)["tokens"], m))
    out["models"] = ranked

    chosen = model if model else (ranked[0] if ranked else "")
    out["model"] = chosen

    days_out: list[dict[str, Any]] = []
    total_cost = 0.0
    total_tokens = 0.0
    total_requests = 0
    for day in window:
        date_str = day.isoformat()
        rec = daymap.get(date_str, {}).get(chosen) or {}
        cost = round(rec.get("cost", 0.0), 6)
        tokens = int(round(rec.get("tokens", 0.0)))
        requests = int(rec.get("requests", 0))
        days_out.append({"date": date_str, "cost": cost, "tokens": tokens, "requests": requests})
        total_cost += cost
        total_tokens += tokens
        total_requests += requests

    today_row = days_out[-1]
    out["today"] = {
        "date": today_row["date"],
        "cost": today_row["cost"],
        "tokens": today_row["tokens"],
        "requests": today_row["requests"],
    }
    out["last7"] = {
        "start": days_out[0]["date"],
        "end": days_out[-1]["date"],
        "cost": round(total_cost, 6),
        "tokens": int(round(total_tokens)),
        "requests": total_requests,
        "days": days_out,
    }
    return out


@router.get("/token")
def token_status(fresh: int = Query(default=0)) -> dict[str, Any]:
    token = _load_token()
    if not token:
        return {"present": False, "valid": False}
    now = datetime.now()
    try:
        _platform_get(
            "/api/v0/usage/cost",
            {"month": now.month, "year": now.year},
            token,
            bool(fresh),
        )
    except TokenInvalid:
        return {"present": True, "valid": False}
    except Exception as exc:  # noqa: BLE001
        return {"present": True, "valid": None, "error": str(exc)}
    return {"present": True, "valid": True}


@router.post("/token")
def save_token(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    token = str(body.get("token") or "").strip()
    if len(token) < 16 or "\n" in token:
        return {"ok": False, "error": "Token 为空或格式不正确"}

    now = datetime.now()
    try:
        _platform_get(
            "/api/v0/usage/cost",
            {"month": now.month, "year": now.year},
            token,
            fresh=True,
        )
    except TokenInvalid as exc:
        return {"ok": False, "error": f"Token 校验失败: {exc or '已过期'}"}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"Token 校验请求失败: {exc}"}

    path = _token_file()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(token, encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
    except OSError as exc:
        return {"ok": False, "error": f"写入 token 文件失败: {exc}"}

    with _cache_lock:
        _cache.clear()
    return {"ok": True}
