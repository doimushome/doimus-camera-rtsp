"use strict";

// FFmpeg plumbing for doimus-camera-rtsp: the binary resolver, the two spawn
// helpers (a still snapshot and an on-demand MJPEG stream) and the pure frame
// splitter that turns ffmpeg's MJPEG stdout back into JPEG buffers.
//
// The hub's container image carries no ffmpeg, so the binary is resolved the
// way the rest of the fleet does it: a system binary when one is on PATH,
// otherwise the @ffmpeg-installer npm build. Resolved once and cached, and
// required lazily so an unconfigured plugin pays nothing.
//
// Nothing in here touches the hub API: callers pass the frame callback, so a
// test can exercise every path with an injected spawn.

const fs = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");

// The hub drops frames over 512 KB silently, so a frame is refused (and
// reported) here instead of vanishing after the fact.
const MAX_FRAME_BYTES = 512 * 1024;
const STDERR_TAIL = 4096;
const SNAPSHOT_TIMEOUT_MS = 15000;

let cachedBinary = null;
let binaryOverride = null;
let spawnImpl = spawn;

// ── Binary resolution ────────────────────────────────────────────────────────

function ffmpegBinary() {
  if (binaryOverride) return binaryOverride;
  if (cachedBinary) return cachedBinary;
  try {
    const probe = spawnSync("ffmpeg", ["-version"], { timeout: 5000 });
    if (probe && probe.status === 0) return (cachedBinary = "ffmpeg");
  } catch (_) {
    // PATH probe failed — the npm installer is next.
  }
  try {
    // Lazy: only paid when a camera is actually configured.
    const installer = require("@ffmpeg-installer/ffmpeg");
    if (installer && installer.path && fs.existsSync(installer.path)) {
      return (cachedBinary = installer.path);
    }
  } catch (_) {
    // Not installed — the spawn below reports ENOENT with the real reason.
  }
  return (cachedBinary = "ffmpeg");
}

// ── Command lines ────────────────────────────────────────────────────────────

// One still frame, scaled to `maxWidth` so the JPEG stays well under 512 KB.
function snapshotArgs(url, maxWidth) {
  return [
    "-loglevel", "error",
    "-i", url,
    "-frames:v", "1",
    "-q:v", "5",
    "-vf", `scale=${maxWidth}:-1`,
    "-f", "image2pipe",
    "-vcodec", "mjpeg",
    "pipe:1",
  ];
}

// On-demand live stream: 5 fps MJPEG, scaled to `maxWidth`. ffmpeg only runs
// while a viewer is watching — the plugin tears it down on stream_idle.
function liveArgs(url, maxWidth) {
  return [
    "-loglevel", "error",
    "-i", url,
    "-vcodec", "mjpeg",
    "-q:v", "10",
    "-r", "5",
    "-vf", `scale=${maxWidth}:-1`,
    "-f", "mjpeg",
    "pipe:1",
  ];
}

// ── Frame splitting ──────────────────────────────────────────────────────────

// ffmpeg's MJPEG pipe is a concatenation of JPEG images with no length prefix,
// so frames are split on the JPEG start/end markers: FF D8 … FF D9. A chunk
// boundary can fall inside either marker, so a trailing byte is kept when no
// start marker was found yet.
function makeJpegFrameSplitter(onFrame, { maxBytes = MAX_FRAME_BYTES } = {}) {
  let buffer = Buffer.alloc(0);
  const SOI = Buffer.from([0xff, 0xd8]);
  const EOI = Buffer.from([0xff, 0xd9]);

  return (chunk) => {
    if (!chunk || !chunk.length) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);

    for (;;) {
      const soi = buffer.indexOf(SOI);
      if (soi === -1) {
        // Keep the last byte: FF D8 may straddle the next chunk.
        buffer = buffer.length > 1 ? buffer.subarray(buffer.length - 1) : buffer;
        return;
      }
      if (soi > 0) buffer = buffer.subarray(soi);

      const eoi = buffer.indexOf(EOI, 2);
      if (eoi === -1) {
        // No end marker yet. A frame that grows past the hub's limit is
        // unusable anyway — drop what we buffered rather than grow forever.
        if (buffer.length > maxBytes) buffer = Buffer.alloc(0);
        return;
      }

      const frame = buffer.subarray(0, eoi + 2);
      buffer = buffer.subarray(eoi + 2);
      onFrame(frame);
    }
  };
}

// ── Snapshot ─────────────────────────────────────────────────────────────────

// Captures a single JPEG frame from an RTSP/ONVIF URL with ffmpeg and resolves
// the raw bytes. `-frames:v 1` makes ffmpeg exit on its own; the timer is the
// guard for a stream that never delivers.
function captureSnapshot({ url, maxWidth, timeoutMs = SNAPSHOT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawnImpl(ffmpegBinary(), snapshotArgs(url, maxWidth), {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err);
      return;
    }

    const chunks = [];
    let stderr = "";
    let total = 0;
    let settled = false;

    const finish = (err, frame) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try {
          proc.kill("SIGKILL");
        } catch (_) {
          // already gone
        }
        reject(err);
        return;
      }
      resolve(frame);
    };

    const timer = setTimeout(
      () => finish(new Error(`ffmpeg produced no frame within ${timeoutMs} ms`)),
      timeoutMs,
    );
    if (typeof timer.unref === "function") timer.unref();

    proc.stdout.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_FRAME_BYTES) {
        finish(new Error(`the snapshot is larger than ${MAX_FRAME_BYTES / 1024} KB`));
        return;
      }
      chunks.push(chunk);
    });
    proc.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
    });
    proc.on("error", (err) => finish(err));
    proc.on("close", (code) => {
      const frame = Buffer.concat(chunks);
      if (!frame.length) {
        finish(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
        return;
      }
      finish(null, frame);
    });
  });
}

// ── Live stream ──────────────────────────────────────────────────────────────

// Starts ffmpeg in MJPEG mode and hands every complete frame to `onFrame`.
// Returns a handle whose stop() ends the process; `onEnd` fires once the
// process is gone (including when it died on its own), so the caller can clear
// its state either way.
function startLiveStream({ url, maxWidth, onFrame, onEnd, onError }) {
  let proc = null;
  let stopped = false;
  let ended = false;

  const handle = {
    proc: null,
    stopped: false,
    stop() {
      if (stopped) return;
      stopped = true;
      handle.stopped = true;
      if (proc) {
        try {
          proc.kill("SIGTERM");
        } catch (_) {
          // already gone
        }
      }
    },
  };

  try {
    proc = spawnImpl(ffmpegBinary(), liveArgs(url, maxWidth), {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (onError) onError(err);
    return handle;
  }

  handle.proc = proc;
  const feed = makeJpegFrameSplitter((frame) => {
    if (!stopped) onFrame(frame);
  });

  proc.stdout.on("data", feed);
  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => {
      if (onError && !stopped) {
        const text = chunk.toString().trim();
        if (text) onError(new Error(text.slice(-STDERR_TAIL)));
      }
    });
  }
  proc.on("error", (err) => {
    if (onError) onError(err);
  });
  proc.on("close", () => {
    if (ended) return;
    ended = true;
    if (onEnd) onEnd();
  });

  return handle;
}

// Test seams, prefixed as the plugin guide allows. Never used by the hub.
function __setFfmpegBinary(path) {
  binaryOverride = path || null;
  cachedBinary = null;
}

function __setSpawn(fn) {
  spawnImpl = fn || spawn;
}

module.exports = {
  MAX_FRAME_BYTES,
  SNAPSHOT_TIMEOUT_MS,
  ffmpegBinary,
  snapshotArgs,
  liveArgs,
  makeJpegFrameSplitter,
  captureSnapshot,
  startLiveStream,
  __setFfmpegBinary,
  __setSpawn,
};
