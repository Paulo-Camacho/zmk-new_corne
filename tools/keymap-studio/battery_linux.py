#!/usr/bin/env python3
"""Read the already-connected keyboard through BlueZ; no pairing or scanning.

Uses systemd's busctl JSON output so the local app needs no Python packages.
The unlabelled Battery service is the central (left); ZMK labels its proxy
characteristics "Peripheral 0", "Peripheral 1", etc.
"""

import json
import os
import re
import subprocess
import sys
import time

POLL_S = 5
BATTERY_UUID = "0000180f-0000-1000-8000-00805f9b34fb"
LEVEL_UUID = "00002a19-0000-1000-8000-00805f9b34fb"
DESCRIPTION_UUID = "00002901-0000-1000-8000-00805f9b34fb"
POWER_UUID = "43524e01-c047-4f38-9a7e-a817fd523e10"


def power_from(raw):
    if len(raw) != 3 or raw[0] != 1:
        return {}
    return {side: {"usbPowered": bool(value) if value in (0, 1) else None, "charging": None}
            for side, value in zip(("left", "right"), raw[1:])}


def unwrap(value):
    if isinstance(value, dict):
        if set(value) == {"type", "data"}:
            return unwrap(value["data"])
        return {key: unwrap(item) for key, item in value.items()}
    if isinstance(value, list):
        return [unwrap(item) for item in value]
    return value


def bluez_call(path, interface, method, *args):
    result = subprocess.run(
        ["busctl", "--system", "--json=short", "--timeout=4", "call",
         "org.bluez", path, interface, method, *args],
        capture_output=True, text=True, timeout=5, check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "Bluetooth service did not answer")
    return unwrap(json.loads(result.stdout)["data"][0])


class Monitor:
    def __init__(self, name):
        self.name = name
        self.device = None
        self.levels = {}
        self.updated_at = None
        self.power = {}

    def report(self, state, reason=""):
        return {"state": state, "name": self.name, "levels": dict(self.levels),
                "reason": reason, "updatedAt": self.updated_at, "power": dict(self.power)}

    def scan(self):
        objects = bluez_call("/", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects")
        adapters = [item["org.bluez.Adapter1"] for item in objects.values()
                    if "org.bluez.Adapter1" in item]
        if not adapters or not any(item.get("Powered") for item in adapters):
            return self.report("bluetooth-off")
        devices = [(path, item["org.bluez.Device1"]) for path, item in objects.items()
                   if "org.bluez.Device1" in item
                   and self.name.casefold() in {
                       str(item["org.bluez.Device1"].get("Name", "")).casefold(),
                       str(item["org.bluez.Device1"].get("Alias", "")).casefold(),
                   }]
        connected = [(path, props) for path, props in devices if props.get("Connected")]
        if not connected:
            return self.report("away" if devices or self.device else "searching")
        path, props = next((item for item in connected if item[0] == self.device), connected[0])
        if path != self.device:
            self.levels = {}
            self.updated_at = None
            self.power = {}
        self.device = path
        # Connection presence is independent of battery reads and service discovery.
        if not props.get("ServicesResolved"):
            return self.report("on", "Connected. Waiting for Bluetooth battery services.")

        services = {key for key, item in objects.items()
                    if item.get("org.bluez.GattService1", {}).get("Device") == path
                    and item["org.bluez.GattService1"].get("UUID") == BATTERY_UUID}
        levels = {}
        for char_path, item in objects.items():
            char = item.get("org.bluez.GattCharacteristic1", {})
            if char.get("Service") not in services or char.get("UUID") != LEVEL_UUID:
                continue
            descriptors = [(key, value["org.bluez.GattDescriptor1"])
                           for key, value in objects.items()
                           if value.get("org.bluez.GattDescriptor1", {}).get("Characteristic") == char_path
                           and value["org.bluez.GattDescriptor1"].get("UUID") == DESCRIPTION_UUID]
            try:
                side = "left"
                if descriptors:
                    raw = bluez_call(descriptors[0][0], "org.bluez.GattDescriptor1", "ReadValue", "a{sv}", "0")
                    label = bytes(raw).decode(errors="replace").strip("\x00")
                    match = re.fullmatch(r"Peripheral (\d+)", label)
                    if not match:
                        continue  # Never relabel an unknown peripheral as the left half.
                    side = "right" if match[1] == "0" else f"peripheral {match[1]}"
                raw = bluez_call(char_path, "org.bluez.GattCharacteristic1", "ReadValue", "a{sv}", "0")
                if raw and 0 <= raw[0] <= 100:
                    # ZMK's proxy uses zero until the peripheral sends its first level.
                    levels[side] = None if side != "left" and raw[0] == 0 else raw[0]
            except (RuntimeError, subprocess.TimeoutExpired):
                continue
        # Battery1 is a useful central-only fallback when GATT reads are unavailable.
        central = objects[path].get("org.bluez.Battery1", {}).get("Percentage")
        if "left" not in levels and isinstance(central, int) and 0 <= central <= 100:
            levels["left"] = central
        self.levels = levels
        self.updated_at = time.time() if any(value is not None for value in levels.values()) else None
        self.power = {}
        for char_path, item in objects.items():
            char = item.get("org.bluez.GattCharacteristic1", {})
            service = objects.get(char.get("Service"), {}).get("org.bluez.GattService1", {})
            if char.get("UUID") == POWER_UUID and service.get("Device") == path:
                try:
                    self.power = power_from(bluez_call(char_path, "org.bluez.GattCharacteristic1", "ReadValue", "a{sv}", "0"))
                except (RuntimeError, subprocess.TimeoutExpired):
                    pass
        return self.report("on", "" if "right" in levels else
                           "Right battery unavailable. Check that the right half is awake and the left firmware enables battery proxying.")


def main():
    monitor = Monitor(sys.argv[1] if len(sys.argv) > 1 else "Eyelash Corne")
    parent = os.getppid()
    while os.getppid() == parent:
        try:
            report = monitor.scan()
        except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as exc:
            report = monitor.report("error", f"Cannot read Bluetooth status: {exc}")
        print(json.dumps(report), flush=True)
        time.sleep(POLL_S)


if __name__ == "__main__":
    main()
