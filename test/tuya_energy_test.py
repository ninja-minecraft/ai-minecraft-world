from datetime import datetime, timezone
from decimal import Decimal
import io
import json
from pathlib import Path
import tempfile
import unittest
import urllib.error
from unittest.mock import Mock, patch

from scripts import tuya_energy as energy


class TuyaEnergyTests(unittest.TestCase):
    def client(self, days):
        client = Mock()
        client.get.side_effect = [
            {"access_token": "test-token"},
            [{"code": "add_ele", "stat_type": "sum"}],
            {"days": days},
        ]
        return client

    def test_signing_known_get_vector_and_business_token(self):
        # Independently calculated HMAC-SHA256 fixture for empty-body GET.
        headers = energy.signed_headers("test-id", "test-key", "/v1.0/token?grant_type=1", "1000")
        import hashlib
        import hmac
        expected = hmac.new(b"test-key", (
            "test-id1000GET\n"
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
            "\n\n/v1.0/token?grant_type=1"
        ).encode(), hashlib.sha256).hexdigest().upper()
        self.assertEqual(headers["sign"], expected)
        business = energy.signed_headers("test-id", "test-key", "/test", "1000", "token")
        self.assertEqual(business["access_token"], "token")
        self.assertNotEqual(business["sign"], energy.signed_headers(
            "test-id", "test-key", "/test", "1000"
        )["sign"])

    def test_signed_query_order_matches_transmitted_url_and_india_region(self):
        client = energy.TuyaClient("test-id", "test-key")
        client.opener.open = Mock(return_value=io.StringIO('{"success":true,"result":{}}'))
        client.get("/test", {"start_day": "20261201", "code": "add_ele", "end_day": "20261206"}, "token")
        request = client.opener.open.call_args.args[0]
        target = "/test?code=add_ele&end_day=20261206&start_day=20261201"
        self.assertEqual(request.full_url, energy.INDIA_ENDPOINT + target)
        self.assertEqual(request.get_header("Sign"), energy.signed_headers(
            "test-id", "test-key", target, request.get_header("T"), "token"
        )["sign"])

    def test_month_boundary_uses_india_not_utc(self):
        start, end, partial = energy.period(
            "2026-11-01T00:00:00+05:30",
            datetime(2026, 11, 30, 20, tzinfo=timezone.utc),
        )
        self.assertEqual(start.isoformat(), "2026-12-01T00:00:00+05:30")
        self.assertEqual(end.day, 1)
        self.assertFalse(partial)

    def test_activation_limits_query_and_decimal_sum_with_missing_day(self):
        client = self.client({"20261206": "0.1", "20261208": "0.2"})
        reading = energy.collect(client, "test-device", "2026-12-06T01:14:15+05:30",
                                 datetime(2026, 12, 8, 8, tzinfo=timezone.utc), "1")
        self.assertEqual(reading["reported_kwh"], "0.3")
        self.assertEqual(reading["missing_days"], ["20261207"])
        self.assertTrue(reading["partial_month"])
        self.assertEqual(reading["requested_start"], "2026-12-06T01:14:15+05:30")
        self.assertEqual(client.get.call_args.args[1], {
            "code": "add_ele", "start_day": "20261206",
            "end_day": "20261208", "stat_type": "sum",
        })
        self.assertNotIn("device_id", reading)

    def test_unknown_units_are_not_assumed_kwh_and_zero_is_valid_when_reported(self):
        reading = energy.collect(self.client({"20261206": "0"}), "test-device",
                                 "2026-12-06T01:00:00+05:30",
                                 datetime(2026, 12, 6, 8, tzinfo=timezone.utc))
        self.assertIsNone(reading["reported_kwh"])
        self.assertEqual(reading["conversion_status"], "unverified")
        self.assertEqual(reading["raw_reported_total"], "0")

    def test_empty_invalid_and_out_of_range_statistics_fail(self):
        for days in ({}, {"20261206": "NaN"}, {"20261206": "-1"},
                     {"20261206": True}, {"20261205": "1"}):
            with self.subTest(days=days), self.assertRaises(energy.CollectorError):
                energy.collect(self.client(days), "test-device",
                               "2026-12-06T01:00:00+05:30",
                               datetime(2026, 12, 6, 8, tzinfo=timezone.utc))

    def test_unsupported_statistics_stop_before_daily_request(self):
        client = Mock()
        client.get.side_effect = [
            {"access_token": "test-token"}, [{"code": "add_ele", "stat_type": "avg"}],
        ]
        with self.assertRaisesRegex(energy.CollectorError, "sum statistics"):
            energy.collect(client, "test-device", "2026-12-06T01:00:00+05:30",
                           datetime(2026, 12, 6, 8, tzinfo=timezone.utc))
        self.assertEqual(client.get.call_count, 2)

    def test_activation_requires_offset_and_cannot_be_future(self):
        now = datetime(2026, 12, 6, 8, tzinfo=timezone.utc)
        for activation in ("2026-12-06T01:00:00", "2026-12-07T00:00:00+05:30", "invalid"):
            with self.subTest(activation=activation), self.assertRaises(energy.CollectorError):
                energy.period(activation, now)
        for factor in ("0", "-1", "Infinity", "invalid"):
            with self.subTest(factor=factor), self.assertRaises(energy.CollectorError):
                energy.number(factor, "factor", positive=True)
        self.assertEqual(energy.number("0.001", "factor", positive=True), Decimal("0.001"))

    def test_api_errors_are_sanitized_and_network_errors_are_explicit(self):
        client = energy.TuyaClient("test-id", "test-key")
        client.opener.open = Mock(return_value=io.StringIO(
            '{"success":false,"code":1106,"msg":"private-token device-id"}'
        ))
        with self.assertRaisesRegex(energy.CollectorError, "1106") as raised:
            client.get("/test")
        self.assertNotIn("private-token", str(raised.exception))
        client.opener.open.side_effect = urllib.error.URLError("private-id")
        with self.assertRaisesRegex(energy.CollectorError, "connection failed"):
            client.get("/test")

    def test_missing_credentials_fail_without_request_or_output(self):
        with patch.dict(energy.os.environ, {}, clear=True), \
             patch("sys.argv", ["tuya_energy.py"]), \
             patch("sys.stderr", new_callable=io.StringIO) as stderr, \
             patch.object(energy, "TuyaClient") as client, \
             patch.object(energy, "write_reading") as write:
            self.assertEqual(energy.main(), 1)
            self.assertIn("Missing environment variable TUYA_ACCESS_ID", stderr.getvalue())
            client.assert_not_called()
            write.assert_not_called()

    def test_cli_uses_fixed_activation_without_activation_environment_variable(self):
        client = self.client({"20261206": "0.1"})
        config = {
            "TUYA_ACCESS_ID": "test-id", "TUYA_ACCESS_KEY": "test-key",
            "TUYA_DEVICE_ID": "test-device",
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            with patch.dict(energy.os.environ, config, clear=True), \
                 patch("sys.argv", ["tuya_energy.py", "--output", str(path)]), \
                 patch("sys.stdout", new_callable=io.StringIO), \
                 patch("sys.stderr", new_callable=io.StringIO), \
                 patch.object(energy, "TuyaClient", return_value=client), \
                 patch.object(energy, "datetime", wraps=datetime) as clock:
                clock.now.return_value = datetime(2026, 12, 6, 8, tzinfo=timezone.utc)
                self.assertEqual(energy.main(), 0)
            reading = json.loads(path.read_text())
            self.assertEqual(reading["requested_start"], "2026-12-06T01:14:15+05:30")
            self.assertTrue(reading["partial_month"])
            self.assertEqual(client.get.call_args.args[1]["start_day"], "20261206")

    def test_atomic_output_preserves_previous_reading_when_replace_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "latest.json"
            energy.write_reading(path, {"reported_kwh": "1"})
            with patch.object(energy.os, "replace", side_effect=OSError("disk failure")):
                with self.assertRaises(OSError):
                    energy.write_reading(path, {"reported_kwh": "2"})
            self.assertEqual(json.loads(path.read_text()), {"reported_kwh": "1"})
            self.assertEqual(list(Path(directory).iterdir()), [path])


if __name__ == "__main__":
    unittest.main()
