import base64
from datetime import datetime, timezone
import io
import json
import logging
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.error
from unittest.mock import Mock, patch

from Crypto.Cipher import AES
from Crypto.Util.Padding import pad
import pulsar

from scripts import tuya_events as events
from scripts.tuya_energy import CollectorError


NOW = datetime(2026, 12, 6, 4, tzinfo=timezone.utc)
NOW_MS = int(NOW.timestamp() * 1000)
KEY = "test-secret-012345678901234567890"
SCHEMA = {"unit": "kwh", "scale": 3, "kwh_per_unit": "0.001", "max_raw": 50000}


def report(protocol=1000, data_id="report-1", value="5", at=NOW_MS, device="test-device"):
    entry = {"code": "add_ele", "value": value, "time" if protocol == 1000 else "t": at}
    data = {"devId": device, "dataId": data_id}
    if protocol == 1000:
        data["properties"] = [entry]
        data = {"bizCode": "devicePropertyMessage", "bizData": data}
    else:
        data["status"] = [entry]
    return {"protocol": protocol, "data": data}


def encrypted_message(envelope, mode="aes_gcm"):
    key = KEY[8:24].encode()
    data = json.dumps(envelope["data"]).encode()
    if mode == "aes_gcm":
        nonce = b"fixed-testiv"
        cipher = AES.new(key, AES.MODE_GCM, nonce=nonce)
        ciphertext, tag = cipher.encrypt_and_digest(data)
        encrypted = nonce + ciphertext + tag
    else:
        encrypted = AES.new(key, AES.MODE_ECB).encrypt(pad(data, AES.block_size))
    return Mock(
        data=Mock(return_value=json.dumps({
            "protocol": envelope["protocol"], "data": base64.b64encode(encrypted).decode(),
        }).encode()),
        properties=Mock(return_value={"em": mode}),
    )


class TuyaEventTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "events.sqlite3"
        self.store = events.EnergyStore(self.path, "test-device", 1000, SCHEMA, NOW)
        self.addCleanup(self.store.close)

    def test_device_schema_derives_conversion_not_an_assumed_factor(self):
        client = Mock()
        client.get.side_effect = [
            {"access_token": "token"},
            {"status": [{"code": "add_ele", "type": "Integer",
                         "values": '{"unit":"kwh","scale":3,"max":50000}'}]},
        ]
        self.assertEqual(events.load_energy_schema(client, "test-device"), SCHEMA)
        client.get.side_effect = [
            {"access_token": "token"},
            {"status": [{"code": "add_ele", "type": "Integer",
                         "values": {"unit": "Wh", "scale": 0, "max": 100}}]},
        ]
        self.assertEqual(events.load_energy_schema(client, "test-device")["kwh_per_unit"], "0.001")

    def test_unknown_or_ambiguous_energy_schema_fails(self):
        for values in ({"unit": "W", "scale": 3, "max": 50000},
                       {"unit": "kwh", "max": 50000},
                       {"unit": "kwh", "scale": True, "max": 50000}):
            client = Mock()
            client.get.side_effect = [
                {"access_token": "token"},
                {"status": [{"code": "add_ele", "type": "Integer", "values": values}]},
            ]
            with self.subTest(values=values), self.assertRaises(CollectorError):
                events.load_energy_schema(client, "test-device")

    def test_both_vendor_encryption_formats_are_decoded_and_gcm_tampering_fails(self):
        envelope = report()
        for mode in ("aes_gcm", "aes_ecb"):
            with self.subTest(mode=mode):
                self.assertEqual(events.decrypt_message(encrypted_message(envelope, mode), KEY), envelope)
        message = encrypted_message(envelope)
        outer = json.loads(message.data())
        raw = bytearray(base64.b64decode(outer["data"]))
        raw[-1] ^= 1
        outer["data"] = base64.b64encode(raw).decode()
        message.data.return_value = json.dumps(outer).encode()
        with self.assertRaisesRegex(CollectorError, "decryption"):
            events.decrypt_message(message, KEY)

    def test_legacy_reports_work_without_a_bizcode(self):
        increment = events.extract_increment(report(protocol=4), "test-device", 4, NOW_MS)
        self.assertEqual(increment["raw_units"], 5)
        self.assertEqual(increment["occurred_ms"], NOW_MS)

    def test_wrong_protocol_energy_report_is_not_silently_discarded(self):
        with self.assertRaisesRegex(CollectorError, "message not acknowledged"):
            events.extract_increment(report(protocol=4), "test-device", 1000, NOW_MS)
        self.assertEqual(self.store.reading(NOW)["received_energy_events"], 0)

    def test_other_devices_and_query_snapshots_are_not_counted(self):
        self.assertIsNone(events.extract_increment(report(device="other-device"), "test-device", 1000, NOW_MS))
        envelope = report()
        envelope["data"]["bizCode"] = "deviceQueryPropertyMessage"
        self.assertIsNone(events.extract_increment(envelope, "test-device", 1000, NOW_MS))

    def test_distinct_equal_value_events_at_same_timestamp_are_both_counted(self):
        for data_id in ("report-1", "report-2"):
            increment = events.extract_increment(report(data_id=data_id), "test-device", 1000, NOW_MS)
            self.assertTrue(self.store.record(increment, NOW))
        reading = self.store.reading(NOW)
        self.assertEqual(reading["received_energy_events"], 2)
        self.assertEqual(reading["reported_kwh"], "0.010")
        self.assertFalse(reading["full_month_total"])

    def test_replay_is_deduplicated_after_database_reopen(self):
        increment = events.extract_increment(report(), "test-device", 1000, NOW_MS)
        self.store.record(increment, NOW)
        reopened = events.EnergyStore(self.path, "test-device", 1000, SCHEMA, NOW)
        self.addCleanup(reopened.close)
        self.assertFalse(reopened.record(increment, NOW))
        self.assertEqual(reopened.reading(NOW)["reported_kwh"], "0.005")

    def test_conflicting_identity_cannot_overwrite_an_existing_increment(self):
        first = events.extract_increment(report(), "test-device", 1000, NOW_MS)
        second = events.extract_increment(report(value="7"), "test-device", 1000, NOW_MS)
        self.store.record(first, NOW)
        with self.assertRaisesRegex(CollectorError, "conflicting"):
            self.store.record(second, NOW)
        self.assertEqual(self.store.reading(NOW)["reported_kwh"], "0.005")

    def test_commit_happens_before_ack_and_ack_failure_replays_safely(self):
        consumer = Mock()
        message = encrypted_message(report())
        consumer.acknowledge.side_effect = RuntimeError("simulated ack failure")
        with self.assertRaises(RuntimeError):
            events.process_message(consumer, message, self.store, KEY, "test-device", 1000, NOW)
        self.assertEqual(self.store.reading(NOW)["received_energy_events"], 1)
        consumer.acknowledge.side_effect = None
        _, inserted = events.process_message(consumer, message, self.store, KEY, "test-device", 1000, NOW)
        self.assertFalse(inserted)
        self.assertEqual(self.store.reading(NOW)["received_energy_events"], 1)

    def test_invalid_or_uncommitted_messages_are_never_acknowledged(self):
        consumer = Mock()
        for value in ("NaN", "-1", "1.1", "50001", True):
            with self.subTest(value=value), self.assertRaises(CollectorError):
                events.process_message(consumer, encrypted_message(report(value=value)),
                                       self.store, KEY, "test-device", 1000, NOW)
        consumer.acknowledge.assert_not_called()
        with patch.object(self.store, "record", side_effect=OSError("storage failure")):
            with self.assertRaises(OSError):
                events.process_message(consumer, encrypted_message(report()), self.store, KEY, "test-device", 1000, NOW)
        consumer.acknowledge.assert_not_called()

    def test_missing_identity_or_bad_timestamp_fails(self):
        for data_id, at in (("", NOW_MS), ("event", True), ("event", NOW_MS + 600000)):
            with self.subTest(data_id=data_id, at=at), self.assertRaises(CollectorError):
                events.extract_increment(report(data_id=data_id, at=at), "test-device", 1000, NOW_MS)

    def test_schema_or_device_change_requires_a_separate_database(self):
        with self.assertRaisesRegex(CollectorError, "separate database"):
            events.EnergyStore(self.path, "other-device", 1000, SCHEMA, NOW)
        with self.assertRaisesRegex(CollectorError, "separate database"):
            events.EnergyStore(self.path, "test-device", 4, SCHEMA, NOW)

    def test_empty_history_is_unknown_not_zero_and_month_rollover_uses_india(self):
        self.assertIsNone(self.store.reading(NOW)["reported_kwh"])
        self.store.record(events.extract_increment(report(), "test-device", 1000, NOW_MS), NOW)
        next_month = datetime(2026, 12, 31, 20, tzinfo=timezone.utc)
        reading = self.store.reading(next_month)
        self.assertEqual(reading["month"], "2027-01")
        self.assertIsNone(reading["reported_kwh"])
        self.assertEqual(self.store.reading(NOW)["reported_kwh"], "0.005")

    def test_transport_configuration_verifies_tls_and_logs_do_not_echo_credentials(self):
        sdk = Mock()
        events.make_pulsar_client(sdk, "test-id", KEY)
        self.assertFalse(sdk.Client.call_args.kwargs["tls_allow_insecure_connection"])
        self.assertTrue(sdk.Client.call_args.kwargs["tls_validate_hostname"])
        record = logging.LogRecord("transport", logging.ERROR, "", 0, "secret=%s", (KEY,), None)
        events.TransportLogFilter().filter(record)
        self.assertNotIn(KEY, record.getMessage())

    def test_message_authentication_failure_is_explicit_without_echoing_vendor_details(self):
        config = {"TUYA_ACCESS_ID": "test-id", "TUYA_ACCESS_KEY": KEY, "TUYA_DEVICE_ID": "test-device"}
        with patch.dict(events.os.environ, config, clear=True), \
             patch("sys.argv", ["tuya_events.py", "--database", str(Path(self.directory.name) / "other.sqlite3"),
                                "--output", str(Path(self.directory.name) / "latest.json")]), \
             patch.object(events, "load_energy_schema", return_value=SCHEMA), \
             patch.object(events, "make_pulsar_client", side_effect=pulsar.AuthenticationError("private-value")), \
             self.assertLogs(events.LOG, level="ERROR") as logs:
            self.assertEqual(events.main(), 1)
        self.assertIn("AuthenticationError", " ".join(logs.output))
        self.assertNotIn("private-value", " ".join(logs.output))

    def test_listener_commits_real_message_and_shuts_down_with_a_persistent_snapshot(self):
        config = {"TUYA_ACCESS_ID": "test-id", "TUYA_ACCESS_KEY": KEY, "TUYA_DEVICE_ID": "test-device"}
        output = Path(self.directory.name) / "latest.json"
        database = Path(self.directory.name) / "listener.sqlite3"
        stop = threading.Event()
        consumer = Mock()
        def receive(**_):
            stop.set()
            return encrypted_message(report())
        consumer.receive.side_effect = receive
        consumer.is_connected.return_value = True
        client = Mock(subscribe=Mock(return_value=consumer))
        with patch.dict(events.os.environ, config, clear=True), \
             patch("sys.argv", ["tuya_events.py", "--database", str(database), "--output", str(output)]), \
             patch.object(events, "load_energy_schema", return_value=SCHEMA), \
             patch.object(events, "make_pulsar_client", return_value=client), \
             patch.object(events.threading, "Event", return_value=stop), \
             patch.object(events, "datetime", wraps=datetime) as clock:
            clock.now.return_value = NOW
            self.assertEqual(events.main(), 0)
        reading = json.loads(output.read_text())
        self.assertEqual(reading["reported_kwh"], "0.005")
        self.assertEqual(reading["connection_state"], "disconnected")
        self.assertEqual(reading["received_energy_events"], 1)
        consumer.acknowledge.assert_called_once()
        client.close.assert_called_once()

    def test_private_publication_uses_https_bearer_auth_and_sends_no_device_identifiers(self):
        reading = self.store.reading(NOW)
        reading["reported_kwh"] = "0.100"
        reading["received_energy_events"] = 1
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        response.status = 200
        response.read = Mock(return_value=b'{"stored":true,"month":"2026-12","fullMonthTotal":false}')
        with patch.object(events.urllib.request, "urlopen", return_value=response) as opened:
            self.assertTrue(events.publish_reading(
                reading, "https://site.test/api/private/energy",
                "private-test-token-with-at-least-32-characters",
            ))
        request = opened.call_args.args[0]
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.get_header("Authorization"),
                         "Bearer private-test-token-with-at-least-32-characters")
        self.assertEqual(request.get_header("User-agent"), "boop-energy-collector/1.0")
        body = request.data.decode()
        self.assertNotIn("test-device", body)
        self.assertNotIn("device", body)
        self.assertIn('"full_month_total":false', body)

    def test_private_publication_rejects_insecure_or_misleading_configuration(self):
        reading = self.store.reading(NOW)
        reading["reported_kwh"] = "0.100"
        for url, token in (
            ("http://site.test/api/private/energy", "private-test-token-with-at-least-32-characters"),
            ("https://user:pass@site.test/api/private/energy", "private-test-token-with-at-least-32-characters"),
            ("https://site.test/api/private/energy?token=x", "private-test-token-with-at-least-32-characters"),
            ("https://site.test/api/private/energy", "short"),
        ):
            with self.subTest(url=url, token=token), self.assertRaises(CollectorError):
                events.publish_reading(reading, url, token)
        reading["reported_kwh"] = None
        self.assertFalse(events.publish_reading(
            reading, "https://site.test/api/private/energy",
            "private-test-token-with-at-least-32-characters",
        ))

    def test_private_publication_does_not_expose_response_or_transport_errors(self):
        reading = self.store.reading(NOW)
        reading["reported_kwh"] = "0.100"
        error = urllib.error.HTTPError(
            "https://site.test/api/private/energy", 401, "private server text", None, io.StringIO()
        )
        with patch.object(events.urllib.request, "urlopen", side_effect=error):
            with self.assertRaisesRegex(CollectorError, r"HTTP 401") as raised:
                events.publish_reading(
                    reading, "https://site.test/api/private/energy",
                    "private-test-token-with-at-least-32-characters",
                )
        self.assertNotIn("private server text", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
