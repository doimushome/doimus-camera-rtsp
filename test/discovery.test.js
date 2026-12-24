"use strict";

// ONVIF WS-Discovery: the probe message, the ProbeMatches parser and the
// scan loop — the scan runs against a fake UDP socket, so nothing leaves the
// process.

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const discovery = require("../discovery");

// A ProbeMatches reply in the shape ONVIF cameras actually send (namespaces
// vary by brand, so the parser must not depend on the prefix).
const REPLY = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope">
  <SOAP-ENV:Body>
    <d:ProbeMatches xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery">
      <d:ProbeMatch>
        <d:EndpointReference><wsa:Address>urn:uuid:0d5e1e2c-1111-4444-8888-abcdefabcdef</wsa:Address></d:EndpointReference>
        <d:Types>dn:NetworkVideoTransmitter</d:Types>
        <d:Scopes>onvif://www.onvif.org/type/video_encoder onvif://www.onvif.org/name/Front%20Door onvif://www.onvif.org/hostname/cam-01 onvif://www.onvif.org/Profile/Streaming</d:Scopes>
        <d:XAddrs>http://192.168.1.70/onvif/device_service</d:XAddrs>
        <d:MetadataVersion>1</d:MetadataVersion>
      </d:ProbeMatch>
    </d:ProbeMatches>
  </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

function fakeSocket(replies = [], { bindError = false } = {}) {
  const socket = new EventEmitter();
  socket.sent = [];
  socket.closed = false;
  socket.bind = (port, callback) => {
    if (bindError) {
      socket.emit("error", new Error("EADDRINUSE"));
      return;
    }
    callback();
  };
  socket.setMulticastTTL = () => {};
  socket.setBroadcast = () => {};
  socket.close = () => {
    socket.closed = true;
  };
  socket.send = (payload, offset, length, port, address, callback) => {
    socket.sent.push({ payload: payload.toString("utf8"), port, address });
    if (callback) callback();
    setImmediate(() => {
      for (const reply of replies) socket.emit("message", Buffer.from(reply, "utf8"), {});
    });
  };
  return socket;
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

test("the probe asks for an ONVIF NetworkVideoTransmitter over WS-Discovery", () => {
  const message = discovery.probeMessage({ messageId: "urn:uuid:test-message-id" });

  assert.match(message, /schemas\.xmlsoap\.org\/ws\/2005\/04\/discovery\/Probe/);
  assert.match(message, /<d:Types>dn:NetworkVideoTransmitter<\/d:Types>/);
  assert.match(message, /urn:uuid:test-message-id/);
  assert.match(message, /mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</);
});

test("a probe gets a random message id when none is given", () => {
  const first = discovery.probeMessage();
  const second = discovery.probeMessage();

  assert.match(first, /urn:uuid:[0-9a-f-]{36}/);
  assert.notStrictEqual(first, second);
});

test("a ProbeMatches reply yields the camera's device service address", () => {
  const urls = discovery.parseXAddrs(REPLY);

  assert.strictEqual(urls.length, 1);
  assert.strictEqual(urls[0].hostname, "192.168.1.70");
  assert.strictEqual(urls[0].pathname, "/onvif/device_service");
});

test("the camera's own name is read from its ONVIF scopes", () => {
  assert.strictEqual(discovery.parseName(REPLY, "unknown"), "Front Door");
});

test("a reply with no name scope falls back to the hostname, then the address", () => {
  const withHostname = REPLY.replace("onvif://www.onvif.org/name/Front%20Door ", "");
  assert.strictEqual(discovery.parseName(withHostname, "unknown"), "cam-01");

  const bare = REPLY.replace(/<[^>]*Scopes>[\s\S]*?<\s*\/[^>]*Scopes>/, "");
  assert.strictEqual(discovery.parseName(bare, "192.168.1.70"), "192.168.1.70");
});

test("a reply becomes one app candidate per device service address", () => {
  const candidates = discovery.candidatesFromReply(REPLY);

  assert.deepStrictEqual(candidates, [{ name: "Front Door", ip: "192.168.1.70" }]);
});

test("several addresses in one XAddrs element give one candidate per host", () => {
  const multi = REPLY.replace(
    '<d:XAddrs>http://192.168.1.70/onvif/device_service</d:XAddrs>',
    "<d:XAddrs>http://192.168.1.70/onvif/device_service http://192.168.1.70:8000/onvif/device_service</d:XAddrs>",
  );

  const candidates = discovery.candidatesFromReply(multi);

  assert.strictEqual(candidates.length, 2);
  assert.ok(candidates.every((candidate) => candidate.ip === "192.168.1.70"));
});

test("a datagram that is not a ProbeMatches is ignored", () => {
  assert.deepStrictEqual(discovery.parseXAddrs("<hello>there</hello>"), []);
  assert.deepStrictEqual(discovery.candidatesFromReply("garbage"), []);
});

// ── Scan loop ────────────────────────────────────────────────────────────────

test("the scan sends a probe to the ONVIF multicast group and collects the answers", async () => {
  const socket = fakeSocket([REPLY]);

  const found = await discovery.discoverOnvif({ timeoutMs: 30, socketFactory: () => socket });

  assert.deepStrictEqual(found, [{ name: "Front Door", ip: "192.168.1.70" }]);
  assert.strictEqual(socket.sent[0].address, "239.255.255.250");
  assert.strictEqual(socket.sent[0].port, 3702);
  assert.match(socket.sent[0].payload, /Probe/);
  assert.strictEqual(socket.closed, true, "the socket is closed when the window ends");
});

test("a duplicate answer is only one candidate", async () => {
  const socket = fakeSocket([REPLY, REPLY]);

  const found = await discovery.discoverOnvif({ timeoutMs: 30, socketFactory: () => socket });

  assert.strictEqual(found.length, 1);
});

test("a scan that cannot bind resolves an empty list instead of throwing", async () => {
  const socket = fakeSocket([], { bindError: true });

  const found = await discovery.discoverOnvif({ timeoutMs: 30, socketFactory: () => socket });

  assert.deepStrictEqual(found, []);
  assert.strictEqual(socket.closed, true);
});

test("a silent network resolves an empty list", async () => {
  const socket = fakeSocket([]);

  const found = await discovery.discoverOnvif({ timeoutMs: 20, socketFactory: () => socket });

  assert.deepStrictEqual(found, []);
});
