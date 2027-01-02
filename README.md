# cf-file-url-sharing (`cfshare`)

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

Personal temporary URL shortener and video sharing tool backed by **Cloudflare Workers + D1 + R2**, with a native **Rust (`gpui`)** desktop client for Arch Linux and a web app for your phone.

## How it works

```mermaid
flowchart TD
    phone["Phone web app<br/>pick a video or photo, paste a link"]
    desktop["Desktop app<br/>drop a video, paste any link or text"]
    visitor["Anyone with the short link"]

    subgraph cf["Your Cloudflare account"]
        worker["Worker<br/>API and web pages"]
        d1[("D1<br/>links, text, expiry times")]
        r2[("R2<br/>videos and thumbnails")]
        job["Durable Object<br/>one per download"]
        container["Container<br/>yt-dlp and ffmpeg"]
        cron["Cron, every 15 minutes"]
    end

    source["YouTube, Facebook or TikTok"]

    phone -->|"API token"| worker
    desktop -->|"API token"| worker
    visitor -->|"opens the short link"| worker
    worker <--> d1
    worker <--> r2
    worker -->|"YouTube, Facebook and TikTok links"| job
    job -->|"starts, then destroys"| container
    source -->|"video"| container
    container -->|"MP4 and thumbnail, through the Durable Object"| r2
    cron -->|"deletes expired videos"| r2
    cron -->|"clears expired items"| d1
```

1. **You add something.** The desktop app shares a video, URL or text. The phone web app shares a video, photo, text or URL. Both the desktop app and the phone web app can send a YouTube, Facebook or TikTok link, and a container downloads the video for you.
2. **You get a short link.** It expires after 2, 12, 24 or 48 hours.
3. **Someone opens it.** The Worker shows the video, photo or text, or checks the URL for malware and then redirects.
4. **It expires.** The link stops working at once, and the next cron run deletes the files.

## Screenshots

Example screenshots with local demo data.

### Native desktop client (GNOME Wayland)

<a href="docs/screenshots/desktop-share.webp"><img src="docs/screenshots/desktop-share.webp" alt="Share tab with themed QR code, short link and expiry selector" width="820"></a>

| Shared items | QR code modal |
| :---: | :---: |
| <a href="docs/screenshots/desktop-shared.webp"><img src="docs/screenshots/desktop-shared.webp" alt="Shared tab with active videos, photos, text and links" width="400"></a> | <a href="docs/screenshots/desktop-shared-qr.webp"><img src="docs/screenshots/desktop-shared-qr.webp" alt="QR code modal for a shared item" width="400"></a> |
| **Private clipboard** | **Settings, usage and setup** |
| <a href="docs/screenshots/desktop-clipboard.webp"><img src="docs/screenshots/desktop-clipboard.webp" alt="Clipboard tab with private text, links, photos and files" width="400"></a> | <a href="docs/screenshots/desktop-settings.webp"><img src="docs/screenshots/desktop-settings.webp" alt="Settings tab with free-tier usage rings and connection fields" width="400"></a> |

### Phone web app

| Home and Add menu | Text, URL and QR result |
| :---: | :---: |
| <a href="docs/screenshots/web-home.webp"><img src="docs/screenshots/web-home.webp" alt="Phone home page with Add menu and recent shares" width="240"></a> | <a href="docs/screenshots/web-qr.webp"><img src="docs/screenshots/web-qr.webp" alt="Phone add page with short link and QR code" width="240"></a> |
| **Private clipboard** | **Shared video player** |
| <a href="docs/screenshots/web-clipboard.webp"><img src="docs/screenshots/web-clipboard.webp" alt="Phone clipboard view with copied text, photo, link and file" width="240"></a> | <a href="docs/screenshots/web-player.webp"><img src="docs/screenshots/web-player.webp" alt="Dark phone video player page with countdown and download button" width="240"></a> |

## Features

- **Same-length links for everything:** Every shared URL and video uses an 8-character random base62 ID (`https://s.<subdomain>.workers.dev/Ab3dE9xQ`). Original filenames of uploaded videos never appear in URLs, R2 keys, or the public player page. Videos fetched from YouTube, Facebook or TikTok show their title in chat previews.
- **No personal metadata:** Location, camera, author and date details are removed from every photo and video. Photos are cleaned on the phone, phone videos and GIFs in a Cloudflare Container (Workers Paid) before their link works, and desktop videos on your PC before the upload. Data that a camera writes inside the picture stream itself is not touched.
- **Text snippets:** Paste any text (multi-line, Chinese/Japanese/Korean, emoji) in the desktop app or the phone web app (**Add → Paste text or URL**) to get a short link to a plain read-only page with a copy button, or an offline QR that holds the text itself on the desktop (UTF-8 ECI, up to about 2300 bytes, about 770 CJK characters). Web results show the short link and a QR code of the original input, with a switch to flip it to the short link; tap the QR code to copy the displayed image.
- **Configurable expiry:** `2h`, `12h`, `24h` (default), or `48h`. Expired links and videos return cute self-contained **Nimbus** 410/404 pages. A 15-minute cron cleans expired R2 objects and tombstones rows (purging tombstones after 30 days).
- **Malicious URL protection + standalone scanner:**
  - Shortened links render a tiny animated loading page and check both an async **Cloudflare URL Scanner v2** verdict and a live **1.1.1.1 Security DNS** (`security.cloudflare-dns.com`) lookup before redirecting.
  - Malicious or suspicious URLs stop at a red warning report card (with Radar link, screenshot, and plain-text URL) and a red **Proceed anyway** button.
  - **Scan only** mode in the client checks any URL without creating a shortlink.
- **In-browser video streaming (up to 500 MB default on Workers Paid):**
  - Client splits videos into 50 MiB chunks, uploads parts in parallel with retry + crash resume, and streams via HTTP `206 Partial Content` (`Range` requests) in a clean dark player page.
  - `ffmpeg`/`ffprobe` removes metadata, remuxes browser-friendly videos to `+faststart` MP4, offers conversion for incompatible codecs, generates thumbnails, and can compress oversized videos to fit.
- **Share from a phone:** Open your Worker's home page and tap **Add** to fetch a YouTube, Facebook or TikTok video, upload a video or photo, or paste text or a URL. Enter your `API_TOKEN` once. Photos are drawn again before upload, which removes their location data. Every result shows the short link and a QR code below it. The QR defaults to the original input (or the short link when there is no raw text, such as uploads); a switch flips it to the Cloudflare short link. Tap the QR code to copy the displayed image to the clipboard.
- **QR login:** Already logged in on one browser? On another browser tap **Show login QR code** and scan it with the camera on the browser that is already logged in. Check that the code on the approval page matches the code shown next to the QR, then approve it. On a logged-in browser the QR button in the footer shows a one-time code for another device to scan. Codes expire after 2 minutes and work once.
- **Private clipboard:** Keep text, URLs, photos, videos and any other file for 24 hours, on the home page (**Clipboard**) and in the desktop app. Only a device with your token can read it; entries have no short link. A photo or video type that cannot be cleaned, such as HEIC on a PC, camera RAW, WMV or ProRes, is refused. Tap an entry to copy it. A video or other file opens the share menu on a phone and is downloaded on a PC. Hold an entry to remove it, share it from an iPhone, or add a separate copy with a short URL to your shared items. **Edit** lets you swipe entries away.
- **YouTube, Facebook and TikTok videos:** Paste a link. A Cloudflare Container runs `yt-dlp`, stores the MP4 and a thumbnail in R2, and the page shows the short link. The home page (`/`) lists everything you share, with copy and remove buttons, on devices where the token is saved. Tap the cloud there 5 times quickly to see your Cloudflare usage. Use **Add to Home Screen** or **Install app** in the browser to keep it as an app. Needs Workers Paid. YouTube and TikTok can refuse Cloudflare's servers (for example "Sign in to confirm you're not a bot"). The job then tries again from the US and from Europe; if every try fails, the page offers to shorten the link instead. If Cloudflare fails, the desktop app tries `yt-dlp` on your PC and uploads the result; if that fails too, it shortens the link by itself. TikTok is closed in some places, such as Hong Kong, so TikTok links are tried from Southeast Asia, then the US, then Europe. Private videos and TikTok photo posts cannot be fetched.
- **Native Rust `gpui` desktop client:**
  - **Share tab:** Drop local videos (`mp4`, `mov`, `webm`, `mkv`, `m4v`), paste URLs or paths (`Ctrl+V`), get the video from a YouTube, Facebook or TikTok link through the same Cloudflare job as `/add`, generate offline or shortened QR codes (`Copy QR` / `Save PNG`).
  - **Shared tab:** Active shares with 1s live countdowns, thumbnails/favicons, clickable scan reports, QR modal, and instant delete.
  - **Clipboard tab:** The same private clipboard as on the phone. Nothing is added by itself: type, press `Ctrl+V`, drop or choose files.
  - **Settings tab:** One-click Cloudflare setup/redeploy wizard driving `npx wrangler`, OS keyring token storage, plan-aware upload limits, and a usage dashboard with free-tier allowance ring gauges and month-end projections.

> **GNOME Wayland note:** Drag-and-drop works for local video files (`text/uri-list`). Dragging web links directly from a browser does not cross Wayland in `gpui`, so use `Ctrl+V` or the input box for URLs. Install `wl-clipboard` if you want **Copy QR** to paste PNG images into external Wayland apps.

## Prerequisites (Arch Linux)

- Rust toolchain (`rustc` / `cargo`) + Vulkan ICD driver (e.g. `nvidia-utils`, `vulkan-radeon`, or `vulkan-intel`)
- `nodejs` and `npm` (`sudo pacman -S nodejs npm`) for deploying/updating the Worker via `wrangler`
- `docker` and `docker-buildx`, with the Docker daemon running (`sudo pacman -S docker docker-buildx`). `wrangler deploy` uses them to build the downloader image
- Workers Paid, because the phone downloader uses Cloudflare Containers. On Workers Free, remove the `containers` block from `worker/wrangler.jsonc` before you deploy; everything works except YouTube, Facebook and TikTok downloads through Cloudflare, and video and GIF uploads from the phone
- `ffmpeg` (`sudo pacman -S ffmpeg`) to share videos from the desktop app: it removes metadata, converts formats and makes thumbnails
- Optional: `yt-dlp`, `deno` and `python-curl_cffi` (`sudo pacman -S yt-dlp deno python-curl_cffi`; TikTok needs the last one) so that the desktop app can download a video itself when YouTube, Facebook or TikTok refuses Cloudflare. This also needs `ffmpeg`
- Optional: `wl-clipboard` (`sudo pacman -S wl-clipboard`) for system-wide QR image clipboard copy

## Quick Start

### 1. Build & install the desktop client

```bash
./packaging/install.sh
```

This builds `target/release/cfshare` and installs the binary, Nimbus icon, and `.desktop` launcher into `~/.local/`.

### 2. Deploy the Cloudflare backend (via UI Wizard)

1. Launch **cfshare** and open the **Settings** tab.
2. *(Recommended)* Click **Create CF API Token** and create a token with:
   - `Account -> URL Scanner: Edit`
   - `Account -> Account Analytics: Read`
   - `Account -> Billing: Read`
   Paste it into **Cloudflare API Token**.
3. Click **Setup / Redeploy Backend** — the wizard runs `npm install`, `wrangler login` (opens your browser), provisions R2 (`cfshare-videos`) + D1 (`cfshare`), configures R2 3-day safety lifecycle rules, applies remote D1 migrations, generates and sets `API_TOKEN`, deploys to `workers.dev`, saves your URL + tokens to `~/.config/cfshare/config.toml` and the OS keyring, and verifies `/api/health`.

## Local Development

### Worker (`worker/`)

```bash
cd worker
npm install
npx wrangler d1 migrations apply cfshare --local -y
npm test
npx tsc --noEmit
npx wrangler dev --port 8787
```

For local dev auth, put `API_TOKEN=...` in `worker/.dev.vars` (gitignored).

Containers are off in local dev and tests (`dev.enable_containers` in `wrangler.jsonc`), so `/add` downloads fail there. To test them, run `npx wrangler dev --enable-containers`. A host firewall such as `ufw` can block the container's internet access.

### Client (`client/`)

```bash
cargo test -p cfshare
cargo clippy -p cfshare -- -D warnings
cargo run -p cfshare
```

See [docs/DESIGN.md](docs/DESIGN.md) for architecture, schema, and API details.

## License

[MIT + NO CLAUDE (`MITNC-1.0`)](LICENSE), from [the-shop/mitnc](https://github.com/the-shop/mitnc): MIT-style permissions for everyone except Anthropic, PBC and its affiliates. This makes the project source-available, not OSI open source. Versions up to commit `eca7602` were released under GPL-3.0. Third-party dependencies keep their own licenses.
