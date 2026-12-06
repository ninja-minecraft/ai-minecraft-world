#!/usr/bin/env python3
"""Collect month-to-date add_ele aggregates from Tuya's India cloud."""

import argparse
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo


INDIA_ENDPOINT = "https://openapi.tuyain.com"
INDIA_TIME = ZoneInfo("Asia/Kolkata")
ACTIVATED_AT = "2026-12-06T01:14:15+05:30"


class CollectorError(RuntimeError):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def signed_headers(access_id, access_key, target, timestamp, token=""):
    body_hash = hashlib.sha256(b"").hexdigest()
    string_to_sign = f"GET\n{body_hash}\n\n{target}"
    message = access_id + token + timestamp + string_to_sign
    signature = hmac.new(
        access_key.encode(), message.encode(), hashlib.sha256
    ).hexdigest().upper()
    headers = {
        "client_id": access_id, "t": timestamp,
        "sign_method": "HMAC-SHA256", "sign": signature,
    }
    if token:
        headers["access_token"] = token
    return headers


class TuyaClient:
    def __init__(self, access_id, access_key):
        self.access_id = access_id
        self.access_key = access_key
        self.opener = urllib.request.build_opener(NoRedirect())

    def get(self, path, params=None, token=""):
        query = urllib.parse.urlencode(sorted((params or {}).items()))
        target = path + ("?" + query if query else "")
        headers = signed_headers(
            self.access_id, self.access_key, target,
            str(time.time_ns() // 1_000_000), token,
        )
        request = urllib.request.Request(INDIA_ENDPOINT + target, headers=headers)
        try:
            with self.opener.open(request, timeout=30) as response:
                payload = json.load(response)
        except urllib.error.HTTPError as error:
            raise CollectorError(f"Tuya HTTP error {error.code}") from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise CollectorError("Tuya connection failed; check network and India endpoint") from None
        except (ValueError, UnicodeError):
            raise CollectorError("Tuya returned invalid JSON") from None
        if not isinstance(payload, dict):
            raise CollectorError("Tuya response must be an object")
        if payload.get("success") is not True:
            code = str(payload.get("code", "unknown"))
            if not re.fullmatch(r"\d{1,12}", code):
                code = "unknown"
            # Server messages may echo private request values.
            raise CollectorError(
                f"Tuya API error {code}; check credentials, project authorization, "
                "Statistics service access, and product support"
            )
        if "result" not in payload:
            raise CollectorError("Tuya response has no result")
        return payload["result"]


def number(value, description, positive=False):
    if isinstance(value, bool) or not isinstance(value, (str, int, float, Decimal)):
        raise CollectorError(f"{description} must be numeric")
    try:
        result = Decimal(str(value))
    except InvalidOperation:
        raise CollectorError(f"{description} must be numeric") from None
    if not result.is_finite() or result < 0 or (positive and result == 0):
        raise CollectorError(f"{description} must be finite and {'positive' if positive else 'nonnegative'}")
    return result


def period(activated_at, now):
    try:
        activation = datetime.fromisoformat(activated_at)
    except ValueError:
        raise CollectorError("Activation timestamp must be an ISO timestamp with UTC offset") from None
    if activation.tzinfo is None:
        raise CollectorError("Activation timestamp must include a UTC offset")
    local_now = now.astimezone(INDIA_TIME)
    activation = activation.astimezone(INDIA_TIME)
    if activation > local_now:
        raise CollectorError("Device activation is in the future")
    month_start = local_now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return max(month_start, activation), local_now, activation > month_start


def collect(client, device_id, activated_at, now, kwh_per_unit=None):
    start, end, partial_month = period(activated_at, now)
    factor = None if kwh_per_unit is None else number(
        kwh_per_unit, "kWh conversion factor", positive=True
    )
    token_result = client.get("/v1.0/token", {"grant_type": "1"})
    if not isinstance(token_result, dict) or not isinstance(token_result.get("access_token"), str) \
            or not token_result["access_token"]:
        raise CollectorError("Tuya token response has no access token")
    token = token_result["access_token"]
    base = "/v1.0/devices/" + urllib.parse.quote(device_id, safe="")
    types = client.get(base + "/all-statistic-type", {"code": "add_ele"}, token)
    if not isinstance(types, list):
        raise CollectorError("Tuya statistic types must be a list")
    matches = [item for item in types if isinstance(item, dict) and item.get("code") == "add_ele"]
    if len(matches) != 1 or matches[0].get("stat_type") != "sum":
        raise CollectorError("Device must support add_ele sum statistics; no status/event fallback")
    result = client.get(base + "/statistics/days", {
        "code": "add_ele", "start_day": start.strftime("%Y%m%d"),
        "end_day": end.strftime("%Y%m%d"), "stat_type": "sum",
    }, token)
    if not isinstance(result, dict) or not isinstance(result.get("days"), dict) \
            or not result["days"]:
        raise CollectorError("Tuya returned no daily energy statistics; this is not zero usage")
    expected = []
    day = start.date()
    while day <= end.date():
        expected.append(day.strftime("%Y%m%d"))
        day += timedelta(days=1)
    days = {}
    for date_key, value in result["days"].items():
        if date_key not in expected:
            raise CollectorError("Tuya returned a day outside the requested period")
        days[date_key] = number(value, "Daily energy aggregate")
    total = sum(days.values(), Decimal(0))
    missing = sorted(set(expected) - days.keys())
    return {
        "source": "tuya_cloud_statistics", "code": "add_ele", "stat_type": "sum",
        "fetched_at": now.astimezone(timezone.utc).isoformat(),
        "timezone": "Asia/Kolkata", "month": end.strftime("%Y-%m"),
        "requested_start": start.isoformat(), "requested_end": end.isoformat(),
        "first_bucket_date": start.date().isoformat(),
        "partial_month": partial_month, "missing_days": missing,
        "coverage": "missing_days" if missing else "reported_days",
        "current_day_provisional": True,
        "raw_reported_total": str(total),
        "daily_raw": {key: str(days[key]) for key in sorted(days)},
        "kwh_per_unit": None if factor is None else str(factor),
        "reported_kwh": None if factor is None else str(total * factor),
        "conversion_status": "unverified" if factor is None else "configured",
    }


def write_reading(path, reading):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, delete=False
        ) as output:
            temporary = Path(output.name)
            json.dump(reading, output, indent=2, allow_nan=False)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", default="data/energy/latest.json")
    parser.add_argument(
        "--kwh-per-unit",
        help="Confirmed multiplier from cloud aggregate units to kWh (no assumed default)",
    )
    args = parser.parse_args()
    try:
        names = ("TUYA_ACCESS_ID", "TUYA_ACCESS_KEY", "TUYA_DEVICE_ID")
        config = {}
        for name in names:
            value = os.environ.get(name)
            if not value or not value.strip():
                raise CollectorError(f"Missing environment variable {name}")
            config[name] = value
        if not re.fullmatch(r"[A-Za-z0-9_-]+", config["TUYA_DEVICE_ID"]):
            raise CollectorError("TUYA_DEVICE_ID has invalid characters")
        reading = collect(
            TuyaClient(config["TUYA_ACCESS_ID"], config["TUYA_ACCESS_KEY"]),
            config["TUYA_DEVICE_ID"], ACTIVATED_AT,
            datetime.now(timezone.utc), args.kwh_per_unit,
        )
        write_reading(args.output, reading)
    except (CollectorError, OSError) as error:
        message = str(error) if isinstance(error, CollectorError) else "Cannot save energy reading"
        print(f"Energy collection failed: {message}", file=sys.stderr)
        return 1
    if reading["conversion_status"] == "unverified":
        print("Raw statistics saved; kWh conversion is unverified. Compare with the app before configuring it.",
              file=sys.stderr)
    print(json.dumps(reading, allow_nan=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
