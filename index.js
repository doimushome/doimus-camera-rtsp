"use strict";

// doimus-camera-rtsp — generic RTSP/ONVIF and HTTP-JPEG camera plugin.
//
// One plugin for any camera that speaks RTSP (or ONVIF, which is RTSP plus
// discovery in practice) and for cameras that only expose an HTTP(S) JPEG
// snapshot URL. No cloud, no vendor account: the addresses and credentials are
// the user's own, and every capture happens on the hub's LAN.
//
// Flow:
//   * every configured row becomes one `camera` device with a stable id
//   * a guarded poller grabs a still JPEG per camera and publishes it as
//     `snapshot_latest`
//   * live view starts only on demand (p2p_start / {action:"start"}), runs
//     ffmpeg → MJPEG, publishes `snapshot_live` + sendMjpegFrame per frame, and
//     is torn down on p2p_stop / {event:"stream_idle"} / disconnect / stop()
//   * testConfig probes every camera and names the one that failed
//
// Reference implementation for the camera interplay: doimus-tapo-kasa.

const crypto = require("node:crypto");

const ffmpeg = require("./ffmpeg");
const snapshot = require("./snapshot");
const discovery = require("./discovery");

// `video` makes the app render the camera section; `online` reports reachability;
// `p2p_start`/`p2p_stop` are the live-view commands (the p2p_* keys are what the
// app uses for on-demand live view regardless of the transport underneath).
const CAMERA_CAPABILITIES = ["video", "online", "p2p_start", "p2p_stop"];
const MAX_FRAME_BYTES = ffmpeg.MAX_FRAME_BYTES;

const DEFAULT_SNAPSHOT_INTERVAL_S = 15;
const MIN_SNAPSHOT_INTERVAL_S = 5;
const MAX_SNAPSHOT_INTERVAL_S = 300;
const DEFAULT_MAX_WIDTH = 640;
const MIN_MAX_WIDTH = 160;
const MAX_MAX_WIDTH = 1920;
const DEFAULT_LIVE_VIEW_SECONDS = 300; // 0 = no limit; the hub's stream_idle is the usual stop
const MAX_POLL_MS = 300000; // backoff ceiling while every camera is offline
const FIRST_CAPTURE_DELAY_MS = 2000;
const LIVE_SNAPSHOT_INTERVAL_MS = 2000; // a snapshot-only camera's "live" refresh
const TEST_TIMEOUT_MS = 15000;

let log = null;
let active = null;
let savedApi = null;
let disposeCommand = null;
let disposeAction = null;

function write(level, message) {
  if (log) log(level, message);
}

// ── Transport ────────────────────────────────────────────────────────────────
// Every camera I/O goes through this factory, so the plugin logic is testable
// with no camera, no ffmpeg and no network (see test/plugin.test.js).

function streamUrl(cameraConfig) {
  const { rtspUrl, username, password } = cameraConfig;
  if (!rtspUrl) return "";
  if (!username && !password) return rtspUrl;
  try {
    const url = new URL(rtspUrl);
    url.username = username || "";
    url.password = password || "";
    return url.toString();
  } catch (_) {
    return rtspUrl;
  }
}

function defaultTransport() {
  return {
    // One still JPEG: the snapshot URL when there is one (one cheap HTTP GET),
    // otherwise a single ffmpeg frame off the RTSP stream.
    capture(cameraConfig, opts) {
      if (cameraConfig.snapshotUrl) {
        return snapshot.fetchJpeg({
          url: cameraConfig.snapshotUrl,
          username: cameraConfig.username,
          password: cameraConfig.password,
          timeoutMs: opts.timeoutMs,
          maxBytes: opts.maxBytes,
        });
      }
      return ffmpeg.captureSnapshot({
        url: streamUrl(cameraConfig),
        maxWidth: opts.maxWidth,
        timeoutMs: opts.timeoutMs,
      });
    },
    // A continuous MJPEG stream. Returns null for a snapshot-only camera: there
    // is no stream to relay, so the plugin refreshes the still instead.
    startLive(cameraConfig, opts) {
      if (!cameraConfig.rtspUrl) return null;
      return ffmpeg.startLiveStream({
        url: streamUrl(cameraConfig),
        maxWidth: opts.maxWidth,
        onFrame: opts.onFrame,
        onError: opts.onError,
        onEnd: opts.onEnd,
      });
    },
    discover() {
      return discovery.discoverOnvif();
    },
  };
}

let transport = defaultTransport;

// Test seam: swap the transport factory. Never called by the hub.
function __setTransport(factory) {
  transport = factory || defaultTransport;
}

// ── Config ───────────────────────────────────────────────────────────────────

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, low, high) {
  return Math.min(high, Math.max(low, n));
}

const RTSP_SCHEME = /^rtsps?:\/\//i;
const HTTP_SCHEME = /^https?:\/\//i;

// One entry per configured row, in config order. `error` is set when the row
// cannot be used, so start() can name it in a warning and testConfig can name
// it in the message the user reads. The hub does not validate inside array
// rows, so this is where a row is judged.
function readCameras(config) {
  const rows = Array.isArray(config && config.cameras) ? config.cameras : [];
  const cameras = [];
  rows.forEach((row, index) => {
    if (!row || typeof row !== "object") return;
    const name = String(row.name || "").trim() || `Camera ${index + 1}`;
    const rtspUrl = String(row.rtsp_url || "").trim();
    const snapshotUrl = String(row.snapshot_url || "").trim();
    const cameraConfig = {
      rtspUrl,
      snapshotUrl,
      username: String(row.username || ""),
      password: String(row.password || ""),
    };
    const camera = { name, index, config: cameraConfig, error: null };

    if (!rtspUrl && !snapshotUrl) {
      camera.error = "add an RTSP URL or a snapshot URL";
    } else if (rtspUrl && !RTSP_SCHEME.test(rtspUrl)) {
      camera.error = "the RTSP URL must start with rtsp:// or rtsps://";
    } else if (!rtspUrl && snapshotUrl && !HTTP_SCHEME.test(snapshotUrl)) {
      camera.error = "the snapshot URL must start with http:// or https://";
    }
    cameras.push(camera);
  });
  return cameras;
}

function readOptions(config) {
  const raw = config && typeof config === "object" ? config : {};
  return {
    intervalMs:
      clamp(Math.round(num(raw.snapshot_interval_seconds, DEFAULT_SNAPSHOT_INTERVAL_S)), MIN_SNAPSHOT_INTERVAL_S, MAX_SNAPSHOT_INTERVAL_S) * 1000,
    maxWidth: clamp(Math.round(num(raw.max_width, DEFAULT_MAX_WIDTH)), MIN_MAX_WIDTH, MAX_MAX_WIDTH),
    liveViewSeconds: clamp(Math.round(num(raw.live_view_seconds, DEFAULT_LIVE_VIEW_SECONDS)), 0, 3600),
  };
}

// ── Identifiers and redaction ────────────────────────────────────────────────

// Everything after the host is kept (two streams on one camera differ only by
// path) but the userinfo, the query string and the fragment are dropped: that
// is where credentials and rotating tokens live, and neither may change which
// device the hub thinks this is.
function urlIdentity(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch (_) {
    return raw.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1");
  }
}

function makeCameraId(camera) {
  const cameraConfig = (camera && camera.config) || camera || {};
  const url = cameraConfig.rtspUrl || cameraConfig.snapshotUrl || "";
  const identity = `${(camera && camera.name) || ""}|${urlIdentity(url)}`;
  const digest = crypto.createHash("sha256").update(identity).digest("hex").slice(0, 12);
  return `camera-rtsp-${digest}`;
}

// user:password@host → ***@host, for any scheme.
function redactUrl(value) {
  return String(value == null ? "" : value).replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1***@");
}

// Error text can echo the URL ffmpeg was given (credentials included) and a
// password can appear bare, so both are scrubbed before the message reaches a
// log line or the setup sheet.
function redact(message, cameraConfig) {
  let text = redactUrl(String(message == null ? "" : message));
  const password = cameraConfig && cameraConfig.password;
  if (password) text = text.split(password).join("***");
  const user = cameraConfig && cameraConfig.username;
  if (user && user.length > 2) text = text.split(`${user}:`).join("***:");
  return text;
}

// ── Snapshot publishing ──────────────────────────────────────────────────────

function markOnline(session, camera, online) {
  if (camera.online === online) return;
  camera.online = online;
  session.api.updateDeviceState(camera.id, { online });
}

function publishFrame(session, camera, frame, { live = false } = {}) {
  const api = session.api;
  if (frame.length > MAX_FRAME_BYTES) {
    throw new Error(`the frame is ${Math.round(frame.length / 1024)} KB — over the hub's 512 KB limit`);
  }
  if (live) {
    // Live frames feed the MJPEG subscribers and the full-screen sheet, exactly
    // as doimus-tapo-kasa does it.
    api.sendMjpegFrame(camera.id, "main", frame);
    api.updateDeviceImage(camera.id, "snapshot_live", frame, "image/jpeg");
  }
  api.updateDeviceImage(camera.id, "snapshot_latest", frame, "image/jpeg");
}

// Captures one still and publishes it. Returns true on success, false on any
// failure (which marks the camera offline and logs the redacted reason).
async function captureStill(session, camera, { live = false } = {}) {
  if (camera.inflight || session.stopped) return false;
  camera.inflight = true;
  try {
    const frame = await transport().capture(camera.config, {
      maxWidth: session.maxWidth,
      timeoutMs: TEST_TIMEOUT_MS,
      maxBytes: MAX_FRAME_BYTES,
    });
    // stop()/setConfig() may have torn the session down while the camera was
    // answering: publish nothing into a dead session.
    if (session.stopped) return false;
    if (!frame || !frame.length) throw new Error("no frame came back");
    if (frame.length > MAX_FRAME_BYTES) {
      // Not a transport failure: the camera answered, the frame is just too big
      // for the hub. Say so instead of calling the camera offline.
      write(
        "warn",
        `${camera.name}: the frame is ${Math.round(frame.length / 1024)} KB — over the hub's 512 KB limit, lower max_width`,
      );
      return false;
    }
    publishFrame(session, camera, frame, { live });
    markOnline(session, camera, true);
    camera.lastSnapshotAt = Date.now();
    write("debug", `${camera.name}: snapshot ${frame.length} bytes`);
    return true;
  } catch (err) {
    markOnline(session, camera, false);
    const message = redact(err && err.message, camera.config);
    write("warn", `${camera.name}: snapshot failed — ${message}`);
    if (
      !session.warnedFfmpeg &&
      err &&
      (err.code === "ENOENT" || /spawn ffmpeg.*ENOENT/i.test(String(err.message || "")))
    ) {
      session.warnedFfmpeg = true;
      session.api.reportWarning(
        "camera_ffmpeg_missing",
        "ffmpeg is not available on this hub, so RTSP cameras cannot be captured. HTTP-JPEG snapshot cameras keep working.",
      );
    }
    return false;
  } finally {
    camera.inflight = false;
  }
}

// ── Polling ──────────────────────────────────────────────────────────────────
// Recursive setTimeout with an in-flight guard, a stopped guard that a late
// cycle cannot re-arm, unref'd timers and an adaptive backoff that doubles
// while every camera is offline.

function schedule(session, delayMs) {
  if (session.stopped) return;
  session.timer = setTimeout(() => {
    refresh(session).catch((err) => write("error", `Snapshot cycle failed: ${redact(err.message)}`));
  }, delayMs);
  if (session.timer && typeof session.timer.unref === "function") session.timer.unref();
}

async function refresh(session) {
  if (!session || session.stopped || session.cycling) return;
  if (!session.cameras.size) return;
  session.cycling = true;
  let attempted = 0;
  let reachable = 0;
  try {
    for (const camera of session.cameras.values()) {
      if (session.stopped) break;
      if (camera.inflight) continue;
      attempted++;
      if (await captureStill(session, camera)) reachable++;
    }
  } finally {
    session.cycling = false;
    if (reachable > 0) {
      session.backoff = session.baseMs;
      session.offlineCycles = 0;
      session.warnedOffline = false;
    } else if (attempted > 0) {
      session.backoff = Math.min(session.backoff * 2, MAX_POLL_MS);
      session.offlineCycles = (session.offlineCycles || 0) + 1;
      if (session.offlineCycles >= 2 && !session.warnedOffline) {
        session.warnedOffline = true;
        session.api.reportWarning(
          "camera_rtsp_unreachable",
          "None of the configured cameras answered. Check that they are powered on and reachable at their configured addresses.",
        );
      }
    }
    schedule(session, session.backoff);
  }
}

// Test seam: run one snapshot cycle deterministically instead of waiting on
// the timer. Never called by the hub.
function __pollOnce() {
  return active ? refresh(active) : Promise.resolve();
}

// ── Live view ────────────────────────────────────────────────────────────────

function armLiveWatchdog(session, camera) {
  const seconds = session.liveViewSeconds;
  if (!camera.live || !seconds) return;
  camera.live.watchdog = setTimeout(() => {
    write("debug", `${camera.name}: live view reached the ${seconds} s limit`);
    stopLive(session, camera);
  }, seconds * 1000);
  if (typeof camera.live.watchdog.unref === "function") camera.live.watchdog.unref();
}

function publishLiveFrame(session, camera, frame) {
  if (session.stopped || !camera.live) return;
  if (!frame || !frame.length) return;
  try {
    publishFrame(session, camera, frame, { live: true });
  } catch (err) {
    write("warn", `${camera.name}: ${redact(err.message, camera.config)}`);
    return;
  }
  markOnline(session, camera, true);
  camera.lastSnapshotAt = Date.now();
}

// A camera with no RTSP stream has nothing to relay: while the live view is
// open the still is refreshed from the snapshot URL every couple of seconds and
// pushed to the same keys, so the camera sheet still updates.
function startStillLive(session, camera) {
  const state = { handle: null, timer: null, watchdog: null, running: true };
  camera.live = state;

  const tick = async () => {
    if (session.stopped || camera.live !== state) return;
    if (!camera.inflight) {
      await captureStill(session, camera, { live: true });
    }
    if (session.stopped || camera.live !== state) return;
    state.timer = setTimeout(tick, LIVE_SNAPSHOT_INTERVAL_MS);
    if (typeof state.timer.unref === "function") state.timer.unref();
  };
  tick().catch(() => {});
  armLiveWatchdog(session, camera);
}

function startLive(session, camera) {
  if (!session || session.stopped) return;
  if (camera.live) {
    write("debug", `${camera.name}: live view is already running`);
    return;
  }
  let handle = null;
  try {
    handle = transport().startLive(camera.config, {
      maxWidth: session.maxWidth,
      onFrame: (frame) => publishLiveFrame(session, camera, frame),
      onError: (err) => write("debug", `${camera.name}: ffmpeg — ${redact(err && err.message, camera.config)}`),
      onEnd: () => {
        // ffmpeg exited on its own: clear the state, but there is nothing left
        // to kill.
        if (camera.live && camera.live.handle === handle) {
          write("debug", `${camera.name}: live view ended`);
          stopLive(session, camera, { kill: false });
        }
      },
    });
  } catch (err) {
    write("error", `${camera.name}: could not start live view — ${redact(err.message, camera.config)}`);
    return;
  }

  if (!handle) {
    write("debug", `${camera.name}: no RTSP stream — live view refreshes the snapshot instead`);
    startStillLive(session, camera);
    return;
  }

  camera.live = { handle, timer: null, watchdog: null, running: true };
  armLiveWatchdog(session, camera);
  write("info", `${camera.name}: live view started`);
}

// Tears a live session down: clears the state first, so a handle whose close
// handler calls back in here cannot recurse.
function stopLive(session, camera, { kill = true } = {}) {
  const live = camera && camera.live;
  if (!live) return;
  camera.live = null;
  live.running = false;
  if (live.timer) clearTimeout(live.timer);
  if (live.watchdog) clearTimeout(live.watchdog);
  if (kill && live.handle && typeof live.handle.stop === "function") {
    try {
      live.handle.stop();
    } catch (_) {
      // already gone
    }
  }
  write("debug", `${camera.name}: live view stopped`);
}

// ── Setup actions ────────────────────────────────────────────────────────────
// Wired before the config guard: a plugin with no cameras yet must still answer
// the app's save-time test with a sentence instead of a timeout.

async function testConfig(config) {
  const cameras = readCameras(config);
  if (!cameras.length) {
    return {
      ok: false,
      message: "Add at least one camera first — each row needs an RTSP URL or a snapshot URL.",
    };
  }
  const options = readOptions(config);
  const failed = [];
  let ready = 0;

  for (const camera of cameras) {
    if (camera.error) {
      failed.push(`${camera.name}: ${camera.error}`);
      continue;
    }
    try {
      const frame = await transport().capture(camera.config, {
        maxWidth: options.maxWidth,
        timeoutMs: TEST_TIMEOUT_MS,
        maxBytes: MAX_FRAME_BYTES,
      });
      if (!frame || !frame.length) throw new Error("no picture came back");
      ready++;
    } catch (err) {
      failed.push(`${camera.name}: ${redact(err.message, camera.config)}`);
    }
  }

  if (failed.length) {
    return { ok: false, message: `No picture from ${failed.join("; ")}` };
  }
  return {
    ok: true,
    message: `${ready} camera(s) ready — ${cameras.map((camera) => camera.name).join(", ")}`,
  };
}

async function discover() {
  try {
    const found = await transport().discover();
    return {
      candidates: (Array.isArray(found) ? found : []).map((candidate) => ({
        name: candidate.name || candidate.ip,
        ip: candidate.ip,
      })),
    };
  } catch (err) {
    write("debug", `ONVIF discovery failed: ${err.message}`);
    return { candidates: [] };
  }
}

async function refreshCameraAction(params) {
  const session = active;
  const deviceId = params && params.deviceId ? String(params.deviceId) : "";
  if (!session || session.stopped) return { ok: false, message: "The plugin is not running." };
  const camera = session.cameras.get(deviceId);
  if (!camera) return { ok: false, message: "That camera is not configured in this plugin." };
  const ok = await captureStill(session, camera);
  return ok
    ? { ok: true, message: `Refreshed ${camera.name}.` }
    : { ok: false, message: `Could not refresh ${camera.name} — check the plugin log for the reason.` };
}

function wireActions(api) {
  return api.onAction(async (action, params = {}) => {
    const config = api.getConfig() || {};
    if (action === "testConfig") return testConfig(config);
    if (action === "discover") return discover();
    if (action === "camera.refresh") return refreshCameraAction(params);
    throw new Error(`unknown action: ${action}`);
  });
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  // A start() that was not preceded by setConfig()'s stop() must not leak the
  // previous session's timer, live streams or command handler.
  if (active) stop();

  savedApi = api;
  log = (level, message) => api.log(level, `[Camera RTSP] ${message}`);
  write("info", "Starting the RTSP / HTTP-JPEG camera plugin");

  // Registered before the config check: an unconfigured plugin must still be
  // able to answer "Test connection" and "Scan" with a sentence.
  disposeAction = wireActions(api);

  const cfg = config && typeof config === "object" ? config : {};
  const options = readOptions(cfg);
  const cameras = readCameras(cfg);

  const session = {
    api,
    cameras: new Map(),
    timer: null,
    baseMs: options.intervalMs,
    backoff: options.intervalMs,
    maxWidth: options.maxWidth,
    liveViewSeconds: options.liveViewSeconds,
    cycling: false,
    offlineCycles: 0,
    warnedOffline: false,
    warnedFfmpeg: false,
    stopped: true,
  };
  active = session;

  const usable = cameras.filter((camera) => !camera.error);
  for (const camera of cameras) {
    if (camera.error) write("warn", `Skipping ${camera.name}: ${camera.error}`);
  }
  if (!usable.length) {
    write(
      "info",
      cameras.length
        ? "No usable camera in the config — every row was skipped (see the warnings above)."
        : "No cameras configured yet — add a camera with an RTSP URL or an HTTP-JPEG snapshot URL in the plugin settings.",
    );
    return;
  }

  for (const camera of usable) {
    const id = makeCameraId(camera);
    if (session.cameras.has(id)) {
      write(
        "warn",
        `Two cameras resolve to the same id (${id}) — keeping the first; give them different names or URLs.`,
      );
      continue;
    }

    const state = {
      id,
      name: camera.name,
      config: camera.config,
      online: true,
      inflight: false,
      live: null,
      lastSnapshotAt: 0,
    };
    session.cameras.set(id, state);

    api.registerDevice({
      id,
      name: camera.name,
      type: "camera",
      capabilities: CAMERA_CAPABILITIES.slice(),
      state: { online: true },
      metadata: { icon: "camera" },
    });
    write(
      "info",
      `Registered camera: ${camera.name} (${camera.config.snapshotUrl ? redactUrl(camera.config.snapshotUrl) : redactUrl(streamUrl(camera.config))})`,
    );
  }

  disposeCommand = api.onCommand(async (deviceId, key, value) => {
    const current = active;
    if (!current || current.stopped) return;
    const camera = current.cameras.get(deviceId);
    if (!camera) return;

    // Live view: the app's camera sheet starts playback with p2p_start or
    // {action:"start"}, and the hub tells us when the last viewer left with
    // {event:"stream_idle"} — including a viewer that vanished.
    if (key === "p2p_start") {
      startLive(current, camera);
      return;
    }
    if (key === "p2p_stop") {
      stopLive(current, camera);
      return;
    }
    if (key === "webrtc" && value && typeof value === "object") {
      // A `warmup` hint is ignored on purpose: an RTSP camera is always awake,
      // ffmpeg is up in about a second, and a warmup must stay invisible.
      if (value.action === "warmup") return;
      const isStart = value.action === "start" || value.action === "relay_start";
      const isStop =
        value.action === "stop" ||
        value.event === "relay_stop" ||
        value.event === "disconnect" ||
        value.event === "stream_idle";
      if (isStart) startLive(current, camera);
      else if (isStop) stopLive(current, camera);
    }
  });

  session.stopped = false;
  schedule(session, Math.min(session.baseMs, FIRST_CAPTURE_DELAY_MS));
}

function setConfig(config) {
  const api = savedApi || (active && active.api);
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  const session = active;
  active = null;

  if (session) {
    session.stopped = true; // a late refresh() can no longer re-arm a timer
    session.monitor = false;
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    for (const camera of session.cameras.values()) stopLive(session, camera);
    session.cameras.clear();
  }

  if (disposeCommand) {
    disposeCommand();
    disposeCommand = null;
  }
  if (disposeAction) {
    disposeAction();
    disposeAction = null;
  }
  log = null;
}

// ── Test seams ───────────────────────────────────────────────────────────────

module.exports = {
  start,
  setConfig,
  stop,
  __setTransport,
  __pollOnce,
  __test: {
    readCameras,
    readOptions,
    makeCameraId,
    urlIdentity,
    streamUrl,
    redact,
    redactUrl,
    captureStill,
    startLive,
    stopLive,
    testConfig,
    discover,
    ffmpeg,
    snapshot,
    discovery,
    CAMERA_CAPABILITIES,
    // Snapshot of the running session, for assertions about the poller.
    interval: () => (active ? active.backoff : null),
    cameras: () => (active ? [...active.cameras.values()] : []),
    live: (deviceId) => {
      const camera = active && active.cameras.get(deviceId);
      return camera ? camera.live : null;
    },
  },
};
