"use strict";

// The HTTP-JPEG snapshot transport, against an injected request: no network, no
// server. The request factory below stands in for node:http's ClientRequest.

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const snapshot = require("../snapshot");

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(6, 0x11), Buffer.from([0xff, 0xd9])]);

// Builds a node:http.request stand-in that answers with the given response, or
// errors, or never answers at all.
function requestFactory(answers) {
  const queue = Array.isArray(answers) ? answers.slice() : [answers];
  const seen = [];
  const factory = (target, options, onResponse) => {
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    const req = new EventEmitter();
    req.target = target;
    req.options = options;
    req.destroyed = false;
    req.destroy = () => {
      req.destroyed = true;
    };
    req.end = () => {
      setImmediate(() => {
        if (answer.hang) return;
        if (answer.failWith) {
          req.emit("error", new Error(answer.failWith));
          return;
        }
        const res = new EventEmitter();
        res.statusCode = answer.status === undefined ? 200 : answer.status;
        res.headers = answer.headers || { "content-type": "image/jpeg" };
        onResponse(res);
        if (answer.body) res.emit("data", answer.body);
        res.emit("end");
      });
    };
    seen.push({ target, options, req });
    return req;
  };
  factory.seen = seen;
  return factory;
}

test.afterEach(() => snapshot.__setRequest(null));

test("a JPEG snapshot is returned and the credentials travel in a header, not the URL", async () => {
  const factory = requestFactory({ body: JPEG });
  snapshot.__setRequest(factory);

  const frame = await snapshot.fetchJpeg({
    url: "http://192.168.1.71/snapshot.jpg",
    username: "admin",
    password: "secret-pass",
    timeoutMs: 1000,
  });

  assert.ok(frame.equals(JPEG));

  const sent = factory.seen[0];
  assert.strictEqual(sent.target.hostname, "192.168.1.71");
  assert.strictEqual(sent.target.username, "", "no credentials in the request URL");
  assert.strictEqual(sent.target.password, "");
  assert.strictEqual(
    sent.options.headers.Authorization,
    `Basic ${Buffer.from("admin:secret-pass").toString("base64")}`,
  );
});

test("an https snapshot URL is fetched with the https module", async () => {
  const factory = requestFactory({ body: JPEG });
  snapshot.__setRequest(factory);

  await snapshot.fetchJpeg({ url: "https://192.168.1.71/snapshot.jpg", timeoutMs: 1000 });

  assert.strictEqual(factory.seen[0].target.protocol, "https:");
  assert.strictEqual(factory.seen[0].options.headers.Authorization, undefined, "no auth header without credentials");
});

test("a body that is not a JPEG is refused with the content type it sent", async () => {
  const factory = requestFactory({
    headers: { "content-type": "text/html" },
    body: Buffer.from("<html>login required</html>"),
  });
  snapshot.__setRequest(factory);

  await assert.rejects(
    () => snapshot.fetchJpeg({ url: "http://192.168.1.71/snapshot.jpg", timeoutMs: 1000 }),
    /got text\/html/,
  );
});

test("a JPEG-looking content type with a non-JPEG body is still refused", async () => {
  const factory = requestFactory({ headers: { "content-type": "image/jpeg" }, body: Buffer.from("not a jpeg") });
  snapshot.__setRequest(factory);

  await assert.rejects(
    () => snapshot.fetchJpeg({ url: "http://192.168.1.71/snapshot.jpg", timeoutMs: 1000 }),
    /did not return a JPEG/,
  );
});

test("an authentication failure names the HTTP status", async () => {
  const factory = requestFactory({ status: 401, headers: {}, body: Buffer.alloc(0) });
  snapshot.__setRequest(factory);

  await assert.rejects(
    () => snapshot.fetchJpeg({ url: "http://192.168.1.71/snapshot.jpg", timeoutMs: 1000 }),
    /answered HTTP 401/,
  );
});

test("a redirect is followed and the JPEG comes from the new location", async () => {
  const factory = requestFactory([
    { status: 302, headers: { location: "/live/shot.jpg" }, body: Buffer.alloc(0) },
    { status: 200, headers: { "content-type": "image/jpeg" }, body: JPEG },
  ]);
  snapshot.__setRequest(factory);

  const frame = await snapshot.fetchJpeg({ url: "http://192.168.1.71/snapshot.jpg", timeoutMs: 1000 });

  assert.ok(frame.equals(JPEG));
  assert.strictEqual(factory.seen.length, 2);
  assert.strictEqual(factory.seen[1].target.pathname, "/live/shot.jpg");
});

test("a redirect loop is cut off instead of spinning", async () => {
  const factory = requestFactory({ status: 302, headers: { location: "/snapshot.jpg" }, body: Buffer.alloc(0) });
  snapshot.__setRequest(factory);

  await assert.rejects(
    () => snapshot.fetchJpeg({ url: "http://192.168.1.71/snapshot.jpg", timeoutMs: 1000, redirects: 3 }),
    /more than 3 redirects/,
  );
  assert.strictEqual(factory.seen.length, 4, "one request per hop, plus nothing after the limit");
});

test("a snapshot larger than the cap is dropped and the request destroyed", async () => {
  const factory = requestFactory({ body: Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(600 * 1024, 0x22)]) });
  snapshot.__setRequest(factory);

  await assert.rejects(
    () => snapshot.fetchJpeg({ url: "http://192.168.1.71/snapshot.jpg", timeoutMs: 1000 }),
    /larger than 512 KB/,
  );
  assert.strictEqual(factory.seen[0].req.destroyed, true);
});

test("a snapshot URL that never answers times out", async () => {
  const factory = requestFactory({ hang: true });
  snapshot.__setRequest(factory);

  await assert.rejects(
    () => snapshot.fetchJpeg({ url: "http://192.168.1.71/snapshot.jpg", timeoutMs: 30 }),
    /timed out after 30 ms/,
  );
});

test("a transport error is surfaced verbatim", async () => {
  const factory = requestFactory({ failWith: "connect ECONNREFUSED 192.168.1.71:80" });
  snapshot.__setRequest(factory);

  await assert.rejects(
    () => snapshot.fetchJpeg({ url: "http://192.168.1.71/snapshot.jpg", timeoutMs: 1000 }),
    /ECONNREFUSED/,
  );
});

test("a snapshot URL with an unsupported scheme is refused before any request", async () => {
  const factory = requestFactory({ body: JPEG });
  snapshot.__setRequest(factory);

  await assert.rejects(
    () => snapshot.fetchJpeg({ url: "ftp://192.168.1.71/snapshot.jpg", timeoutMs: 1000 }),
    /must be http:\/\/ or https:\/\//,
  );
  assert.strictEqual(factory.seen.length, 0);
});
