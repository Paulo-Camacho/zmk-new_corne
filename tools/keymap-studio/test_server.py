"""Focused checks for selecting and flashing the exact CI build."""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("corne_studio_server", Path(__file__).with_name("serve.py"))
serve = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(serve)

BATTERY_SPEC = importlib.util.spec_from_file_location("corne_battery_mac", Path(__file__).with_name("battery_mac.py"))
battery_mac = importlib.util.module_from_spec(BATTERY_SPEC)
BATTERY_SPEC.loader.exec_module(battery_mac)

LINUX_SPEC = importlib.util.spec_from_file_location("corne_battery_linux", Path(__file__).with_name("battery_linux.py"))
battery_linux = importlib.util.module_from_spec(LINUX_SPEC)
LINUX_SPEC.loader.exec_module(battery_linux)


def handler(payload=None, path="/"):
    instance = object.__new__(serve.StudioHandler)
    instance.path = path
    instance._body = lambda: payload or {}
    replies = []
    instance._json = lambda status, body: replies.append((status, body))
    return instance, replies


class PipelineTests(unittest.TestCase):
    def test_bootloader_requires_nicenano_and_uf2_info(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "RPI-RP2").mkdir()
            (root / "NICENANO").mkdir()
            with patch.object(serve, "mount_roots", return_value=[root]):
                self.assertIsNone(serve.bootloader_volume())
                (root / "NICENANO" / "INFO_UF2.TXT").write_text("UF2 Bootloader\n")
                self.assertEqual(serve.bootloader_volume(), root / "NICENANO")

    def test_build_lookup_filters_to_selected_commit(self):
        sha = "a" * 40
        other = "b" * 40
        runs = [
            {"headSha": other, "workflowName": serve.WORKFLOW_NAME, "databaseId": 1,
             "status": "completed", "conclusion": "success", "url": "wrong"},
            {"headSha": sha, "workflowName": serve.WORKFLOW_NAME, "databaseId": 2,
             "status": "completed", "conclusion": "success", "url": "right"},
        ]
        instance, replies = handler(path=f"/api/run?sha={sha}")
        with patch.object(serve, "run", return_value=(True, json.dumps(runs), "")) as run:
            instance.api_run_status()
        self.assertEqual(replies[0][1]["runId"], 2)
        self.assertIn(sha, run.call_args.args[0])

    def test_flash_rejects_another_build_before_copy(self):
        sha = "a" * 40
        instance, replies = handler({"runId": 123, "sha": sha, "half": "left"})
        wrong_build = {"headSha": "b" * 40, "workflowName": serve.WORKFLOW_NAME,
                       "status": "completed", "conclusion": "success"}
        with patch.object(serve, "run", return_value=(True, json.dumps(wrong_build), "")) as run:
            instance.api_flash()
        self.assertEqual(replies[0][0], 409)
        self.assertEqual(run.call_count, 1)

    def test_unpushed_count_without_upstream_checks_all_origin_branches(self):
        calls = []

        def fake_run(args, timeout=120):
            calls.append(args)
            if "rev-parse" in args:
                return False, "", ""  # origin/<branch> does not exist
            return True, "2", ""

        with patch.object(serve, "run", side_effect=fake_run):
            self.assertEqual(serve.unpushed_count("fresh"), 2)
        self.assertIn("--remotes=origin", calls[-1])

    def test_push_only_when_nothing_to_commit_but_commits_are_local(self):
        ran = []

        def fake_run(args, timeout=120):
            ran.append(args[:2])
            if args[:3] == ["git", "rev-parse", "--abbrev-ref"]:
                return True, "studio", ""
            if args[:2] == ["git", "diff"]:
                return True, "", ""  # nothing staged
            if args[:2] == ["git", "rev-parse"]:
                return True, "c" * 40, ""
            return True, "", ""

        instance, replies = handler({"message": "x"})
        with patch.object(serve, "run", side_effect=fake_run), \
                patch.object(serve, "unpushed_count", return_value=1):
            instance.api_commit_push()
        self.assertEqual(replies[0][0], 200)
        self.assertIn(["git", "push"], ran)
        self.assertNotIn(["git", "commit"], ran)

        instance, replies = handler({"message": "x"})
        with patch.object(serve, "run", side_effect=fake_run), \
                patch.object(serve, "unpushed_count", return_value=0):
            instance.api_commit_push()
        self.assertEqual(replies[0][0], 400)



class BatteryTests(unittest.TestCase):
    def test_level_characteristics_map_to_halves(self):
        self.assertEqual(battery_mac.side_for(""), "left")
        self.assertEqual(battery_mac.side_for(None), "left")
        self.assertEqual(battery_mac.side_for("Peripheral 0"), "right")
        self.assertEqual(battery_mac.side_for("Peripheral 1"), "peripheral 1")

    def test_zero_level_means_no_reading_yet(self):
        self.assertIsNone(battery_mac.level_from(b"\x00"))
        self.assertIsNone(battery_mac.level_from(b""))
        self.assertIsNone(battery_mac.level_from(b"\xff"))
        self.assertEqual(battery_mac.level_from(b"\x57"), 87)
        self.assertEqual(battery_mac.level_from(b"\x00", peripheral=False), 0)

    def test_linux_does_not_require_the_macos_venv(self):
        with patch.object(serve.sys, "platform", "linux"), \
                patch.object(serve.shutil, "which", return_value="/usr/bin/busctl"):
            self.assertIsNone(serve.BatteryBridge.unavailable_reason())

    def test_bridge_reports_unavailable_without_helper_venv(self):
        bridge = serve.BatteryBridge()
        with patch.object(serve, "BATTERY_PYTHON", Path("/nonexistent/python")), \
                patch.object(serve.sys, "platform", "darwin"):
            status = bridge.status()
        self.assertEqual(status["state"], "unavailable")
        self.assertIsNone(bridge.proc)

    def test_battery_route_returns_bridge_status(self):
        instance, replies = handler(path="/api/battery")
        with patch.object(serve.BATTERY, "status", return_value={"state": "on", "levels": {"left": 80}}):
            instance.do_GET()
        self.assertEqual(replies, [(200, {"state": "on", "levels": {"left": 80},
                                         "bluetoothEditor": serve.sys.platform.startswith("linux")})])


class LinuxBatteryTests(unittest.TestCase):
    def setUp(self):
        self.device = "/org/bluez/hci0/dev_keyboard"
        self.left = self.device + "/service0010/char0011"
        self.right = self.device + "/service0015/char0016"
        self.desc = self.right + "/desc001a"
        self.objects = {
            "/org/bluez/hci0": {"org.bluez.Adapter1": {"Powered": True}},
            self.device: {"org.bluez.Device1": {"Name": "Eyelash Corne", "Alias": "My keyboard",
                                                "Connected": True, "ServicesResolved": True}},
            self.device + "/service0010": {"org.bluez.GattService1": {
                "Device": self.device, "UUID": battery_linux.BATTERY_UUID}},
            self.device + "/service0015": {"org.bluez.GattService1": {
                "Device": self.device, "UUID": battery_linux.BATTERY_UUID}},
            self.left: {"org.bluez.GattCharacteristic1": {
                "Service": self.device + "/service0010", "UUID": battery_linux.LEVEL_UUID}},
            self.right: {"org.bluez.GattCharacteristic1": {
                "Service": self.device + "/service0015", "UUID": battery_linux.LEVEL_UUID}},
            self.desc: {"org.bluez.GattDescriptor1": {
                "Characteristic": self.right, "UUID": battery_linux.DESCRIPTION_UUID}},
        }
        self.values = {self.left: [23], self.right: [62], self.desc: list(b"Peripheral 0")}
        self.monitor = battery_linux.Monitor("Eyelash Corne")

    def call(self, path, interface, method, *args):
        if method == "GetManagedObjects":
            return self.objects
        return self.values[path]

    def scan(self):
        with patch.object(battery_linux, "bluez_call", side_effect=self.call):
            return self.monitor.scan()

    def test_both_halves_map_by_description_and_ignore_unrelated_devices(self):
        self.objects["/other/char"] = {"org.bluez.GattCharacteristic1": {
            "Service": "/other/service", "UUID": battery_linux.LEVEL_UUID}}
        report = self.scan()
        self.assertEqual(report["state"], "on")
        self.assertEqual(report["levels"], {"left": 23, "right": 62})
        self.assertIsNotNone(report["updatedAt"])

    def test_connection_is_visible_before_batteries_are_available(self):
        self.objects[self.device]["org.bluez.Device1"]["ServicesResolved"] = False
        report = self.scan()
        self.assertEqual(report["state"], "on")
        self.assertEqual(report["levels"], {})

    def test_proxy_zero_is_unknown_but_central_zero_is_real(self):
        self.values[self.left] = self.values[self.right] = [0]
        self.assertEqual(self.scan()["levels"], {"left": 0, "right": None})

    def test_unknown_proxy_description_never_overwrites_left(self):
        self.values[self.desc] = list(b"Unknown peripheral")
        self.assertEqual(self.scan()["levels"], {"left": 23})

    def test_unreadable_battery_still_reports_connected_and_uses_central_fallback(self):
        self.objects[self.device]["org.bluez.Battery1"] = {"Percentage": 23}
        original = self.call

        def fail_reads(path, interface, method, *args):
            if method == "ReadValue":
                raise RuntimeError("Not permitted")
            return original(path, interface, method, *args)

        with patch.object(battery_linux, "bluez_call", side_effect=fail_reads):
            report = self.monitor.scan()
        self.assertEqual(report["state"], "on")
        self.assertEqual(report["levels"], {"left": 23})

    def test_disconnect_and_bluetooth_off_keep_last_known_levels(self):
        self.scan()
        self.objects[self.device]["org.bluez.Device1"]["Connected"] = False
        report = self.scan()
        self.assertEqual(report["state"], "away")
        self.assertEqual(report["levels"], {"left": 23, "right": 62})
        self.objects["/org/bluez/hci0"]["org.bluez.Adapter1"]["Powered"] = False
        self.assertEqual(self.scan()["state"], "bluetooth-off")

    def test_busctl_json_variants_are_unwrapped(self):
        wrapped = {"org.bluez.Device1": {"Connected": {"type": "b", "data": True},
                                         "UUIDs": {"type": "as", "data": ["battery"]}}}
        self.assertEqual(battery_linux.unwrap(wrapped), {
            "org.bluez.Device1": {"Connected": True, "UUIDs": ["battery"]}})

    def test_power_telemetry_requires_known_version_and_preserves_unknown(self):
        self.assertEqual(battery_linux.power_from([1, 1, 0]), {
            "left": {"usbPowered": True, "charging": None},
            "right": {"usbPowered": False, "charging": None}})
        self.assertIsNone(battery_linux.power_from([1, 0, 255])["right"]["usbPowered"])
        self.assertEqual(battery_linux.power_from([2, 1, 1]), {})
        self.assertEqual(battery_linux.power_from([]), {})

    def test_power_characteristic_is_read_from_the_selected_keyboard(self):
        power = self.device + "/service_power/char_power"
        self.objects[self.device + "/service_power"] = {"org.bluez.GattService1": {"Device": self.device}}
        self.objects[power] = {"org.bluez.GattCharacteristic1": {
            "Service": self.device + "/service_power", "UUID": battery_linux.POWER_UUID}}
        self.values[power] = [1, 0, 1]
        self.assertEqual(self.scan()["power"]["right"], {"usbPowered": True, "charging": None})


if __name__ == "__main__":
    unittest.main()
