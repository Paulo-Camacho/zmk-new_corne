#!/usr/bin/env python3
"""Persistent BlueZ Studio transport. JSON commands in, GATT indications out.

Only attaches to Eyelash Corne's existing paired connection. Keeps one D-Bus
connection alive so StartNotify stays subscribed, and never disconnects HID.
"""

import json
import sys
import threading

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

SERVICE_UUID = "00000000-0196-6107-c967-c5cfb1c2482a"
RPC_UUID = "00000001-0196-6107-c967-c5cfb1c2482a"
OUTPUT_LOCK = threading.Lock()


def emit(report):
    with OUTPUT_LOCK:
        print(json.dumps(report), flush=True)


class Transport:
    def __init__(self, name):
        self.name = name
        self.bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
        self.characteristic = None
        self.device = None
        self.subscription = self.bus.signal_subscribe(
            "org.bluez", "org.freedesktop.DBus.Properties", "PropertiesChanged",
            None, None, Gio.DBusSignalFlags.NONE, self.properties_changed, None,
        )

    def call(self, path, interface, method, parameters=None):
        result = self.bus.call_sync("org.bluez", path, interface, method, parameters,
                                    None, Gio.DBusCallFlags.NONE, 5000, None)
        return result.unpack()

    def properties_changed(self, connection, sender, path, interface, signal, parameters, user_data):
        changed_interface, changed, invalidated = parameters.unpack()
        if path == self.characteristic and changed_interface == "org.bluez.GattCharacteristic1":
            if "Value" in changed:
                emit({"event": "data", "data": list(changed["Value"])})
            if changed.get("Notifying") is False:
                emit({"event": "disconnected", "reason": "Bluetooth editor notifications stopped."})
        if path == self.device and changed_interface == "org.bluez.Device1" and changed.get("Connected") is False:
            emit({"event": "disconnected", "reason": "The keyboard's Bluetooth connection closed."})

    def connect(self):
        objects = self.call("/", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects")[0]
        for path, item in objects.items():
            device = item.get("org.bluez.Device1", {})
            if device.get("Connected") and self.name.casefold() in {
                str(device.get("Name", "")).casefold(), str(device.get("Alias", "")).casefold(),
            }:
                self.device = path
                break
        if self.device is None:
            raise RuntimeError("Connect Eyelash Corne in this laptop's Bluetooth settings first.")
        services = {path for path, item in objects.items()
                    if item.get("org.bluez.GattService1", {}).get("Device") == self.device
                    and item["org.bluez.GattService1"].get("UUID") == SERVICE_UUID}
        self.characteristic = next((path for path, item in objects.items()
                                    if item.get("org.bluez.GattCharacteristic1", {}).get("Service") in services
                                    and item["org.bluez.GattCharacteristic1"].get("UUID") == RPC_UUID), None)
        if self.characteristic is None:
            raise RuntimeError("Bluetooth Studio is unavailable. Wake the keyboard, or flash left firmware with CONFIG_ZMK_STUDIO_TRANSPORT_BLE=y.")
        self.call(self.characteristic, "org.bluez.GattCharacteristic1", "StartNotify")

    def write(self, data):
        if not isinstance(data, list) or not 0 < len(data) <= 4096 or any(type(v) is not int or not 0 <= v <= 255 for v in data):
            raise ValueError("Expected 1–4096 bytes.")
        # Twenty bytes works at the minimum ATT MTU and stays below the firmware's
        # 30-byte RX ring buffer. Acknowledged writes provide backpressure.
        for offset in range(0, len(data), 20):
            self.call(self.characteristic, "org.bluez.GattCharacteristic1", "WriteValue",
                      GLib.Variant("(aya{sv})", (bytes(data[offset:offset + 20]),
                                               {"type": GLib.Variant("s", "request")})))

    def close(self):
        if self.characteristic:
            try:
                self.call(self.characteristic, "org.bluez.GattCharacteristic1", "StopNotify")
            except GLib.Error:
                pass
        self.bus.signal_unsubscribe(self.subscription)


def main():
    loop = GLib.MainLoop()
    transport = Transport(sys.argv[1] if len(sys.argv) > 1 else "Eyelash Corne")

    def commands():
        try:
            transport.connect()
            emit({"ready": True, "name": transport.name})
            for line in sys.stdin:
                command = json.loads(line)
                try:
                    transport.write(command.get("data"))
                    emit({"id": command["id"], "ok": True})
                except (GLib.Error, ValueError) as exc:
                    emit({"id": command["id"], "error": str(exc)})
        except (GLib.Error, ValueError, RuntimeError) as exc:
            emit({"error": str(exc)})
        finally:
            transport.close()
            loop.quit()

    # Signals are delivered on the default GLib context; commands can block on
    # acknowledged writes on this worker without blocking incoming indications.
    GLib.idle_add(lambda: (threading.Thread(target=commands, daemon=True).start(), False)[1])
    loop.run()


if __name__ == "__main__":
    main()
