import assert from "node:assert/strict";
import { test } from "node:test";
import { StudioClient } from "./client.js";
import { core } from "./messages.js";
import { Unframer } from "./framing.js";

test("failed Bluetooth writes reject promptly and clear the pending response", async () => {
  const client = new StudioClient();
  client.writer = { write: async () => { throw new Error("Bluetooth link lost"); } };
  await assert.rejects(client.request("core", core.getDeviceInfo()), /Bluetooth link lost/);
  assert.equal(client.pending.size, 0);
});

test("reconnecting discards an interrupted frame", () => {
  const frames = [];
  const reader = new Unframer(bytes => frames.push([...bytes]));
  reader.push([0xab, 5, 0xac]);
  reader.reset();
  reader.push([0xab, 8, 0xad]);
  assert.deepEqual(frames, [[8]]);
});

test("disconnect releases the Bluetooth editor and rejects outstanding RPCs", async () => {
  const client = new StudioClient();
  let released = false;
  let rejection;
  client.bluetooth = { disconnect: async () => { released = true; } };
  client.transport = "bluetooth";
  client.writer = { write: async () => {} };
  const pending = client.request("core", core.getDeviceInfo()).catch(error => { rejection = error; });
  await new Promise(resolve => setImmediate(resolve));
  await client.disconnect();
  await pending;
  assert.equal(released, true);
  assert.equal(client.connected, false);
  assert.equal(client.transport, null);
  assert.match(rejection.message, /disconnected/);
});

test("queued requests cannot edit a newly connected session", async () => {
  const client = new StudioClient();
  let releaseQueue;
  client.queue = new Promise(resolve => { releaseQueue = resolve; });
  let writes = 0;
  client.writer = { write: async () => { writes++; } };
  const request = client.request("core", core.getDeviceInfo());
  client.connectionEpoch++;
  releaseQueue();
  await assert.rejects(request, /original editor session/);
  assert.equal(writes, 0);
});
