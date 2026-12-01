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
        self.assertEqual(replies, [(200, {"state": "on", "levels": {"left": 80}})])


if __name__ == "__main__":
    unittest.main()
