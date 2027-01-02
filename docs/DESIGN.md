# cf-file-url-sharing Design

## Overview
Personal temporary URL shortener and video sharing service backed by Cloudflare Workers, D1, and R2, paired with a native Rust desktop client (`gpui` + `gpui-component`) on Arch Linux (GNOME Wayland).

## Key Decisions
- **Backend**: TypeScript + Hono on Cloudflare Workers (`workers.dev`, Worker name `s`).
- **Client**: Rust desktop app (`gpui` + `gpui-component`), single-instance via `$XDG_RUNTIME_DIR/cfshare.sock`.
- **URL format**: Single namespace `https://s.<subdomain>.workers.dev/<id>`, 8-character base62 random ID (`[0-9A-Za-z]`) using `crypto.getRandomValues` + rejection sampling. Filenames never appear in URLs or R2 object keys (`v/<id>`, `t/<id>`).
- **TTLs**: Dropdown options `2h`, `12h`, `24h` (default), `48h`. Enforced immediately on every request (`expires_at <= now`); cron every 15 min purges R2 objects, aborts stale uploads, tombstones expired rows (clearing `target_url`, `filename`, `scan_report`, `scan_uuid`, `upload_id`), and deletes tombstones after 30 days.
- **Upload limit**: Dynamic per plan (`500 MB` default on Workers Paid, `100 MB` default on Free, editable in Settings). Videos are split into `50 MiB` parts on the client and uploaded in parallel through Worker-proxied R2 multipart endpoints (`PUT /api/videos/:id/parts/:n`), respecting Workers' 100 MB per-request body limit.
- **Malicious URL scanning**:
  - Instant link creation; Cloudflare URL Scanner v2 runs asynchronously (`ctx.waitUntil`) and updates `scan_status` / `scan_report`.
  - On every click (`/api/resolve/:id`), if stored scan is `malicious`/`suspicious` OR `1.1.1.1` Security DoH (`security.cloudflare-dns.com`) returns `0.0.0.0`, the loading page displays a red warning report card (verdict, source, categories, screenshot, Radar link, plain-text URL) and a red **Proceed anyway** button instead of redirecting.
  - Standalone **Scan only** tool in the client queries `/api/scan` without creating a shortlink.
- **Public pages**: Self-contained HTML/CSS/SVG with the "Nimbus" cloud mascot (`loading`, `sleepy-chain`, `melted-reel`, `magnifier`, `shield`), supporting `prefers-color-scheme` and `prefers-reduced-motion`, plus a dark viewport-filling HTML5 `<video>` player with HTTP `Range` (206) streaming and generic download filename (`video-<id>.<ext>`). Videos with a thumbnail carry `og:image` preview tags. Videos fetched from YouTube, Facebook or TikTok show their public title there; uploaded videos show "Shared video", so their filenames stay private. For fetched videos, `target_url` holds the source link. The Add page (`/add`) shares videos, photos, and pasted text or URLs (an `http(s)` URL is shortened; anything else becomes a text item). Every result shows the short link with a QR code drawn in the browser on a canvas. The QR defaults to the raw input and a switch flips it to the Cloudflare short link (when there is no raw input, such as uploads, it shows the short link directly); tapping the QR copies the displayed PNG image to the clipboard.
- **Auth & Secrets**: Owner API routes require `Authorization: Bearer <API_TOKEN>` checked in constant time. Client stores `API_TOKEN` and `CF_API_TOKEN` in the OS keyring (`cfshare` service). Setup/Redeploy wizard in Settings drives `npx wrangler` directly.
- **Browser QR login**: A browser without the token shows a QR code containing `/pair?code=<code>` and a short check code derived from it, and polls `POST /api/pair/status` with a random secret in the JSON body. A browser with the token opens the QR link, sees the same check code, and approves via `POST /api/pair/approve`. The logged-in browser can also show a one-time QR link whose secret is in the URL fragment (`/pair?code=<code>#secret=<secret>`) for another device to claim, so the secret never reaches request logs. New codes and closing the dialog cancel older sessions via `POST /api/pair/cancel`. Codes are stored hashed in `pair_codes`, expire after 2 minutes, are consumed on first claim, and anonymous live rows are capped per client IP (IPv6 uses the /64 prefix) plus a global anonymous backstop, while authenticated owner requests bypass both caps. Pairing JSON responses use `Cache-Control: no-store`.
- **Client Tabs**:
  1. **Share** (default): Drop zone (`ExternalPaths`) + text input + `Ctrl+V`, auto-classification, YouTube/Facebook/TikTok links fetched with `POST /api/downloads` (if that job fails: local `yt-dlp` plus a normal upload, then a short link) or shortened, staging card with TTL select, QR code (copy/save PNG), required `ffmpeg`/`ffprobe` metadata removal, faststart remux/transcode & thumbnailing, parallel resumable multipart upload.
  2. **Shared**: Live active list from `/api/items` with thumbnails/favicons, 1s live countdowns, scan badges, view counts, copy/QR/open/delete actions.
  3. **Clipboard**: Private entries from `/api/clips`; add by typing, `Ctrl+V`, drop or file picker, click to copy, hold for the menu, swipe in edit mode to remove.
  4. **Settings**: Connection settings, Wrangler setup/redeploy wizard with live log panel, plan-aware limits, and sophisticated usage dashboard (ring gauges, projections, overage estimate, live storage strip).

## Data Model (`items` table in D1)
- `id TEXT PRIMARY KEY` (8-char base62)
- `kind TEXT CHECK (kind IN ('url','video','text'))` (`text` added in `0002_text_kind.sql`, body in `text_body`, max 100 000 UTF-8 bytes)
- `status TEXT CHECK (status IN ('uploading','active','expired'))`
- `private INTEGER` (added in `0003_private_items.sql`): 1 for a clipboard entry. Every public route and `/api/items` selects `private = 0`; only `/api/clips` returns these rows, for 24 hours. Files use kind `video` with any `mime`. Sharing one copies the R2 object to a new public item, and a file that is not a photo or video is only ever served as a download, because HTML on this origin could read the saved token
- Photos (`jpg`, `png`, `webp`, `gif`) use kind `video` with an `image/*` `mime`, because installed desktop clients reject unknown kinds
- `ttl_hours INTEGER NOT NULL DEFAULT 24`
- `target_url`, `filename`, `mime`, `size`, `duration_s`, `has_thumb`, `upload_id`
- `created_at`, `expires_at`, `expired_at` (epoch ms)
- `views INTEGER NOT NULL DEFAULT 0`
- `scan_uuid`, `scan_status`, `scan_report`, `scanned_at`

## Data Model (`pair_codes` table in D1)
- `code TEXT PRIMARY KEY` (8-char random pairing code shown in the QR)
- `secret_hash TEXT NOT NULL` (SHA-256 of the secret kept by the browser waiting to log in)
- `client_hash TEXT NOT NULL DEFAULT ''` (hash of the client IP for per-client row limits; empty for owner requests)
- `created_at`, `expires_at` (epoch ms, 2 minute lifetime)
- `approved_at` (epoch ms, set when an authenticated browser approves; the status endpoint then returns the token once and deletes the row)

## Routes Summary
- Public: `GET /`, `GET /add` (`?share=upload` or `?share=url` for the other forms), `GET /pair`, `GET /:id`, `GET /api/resolve/:id`, `POST /api/pair/start`, `POST /api/pair/status`, `POST /api/pair/cancel`, `GET /m/:id`, `GET /t/:id`, `GET /s/:id/shot`
- Owner (Bearer): `GET /api/health`, `POST /api/pair/approve`, `POST /api/links`, `POST /api/texts`, `POST /api/scan`, `GET /api/scan/:uuid`, `GET /api/scan/:uuid/shot`, `POST /api/videos`, `PUT /api/videos/:id/parts/:n`, `POST /api/videos/:id/complete` (with `stripped: true` the file goes live at once; otherwise the `Downloader` container removes its metadata first, and `GET /api/downloads/:id` reports progress), `DELETE /api/videos/:id/upload`, `PUT /api/videos/:id/thumb`, `POST /api/downloads`, `GET /api/downloads/:id`, `GET /api/clips`, `POST /api/clips`, `GET /api/clips/:id/file`, `POST /api/clips/:id/share` (clipboard files are uploaded through `/api/videos` with `private: true`), `GET /api/items`, `DELETE /api/items/:id`, `GET /api/usage`
