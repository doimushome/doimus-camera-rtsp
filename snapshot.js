"use strict";

// Fetches a still JPEG from a camera's HTTP(S) snapshot URL — the transport for
// cameras that expose no RTSP/ONVIF stream.
//
// This goes through node:http/node:https directly rather than a fetch wrapper:
// the vendored httpFetch helper hands back only json(), and a snapshot is
// binary. Global fetch is never used anywhere in this plugin (undici costs
// ~13 MiB RSS a process).
//
// Basic auth is sent as an Authorization header and is stripped from the URL
// first, so credentials never appear in a request line, an error message or a
// log line.

const http = require("node:http");
const https = require("node:https");

const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 8000;

// Test seam: (target, options, onResponse) → request. Never used by the hub.
let makeRequest = (target, options, onResponse) => {
  const mod = target.protocol === "https:" ? https : http;
  return mod.request(target, options, onResponse);
};

function __setRequest(fn) {
  makeRequest = fn || ((target, options, onResponse) => {
    const mod = target.protocol === "https:" ? https : http;
    return mod.request(target, options, onResponse);
  });
}

function basicAuth(username, password) {
  const token = Buffer.from(`${username || ""}:${password || ""}`).toString("base64");
  return `Basic ${token}`;
}

function isJpegBytes(buffer) {
  return Boolean(buffer) && buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
}

// One GET, resolving { status, headers, body } with the body capped at maxBytes.
function getOnce(url, { username, password, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = MAX_BYTES }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (_) {
      reject(new Error(`not a valid URL: ${url}`));
      return;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      reject(new Error(`snapshot URL must be http:// or https:// (got ${target.protocol})`));
      return;
    }

    // Credentials travel in the header, never in the URL: those given in the
    // config win, the ones embedded in the URL are a fallback.
    const urlUsername = decodeURIComponent(target.username || "");
    const urlPassword = decodeURIComponent(target.password || "");
    const user = username ? username : urlUsername;
    const pass = password ? password : urlPassword;
    target.username = "";
    target.password = "";

    const headers = { Accept: "image/jpeg, image/*;q=0.9, */*;q=0.1" };
    if (user || pass) headers.Authorization = basicAuth(user, pass);

    let settled = false;
    let request = null;
    let timer = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    timer = setTimeout(
      () => {
        try {
          if (request) request.destroy();
        } catch (_) {
          // already closed
        }
        finish(new Error(`timed out after ${timeoutMs} ms`));
      },
      timeoutMs,
    );
    if (typeof timer.unref === "function") timer.unref();

    try {
      request = makeRequest(target, { method: "GET", headers }, (res) => {
        const status = res.statusCode;
        const resHeaders = res.headers || {};
        const chunks = [];
        let total = 0;
        let over = false;
        res.on("data", (chunk) => {
          if (over) return;
          total += chunk.length;
          if (total > maxBytes) {
            over = true;
            try {
              request.destroy();
            } catch (_) {
              // already closed
            }
            finish(new Error(`the snapshot is larger than ${maxBytes / 1024} KB`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (over) return;
          finish(null, { status, headers: resHeaders, body: Buffer.concat(chunks) });
        });
        res.on("error", (err) => finish(err));
      });
    } catch (err) {
      finish(err);
      return;
    }

    request.on("error", (err) => finish(err));
    request.end();
  });
}

// GET a JPEG snapshot, following up to MAX_REDIRECTS redirects, and refuse
// anything that is not a JPEG under 512 KB.
async function fetchJpeg({
  url,
  username,
  password,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = MAX_BYTES,
  redirects = MAX_REDIRECTS,
}) {
  let current = String(url || "");
  if (!current) throw new Error("no snapshot URL configured");

  for (let hop = 0; ; hop++) {
    const res = await getOnce(current, { username, password, timeoutMs, maxBytes });
    const location = res.headers && res.headers.location;

    if (res.status >= 300 && res.status < 400 && location) {
      if (hop >= redirects) throw new Error(`more than ${redirects} redirects`);
      try {
        current = new URL(String(location), current).toString();
      } catch (_) {
        throw new Error(`redirect to an unusable URL: ${location}`);
      }
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`the snapshot URL answered HTTP ${res.status}`);
    }

    const type = String(res.headers["content-type"] || "").toLowerCase();
    const usableType = !type || type.includes("image/jpeg") || type.includes("image/jpg") || type.includes("application/octet-stream");
    if (!usableType) {
      throw new Error(`expected a JPEG, got ${type || "an unknown content type"}`);
    }
    if (!isJpegBytes(res.body)) {
      throw new Error(`the snapshot URL did not return a JPEG (content-type ${type || "unknown"})`);
    }
    return res.body;
  }
}

module.exports = { fetchJpeg, isJpegBytes, DEFAULT_TIMEOUT_MS, __setRequest };
