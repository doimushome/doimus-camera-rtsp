"use strict";

// Shared fakes for the unit tests: a hub API that records calls and a camera
// transport that answers with fixed JPEG bytes. Nothing here touches a camera,
// ffmpeg or the network.

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

function makeFakeApi() {
  const registered = [];
  const updates = [];
  const images = [];
  const mjpeg = [];
  const logs = [];
  return {
    registered,
    updates,
    images,
    mjpeg,
    logs,
    config: {},
    log(level, msg) {
      logs.push({ level, msg });
    },
    registerDevice(device) {
      registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      updates.push({ deviceId, state });
    },
    updateDeviceImage(...args) {
      images.push(args);
    },
    sendMjpegFrame(...args) {
      mjpeg.push(args);
    },
    getConfig() {
      return this.config;
    },
    onCommand(handler) {
      this.commandHandler = handler;
      return () => {
        this.commandHandler = null;
      };
    },
    onAction(handler) {
      this.actionHandler = handler;
      return () => {
        this.actionHandler = null;
      };
    },
    // The rest of the 15-member API, so a plugin that reaches for one of them
    // fails here rather than by accident.
    subscribeDeviceEvents() {
      this.subscribed = true;
    },
    onDeviceSnapshot() {
      return () => {};
    },
    onDeviceEvent() {
      return () => {};
    },
    setDeviceValue(deviceId, key, value) {
      this.commands = (this.commands || []).concat({ deviceId, key, value });
    },
    getOAuthToken() {
      return null;
    },
    sendWebrtcSignaling() {},
    reportWarning(code, message) {
      this.warnings = (this.warnings || []).concat({ code, message });
    },
  };
}

// A camera transport with the plugin's own shape: capture() returns a JPEG,
// startLive() returns a handle whose frames the test emits by hand, and
// `discover()` returns one ONVIF candidate.
function makeFakeTransport({ frame = JPEG, fail = null, discover = null } = {}) {
  const calls = { capture: 0, live: 0, stopped: 0, discover: 0 };
  const sessions = [];
  const transport = {
    async capture(cameraConfig, opts) {
      calls.capture++;
      if (typeof fail === "function") {
        const reason = fail(cameraConfig);
        if (reason) throw new Error(reason);
      } else if (fail) {
        throw new Error(fail);
      }
      if (opts && opts.maxWidth && opts.maxWidth < 0) throw new Error("bad width");
      return frame;
    },
    startLive(cameraConfig, opts) {
      calls.live++;
      if (!cameraConfig.rtspUrl) return null;
      const handle = {
        stops: 0,
        stop() {
          handle.stops++;
          calls.stopped++;
          // ffmpeg's close event: the plugin is told the process is gone.
          if (opts.onEnd) opts.onEnd();
        },
        emit(bytes) {
          opts.onFrame(bytes);
        },
      };
      sessions.push({ cameraConfig, opts, handle });
      return handle;
    },
    async discover() {
      calls.discover++;
      return discover || [{ name: "Front Door", ip: "192.168.1.20" }];
    },
  };
  return { transport, calls, sessions };
}

function cameraRow(overrides = {}) {
  return {
    name: "Front Door",
    rtsp_url: "rtsp://192.168.1.70:554/stream1",
    username: "admin",
    password: "secret-pass",
    ...overrides,
  };
}

// Lets pending promise callbacks (a fake transport's async capture) settle.
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

module.exports = { JPEG, makeFakeApi, makeFakeTransport, cameraRow, settle };
