"""Single-owner bridge between the local page and a native Bluetooth helper."""

import collections
import json
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path


class BluetoothBridge:
    IDLE_S = 40

    def __init__(self):
        self.condition = threading.Condition()
        self.operations = threading.Lock()
        self.proc = None
        self.session = None
        self.events = collections.deque(maxlen=512)
        self.sequence = 0
        self.answers = {}
        self.next_id = 0
        self.ready = False
        self.error = None
        self.last_access = 0

    def connect(self):
        if not sys.platform.startswith("linux"):
            raise RuntimeError("The native Bluetooth editor currently requires Linux. Use USB editing on this platform.")
        with self.operations:
            with self.condition:
                if self.session and time.monotonic() - self.last_access < self.IDLE_S and not self.error:
                    raise RuntimeError("The Bluetooth editor is already open in another tab. Disconnect it there first.")
                self._stop()
                self.events.clear()
                self.answers.clear()
                self.sequence = 0
                self.ready = False
                self.error = None
                self.session = secrets.token_urlsafe(24)
                self.last_access = time.monotonic()
                helper = Path(__file__).with_name("studio_linux.py")
                self.proc = subprocess.Popen(
                    [sys.executable, "-I", str(helper), "Eyelash Corne"],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    text=True, bufsize=1,
                )
                errors = collections.deque(maxlen=4)
                threading.Thread(target=errors.extend, args=(self.proc.stderr,), daemon=True).start()
                threading.Thread(target=self._follow, args=(self.proc, errors), daemon=True).start()
                self.condition.wait_for(lambda: self.ready or self.error, timeout=12)
                if not self.ready or self.error:
                    message = self.error or "The Bluetooth editor did not start. Check that python-gobject is installed and the keyboard is awake."
                    self._stop()
                    raise RuntimeError(message)
                session = self.session
            threading.Thread(target=self._expire, args=(session,), daemon=True).start()
            return {"session": session, "name": "Eyelash Corne"}

    def _follow(self, proc, errors):
        for line in proc.stdout:
            try:
                report = json.loads(line)
            except ValueError:
                continue
            with self.condition:
                if self.proc is not proc:
                    return
                if report.get("ready"):
                    self.ready = True
                elif "id" in report:
                    self.answers[report["id"]] = report
                elif "event" in report:
                    self.sequence += 1
                    self.events.append({**report, "sequence": self.sequence})
                    if report["event"] == "disconnected":
                        self.error = report.get("reason", "Bluetooth editor disconnected.")
                elif "error" in report:
                    self.error = report["error"]
                self.condition.notify_all()
        proc.wait()
        with self.condition:
            if self.proc is proc:
                self.error = self.error or (errors[-1].strip() if errors else "Bluetooth editor stopped.")
                self.condition.notify_all()

    def _check(self, session):
        if not session or session != self.session:
            raise RuntimeError("Bluetooth editor session expired. Connect again.")
        self.last_access = time.monotonic()

    def write(self, session, data):
        if not isinstance(data, list) or not 0 < len(data) <= 4096 or any(type(v) is not int or not 0 <= v <= 255 for v in data):
            raise ValueError("Expected 1–4096 bytes.")
        with self.operations:
            with self.condition:
                self._check(session)
                if self.error:
                    raise RuntimeError(self.error)
                self.next_id += 1
                request_id = self.next_id
                self.proc.stdin.write(json.dumps({"id": request_id, "data": data}) + "\n")
                self.proc.stdin.flush()
                self.condition.wait_for(lambda: request_id in self.answers or self.error, timeout=12)
                answer = self.answers.pop(request_id, {})
                if not answer.get("ok"):
                    self.error = answer.get("error") or self.error or "Bluetooth write timed out. Reconnect the editor."
                    raise RuntimeError(self.error)
                return {"ok": True}

    def poll(self, session, after):
        with self.condition:
            self._check(session)
            self.condition.wait_for(lambda: self.sequence > after or self.error, timeout=10)
            self._check(session)
            if self.events and after < self.events[0]["sequence"] - 1:
                raise RuntimeError("Bluetooth data was missed. Reconnect the editor.")
            return {"events": [item for item in self.events if item["sequence"] > after],
                    "error": self.error}

    def disconnect(self, session):
        with self.operations:
            with self.condition:
                self._check(session)
                self._stop()
        return {"ok": True}

    def _expire(self, session):
        while True:
            with self.condition:
                if session != self.session:
                    return
                if time.monotonic() - self.last_access > self.IDLE_S:
                    self._stop()
                    return
            time.sleep(10)

    def _stop(self):
        # Closing stdin lets the helper release StartNotify without closing HID.
        proc = self.proc
        self.proc = None
        self.session = None
        self.error = "Bluetooth editor disconnected."
        self.condition.notify_all()
        if proc and proc.poll() is None:
            proc.stdin.close()
            threading.Thread(target=self._reap, args=(proc,), daemon=True).start()

    @staticmethod
    def _reap(proc):
        try:
            proc.wait(timeout=6)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait()

    def stop(self):
        with self.condition:
            self._stop()
