// Battery levels for both halves, as reported by serve.py's /api/battery.
//
// The local server shares the system's existing connection through BlueZ on
// Linux or CoreBluetooth on macOS. No browser Bluetooth chooser is needed.

const POLL_MS = 5000;
const POLL_EARLY_MS = 2000; // while the helper is still finding the keyboard

export class BatteryMonitor {
  // onChange({ state, name, levels: Map, reason })
  constructor(onChange) {
    this.onChange = onChange;
    this.timer = null;
    this.inflight = null;
  }

  start() {
    this.poll();
  }

  poll() {
    if (this.inflight) return this.inflight;
    this.inflight = this.read().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async read() {
    clearTimeout(this.timer);
    let report;
    try {
      const response = await fetch("/api/battery", { cache: "no-store", signal: AbortSignal.timeout(8000) });
      report = response.ok
        ? await response.json()
        : { state: "error", reason: `server answered ${response.status}` };
    } catch {
      report = { state: "error", reason: "the Keymap Studio server is not reachable", serverUnavailable: true };
    }
    const levels = new Map(Object.entries(report.levels ?? {}));
    const state = report.state ?? "error";
    this.onChange({ state, name: report.name ?? "", levels, reason: report.reason ?? "", updatedAt: report.updatedAt ?? null,
      editorAvailable: report.bluetoothEditor === true, power: report.power ?? {}, serverUnavailable: report.serverUnavailable === true });
    const early = (state === "starting" || state === "searching") && levels.size === 0;
    this.timer = setTimeout(() => this.poll(), early ? POLL_EARLY_MS : POLL_MS);
  }
}
