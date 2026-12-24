"use strict";

// The ffmpeg layer on its own: argument building, the JPEG frame splitter, the
// snapshot collector and the live-stream handle — all with an injected spawn,
// so no ffmpeg binary is ever run.

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const ffmpeg = require("../ffmpeg");

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

function jpegBody(size = 8, fill = 0x41) {
  return Buffer.concat([SOI, Buffer.alloc(size, fill), EOI]);
}

// A child process stand-in: the test emits stdout/stderr/close by hand.
function fakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kills = [];
  proc.kill = (signal) => {
    proc.killed = true;
    proc.kills.push(signal);
    // A killed child closes: the plugin learns about it the same way.
    proc.emit("close", null, signal);
  };
  return proc;
}

function makeSpawn(proc, seen) {
  return (binary, args, options) => {
    if (seen) seen.push({ binary, args, options });
    return proc;
  };
}

test.afterEach(() => {
  ffmpeg.__setSpawn(null);
  ffmpeg.__setFfmpegBinary(null);
});

// ── Command lines ────────────────────────────────────────────────────────────

test("the snapshot command line asks ffmpeg for one scaled JPEG frame", () => {
  const args = ffmpeg.snapshotArgs("rtsp://192.168.1.70/stream1", 640);

  assert.deepStrictEqual(args, [
    "-loglevel", "error",
    "-i", "rtsp://192.168.1.70/stream1",
    "-frames:v", "1",
    "-q:v", "5",
    "-vf", "scale=640:-1",
    "-f", "image2pipe",
    "-vcodec", "mjpeg",
    "pipe:1",
  ]);
});

test("the live-view command line samples at 5 fps and honours max_width", () => {
  const args = ffmpeg.liveArgs("rtsp://192.168.1.70/stream1", 480);

  assert.ok(args.includes("mjpeg"));
  assert.deepStrictEqual(args.slice(args.indexOf("-r"), args.indexOf("-r") + 2), ["-r", "5"]);
  assert.ok(args.includes("scale=480:-1"));
  assert.strictEqual(args.at(-1), "pipe:1");
});

// ── Frame splitting ──────────────────────────────────────────────────────────

test("the splitter emits every complete JPEG in a chunk", () => {
  const frames = [];
  const feed = ffmpeg.makeJpegFrameSplitter((frame) => frames.push(frame));

  feed(Buffer.concat([jpegBody(4, 1), jpegBody(5, 2), jpegBody(6, 3)]));

  assert.strictEqual(frames.length, 3);
  assert.strictEqual(frames[1].length, 9);
  assert.ok(frames[2].subarray(-2).equals(EOI));
});

test("the splitter reassembles a frame split across chunks, markers included", () => {
  const frames = [];
  const feed = ffmpeg.makeJpegFrameSplitter((frame) => frames.push(frame));
  const frame = jpegBody(10, 0x42);

  // Cut inside the start marker and again inside the end marker.
  feed(frame.subarray(0, 1));
  feed(frame.subarray(1, 6));
  feed(frame.subarray(6, frame.length - 1));
  assert.strictEqual(frames.length, 0, "nothing complete yet");
  feed(frame.subarray(frame.length - 1));

  assert.strictEqual(frames.length, 1);
  assert.ok(frames[0].equals(frame));
});

test("the splitter ignores leading junk before the first start marker", () => {
  const frames = [];
  const feed = ffmpeg.makeJpegFrameSplitter((frame) => frames.push(frame));

  feed(Buffer.concat([Buffer.from("garbage bytes"), jpegBody(4, 0x43)]));

  assert.strictEqual(frames.length, 1);
  assert.ok(frames[0].subarray(0, 2).equals(SOI));
});

test("the splitter drops an unterminated frame that grows past the limit", () => {
  const frames = [];
  const feed = ffmpeg.makeJpegFrameSplitter((frame) => frames.push(frame), { maxBytes: 64 });

  // A start marker with no end marker, fed past the cap…
  feed(Buffer.concat([SOI, Buffer.alloc(100, 0x44)]));
  assert.strictEqual(frames.length, 0);
  // …is discarded, so the next real frame is parsed cleanly.
  feed(jpegBody(4, 0x45));

  assert.strictEqual(frames.length, 1);
  assert.strictEqual(frames[0].length, 8);
});

// ── Snapshot ─────────────────────────────────────────────────────────────────

test("captureSnapshot resolves the JPEG ffmpeg wrote to stdout", async () => {
  const proc = fakeProc();
  const seen = [];
  ffmpeg.__setSpawn(makeSpawn(proc, seen));
  ffmpeg.__setFfmpegBinary("/usr/local/bin/ffmpeg");

  const pending = ffmpeg.captureSnapshot({ url: "rtsp://cam/stream1", maxWidth: 640, timeoutMs: 5000 });
  const frame = jpegBody(12, 0x46);
  proc.stdout.emit("data", frame.subarray(0, 6));
  proc.stdout.emit("data", frame.subarray(6));
  proc.emit("close", 0);

  const out = await pending;
  assert.ok(out.equals(frame));
  assert.strictEqual(seen[0].binary, "/usr/local/bin/ffmpeg");
  assert.strictEqual(seen[0].options.stdio[0], "ignore");
  ffmpeg.__setFfmpegBinary(null);
});

test("captureSnapshot rejects with ffmpeg's own reason when nothing came back", async () => {
  const proc = fakeProc();
  ffmpeg.__setSpawn(makeSpawn(proc));

  const pending = ffmpeg.captureSnapshot({ url: "rtsp://cam/stream1", maxWidth: 640, timeoutMs: 5000 });
  proc.stderr.emit("data", Buffer.from("rtsp://cam/stream1: Connection refused\n"));
  proc.emit("close", 1);

  await assert.rejects(() => pending, /Connection refused/);
});

test("captureSnapshot rejects a stdout that blows past the 512 KB limit", async () => {
  const proc = fakeProc();
  ffmpeg.__setSpawn(makeSpawn(proc));

  const pending = ffmpeg.captureSnapshot({ url: "rtsp://cam/stream1", maxWidth: 640, timeoutMs: 5000 });
  proc.stdout.emit("data", Buffer.alloc(600 * 1024, 0x47));

  await assert.rejects(() => pending, /larger than 512 KB/);
  assert.strictEqual(proc.kills.length, 1, "the runaway process is killed");
});

test("captureSnapshot times out and kills a stream that never delivers", async () => {
  const proc = fakeProc();
  ffmpeg.__setSpawn(makeSpawn(proc));

  await assert.rejects(
    () => ffmpeg.captureSnapshot({ url: "rtsp://cam/stream1", maxWidth: 640, timeoutMs: 40 }),
    /no frame within 40 ms/,
  );
  assert.deepStrictEqual(proc.kills, ["SIGKILL"]);
});

// ── Live stream ──────────────────────────────────────────────────────────────

test("startLiveStream hands every parsed frame to the caller and stops on close", () => {
  const proc = fakeProc();
  ffmpeg.__setSpawn(makeSpawn(proc));
  const frames = [];
  let ended = 0;

  const handle = ffmpeg.startLiveStream({
    url: "rtsp://cam/stream1",
    maxWidth: 640,
    onFrame: (frame) => frames.push(frame),
    onEnd: () => ended++,
  });

  proc.stdout.emit("data", Buffer.concat([jpegBody(4, 0x48), jpegBody(4, 0x49)]));

  assert.strictEqual(frames.length, 2);
  assert.strictEqual(frames[0][2], 0x48);
  assert.strictEqual(ended, 0, "nothing has ended yet");

  handle.stop();

  assert.strictEqual(proc.killed, true);
  assert.deepStrictEqual(proc.kills, ["SIGTERM"]);
  assert.strictEqual(handle.stopped, true);
  assert.strictEqual(ended, 1, "onEnd fires once, when the process is gone");
});

test("a stopped live handle ignores any frame still in flight", () => {
  const proc = fakeProc();
  ffmpeg.__setSpawn(makeSpawn(proc));
  const frames = [];

  const handle = ffmpeg.startLiveStream({
    url: "rtsp://cam/stream1",
    maxWidth: 640,
    onFrame: (frame) => frames.push(frame),
  });
  handle.stop();
  proc.stdout.emit("data", jpegBody(4, 0x4a));

  assert.strictEqual(frames.length, 0);
});

test("a live stream that exits on its own reports the end once", () => {
  const proc = fakeProc();
  ffmpeg.__setSpawn(makeSpawn(proc));
  let ended = 0;

  ffmpeg.startLiveStream({
    url: "rtsp://cam/stream1",
    maxWidth: 640,
    onFrame: () => {},
    onEnd: () => ended++,
  });

  proc.emit("close", 0);
  proc.emit("close", 0);

  assert.strictEqual(ended, 1);
});
