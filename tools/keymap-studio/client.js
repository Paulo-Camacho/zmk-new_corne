// USB/Bluetooth transports and request/response correlation for ZMK Studio.

import { frame, Unframer } from "./framing.js";
import { encodeRequest, decodeResponse } from "./messages.js";
import { BluetoothTransport } from "./bluetooth.js";

export class StudioClient extends EventTarget {
  constructor() {
    super();
    this.port = null;
    this.bluetooth = null;
    this.transport = null;
    this.connectionEpoch = 0;
    this.writer = null;
    this.nextRequestId = 1;
    this.pending = new Map();
    // The firmware answers one request at a time, so requests are serialised.
    this.queue = Promise.resolve();
    this.unframer = new Unframer(
      (payload) => this.handleFrame(payload),
      (msg) => this.emit("warning", msg),
    );
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  get connected() {
    return this.writer !== null;
  }

  async connectBluetooth() {
    const link = new BluetoothTransport(
      (bytes) => this.unframer.push(bytes),
      (error) => { this.emit("error", error); this.disconnect(); },
    );
    this.unframer.reset();
    await link.connect();
    this.bluetooth = link;
    this.transport = "bluetooth";
    this.connectionEpoch++;
    this.writer = { write: (bytes) => link.write(bytes) };
    this.emit("connected");
  }

  async connect(baudRate = 115200) {
    if (!("serial" in navigator)) {
      throw new Error("WebSerial unavailable — use Chrome, Edge, or another Chromium browser over http://localhost");
    }
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate });
    this.unframer.reset();
    this.transport = "usb";
    this.connectionEpoch++;
    this.port = port;
    this.writer = port.writable.getWriter();
    this.readLoop();
    this.emit("connected");
  }

  async disconnect() {
    const port = this.port;
    const bluetooth = this.bluetooth;
    if (!port && !bluetooth) return;
    this.port = null;
    this.bluetooth = null;
    this.transport = null;
    this.connectionEpoch++;
    const writer = this.writer;
    this.writer = null;
    for (const { reject } of this.pending.values()) reject(new Error("disconnected"));
    this.pending.clear();
    if (bluetooth) await bluetooth.disconnect();
    try { await writer?.close?.(); } catch { /* port may already be gone */ }
    try { await this.reader?.cancel(); } catch { /* ditto */ }
    try { await port?.close(); } catch { /* ditto */ }
    this.unframer.reset();
    this.emit("disconnected");
  }

  async readLoop() {
    while (this.port?.readable) {
      const reader = this.port.readable.getReader();
      this.reader = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) this.unframer.push(value);
        }
      } catch (err) {
        this.emit("error", err);
        break;
      } finally {
        reader.releaseLock();
        this.reader = null;
      }
    }
    if (this.port) await this.disconnect();
  }

  handleFrame(payload) {
    let msg;
    try {
      msg = decodeResponse(payload);
    } catch (err) {
      this.emit("warning", `undecodable frame: ${err.message}`);
      return;
    }
    if (!msg) return;

    if (msg.type === "notification") {
      this.emit("notification", msg.notification);
      return;
    }

    const entry = this.pending.get(msg.requestId);
    if (!entry) {
      this.emit("warning", `response for unknown request id ${msg.requestId}`);
      return;
    }
    this.pending.delete(msg.requestId);

    if (msg.subsystem === "meta" && msg.payload?.kind === "error") {
      entry.reject(new Error(`device error: ${msg.payload.name}`));
      return;
    }
    entry.resolve(msg.payload);
  }

  request(subsystem, body, timeoutMs = 5000) {
    const epoch = this.connectionEpoch;
    const run = async () => {
      if (!this.writer || epoch !== this.connectionEpoch) throw new Error("not connected to the original editor session");
      const requestId = this.nextRequestId++;
      const bytes = frame(encodeRequest(requestId, subsystem, body));

      const answer = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          reject(new Error(`request ${requestId} to ${subsystem} timed out`));
        }, timeoutMs);
        this.pending.set(requestId, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (err) => { clearTimeout(timer); reject(err); },
        });
      });

      // Attach a rejection handler before a slow Bluetooth write can time out.
      answer.catch(() => {});
      try {
        await this.writer.write(bytes);
      } catch (error) {
        const pending = this.pending.get(requestId);
        this.pending.delete(requestId);
        pending?.reject(error);
      }
      return answer;
    };

    // Chain onto the queue, but never let one failure poison later requests.
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }
}
