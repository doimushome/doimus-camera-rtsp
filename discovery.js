"use strict";

// ONVIF WS-Discovery (SOAP over UDP multicast 239.255.255.250:3702).
//
// This is what the `discover` action answers with: the ONVIF cameras on the
// network, as app pick-list candidates. It is a convenience — a camera that
// does not answer (WS-Discovery off, another VLAN, Docker without multicast)
// is still entered by hand, and nothing in the plugin depends on it.
//
// What ONVIF answers with: a ProbeMatches SOAP body whose <XAddrs> element
// holds the camera's device service URLs, e.g.
//   http://192.168.1.70/onvif/device_service
// and whose <Scopes> holds onvif:// URL-ish scopes, including the camera's
// name (onvif://www.onvif.org/name/Front-Door) and hostname.
//
// Note the discovery finds the *device service* address. The RTSP stream URL
// follows the brand's usual path (see the README) or is read from the camera's
// own settings page.

const dgram = require("node:dgram");

const MULTICAST_ADDRESS = "239.255.255.250";
const MULTICAST_PORT = 3702;
const DEFAULT_TIMEOUT_MS = 3000;
// 0 = repeat forever: a Probe is sent twice a second apart so a camera that
// missed the first datagram still answers inside the window.
const PROBE_INTERVAL_MS = 1000;

// Namespace-agnostic: cameras use wsdd, wsdd5, d, or a default namespace.
const XADDRS_RE = /<[A-Za-z0-9_.-]*:?XAddrs>([\s\S]*?)<\s*\/\s*[A-Za-z0-9_.-]*:?XAddrs>/g;
const SCOPES_RE = /<[A-Za-z0-9_.-]*:?Scopes>([\s\S]*?)<\s*\/\s*[A-Za-z0-9_.-]*:?Scopes>/g;

// A WS-Discovery Probe for a NetworkVideoTransmitter — the ONVIF device type.
function probeMessage({ messageId = null } = {}) {
  const id = messageId || `urn:uuid:${randomUuid()}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"',
    ' xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing"',
    ' xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"',
    ' xmlns:dn="http://www.onvif.org/ver10/network/wsdl">',
    "<e:Header>",
    `<w:MessageID>${id}</w:MessageID>`,
    '<w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>',
    '<w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>',
    "</e:Header>",
    "<e:Body>",
    "<d:Probe>",
    "<d:Types>dn:NetworkVideoTransmitter</d:Types>",
    "</d:Probe>",
    "</e:Body>",
    "</e:Envelope>",
  ].join("");
}

function randomUuid() {
  const crypto = require("node:crypto");
  try {
    return crypto.randomUUID();
  } catch (_) {
    return "00000000-0000-4000-8000-000000000000";
  }
}

// Reads the device service addresses (hosts) out of a ProbeMatches reply.
// Returns [] for anything that is not a ProbeMatches — a stray datagram on the
// port must not become a phantom candidate.
function parseXAddrs(xml) {
  const text = String(xml || "");
  if (!/<[A-Za-z0-9_.-]*:?ProbeMatches[\s>]/i.test(text)) return [];
  const out = [];
  XADDRS_RE.lastIndex = 0;
  let match = XADDRS_RE.exec(text);
  while (match) {
    for (const token of match[1].split(/\s+/)) {
      const value = token.trim();
      if (!value) continue;
      try {
        const url = new URL(value);
        if (url.hostname) out.push(url);
      } catch (_) {
        // not a URL — skip
      }
    }
    match = XADDRS_RE.exec(text);
  }
  return out;
}

// Reads the camera's own name out of the Scopes element, then the hostname.
function parseName(xml, fallback) {
  const text = String(xml || "");
  const scopes = [];
  SCOPES_RE.lastIndex = 0;
  let match = SCOPES_RE.exec(text);
  while (match) {
    scopes.push(...match[1].split(/\s+/).filter(Boolean));
    match = SCOPES_RE.exec(text);
  }
  for (const scope of scopes) {
    if (!/^onvif:\/\/www\.onvif\.org\/(name|hostname)\//i.test(scope)) continue;
    const value = decodeURIComponent(scope.split("/").pop() || "").replace(/%20/g, " ");
    if (value) return value;
  }
  return fallback;
}

// Turns one ProbeMatches datagram into app candidates: { name, ip }.
function candidatesFromReply(xml) {
  const urls = parseXAddrs(xml);
  const out = [];
  for (const url of urls) {
    const ip = url.hostname;
    if (!ip) continue;
    out.push({ name: parseName(xml, ip), ip });
  }
  return out;
}

// Sends a Probe and collects the answers for `timeoutMs`. Resolves [] on any
// failure (no multicast route, another camera on the port, …): discovery is a
// convenience and must never throw into the hub.
function discoverOnvif({ timeoutMs = DEFAULT_TIMEOUT_MS, socketFactory = null } = {}) {
  return new Promise((resolve) => {
    let socket = null;
    let done = false;
    const found = new Map();
    const probeTimer = setInterval(() => send(), PROBE_INTERVAL_MS);

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(probeTimer);
      try {
        if (socket) socket.close();
      } catch (_) {
        // already closed
      }
      resolve([...found.values()]);
    }

    function collect(message) {
      const xml = message.toString("utf8");
      for (const candidate of candidatesFromReply(xml)) {
        const key = `${candidate.ip}|${candidate.name}`;
        if (!found.has(key)) found.set(key, candidate);
      }
    }

    function send() {
      if (!socket || done) return;
      const payload = Buffer.from(probeMessage(), "utf8");
      try {
        socket.send(payload, 0, payload.length, MULTICAST_PORT, MULTICAST_ADDRESS, () => {});
      } catch (_) {
        // A send that fails (no multicast route) still leaves the receive
        // window open — a unicast answer is collected all the same.
      }
    }

    const timer = setTimeout(finish, Math.max(200, timeoutMs));
    if (typeof timer.unref === "function") timer.unref();

    try {
      socket = socketFactory ? socketFactory() : dgram.createSocket({ type: "udp4", reuseAddr: true });
      socket.on("error", finish);
      socket.on("message", collect);
      socket.bind(0, () => {
        try {
          socket.setMulticastTTL(2);
          socket.setBroadcast(true);
        } catch (_) {
          // optional socket settings
        }
        send();
      });
    } catch (_) {
      finish();
    }
  });
}

module.exports = {
  MULTICAST_ADDRESS,
  MULTICAST_PORT,
  DEFAULT_TIMEOUT_MS,
  probeMessage,
  parseXAddrs,
  parseName,
  candidatesFromReply,
  discoverOnvif,
};
