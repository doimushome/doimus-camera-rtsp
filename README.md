# doimus-camera-rtsp

Doimus plugin for generic RTSP/ONVIF and HTTP-JPEG cameras — snapshots every
few seconds, on-demand live view through ffmpeg, no cloud and no vendor
account.

## Setup

1. Install the plugin from the Doimus app's **Add plugin** catalog (or paste
   this repo's git URL under **Manual**).
2. Find the camera's stream address — the **RTSP URLs** table below names the
   menu to look in for the common brands.
3. Open the plugin's **Configure** screen, press **Add camera**, and fill in one
   row per camera: **Name**, **RTSP URL** (or **HTTP snapshot URL**), and the
   camera's own **Username** and **Password**.
4. Save. The app runs **Test connection** against every row and tells you which
   camera answered and which did not, before the sheet closes.
5. Each camera appears in the dashboard within a few seconds with a still
   picture. Tapping it opens the camera view; playback starts a stream on
   demand and stops it when you close the view.
6. Optional: the plugin's **Scan for ONVIF cameras** action sends an ONVIF
   WS-Discovery probe on the LAN and returns the cameras that answered, so you
   do not have to hunt for the address.

Nothing is sent to a cloud service. The camera URLs and credentials stay on the
hub, and the plugin talks only to the addresses you entered.

## RTSP URLs

Every brand hides the same three pieces of information — the stream path, the
port, and the login — but the menus differ. These are the usual defaults; the
camera's own manual wins if it disagrees.

| Brand | Where to enable / read it | Typical URL |
|---|---|---|
| Hikvision | Web UI → **Configuration → Network → Network Settings → Advanced Settings → Integration Protocol** → tick *Enable ONVIF* / RTSP | `rtsp://user:pass@<ip>:554/Streaming/Channels/101` (main), `.../102` (sub) |
| Dahua | **Setup → Camera → Video** (sub-stream/main-stream) with *RTSP* enabled; RTSP port under **Network → Port** | `rtsp://user:pass@<ip>:554/cam/realmonitor?channel=1&subtype=0` |
| Reolink | Settings → **Network → Advanced → Port Settings** → RTSP port (on by default) | `rtsp://user:pass@<ip>:554/h264Preview_01_main` |
| Amcrest / Dahua OEM | Same as Dahua — **Network → Port** and **Camera → Video** | `rtsp://user:pass@<ip>:554/cam/realmonitor?channel=1&subtype=0` |
| Axis | The stream path is fixed; the login is a device user from **Settings → System → Access Control** | `rtsp://user:pass@<ip>/axis-media/media.amp` |
| TP-Link Tapo | Tapo app → camera → **Settings → Camera Account** (this is the *camera* account, not the TP-Link one) | `rtsp://user:pass@<ip>:554/stream1` |
| Foscam | Web UI → **Settings → Network → IP Configuration**; stream path | `rtsp://user:pass@<ip>:554/videoMain` |
| Ubiquiti (UniFi Protect) | Protect → the camera → **Settings → Advanced → RTSPS** | `rtsp://<ip>:7447/<stream key>` |
| ONVIF (any brand) | Use the plugin's **Scan for ONVIF cameras** action to get the device service address, then the brand table above | `http://<ip>/onvif/device_service` |

A few rules that save most debugging time:

- **Leave the username and password out of the URL.** Put them in the plugin's
  **Username** and **Password** fields. The plugin injects the credentials into
  the stream URL for ffmpeg and into an `Authorization: Basic` header for
  snapshot URLs, and it redacts them from every log line and error message.
- **Create a dedicated camera user.** Many cameras ship with `admin` plus a
  password set on a sticker, and some lock the account after repeated failed
  attempts.
- **Use the sub stream.** A main stream is often 4K; the plugin scales every
  frame to `max_width` anyway, so the sub stream is cheaper for both sides.

### Cameras with no RTSP stream

Some cameras only expose a JPEG image. Give the plugin a **HTTP snapshot URL**
instead (or as well — if both are set, stills come from the snapshot URL and
live view from the RTSP stream), for example `http://<ip>/snapshot.jpg`,
`http://<ip>/jpg/image.jpg`, or whatever the camera's own web page loads. The
plugin fetches it with a single HTTP GET, checks that the answer really is a
JPEG under 512 KB, and refreshes the picture on the snapshot interval. While the
camera view is open, that still is refreshed every two seconds instead of every
interval.

## Config

| Field | Required | Description |
|---|---|---|
| `cameras` | no | List of cameras — the plugin installs with an empty list and logs one sentence until a camera is added. |
| `cameras[].name` | no | Shown in the app. Empty becomes `Camera 1`, `Camera 2`, … by row order. |
| `cameras[].rtsp_url` | no | The RTSP stream, e.g. `rtsp://192.168.1.70:554/stream1`. Used for snapshots (ffmpeg) and live view. |
| `cameras[].snapshot_url` | no | An HTTP(S) JPEG snapshot URL. Used for stills; live view still needs an `rtsp_url`. |
| `cameras[].username` | no | The camera's own login, if it has one. |
| `cameras[].password` | no | The camera's password. Stored on the hub, masked in the app and redacted from every API response. |
| `snapshot_interval_seconds` | no | How often each camera's still image is refreshed. Default `15`, range 5–300. Live view is not affected. |
| `max_width` | no | Frame width cap in pixels (default `640`, range 160–1920). Keeps frames under the hub's 512 KB limit; lower it if a frame is refused. |
| `live_view_seconds` | no | Safety stop for a live view left open (default `300`, `0` = no limit). Closing the view stops the stream immediately regardless. |

A row needs **at least one of `rtsp_url` / `snapshot_url`**; the hub does not
validate inside array rows, so the plugin checks every row in `start()` and in
`testConfig` and names the row that is wrong.

## Devices

| Device | Type | Capabilities | Images |
|---|---|---|---|
| One per camera row (the row's **Name**, or `Camera N`) | `camera` | `video`, `online`, `p2p_start`, `p2p_stop` | `snapshot_latest` (still), `snapshot_live` (live view), MJPEG frames on camera `main` |

Device ids are `camera-rtsp-` plus the first 12 hex characters of
`sha256(name | url)`, where `url` is the entry you configured with the
credentials, query string and fragment stripped. The id therefore survives a
restart, a password change and a rotating stream token — the camera stays the
same device in the app and its automations.

**Live view**: the app's camera sheet sends `p2p_start` (or `webrtc
{action:"start"}`); the plugin starts ffmpeg only then, publishes 5 fps MJPEG to
`snapshot_live` and to the MJPEG subscriber, and tears ffmpeg down on
`p2p_stop`, `{event:"disconnect"}` and the hub's `{event:"stream_idle"}` (sent
when the last viewer leaves, including one that vanished). A `{action:"warmup"}`
hint is deliberately ignored: an RTSP camera is always awake and ffmpeg is up in
about a second.

**ffmpeg** is resolved like the rest of the fleet: a system `ffmpeg` on `PATH`
when there is one, otherwise the bundled `@ffmpeg-installer/ffmpeg` binary.

## Actions

| Action | Scope | Answers |
|---|---|---|
| `testConfig` | plugin (`doimus.test_action`) | `{ok: true, message: "N camera(s) ready — <names>"}` or `{ok: false, message: "No picture from <Camera>: <reason>"}` |
| `discover` | plugin | `{candidates: [{name, ip}]}` — ONVIF WS-Discovery on UDP 3702; an empty list is a fine answer |

## Tests

```bash
npm test          # node --test test/*.test.js
node --check index.js
```

The suite runs against a fake hub API and a fake camera transport — no camera,
no ffmpeg process and no network:

| File | Covers |
|---|---|
| `test/plugin.test.js` | registration, stable ids, snapshot publishing, offline handling and backoff, live view start/stop/`stream_idle`, command routing, `testConfig`, `discover`, `setConfig`/`stop` cleanup |
| `test/ffmpeg.test.js` | command lines, the JPEG frame splitter (chunk boundaries included), snapshot collection, timeouts and the live handle |
| `test/snapshot.test.js` | the HTTP-JPEG transport: auth header, redirects, content type, size cap, timeouts |
| `test/discovery.test.js` | the WS-Discovery probe, the ProbeMatches parser and the scan loop |

## Credits

This plugin is an independent, clean-room reimplementation written for the
Doimus native plugin API, designed from the feature set and documented
protocols of:

- **homebridge-camera-ffmpeg** — https://github.com/Sunoo/homebridge-camera-ffmpeg
  (now maintained at https://github.com/homebridge-plugins/homebridge-camera-ffmpeg),
  Apache-2.0, by Khaos Tian and contributors (Sunoo). It is the reference for what
  a generic camera plugin must do — ffmpeg resolution, RTSP to JPEG frames,
  snapshot and live view. **No code from it is included in this repository**: the
  upstream is a Homebridge/HAP plugin, this is a Doimus plugin, and the shared
  ground is public RTSP, MJPEG and ONVIF documentation, not source.

See [`NOTICE`](./NOTICE) for the full attribution, the statement of changes and a
copy of the upstream licence text.

## License

Apache-2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

Copyright 2024-2026 Matteo Crippa.
