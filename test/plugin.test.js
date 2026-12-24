"use strict";

// Plugin lifecycle, registration, snapshot publishing, live view, commands and
// the setup actions — all against the fake hub API and a fake camera transport.
// No camera, no ffmpeg and no network: run with `npm test`.

const test = require("node:test");
const assert = require("node:assert");

const plugin = require("../index");
const { JPEG, makeFakeApi, makeFakeTransport, cameraRow, settle } = require("./helpers");

// Starts the plugin against a fake api and transport, and returns both.
function setup(config, fake = makeFakeTransport()) {
  const api = makeFakeApi();
  api.config = config;
  plugin.__setTransport(() => fake.transport);
  plugin.start(config, api);
  return { api, fake };
}

test.afterEach(() => {
  plugin.stop();
  plugin.__setTransport(null);
});

// ── Registration ─────────────────────────────────────────────────────────────

test("registers one camera device per row with the live-view capabilities", () => {
  const config = {
    cameras: [
      cameraRow(),
      cameraRow({ name: "Garden", rtsp_url: "rtsp://192.168.1.71:554/stream2", snapshot_url: "" }),
    ],
  };
  const { api } = setup(config);

  assert.strictEqual(api.registered.length, 2);
  for (const device of api.registered) {
    assert.strictEqual(device.type, "camera");
    assert.deepStrictEqual(device.capabilities, ["video", "online", "p2p_start", "p2p_stop"]);
    assert.strictEqual(device.state.online, true);
    assert.ok(device.id.startsWith("camera-rtsp-"), `id should carry the plugin prefix, got ${device.id}`);
    assert.strictEqual(device.id.length, "camera-rtsp-".length + 12);
  }
  assert.deepStrictEqual(
    api.registered.map((device) => device.name),
    ["Front Door", "Garden"],
  );
});

test("device ids are stable across restarts and do not change with credentials", () => {
  const first = setup({ cameras: [cameraRow()] });
  const idBefore = first.api.registered[0].id;
  plugin.stop();

  // Same camera, new password and a token in the query string: same device.
  const second = setup({
    cameras: [cameraRow({ password: "a-brand-new-password", rtsp_url: "rtsp://192.168.1.70:554/stream1?token=abc123" })],
  });

  assert.strictEqual(second.api.registered[0].id, idBefore);
});

test("two cameras on the same host but different streams get different ids", () => {
  const { api } = setup({
    cameras: [
      cameraRow({ name: "A", rtsp_url: "rtsp://192.168.1.70:554/stream1" }),
      cameraRow({ name: "B", rtsp_url: "rtsp://192.168.1.70:554/stream2" }),
    ],
  });

  assert.notStrictEqual(api.registered[0].id, api.registered[1].id);
});

test("a row with no name is called Camera N by row order", () => {
  const { api } = setup({
    cameras: [
      cameraRow({ name: "" }),
      cameraRow({ name: "", rtsp_url: "rtsp://192.168.1.71/stream1" }),
    ],
  });

  assert.deepStrictEqual(
    api.registered.map((device) => device.name),
    ["Camera 1", "Camera 2"],
  );
});

test("a row with neither URL is skipped with a warning, the rest still register", () => {
  const { api } = setup({
    cameras: [cameraRow({ name: "Broken", rtsp_url: "", snapshot_url: "" }), cameraRow({ name: "Garden" })],
  });

  assert.strictEqual(api.registered.length, 1);
  assert.strictEqual(api.registered[0].name, "Garden");
  assert.ok(
    api.logs.some((entry) => entry.level === "warn" && /Broken/.test(entry.msg) && /RTSP URL or a snapshot URL/.test(entry.msg)),
    "the skipped row must be named in a warning",
  );
});

test("an empty config logs one clear sentence and registers nothing", () => {
  const { api } = setup({});

  assert.strictEqual(api.registered.length, 0);
  assert.ok(
    api.logs.some((entry) => /No cameras configured yet/.test(entry.msg)),
    "an unconfigured plugin says what to do next",
  );
});

test("a snapshot-only camera is registered and listed as an HTTP camera", () => {
  const { api } = setup({
    cameras: [cameraRow({ name: "Doorbell", rtsp_url: "", snapshot_url: "http://192.168.1.71/snapshot.jpg" })],
  });

  assert.strictEqual(api.registered.length, 1);
  assert.strictEqual(api.registered[0].name, "Doorbell");
  assert.ok(api.logs.some((entry) => /http:\/\/192\.168\.1\.71\/snapshot\.jpg/.test(entry.msg)));
});

test("an rtsp URL without the rtsp scheme is refused with a reason", () => {
  const { api } = setup({ cameras: [cameraRow({ name: "Wrong" })] });

  plugin.stop();
  const second = setup({ cameras: [cameraRow({ name: "Wrong", rtsp_url: "http://192.168.1.70/stream1" })] });

  assert.strictEqual(api.registered.length, 1);
  assert.strictEqual(second.api.registered.length, 0);
  assert.ok(second.api.logs.some((entry) => /must start with rtsp:\/\//.test(entry.msg)));
});

// ── Snapshots ────────────────────────────────────────────────────────────────

test("a snapshot cycle publishes snapshot_latest as an image/jpeg buffer", async () => {
  const { api } = setup({ cameras: [cameraRow()] });
  const deviceId = api.registered[0].id;

  await plugin.__pollOnce();

  const calls = api.images.filter(([, key]) => key === "snapshot_latest");
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][0], deviceId);
  assert.strictEqual(Buffer.isBuffer(calls[0][2]), true);
  assert.strictEqual(calls[0][3], "image/jpeg");
  assert.ok(calls[0][2].subarray(0, 2).equals(Buffer.from([0xff, 0xd8])));
  assert.strictEqual(api.mjpeg.length, 0, "a still snapshot never enters the MJPEG relay");
});

test("a failing camera is marked offline and the poller backs off, then recovers", async () => {
  let failing = false;
  const fake = makeFakeTransport({
    fail: () => (failing ? "RTSP 401 Unauthorized" : null),
  });
  const { api } = setup({ cameras: [cameraRow()], snapshot_interval_seconds: 10 }, fake);
  const deviceId = api.registered[0].id;

  assert.strictEqual(plugin.__test.interval(), 10000);

  failing = true;
  await plugin.__pollOnce();

  assert.strictEqual(api.updates.at(-1).state.online, false);
  assert.strictEqual(api.updates.at(-1).deviceId, deviceId);
  assert.strictEqual(plugin.__test.interval(), 20000, "the interval doubles while offline");
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /401/.test(entry.msg)));

  // A second failure doubles again…
  await plugin.__pollOnce();
  assert.strictEqual(plugin.__test.interval(), 40000);

  // …and one good picture resets it to the configured interval.
  failing = false;
  await plugin.__pollOnce();
  assert.strictEqual(api.updates.at(-1).state.online, true);
  assert.strictEqual(plugin.__test.interval(), 10000);
});

test("a missing ffmpeg and an all-offline poll raise warnings once", async () => {
  const fake = makeFakeTransport({ fail: () => "spawn ffmpeg ENOENT" });
  const { api } = setup({ cameras: [cameraRow()] }, fake);

  await plugin.__pollOnce();
  assert.ok((api.warnings || []).some((warning) => warning.code === "camera_ffmpeg_missing"));
  assert.ok(!(api.warnings || []).some((warning) => warning.code === "camera_rtsp_unreachable"));

  await plugin.__pollOnce();
  assert.ok((api.warnings || []).some((warning) => warning.code === "camera_rtsp_unreachable"));
  await plugin.__pollOnce();
  assert.strictEqual(
    api.warnings.filter((warning) => warning.code === "camera_rtsp_unreachable").length,
    1,
    "the warning is not repeated on every failed cycle",
  );
});

test("the device-scoped refresh action takes a picture now", async () => {
  const fake = makeFakeTransport();
  const { api } = setup({ cameras: [cameraRow()] }, fake);
  const deviceId = api.registered[0].id;

  const refreshed = await api.actionHandler("camera.refresh", { deviceId });
  assert.strictEqual(refreshed.ok, true);
  assert.match(refreshed.message, /Refreshed Front Door/);
  assert.strictEqual(fake.calls.capture, 1);

  const missing = await api.actionHandler("camera.refresh", { deviceId: "camera-rtsp-nope" });
  assert.strictEqual(missing.ok, false);
});

test("the snapshot interval is clamped to the schema's 5–300 second range", () => {
  const low = setup({ cameras: [cameraRow()], snapshot_interval_seconds: 1 });
  assert.strictEqual(plugin.__test.interval(), 5000);
  plugin.stop();

  const high = setup({ cameras: [cameraRow()], snapshot_interval_seconds: 9999 });
  assert.strictEqual(plugin.__test.interval(), 300000);
  plugin.stop();

  const defaults = setup({ cameras: [cameraRow()] });
  assert.strictEqual(plugin.__test.interval(), 15000);
  assert.ok(defaults.api.registered.length === 1);
});

test("a frame over the hub's 512 KB limit is refused, not silently dropped", async () => {
  const huge = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(600 * 1024, 1)]);
  const { api } = setup({ cameras: [cameraRow()] }, makeFakeTransport({ frame: huge }));

  await plugin.__pollOnce();

  assert.strictEqual(api.images.length, 0, "nothing is published");
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /512 KB limit/.test(entry.msg)));
});

test("a redacted reason is logged: the camera password never reaches the log", async () => {
  const fake = makeFakeTransport({
    fail: (cameraConfig) =>
      `Input/output error rtsp://${cameraConfig.username}:${cameraConfig.password}@192.168.1.70:554/stream1 (password ${cameraConfig.password})`,
  });
  const { api } = setup({ cameras: [cameraRow({ password: "hunter2-camera" })] }, fake);

  await plugin.__pollOnce();

  const line = api.logs.find((entry) => /snapshot failed/.test(entry.msg)).msg;
  assert.ok(!line.includes("hunter2-camera"), `password leaked into the log: ${line}`);
  assert.ok(!line.includes("admin:hunter2-camera"), `credentials leaked into the log: ${line}`);
  assert.match(line, /\*\*\*@192\.168\.1\.70/);
});

// ── Live view ────────────────────────────────────────────────────────────────

test("p2p_start opens a live stream and its frames reach snapshot_live and MJPEG", async () => {
  const { api, fake } = setup({ cameras: [cameraRow()] });
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "p2p_start", true);

  assert.strictEqual(fake.calls.live, 1);
  assert.strictEqual(fake.sessions.length, 1);
  assert.ok(plugin.__test.live(deviceId), "the session is tracked while it runs");

  fake.sessions[0].handle.emit(JPEG);

  assert.strictEqual(api.mjpeg.length, 1);
  assert.deepStrictEqual([api.mjpeg[0][0], api.mjpeg[0][1]], [deviceId, "main"]);
  assert.strictEqual(Buffer.isBuffer(api.mjpeg[0][2]), true);
  assert.deepStrictEqual(
    api.images.map(([, key]) => key),
    ["snapshot_live", "snapshot_latest"],
    "a live frame updates both snapshot keys",
  );
});

test("p2p_stop kills the stream and clears the session", async () => {
  const { api, fake } = setup({ cameras: [cameraRow()] });
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "p2p_start", true);
  await api.commandHandler(deviceId, "p2p_stop", true);

  assert.strictEqual(fake.sessions[0].handle.stops, 1);
  assert.strictEqual(plugin.__test.live(deviceId), null);
});

test("stream_idle from the hub tears the relay down", async () => {
  const { api, fake } = setup({ cameras: [cameraRow()] });
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "webrtc", { action: "start" });
  assert.strictEqual(fake.calls.live, 1);

  await api.commandHandler(deviceId, "webrtc", { event: "stream_idle" });

  assert.strictEqual(fake.sessions[0].handle.stops, 1);
  assert.strictEqual(plugin.__test.live(deviceId), null);
});

test("a vanished viewer (disconnect) and a stop action both tear down", async () => {
  const { api, fake } = setup({
    cameras: [cameraRow(), cameraRow({ name: "Garden", rtsp_url: "rtsp://192.168.1.71/stream1" })],
  });
  const [first, second] = api.registered.map((device) => device.id);

  await api.commandHandler(first, "webrtc", { action: "start" });
  await api.commandHandler(first, "webrtc", { event: "disconnect" });
  assert.strictEqual(fake.sessions[0].handle.stops, 1);
  assert.strictEqual(plugin.__test.live(first), null);

  await api.commandHandler(second, "webrtc", { action: "relay_start" });
  await api.commandHandler(second, "webrtc", { action: "stop" });
  assert.strictEqual(fake.sessions[1].handle.stops, 1);
  assert.strictEqual(plugin.__test.live(second), null);
});

test("a warmup hint spawns no stream and publishes no state", async () => {
  const { api, fake } = setup({ cameras: [cameraRow()] });

  await api.commandHandler(api.registered[0].id, "webrtc", { action: "warmup" });

  assert.strictEqual(fake.calls.live, 0);
  assert.strictEqual(api.images.length, 0);
  assert.strictEqual(api.updates.length, 0);
  assert.strictEqual(api.mjpeg.length, 0);
});

test("a second live-view start does not spawn a second ffmpeg", async () => {
  const { api, fake } = setup({ cameras: [cameraRow()] });
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "p2p_start", true);
  await api.commandHandler(deviceId, "p2p_start", true);

  assert.strictEqual(fake.calls.live, 1);
});

test("commands for a foreign device are ignored", async () => {
  const { api, fake } = setup({ cameras: [cameraRow()] });

  await api.commandHandler("camera-rtsp-someone-else", "p2p_start", true);
  await api.commandHandler("camera-rtsp-someone-else", "webrtc", { action: "start" });

  assert.strictEqual(fake.calls.live, 0);
});

test("a snapshot-only camera's live view refreshes the still instead of spawning ffmpeg", async () => {
  const { api, fake } = setup({
    cameras: [cameraRow({ rtsp_url: "", snapshot_url: "http://192.168.1.71/snapshot.jpg" })],
  });
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "p2p_start", true);
  await settle();

  assert.strictEqual(fake.calls.live, 1, "startLive was asked; it returned null for a snapshot-only camera");
  assert.ok(api.images.some(([, key]) => key === "snapshot_live"), "the still is pushed to snapshot_live");
  assert.ok(api.mjpeg.length >= 1, "and into the MJPEG relay");
  assert.ok(plugin.__test.live(deviceId), "the refresh loop is tracked");

  await api.commandHandler(deviceId, "p2p_stop", true);
  assert.strictEqual(plugin.__test.live(deviceId), null);
});

// ── Setup actions ────────────────────────────────────────────────────────────

test("testConfig reports every camera that answered, by name", async () => {
  const { api } = setup({
    cameras: [cameraRow(), cameraRow({ name: "Garden", rtsp_url: "rtsp://192.168.1.71/stream1" })],
  });

  const result = await api.actionHandler("testConfig");

  assert.strictEqual(result.ok, true);
  assert.match(result.message, /^2 camera\(s\) ready — Front Door, Garden$/);
});

test("testConfig names the camera that failed and the reason", async () => {
  const fake = makeFakeTransport({
    fail: (cameraConfig) => (cameraConfig.rtspUrl.includes("71") ? "connection refused" : null),
  });
  const { api } = setup(
    { cameras: [cameraRow(), cameraRow({ name: "Garden", rtsp_url: "rtsp://192.168.1.71/stream1" })] },
    fake,
  );

  const result = await api.actionHandler("testConfig");

  assert.strictEqual(result.ok, false);
  assert.match(result.message, /Garden/);
  assert.match(result.message, /connection refused/);
  assert.ok(!/Front Door/.test(result.message), "a camera that answered is not blamed");
});

test("testConfig with no cameras answers with a sentence instead of timing out", async () => {
  const { api } = setup({});

  const result = await api.actionHandler("testConfig");

  assert.strictEqual(api.registered.length, 0);
  assert.strictEqual(result.ok, false);
  assert.match(result.message, /Add at least one camera/);
});

test("testConfig reports a row that has neither URL", async () => {
  const { api } = setup({ cameras: [cameraRow({ name: "Broken", rtsp_url: "", snapshot_url: "" })] });

  const result = await api.actionHandler("testConfig");

  assert.strictEqual(result.ok, false);
  assert.match(result.message, /Broken/);
  assert.match(result.message, /RTSP URL or a snapshot URL/);
});

test("testConfig resolves rather than throwing when the transport misbehaves", async () => {
  const fake = makeFakeTransport({ frame: null });
  const { api } = setup({ cameras: [cameraRow()] }, fake);

  const result = await api.actionHandler("testConfig");

  assert.strictEqual(result.ok, false);
  assert.match(result.message, /Front Door/);
  assert.match(result.message, /no picture came back/);
});

test("discover answers with ONVIF candidates", async () => {
  const { api } = setup({ cameras: [cameraRow()] });

  const result = await api.actionHandler("discover");

  assert.deepStrictEqual(result.candidates, [{ name: "Front Door", ip: "192.168.1.20" }]);
});

test("discover never throws when the scan fails", async () => {
  // A transport whose discover() rejects must still answer with an empty list.
  const broken = {
    async capture() {
      return JPEG;
    },
    startLive() {
      return null;
    },
    async discover() {
      throw new Error("no multicast route");
    },
  };
  const api = makeFakeApi();
  api.config = { cameras: [cameraRow()] };
  plugin.__setTransport(() => broken);
  plugin.start(api.config, api);

  const result = await api.actionHandler("discover");

  assert.deepStrictEqual(result, { candidates: [] });
});

test("an unknown action is rejected", async () => {
  const { api } = setup({ cameras: [cameraRow()] });

  await assert.rejects(() => api.actionHandler("nope"), /unknown action/);
});

// ── Lifecycle ────────────────────────────────────────────────────────────────

test("setConfig tears the old cameras and live view down and re-registers", async () => {
  const { api, fake } = setup({ cameras: [cameraRow()] });
  const oldId = api.registered[0].id;

  await api.commandHandler(oldId, "p2p_start", true);
  assert.ok(plugin.__test.live(oldId));

  plugin.setConfig({
    cameras: [cameraRow({ name: "Garden", rtsp_url: "rtsp://192.168.1.72/stream1" })],
    snapshot_interval_seconds: 30,
  });

  assert.strictEqual(fake.sessions[0].handle.stops, 1, "the old live stream is killed");
  assert.strictEqual(plugin.__test.live(oldId), null, "and its state is cleared");
  assert.strictEqual(api.registered.length, 2);
  assert.strictEqual(api.registered[1].name, "Garden");
  assert.notStrictEqual(api.registered[1].id, oldId);
  assert.strictEqual(plugin.__test.interval(), 30000);
});

test("stop() disposes the command and action handlers and is safe to repeat", async () => {
  const { api } = setup({ cameras: [cameraRow()] });

  assert.ok(typeof api.commandHandler === "function");
  assert.ok(typeof api.actionHandler === "function");

  plugin.stop();
  plugin.stop();

  assert.strictEqual(api.commandHandler, null);
  assert.strictEqual(api.actionHandler, null);
  assert.strictEqual(plugin.__test.interval(), null);
  await assert.doesNotReject(() => plugin.__pollOnce());
});

test("a command that arrives after stop() does nothing", async () => {
  const { api, fake } = setup({ cameras: [cameraRow()] });
  const handler = api.commandHandler;
  await plugin.stop();

  await handler(api.registered[0].id, "p2p_start", true);

  assert.strictEqual(fake.calls.live, 0);
});

test("start() never throws on a missing config, and the actions still answer", async () => {
  plugin.__setTransport(() => makeFakeTransport().transport);

  assert.doesNotThrow(() => plugin.start(undefined, makeFakeApi()));

  const api = makeFakeApi();
  api.config = {};
  plugin.stop();
  plugin.start(undefined, api);

  const result = await api.actionHandler("testConfig");
  assert.strictEqual(result.ok, false);
  assert.match(result.message, /Add at least one camera/);
});

test("a stopped plugin's poller cannot re-arm itself", async () => {
  const { api } = setup({ cameras: [cameraRow()] });

  const cycle = plugin.__pollOnce();
  plugin.stop();
  await cycle;

  assert.strictEqual(plugin.__test.interval(), null);
  assert.strictEqual(api.images.length, 0, "nothing published after the teardown");
});
