#!/usr/bin/env python3
"""Reports the keyboard's per-half battery levels on macOS, one JSON line per change.

Chrome's Web Bluetooth chooser on macOS skips keyboards the system already holds
as HID devices, so the page cannot read these itself. CoreBluetooth can: a
keyboard connected to this Mac is returned by retrieveConnectedPeripherals, and
reading its Battery services shares the system's link without disturbing typing.

The left half (central) exposes the standard Battery service. With
CONFIG_ZMK_SPLIT_BLE_CENTRAL_BATTERY_LEVEL_PROXY it adds one more Battery service
per peripheral whose level carries a user description "Peripheral <n>"
(zmk/app/src/split/bluetooth/central_bas_proxy.c); peripheral 0 is the right half.

serve.py runs this with the interpreter in .venv (pyobjc-framework-CoreBluetooth).
Output lines look like:
    {"state": "on", "name": "Eyelash Corne", "levels": {"left": 87, "right": 61}}
state is one of: searching, on, away, denied, bluetooth-off.
"""

import json
import os
import re
import sys
import time

RESCAN_S = 15


def side_for(description):
    """Maps a level characteristic's user description to the half it reports."""
    match = re.match(r"Peripheral (\d+)", description or "")
    if not match:
        return "left"
    return "right" if match.group(1) == "0" else f"peripheral {match.group(1)}"


def level_from(raw, peripheral=True):
    """The proxy reports 0 until it has heard from the peripheral: no reading yet."""
    if not raw:
        return None
    level = raw[0]
    return level if 0 <= level <= 100 and (level != 0 or not peripheral) else None


def build_monitor():
    import objc
    import CoreBluetooth as CB
    from Foundation import NSObject

    bas = CB.CBUUID.UUIDWithString_("180F")
    level_uuid = CB.CBUUID.UUIDWithString_("2A19")
    power_service = CB.CBUUID.UUIDWithString_("43524e00-c047-4f38-9a7e-a817fd523e10")
    power_uuid = CB.CBUUID.UUIDWithString_("43524e01-c047-4f38-9a7e-a817fd523e10")
    cud = CB.CBUUID.UUIDWithString_("2901")
    powered_on, unauthorized, powered_off, connected = 5, 3, 4, 2

    class Monitor(NSObject):
        def initWithName_(self, name):
            self = objc.super(Monitor, self).init()
            self.name = name
            self.manager = None
            self.peripheral = None
            self.sides = {}
            self.levels = {}
            self.state = "searching"
            self.last = None
            self.updated_at = None
            self.power = {}
            self.power_characteristic = None
            return self

        @objc.python_method
        def emit(self):
            report = {"state": self.state, "name": self.name, "levels": self.levels,
                      "updatedAt": self.updated_at, "power": self.power}
            line = json.dumps(report)
            if line != self.last:
                self.last = line
                print(line, flush=True)

        @objc.python_method
        def scan(self):
            if self.manager.state() != powered_on:
                return
            if self.peripheral is not None and self.peripheral.state() == connected:
                if self.power_characteristic is not None:
                    self.peripheral.readValueForCharacteristic_(self.power_characteristic)
                return
            found = [p for p in self.manager.retrieveConnectedPeripheralsWithServices_([bas])
                     if p.name() == self.name]
            if not found:
                # Asleep, or connected to another host or profile. Keep the last
                # levels so the page can show them as stale.
                self.state = "away" if self.levels else "searching"
                self.emit()
                return
            self.peripheral = found[0]
            self.peripheral.setDelegate_(self)
            self.sides = {}
            self.power_characteristic = None
            self.manager.connectPeripheral_options_(self.peripheral, None)

        @objc.python_method
        def assign(self, peripheral, characteristic, side):
            self.sides[characteristic] = side
            peripheral.readValueForCharacteristic_(characteristic)
            if characteristic.properties() & CB.CBCharacteristicPropertyNotify:
                peripheral.setNotifyValue_forCharacteristic_(True, characteristic)

        def centralManagerDidUpdateState_(self, manager):
            state = manager.state()
            if state == unauthorized:
                self.state = "denied"
            elif state == powered_off:
                self.state = "bluetooth-off"
            elif state == powered_on:
                self.state = "searching"
                self.scan()
            self.emit()

        def centralManager_didConnectPeripheral_(self, manager, peripheral):
            self.state = "on"
            self.emit()
            peripheral.discoverServices_([bas, power_service])

        def centralManager_didFailToConnectPeripheral_error_(self, manager, peripheral, error):
            self.peripheral = None

        def centralManager_didDisconnectPeripheral_error_(self, manager, peripheral, error):
            self.peripheral = None
            self.state = "away"
            self.emit()

        def peripheral_didDiscoverServices_(self, peripheral, error):
            for service in peripheral.services() or []:
                peripheral.discoverCharacteristics_forService_([level_uuid, power_uuid], service)

        def peripheral_didDiscoverCharacteristicsForService_error_(self, peripheral, service, error):
            for characteristic in service.characteristics() or []:
                if characteristic.UUID() == power_uuid:
                    self.power_characteristic = characteristic
                    peripheral.readValueForCharacteristic_(characteristic)
                else:
                    peripheral.discoverDescriptorsForCharacteristic_(characteristic)

        def peripheral_didDiscoverDescriptorsForCharacteristic_error_(self, peripheral, characteristic, error):
            for descriptor in characteristic.descriptors() or []:
                if descriptor.UUID() == cud:
                    peripheral.readValueForDescriptor_(descriptor)
                    return
            self.assign(peripheral, characteristic, "left")

        def peripheral_didUpdateValueForDescriptor_error_(self, peripheral, descriptor, error):
            value = descriptor.value()
            text = value if isinstance(value, str) else bytes(value or b"").decode(errors="replace")
            self.assign(peripheral, descriptor.characteristic(), side_for(str(text)))

        def peripheral_didUpdateValueForCharacteristic_error_(self, peripheral, characteristic, error):
            if characteristic.UUID() == power_uuid:
                value = bytes(characteristic.value() or b"") if error is None else b""
                self.power = ({side: {"usbPowered": bool(v) if v in (0, 1) else None, "charging": None}
                               for side, v in zip(("left", "right"), value[1:])}
                              if len(value) == 3 and value[0] == 1 else {})
                self.emit()
                return
            side = self.sides.get(characteristic)
            if side is None or error is not None:
                return
            value = characteristic.value()
            self.levels = {**self.levels, side: level_from(bytes(value) if value else b"", side != "left")}
            self.updated_at = time.time()
            self.state = "on"
            self.emit()

    return Monitor


def main():
    from Foundation import NSDate, NSRunLoop
    import CoreBluetooth as CB

    name = sys.argv[1] if len(sys.argv) > 1 else "Eyelash Corne"
    monitor = build_monitor().alloc().initWithName_(name)
    monitor.manager = CB.CBCentralManager.alloc().initWithDelegate_queue_(monitor, None)
    monitor.emit()
    parent = os.getppid()
    next_scan = time.monotonic() + RESCAN_S
    while os.getppid() == parent:
        NSRunLoop.currentRunLoop().runUntilDate_(NSDate.dateWithTimeIntervalSinceNow_(0.5))
        if time.monotonic() >= next_scan:
            next_scan = time.monotonic() + RESCAN_S
            monitor.scan()


if __name__ == "__main__":
    main()
