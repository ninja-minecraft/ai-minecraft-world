#!/usr/bin/env python3
"""Persist measured add_ele increments from Tuya's India message queue."""

import argparse
import base64
import binascii
from datetime import datetime, timezone
from decimal import Decimal
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import signal
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

if __package__:
    from .tuya_energy import ACTIVATED_AT, CollectorError, INDIA_TIME, TuyaClient, number, write_reading
else:
    from tuya_energy import ACTIVATED_AT, CollectorError, INDIA_TIME, TuyaClient, number, write_reading


PULSAR_ENDPOINT = "pulsar+ssl://mqe.tuyain.com:7285/"
LOG = logging.getLogger("tuya-energy")


def timestamp_ms(value):
    if isinstance(value, bool) or not isinstance(value, int) or not 10**12 <= value < 10**13:
        raise CollectorError("Energy event requires a 13-digit integer reporting timestamp")
    return value


def load_energy_schema(client, device_id):
    auth = client.get("/v1.0/token", {"grant_type": "1"})
    if not isinstance(auth, dict) or not isinstance(auth.get("access_token"), str) or not auth["access_token"]:
        raise CollectorError("Tuya token response has no access token")
    result = client.get(
        "/v1.0/iot-03/devices/" + urllib.parse.quote(device_id, safe="") + "/specification",
        token=auth["access_token"],
    )
    if not isinstance(result, dict) or not isinstance(result.get("status"), list):
        raise CollectorError("Tuya specification response must contain a status list")
    entries = [item for item in result["status"] if isinstance(item, dict) and item.get("code") == "add_ele"]
    if len(entries) != 1 or entries[0].get("type") != "Integer":
        raise CollectorError("Device must expose one Integer add_ele schema")
    values = entries[0].get("values")
    if isinstance(values, str):
        try:
            values = json.loads(values)
        except ValueError:
            raise CollectorError("add_ele schema has invalid JSON") from None
    if not isinstance(values, dict):
        raise CollectorError("add_ele schema has no values")
    unit = str(values.get("unit", "")).lower()
    scale = values.get("scale")
    if unit not in ("kwh", "wh") or isinstance(scale, bool) or not isinstance(scale, int) or not 0 <= scale <= 9:
        raise CollectorError("add_ele schema requires a supported energy unit and integer scale")
    maximum = number(values.get("max"), "add_ele maximum", positive=True)
    if maximum != maximum.to_integral_value() or maximum > 2**31 - 1:
        raise CollectorError("add_ele maximum must be a bounded integer")
    factor = Decimal(10) ** -scale * (Decimal("0.001") if unit == "wh" else Decimal(1))
    return {"unit": unit, "scale": scale, "kwh_per_unit": str(factor), "max_raw": int(maximum)}


def decrypt_message(message, access_key):
    from Crypto.Cipher import AES
    from Crypto.Util.Padding import unpad
    try:
        raw = message.data()
        if len(raw) > 1024 * 1024:
            raise CollectorError("Tuya message exceeds the supported size")
        envelope = json.loads(raw)
        if not isinstance(envelope, dict) or not isinstance(envelope.get("data"), str):
            raise CollectorError("Tuya message has no encrypted data")
        if isinstance(envelope.get("protocol"), bool) or not isinstance(envelope.get("protocol"), int):
            raise CollectorError("Tuya message has no integer protocol number")
        encrypted = base64.b64decode(envelope["data"], validate=True)
        key = access_key[8:24].encode("utf-8")
        if len(key) != 16:
            raise CollectorError("Tuya access key does not provide a valid AES key")
        mode = message.properties().get("em")
        if mode == "aes_gcm":
            if len(encrypted) < 28:
                raise CollectorError("Tuya GCM message is too short")
            cipher = AES.new(key, AES.MODE_GCM, nonce=encrypted[:12])
            plaintext = cipher.decrypt_and_verify(encrypted[12:-16], encrypted[-16:])
        elif mode in (None, "", "aes_ecb"):
            plaintext = unpad(AES.new(key, AES.MODE_ECB).decrypt(encrypted), AES.block_size)
        else:
            raise CollectorError("Tuya message uses an unsupported encryption mode")
        data = json.loads(plaintext)
        if not isinstance(data, dict):
            raise CollectorError("Decrypted Tuya data must be an object")
        return {"protocol": envelope.get("protocol"), "data": data}
    except (ValueError, TypeError, KeyError, UnicodeError, binascii.Error):
        raise CollectorError("Tuya message decryption or JSON validation failed") from None


def extract_increment(envelope, device_id, protocol, now_ms):
    if envelope["protocol"] != protocol:
        if envelope["protocol"] in (4, 1000):
            alternate = extract_increment(envelope, device_id, envelope["protocol"], now_ms)
            if alternate is not None:
                raise CollectorError(
                    f"Received add_ele on protocol {envelope['protocol']}, not {protocol}; "
                    "configure the matching protocol and a separate database; message not acknowledged"
                )
        return None
    data = envelope["data"]
    if protocol == 1000:
        # Query responses are snapshots, not fresh energy increments.
        if data.get("bizCode") != "devicePropertyMessage":
            return None
        data = data.get("bizData")
        if not isinstance(data, dict):
            raise CollectorError("Device property message has no bizData object")
        items_key, time_key = "properties", "time"
    else:
        items_key, time_key = "status", "t"
    if data.get("devId") != device_id:
        return None
    items = data.get(items_key)
    if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
        raise CollectorError("Device report has no valid property list")
    entries = [item for item in items if item.get("code") == "add_ele"]
    if not entries:
        return None
    if len(entries) != 1:
        raise CollectorError("Device report contains ambiguous repeated add_ele properties")
    data_id = data.get("dataId")
    if not isinstance(data_id, str) or not data_id or len(data_id) > 512:
        raise CollectorError("Energy event has no valid unique dataId")
    entry = entries[0]
    occurred_ms = timestamp_ms(entry.get(time_key))
    if occurred_ms > now_ms + 300_000:
        raise CollectorError("Energy event timestamp is unexpectedly in the future")
    raw = number(entry.get("value"), "add_ele increment")
    if raw != raw.to_integral_value() or raw > 2**31 - 1:
        raise CollectorError("add_ele event must contain a bounded integer raw value")
    key = hashlib.sha256(f"{protocol}:{data_id}:add_ele".encode()).hexdigest()
    return {"event_key": key, "occurred_ms": occurred_ms, "raw_units": int(raw)}


class EnergyStore:
    def __init__(self, path, device_id, protocol, schema, now):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(path)
        self.schema = schema
        self.connection.execute("PRAGMA synchronous=FULL")
        self.connection.executescript("""
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS increments (
                event_key TEXT PRIMARY KEY, occurred_ms INTEGER NOT NULL,
                raw_units INTEGER NOT NULL CHECK(raw_units >= 0)
            );
        """)
        binding = {
            "device_hash": hashlib.sha256(device_id.encode()).hexdigest(),
            "protocol": str(protocol), "schema": json.dumps(schema, sort_keys=True),
        }
        try:
            with self.connection:
                for key, value in binding.items():
                    previous = self.setting(key)
                    if previous is not None and previous != value:
                        raise CollectorError("Energy database device, protocol, or schema changed; use a separate database")
                    self.connection.execute("INSERT OR IGNORE INTO settings VALUES (?, ?)", (key, value))
                self.connection.execute("INSERT OR IGNORE INTO settings VALUES ('tracking_started_at', ?)", (now.isoformat(),))
        except (CollectorError, sqlite3.Error):
            self.connection.close()
            raise

    def setting(self, key):
        row = self.connection.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return None if row is None else row[0]

    def set_state(self, state, now):
        with self.connection:
            self.connection.execute("INSERT OR REPLACE INTO settings VALUES ('connection_state', ?)", (state,))
            self.connection.execute("INSERT OR REPLACE INTO settings VALUES ('state_updated_at', ?)", (now.isoformat(),))

    def record(self, increment, now):
        inserted = False
        with self.connection:
            if increment is not None:
                if increment["raw_units"] > self.schema["max_raw"]:
                    raise CollectorError("add_ele event exceeds the device schema maximum")
                row = self.connection.execute(
                    "SELECT occurred_ms, raw_units FROM increments WHERE event_key=?",
                    (increment["event_key"],),
                ).fetchone()
                if row is not None and row != (increment["occurred_ms"], increment["raw_units"]):
                    raise CollectorError("Duplicate energy event identity has conflicting values")
                if row is None:
                    self.connection.execute(
                        "INSERT INTO increments VALUES (?, ?, ?)",
                        (increment["event_key"], increment["occurred_ms"], increment["raw_units"]),
                    )
                    inserted = True
            self.connection.execute(
                "INSERT OR REPLACE INTO settings VALUES ('last_message_received_at', ?)", (now.isoformat(),)
            )
        return inserted

    def reading(self, now):
        local = now.astimezone(INDIA_TIME)
        start = local.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        activation = datetime.fromisoformat(ACTIVATED_AT)
        start_ms = int(max(start, activation).timestamp() * 1000)
        end_ms = int(now.timestamp() * 1000)
        count, total, first, last = self.connection.execute(
            "SELECT COUNT(*), SUM(raw_units), MIN(occurred_ms), MAX(occurred_ms) "
            "FROM increments WHERE occurred_ms >= ? AND occurred_ms <= ?",
            (start_ms, end_ms),
        ).fetchone()
        factor = Decimal(self.schema["kwh_per_unit"])
        as_time = lambda value: None if value is None else datetime.fromtimestamp(value / 1000, timezone.utc).isoformat()
        return {
            "source": "tuya_energy_events", "month": local.strftime("%Y-%m"), "timezone": "Asia/Kolkata",
            "updated_at": now.isoformat(), "tracking_started_at": self.setting("tracking_started_at"),
            "connection_state": self.setting("connection_state"),
            "last_message_received_at": self.setting("last_message_received_at"),
            "first_energy_event_at": as_time(first), "last_energy_event_at": as_time(last),
            "received_energy_events": count, "raw_reported_total": total,
            "reported_kwh": None if total is None else str(Decimal(total) * factor),
            "kwh_per_unit": str(factor), "conversion_source": "device_schema",
            "app_verified": False, "coverage": "received_events_only", "full_month_total": False,
            "label": "Recorded energy increments this month (partial tracking)",
        }

    def close(self):
        self.connection.close()


def process_message(consumer, message, store, access_key, device_id, protocol, now):
    envelope = decrypt_message(message, access_key)
    increment = extract_increment(envelope, device_id, protocol, int(now.timestamp() * 1000))
    inserted = store.record(increment, now)
    # A crash after commit but before ACK is safe: dataId prevents counting replay twice.
    consumer.acknowledge(message)
    return envelope["protocol"], inserted


class TransportLogFilter(logging.Filter):
    def filter(self, record):
        message = record.getMessage().lower()
        categories = [
            label for marker, label in (
                ("authentication", "authentication"), ("authorization", "authorization"),
                ("certificate", "certificate"), ("lookup", "topic lookup"),
                ("partition", "partition metadata"), ("subscription", "subscription"),
                ("connect", "connection"), ("timeout", "timeout"),
            ) if marker in message
        ]
        record.msg = "Tuya transport diagnostic (%s): %s"
        record.args = (record.levelname, ", ".join(categories) or "broker operation failed")
        record.exc_info = record.exc_text = record.stack_info = None
        return True


def make_pulsar_client(pulsar, access_id, access_key):
    digest = hashlib.md5((access_id + hashlib.md5(access_key.encode()).hexdigest()).encode()).hexdigest()[8:24]
    # Tuya's auth1 plugin combines these Basic fields into its required JSON credential.
    auth = pulsar.AuthenticationBasic('{"username": "' + access_id + '","password"', '"' + digest + '"}', "auth1")
    logger = logging.getLogger("tuya-transport")
    logger.setLevel(logging.WARNING)
    logger.propagate = False
    if not logger.handlers:
        handler = logging.StreamHandler()
        handler.addFilter(TransportLogFilter())
        logger.addHandler(handler)
    return pulsar.Client(
        PULSAR_ENDPOINT, authentication=auth,
        tls_allow_insecure_connection=False, tls_validate_hostname=True,
        connection_timeout_ms=10000, operation_timeout_seconds=30,
        stats_interval_in_seconds=0, logger=logger,
    )


def publish_reading(reading, url, token, now=None):
    if not url or not token:
        raise CollectorError("ENERGY_ANALYTICS_URL and ENERGY_ANALYTICS_TOKEN are required together")
    if len(token) < 32:
        raise CollectorError("ENERGY_ANALYTICS_TOKEN must contain at least 32 characters")
    endpoint = urllib.parse.urlsplit(url)
    if endpoint.scheme != "https" or not endpoint.hostname or endpoint.username or endpoint.password \
            or endpoint.query or endpoint.fragment:
        raise CollectorError("ENERGY_ANALYTICS_URL must be an HTTPS endpoint without URL credentials or query data")
    fields = (
        "source", "month", "timezone", "updated_at", "tracking_started_at",
        "connection_state", "last_message_received_at", "first_energy_event_at",
        "last_energy_event_at", "received_energy_events", "reported_kwh",
        "coverage", "full_month_total",
    )
    payload = {field: reading.get(field) for field in fields}
    if payload["reported_kwh"] is None:
        return False
    body = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode()
    request = urllib.request.Request(
        url, method="POST", data=body,
        headers={
            "authorization": "Bearer " + token, "content-type": "application/json",
            "user-agent": "boop-energy-collector/1.0",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            result = json.load(response)
            if response.status != 200 or not isinstance(result, dict) \
                    or result.get("month") != payload["month"] or result.get("fullMonthTotal") is not False:
                raise CollectorError("Private analytics returned an invalid response")
            return True
    except urllib.error.HTTPError as error:
        raise CollectorError(f"Private analytics rejected the update (HTTP {error.code})") from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise CollectorError("Private analytics connection failed") from None
    except (ValueError, UnicodeError):
        raise CollectorError("Private analytics returned invalid JSON") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", default="data/energy/events.sqlite3")
    parser.add_argument("--output", default="data/energy/events-latest.json")
    parser.add_argument("--protocol", type=int, choices=(4, 1000), default=1000)
    parser.add_argument("--listen-seconds", type=int, help="Bounded qualification run; omit for continuous operation")
    args = parser.parse_args()
    if args.listen_seconds is not None and args.listen_seconds <= 0:
        parser.error("--listen-seconds must be positive")
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    store = client = consumer = None
    analytics_configured = False
    analytics_url = ""
    analytics_token = ""
    status = 0
    try:
        try:
            import pulsar
            from Crypto.Cipher import AES
        except ImportError:
            raise CollectorError("Install requirements-energy.txt in the collector virtual environment") from None
        config = {}
        for name in ("TUYA_ACCESS_ID", "TUYA_ACCESS_KEY", "TUYA_DEVICE_ID"):
            value = os.environ.get(name, "")
            if not value.strip():
                raise CollectorError("Missing environment variable " + name)
            config[name] = value
        if not all(re.fullmatch(r"[A-Za-z0-9_-]+", config[name]) for name in ("TUYA_ACCESS_ID", "TUYA_DEVICE_ID")):
            raise CollectorError("Tuya access ID or device ID has invalid characters")
        now = datetime.now(timezone.utc)
        schema = load_energy_schema(TuyaClient(config["TUYA_ACCESS_ID"], config["TUYA_ACCESS_KEY"]), config["TUYA_DEVICE_ID"])
        LOG.info("Energy schema: raw unit multiplier %s kWh", schema["kwh_per_unit"])
        store = EnergyStore(args.database, config["TUYA_DEVICE_ID"], args.protocol, schema, now)
        store.set_state("connecting", now)
        write_reading(args.output, store.reading(now))
        client = make_pulsar_client(pulsar, config["TUYA_ACCESS_ID"], config["TUYA_ACCESS_KEY"])
        consumer = client.subscribe(
            config["TUYA_ACCESS_ID"] + "/out/event", config["TUYA_ACCESS_ID"] + "-sub",
            consumer_type=pulsar.ConsumerType.Failover, initial_position=pulsar.InitialPosition.Earliest,
            receiver_queue_size=100, batch_index_ack_enabled=True,
        )
        store.set_state("connected", datetime.now(timezone.utc))
        LOG.info("Message subscription connected; filtering protocol %s", args.protocol)
        deadline = None if args.listen_seconds is None else time.monotonic() + args.listen_seconds
        last_snapshot = 0
        last_publish = 0
        analytics_url = os.environ.get("ENERGY_ANALYTICS_URL", "").strip()
        analytics_token = os.environ.get("ENERGY_ANALYTICS_TOKEN", "")
        analytics_configured = bool(analytics_url or analytics_token)
        if analytics_configured and not (analytics_url and analytics_token):
            raise CollectorError("ENERGY_ANALYTICS_URL and ENERGY_ANALYTICS_TOKEN are required together")
        seen_protocols = set()
        while not stop.is_set() and (deadline is None or time.monotonic() < deadline):
            try:
                message = consumer.receive(timeout_millis=1000)
            except pulsar.Timeout:
                message = None
            now = datetime.now(timezone.utc)
            state = "connected" if consumer.is_connected() else "disconnected"
            if state != store.setting("connection_state"):
                LOG.warning("Message subscription is %s; coverage across outages is not guaranteed", state)
                store.set_state(state, now)
            if message is not None:
                observed, inserted = process_message(
                    consumer, message, store, config["TUYA_ACCESS_KEY"], config["TUYA_DEVICE_ID"], args.protocol, now
                )
                if observed not in seen_protocols:
                    seen_protocols.add(observed)
                    LOG.info("Observed message protocol %s", observed if observed in (4, 1000, 1001, 20) else "other")
                if inserted:
                    LOG.info("Recorded new energy increment; %s kWh received this month", store.reading(now)["reported_kwh"])
            if time.monotonic() - last_snapshot >= 5:
                reading = store.reading(now)
                write_reading(args.output, reading)
                last_snapshot = time.monotonic()
            if analytics_configured and time.monotonic() - last_publish >= 60:
                reading = store.reading(now)
                try:
                    if publish_reading(reading, analytics_url, analytics_token):
                        LOG.info("Published private monthly energy aggregate")
                    else:
                        LOG.info("Private energy publication skipped until an increment is received")
                except CollectorError as error:
                    LOG.error("Private energy publication failed: %s", error)
                last_publish = time.monotonic()
        LOG.info("Listener stopped normally")
    except CollectorError as error:
        LOG.error("%s", error)
        status = 1
    except (sqlite3.Error, OSError):
        LOG.error("Energy storage or filesystem operation failed; no uncommitted event acknowledged")
        status = 1
    except pulsar.PulsarException as error:
        # SDK exceptions can contain topic names and credentials; report only their type.
        LOG.error("Message transport failed (%s); check Message Service and its production subscription", type(error).__name__)
        status = 1
    finally:
        if store is not None:
            try:
                now = datetime.now(timezone.utc)
                store.set_state("disconnected" if status == 0 else "failed", now)
                reading = store.reading(now)
                write_reading(args.output, reading)
                if analytics_configured:
                    try:
                        publish_reading(reading, analytics_url, analytics_token)
                    except CollectorError as error:
                        LOG.error("Final private energy publication failed: %s", error)
            except (sqlite3.Error, OSError):
                LOG.error("Cannot persist final listener state")
                status = 1
            store.close()
        if client is not None:
            try:
                client.close()
            except pulsar.PulsarException as error:
                LOG.error("Message transport shutdown failed (%s)", type(error).__name__)
                status = 1
    return status


if __name__ == "__main__":
    sys.exit(main())
