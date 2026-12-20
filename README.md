# Watch Together

Watch a movie in sync in a password-protected room. Upload one copy for everyone to stream, or have each viewer select a local copy. Rooms share playback, chat, and presence.

## Local setup

Install Node.js 22 or later, and put `ffmpeg` and `ffprobe` on your PATH. Start from the repository root.

```sh
npm ci
npm start
```

Open `http://localhost:3000`. Create a room, copy the invite link, and share the password with the other viewer. The health check is available at `/healthz`. Press **D** in a room to show playback diagnostics.

Copy `.env.example` to `.env` to change settings. Process environment variables take precedence.

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_NAME` | `Watch Together` | Wordmark and browser title, up to 80 printable characters. |
| `PORT` | `3000` | HTTP port. Use `0` to select an available port. |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` behind a local reverse proxy. |
| `DATA_DIR` | `./data` | Writable directory for rooms, uploads, and the signing secret. |
| `PUBLIC_URL` | empty | External HTTP or HTTPS URL. HTTPS enables Secure cookies and HSTS. |
| `COOKIE_SECRET` | generated | A deployment-supplied random secret of at least 32 bytes. If empty, the service saves a generated 32-byte key under `DATA_DIR/secret`. |
| `MAX_UPLOAD_GB` | `20` | Maximum upload size in GiB. |
| `UPLOAD_CHUNK_MB` | `16` | Client chunk size in MiB, from 1 to 32. |
| `MAX_MEMBERS` | `4` | Maximum concurrent viewers per room. |
| `ROOM_TTL_DAYS` | `14` | Days of inactivity before rooms and their files expire. |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg executable or absolute path. |
| `FFPROBE_PATH` | `ffprobe` | ffprobe executable or absolute path. |
| `AUDIO_CHANNELS` | `2` | Maximum channels for tracks that need AAC conversion. |
| `HOLD_TIMEOUT_SEC` | `20` | Maximum duration of a shared buffering hold. |
| `TRUST_PROXY` | `0` | Set to `1` when exactly one trusted reverse proxy is between viewers and Node. |
| `LOG_LEVEL` | `info` | Logging threshold. Supported values are `error`, `warn`, `info`, and `debug`. |

## Deployment

### VPS with Caddy

1. Point a DNS record at the VPS. Allow SSH, HTTP, and HTTPS through the firewall. Install Node.js 22 or newer, ffmpeg, and Caddy. Caddy provisions the public certificate once DNS and port access are in place. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https#hostname-requirements)
2. Put the repository in `/opt/watchtogether` and run `npm ci --omit=dev`. Create an unprivileged `watch` service user and a directory `/var/lib/watchtogether` writable by that user.
3. Copy `.env.example` to `.env`, allow the service user to read it, and set `HOST=127.0.0.1`, `TRUST_PROXY=1`, `DATA_DIR=/var/lib/watchtogether`, and `PUBLIC_URL=https://your-domain`. Keep port 3000 private.
4. Install [the service unit](deploy/watchtogether.service.example) as `/etc/systemd/system/watchtogether.service`. Check that `ExecStart` points to the installed Node binary, then run `sudo systemctl daemon-reload` and `sudo systemctl enable --now watchtogether`.
5. Add [the Caddy site](deploy/Caddyfile.example) to your Caddyfile and replace `watch.example.com` with your domain. Validate the Caddyfile, reload Caddy, and verify `https://your-domain/healthz` returns `{"ok":true}`. The reverse proxy handles WebSocket upgrades. [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming)

To update, stop the service, update the checkout, run `npm ci --omit=dev`, then start it. The service unit gives Node up to 30 seconds to close sockets, stop child processes, and flush room state. [systemd service documentation](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)

### Private host with Tailscale

Use [private HTTPS with Tailscale Serve](scripts/tailscale-serve.md) for clipboard access and Secure cookies. The [Windows HTTP setup](docs/TAILSCALE.md) remains available if a shared viewer cannot open the HTTPS name.

Join the host and the viewer’s device to an authorized tailnet. Bind `HOST` to the host’s Tailscale IP, set `PUBLIC_URL=http://<tailscale-ip>:3000`, and leave `TRUST_PROXY=0`. Start the app and share the private invite link. Check `tailscale status` for a direct connection if streaming stalls.

## Verification

```sh
npm test
npm run test:e2e
npm audit --omit=dev
```

The suites use temporary data directories and generate media fixtures with ffmpeg. The fixtures require the `libx264` and `libx265` encoders. The browser suite uses installed Google Chrome and two isolated contexts.

Before accepting a VPS deployment, upload a movie of at least 2 GB from the host’s usual connection and record the upload time. Have the second viewer join from their usual network. Watch for 30 minutes and pause, resume, or seek roughly every five minutes. Log drift with diagnostics open and check that it returns below 0.3 seconds within five seconds of each action. Verify recovery after the second viewer turns Wi-Fi off for ten seconds and after the host reloads the room.

### Security checklist

| Area | Coverage |
| --- | --- |
| Passwords and limits | Integration tests check the stored scrypt salt and key sizes, wrong-password rejection, and the eleventh create and join attempts. Code review confirms constant-time comparison and the length limits. |
| Cookies and room codes | Integration tests check cookie attributes, room isolation, restart persistence, unauthorized socket rejection, and the room-code format. Code review confirms signed expiry, generated member IDs, and random room codes. |
| Files and uploads | Integration tests cover Range authorization, chunk retry and concurrency, offsets, replacement, size limits, and stale parts. Code review confirms generated storage names, free-space checks, and streamed chunk bounds. |
| Media processes | Media fixture tests and the cancellation test exercise the child runner. Code review confirms fixed argument arrays, closed stdin, allowed local containers, probe and remux timeouts, and cancellation on shutdown. |
| Output and CSP | Chrome checks that chat text renders literally. The HTTP suite checks the complete CSP. Code review verifies display names and movie names use text nodes. |
| Sockets and proxy | Tests cover bad origins, invalid payloads, room capacity, chat rate limits, and proxy IP isolation. Code review confirms WebSocket-only transport, a 16 KiB payload limit, player command rate limits, and no CORS headers. |
| Cleanup and logging | Tests cover expiry, room deletion, and shutdown persistence. Code review confirms hourly cleanup and that app logs omit passwords, cookies, and tokens. |
| Transport | Public deployment uses Caddy HTTPS with Node bound to loopback. Verify DNS, the certificate, and the two-person check on the target VPS. |

## Decisions

- Start in 3 schedules a room-wide start. Click Cancel or the play control to pause during the count. Reactions expire after two seconds. Sound and playback notice preferences are stored in this browser. Chat sound starts off and needs a user gesture after reload.

- Browser codec reports are hints for representative 1080p MP4 profiles. They stay in memory for the connection. Choosing original video copies the compressed stream. H.264 conversion is lossy and can take hours. On a small VM prefer preparing the movie on your PC.
- `VIDEO_ENCODER=auto` tests NVENC, Quick Sync and AMF with one second of video and falls back to libx264. Set `libx264`, `h264_nvenc`, `h264_qsv` or `h264_amf` to choose an encoder. CPU conversion uses CRF 20 and `TRANSCODE_PRESET=veryfast`. Stalled conversions stop after ten minutes without progress.

- With one trusted proxy, a rewritten WebSocket host is accepted only when the forwarded host and browser origin match the configured public URL.

- The start page and screening room use Latin variable faces from Fontsource Fraunces 5.3.2 and Manrope 5.3.2. Both fonts and their licences ship in `public/fonts`. Set `APP_NAME` to change the wordmark and browser titles.
- Auto lights dim after five seconds of playback. Decorative details fade to about 35%, while text stays brighter for contrast. Glow samples a tiny canvas four times a second and stops in fullscreen, hidden tabs and reduced motion. Both settings are local to the current viewer.
- A missing poster never blocks playback. The server extracts a JPEG at 10% of the runtime for new uploads. For local copies, each browser makes its own preview without sending the frame to the server.
- To refresh the [room screenshots](docs/design) in PowerShell, set `$env:SAVE_DESIGN='1'` and run `npm run test:e2e -- -g "room design"`. The colour bars come from the generated test movie.

- CI runs on Ubuntu with installed Chrome and keeps the HTML browser report on failure.

- `PORT=0` selects an available port for tests.
- Upload limits use binary units. For example, `MAX_UPLOAD_GB=20` allows 20 GiB.
- The preferred audio track is first in the chooser. When the source has no preferred track, the first audio stream is first.
- Upload status survives a restart. A queued or interrupted media job is reprocessed from its original upload. Playback resumes from the saved position when someone presses Play after a restart.
- Successful room creation returns after the first disk write. Upload offsets become resumable after a complete chunk is written. Room activity and playback changes are saved after 500 ms of quiet or during shutdown.

## Known limits

- HTTPS access from a second Tailscale device and from a shared node has not been verified. The proxy rate-limit tests use forwarded addresses locally.

- One movie per room. The creator can restrict playback and movie changes to their original browser session. Older rooms keep shared controls. Losing the host cookie in a locked room requires creating another room.
- MP4, MOV, MKV, WebM and AVI uploads retain compatible H.264. For HEVC, AV1 and VP9 you can keep the video or convert it. Other formats including 10-bit H.264 require conversion. HDR conversion needs zscale for tone mapping. Audio is converted to AAC when needed. Browser support varies by hardware and file.
- Local-copy mode requires selecting a file after each page reload. Size and duration help identify a mismatch. Each viewer needs a copy their browser can play.
- Press F for fullscreen, C for chat, M for mute and Space or K to play or pause. Arrow keys seek five seconds and J or L seek ten. Volume and subtitles are local preferences. On devices limited to native video fullscreen, chat stays on the room page.
- Allow at least 2.2 times the movie size in free disk space. Each viewer needs about 1.3 times the media bitrate in downstream bandwidth. The server sends one stream per viewer.
- Uploaded subtitle files support UTF-8 SRT and WebVTT. Embedded image subtitles are skipped. Room and upload cleanup run at startup and hourly.
