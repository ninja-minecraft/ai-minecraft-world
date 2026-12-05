from pathlib import Path
import runpy
import sys
import unittest
import urllib.error
from unittest.mock import patch

from scripts import camera_network
from scripts.camera_network import endpoint_available, wait_for_network


class CameraNetworkTests(unittest.TestCase):
    def test_launcher_runs_without_gnome_inhibition_and_preserves_client_exit_status(self):
        launcher = Path(__file__).resolve().parents[1] / "scripts" / "launch-camera.py"
        with patch.dict(sys.modules, {"camera_network": camera_network, "gi": None}), \
             patch.object(camera_network, "wait_for_network") as wait, \
             patch.object(sys, "argv", ["launch-camera.py", "minecraft-client", "--example"]), \
             patch("subprocess.call", return_value=7) as launch:
            namespace = runpy.run_path(str(launcher))
            self.assertEqual(namespace["main"](), 7)
            wait.assert_called_once_with()
            launch.assert_called_once_with(["minecraft-client", "--example"])

    def test_authentication_endpoint_http_error_still_indicates_connectivity(self):
        error = urllib.error.HTTPError("https://example.invalid", 404, "Not Found", None, None)
        with patch("scripts.camera_network.urllib.request.urlopen", side_effect=error):
            self.assertTrue(endpoint_available("https://example.invalid"))

    def test_network_failure_does_not_count_as_reachable(self):
        with patch("scripts.camera_network.urllib.request.urlopen", side_effect=urllib.error.URLError("offline")):
            self.assertFalse(endpoint_available("https://example.invalid"))

    def test_wait_retries_and_times_out_explicitly(self):
        with patch("scripts.camera_network.endpoint_available", return_value=False), \
             patch("scripts.camera_network.time.monotonic", side_effect=[0, 0, 181]), \
             patch("scripts.camera_network.time.sleep") as sleep:
            with self.assertRaisesRegex(RuntimeError, "authentication services are unavailable"):
                wait_for_network()
            sleep.assert_called_once_with(3)


if __name__ == "__main__":
    unittest.main()
