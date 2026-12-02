"""Session isolation and byte-stream delivery; no keyboard required."""
import unittest
import time
from email.message import Message
from types import SimpleNamespace
from unittest.mock import Mock, patch

from bluetooth_bridge import BluetoothBridge
import serve


class BluetoothBridgeTests(unittest.TestCase):
    def bridge(self):
        bridge = BluetoothBridge()
        bridge.session = "owned-session"
        bridge.proc = Mock()
        bridge.proc.poll.return_value = None
        return bridge

    def test_wrong_tab_cannot_write_or_disconnect(self):
        bridge = self.bridge()
        for action in (lambda: bridge.write("other-tab", [1]), lambda: bridge.disconnect("other-tab")):
            with self.assertRaisesRegex(RuntimeError, "expired"):
                action()
        bridge.proc.stdin.write.assert_not_called()
        bridge.proc.stdin.close.assert_not_called()

    def test_oversize_or_non_bytes_never_reach_hardware(self):
        bridge = self.bridge()
        for data in ([], [256], [-1], [True], ["1"], [0] * 4097):
            with self.assertRaises(ValueError):
                bridge.write("owned-session", data)
        bridge.proc.stdin.write.assert_not_called()

    def test_write_waits_for_native_ack_and_propagates_error(self):
        bridge = self.bridge()
        bridge.proc.stdin.flush.side_effect = lambda: bridge.answers.update({bridge.next_id: {"ok": True}})
        self.assertEqual(bridge.write("owned-session", [0xab, 1, 0xad]), {"ok": True})
        bridge.proc.stdin.flush.side_effect = lambda: bridge.answers.update({bridge.next_id: {"error": "Not connected"}})
        with self.assertRaisesRegex(RuntimeError, "Not connected"):
            bridge.write("owned-session", [1])

    def test_poll_delivers_ordered_events_after_cursor(self):
        bridge = self.bridge()
        bridge.events.extend([{"sequence": 1, "data": [10]}, {"sequence": 2, "data": [20]}])
        bridge.sequence = 2
        self.assertEqual(bridge.poll("owned-session", 1)["events"], [{"sequence": 2, "data": [20]}])

    def test_dropped_data_requires_reconnect_instead_of_partial_response(self):
        bridge = self.bridge()
        bridge.events.append({"sequence": 5, "data": [20]})
        bridge.sequence = 5
        with self.assertRaisesRegex(RuntimeError, "missed"):
            bridge.poll("owned-session", 0)

    def test_second_tab_cannot_replace_a_live_session(self):
        bridge = self.bridge()
        bridge.last_access = time.monotonic()
        with patch("bluetooth_bridge.sys.platform", "linux"):
            with self.assertRaisesRegex(RuntimeError, "another tab"):
                bridge.connect()
        self.assertEqual(bridge.session, "owned-session")


class BluetoothRouteTests(unittest.TestCase):
    def handler(self, origin):
        handler = object.__new__(serve.StudioHandler)
        handler.path = "/api/bluetooth/connect"
        handler.server = SimpleNamespace(server_port=8183)
        handler.headers = Message()
        handler.headers["Content-Type"] = "application/json"
        handler.headers["Origin"] = origin
        handler._body = lambda: {}
        handler._json = Mock()
        return handler

    def test_other_websites_cannot_open_keyboard_editor(self):
        handler = self.handler("https://unrelated.example")
        with patch.object(serve.BLUETOOTH, "connect") as connect:
            handler.do_POST()
        connect.assert_not_called()
        self.assertEqual(handler._json.call_args.args[0], 403)

    def test_local_page_receives_its_own_session(self):
        handler = self.handler("http://localhost:8183")
        with patch.object(serve.BLUETOOTH, "connect", return_value={"session": "test-session"}):
            handler.do_POST()
        handler._json.assert_called_once_with(200, {"session": "test-session"})


if __name__ == "__main__":
    unittest.main()
