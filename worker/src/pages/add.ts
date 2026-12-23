import { renderLayout } from "./layout";
import { type NimbusVariant, nimbusSvg } from "./nimbus";

const CLOUDS: Record<string, NimbusVariant> = {
  idle: "loading",
  fetching: "magnifier",
  downloading: "download",
  error: "sad",
  done: "happy",
};

/** localStorage key that holds the owner token; shared with the home page. */
export const TOKEN_KEY = "cfshare_token";

const MODES = {
  video: { title: "Add video", hint: "Paste a YouTube or Facebook link.", action: "Get video link" },
  upload: {
    title: "Share a video or photo",
    hint: "Location, camera and date details are removed before the link works.",
    action: "Upload and get link",
  },
  url: { title: "Shorten a URL", hint: "Paste any web link.", action: "Shorten URL" },
};
export type AddMode = keyof typeof MODES;

export function isAddMode(mode: string | undefined): mode is AddMode {
  return mode !== undefined && Object.hasOwn(MODES, mode);
}

export function renderAddPage(mode: AddMode): string {
  const { title, hint, action } = MODES[mode];
  const input =
    mode === "upload"
      ? `<label>Video or photo <input id="file" type="file" accept="video/*,image/jpeg,image/png,image/webp,image/gif" required></label>`
      : `<label>Link <input id="url" type="text" inputmode="url" autocomplete="off" autocapitalize="off" required></label>`;
  return renderLayout({
    title,
    installable: true,
    extraStyle: `
form{display:grid;gap:12px;margin-top:14px;text-align:left}
label{display:grid;gap:4px;font-size:.85rem;color:var(--muted)}
input,select{
  width:100%;padding:12px;border-radius:10px;border:1px solid var(--border);
  background:var(--bg);color:var(--fg);font:inherit;font-size:1rem;
}
.btn-accent{background:var(--accent);color:#0b1020}
.btn:disabled{opacity:.6}
#status{overflow-wrap:anywhere;margin-top:14px}
#status.err{color:var(--danger)}
#shorten{width:100%;margin-top:14px}
#result{display:grid;gap:10px;margin-top:14px}
#result a{color:var(--accent);font-weight:600;overflow-wrap:anywhere}
[hidden]{display:none!important}
#cloud{display:block;color:var(--fg)}
#cloud .nimbus{transform-box:view-box}
@media (prefers-reduced-motion:no-preference){
  [data-cloud=fetching] .nimbus>g{animation:search 1.8s ease-in-out infinite}
  [data-cloud=downloading] .nimbus>path{animation:gulp 1.2s ease-in-out infinite;transform-box:fill-box;transform-origin:50% 100%}
  .film rect,.film path{animation:drop-in 1.2s ease-in infinite}
  .shake{animation:shake .5s ease-in-out 2}
  .drop{animation:tear 1.6s ease-in infinite}
  .jump{animation:jump .6s ease-out 3}
  .sparkles path{animation:twinkle 1.2s ease-in-out infinite;transform-box:fill-box;transform-origin:center}
  .sparkles path:nth-child(2){animation-delay:.4s}
  .sparkles path:nth-child(3){animation-delay:.8s}
}
@keyframes search{0%,100%{translate:0 0}25%{translate:-34px -12px}50%{translate:-58px 4px}75%{translate:-22px 10px}}
@keyframes gulp{0%,70%,100%{scale:1}85%{scale:1.06 .94}}
@keyframes drop-in{0%{translate:0 -14px;opacity:0}30%{opacity:1}80%{translate:0 40px;opacity:1}100%{translate:0 52px;opacity:0}}
@keyframes shake{0%,100%{translate:0}25%{translate:-7px}75%{translate:7px}}
@keyframes tear{0%{translate:0 0;opacity:0}20%{opacity:1}100%{translate:0 34px;opacity:0}}
@keyframes jump{0%,100%{translate:0 0}40%{translate:0 -16px}}
@keyframes twinkle{0%,100%{scale:.4;opacity:.3}50%{scale:1.15;opacity:1}}`,
    body: `<main class="card">
  <a href="/" id="cloud" aria-label="Home">NIMBUS</a>
  <h1>${title}</h1>
  <p>${hint}</p>
  <form id="form">
    ${input}
    <label>Expires after
      <select id="ttl">
        <option value="2">2 hours</option><option value="12">12 hours</option>
        <option value="24" selected>24 hours</option><option value="48">48 hours</option>
      </select>
    </label>
    <label id="token-row">API token (saved on this device)
      <input id="token" type="password" autocomplete="current-password" required></label>
    <button class="btn btn-accent" id="go" type="submit">${action}</button>
  </form>
  <p id="status" role="status"></p>
  <button class="btn btn-ghost" id="shorten" type="button" hidden>Shorten the URL instead</button>
  <div id="result" hidden>
    <a id="short" target="_blank" rel="noopener"></a>
    <button class="btn btn-accent" id="copy" type="button">Copy link</button>
  </div>
</main>`.replace("NIMBUS", () =>
      Object.entries(CLOUDS)
        .map(([state, v]) => `<span data-cloud="${state}"${state === "idle" ? "" : " hidden"}>${nimbusSvg(v)}</span>`)
        .join(""),
    ),
    script: `
(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = ${JSON.stringify(TOKEN_KEY)};
  const MODE = ${JSON.stringify(mode)};
  const input = $("url") || $("file");
  $("token").value = localStorage.getItem(KEY) || "";
  $("token-row").hidden = !!$("token").value;

  function status(text, cloud) {
    $("status").textContent = text;
    $("status").className = cloud === "error" ? "err" : "";
    for (const el of document.querySelectorAll("[data-cloud]")) el.hidden = el.dataset.cloud !== cloud;
  }
  function fail(text) {
    status(text, "error");
    $("go").disabled = false;
  }
  async function api(path, init) {
    const res = await fetch("/api" + path, {
      ...init,
      headers: { Authorization: "Bearer " + $("token").value.trim(), "Content-Type": "application/json" },
    });
    const data = await res.json();
    if (res.status === 401) {
      localStorage.removeItem(KEY);
      $("token-row").hidden = false;
      throw Object.assign(new Error("Wrong API token"), { fatal: true });
    }
    if (!res.ok) throw Object.assign(new Error(data.error), { fatal: res.status < 500 });
    localStorage.setItem(KEY, $("token").value.trim());
    $("token-row").hidden = true;
    return data;
  }
  function succeed(shortUrl) {
    status("Ready", "done");
    $("short").textContent = $("short").href = shortUrl;
    $("result").hidden = false;
    $("go").disabled = false;
    input.value = "";
  }
  async function poll(id) {
    $("go").disabled = true;
    status(MODE === "upload" ? "Processing the upload…" : "Fetching the link…", "fetching");
    for (;;) {
      let job;
      try {
        job = await api("/downloads/" + id);
      } catch (err) {
        // Phones drop the network when locked, so only a definite answer stops the polling.
        if (err.fatal) return fail(err.message);
      }
      if (job && job.state === "working" && job.phase === "downloading") {
        status("Downloading. This can take a minute or two…", "downloading");
      }
      if (job && job.state === "working" && job.phase === "cleaning") {
        status("Removing location and camera details…", "downloading");
      }
      if (job && job.state === "error") {
        history.replaceState(null, "", location.pathname + location.search);
        fail(job.error);
        // Empty after a page reload, when the link is no longer known.
        $("shorten").hidden = MODE === "upload" || !input.value;
        return;
      }
      if (job && job.state === "done") {
        return succeed(job.short_url);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  // Draws a photo or video frame again, which also drops the location and other metadata.
  async function redraw(source, width, height, maxSide, type) {
    const scale = Math.min(1, maxSide / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (type === "image/jpeg") {
      // JPEG has no transparency, and see-through areas would turn black.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((ok) => canvas.toBlob(ok, type, 0.9));
    if (!blob) throw new Error("This photo could not be read");
    return blob;
  }
  // Some phones give no type, or a wrong one, so the name counts too.
  const isPhoto = (file, exts = "jpe?g|png|webp|gif") =>
    new RegExp("[.](" + exts + ")$", "i").test(file.name) || new RegExp("^image/(" + exts + ")$").test(file.type);
  async function preparePhoto(file) {
    const img = new Image();
    img.src = URL.createObjectURL(file);
    try {
      await img.decode();
    } catch {
      throw new Error("This photo could not be read");
    }
    try {
      const size = [img.naturalWidth, img.naturalHeight];
      const thumb = await redraw(img, ...size, 640, "image/jpeg");
      // Drawing a GIF again would stop its animation.
      if (isPhoto(file, "gif")) return { blob: file, name: file.name, thumb };
      const type = isPhoto(file, "png") ? "image/png" : "image/jpeg";
      // iPhones cannot draw more than about 16 megapixels at once.
      const blob = await redraw(img, ...size, 4096, type);
      const name = file.name.replace(/\\.[^.]*$/, "") + (type === "image/png" ? ".png" : ".jpg");
      return { blob, name, thumb, stripped: true };
    } finally {
      URL.revokeObjectURL(img.src);
    }
  }
  async function prepareVideo(file) {
    const v = document.createElement("video");
    const event = (name) => new Promise((ok, bad) => {
      v.addEventListener(name, ok, { once: true });
      v.addEventListener("error", bad, { once: true });
      setTimeout(bad, 8000);
    });
    const out = { blob: file, name: file.name };
    v.muted = v.playsInline = true;
    v.preload = "auto";
    try {
      const loaded = event("loadedmetadata");
      v.src = URL.createObjectURL(file);
      await loaded;
      out.duration = v.duration;
      const seeked = event("seeked");
      v.currentTime = Math.min(1, v.duration / 2);
      await seeked;
      out.thumb = await redraw(v, v.videoWidth, v.videoHeight, 640, "image/jpeg");
    } catch {
      // The browser cannot play it, so it is shared without a thumbnail.
    } finally {
      URL.revokeObjectURL(v.src);
    }
    return out;
  }
  function put(path, blob, onProgress) {
    return new Promise((ok, bad) => {
      // fetch() cannot report upload progress.
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", "/api" + path);
      xhr.setRequestHeader("Authorization", "Bearer " + $("token").value.trim());
      xhr.responseType = "json";
      xhr.upload.onprogress = (e) => onProgress(e.loaded);
      xhr.onload = () => xhr.status === 200 ? ok(xhr.response) : bad(new Error("Upload failed (" + xhr.status + ")"));
      xhr.onerror = () => bad(new Error("The connection was lost. Try again."));
      xhr.send(blob);
    });
  }
  async function upload(file, ttl) {
    status("Preparing…", "fetching");
    // A sleeping phone stops the upload.
    const lock = await navigator.wakeLock?.request("screen").catch(() => {});
    let id;
    try {
      const media = await (file.type.startsWith("image/") || isPhoto(file) ? preparePhoto(file) : prepareVideo(file));
      const { blob } = media;
      const job = await api("/videos", {
        method: "POST",
        body: JSON.stringify({ filename: media.name, size: blob.size, mime: blob.type, ttl_hours: ttl, duration_s: media.duration }),
      });
      id = job.id;
      const parts = [];
      for (let sent = 0; sent < blob.size; sent += job.part_size) {
        const n = parts.length + 1;
        const progress = (loaded) => status(
          "Uploading " + Math.min(100, Math.floor((sent + loaded) / blob.size * 100)) + "%. Keep this page open.",
          "downloading",
        );
        progress(0);
        for (let attempt = 1; ; attempt++) {
          try {
            const part = await put("/videos/" + id + "/parts/" + n, blob.slice(sent, sent + job.part_size), progress);
            parts.push({ partNumber: n, etag: part.etag });
            break;
          } catch (err) {
            if (attempt === 3) throw err;
            await new Promise((r) => setTimeout(r, 2000 * attempt));
          }
        }
      }
      // Sharing works without a thumbnail.
      if (media.thumb) {
        await put("/videos/" + id + "/thumb", new Blob([media.thumb], { type: "image/jpeg" }), () => {}).catch(() => {});
      }
      const done = await api("/videos/" + id + "/complete", { method: "POST", body: JSON.stringify({ parts, stripped: media.stripped }) });
      if (!done.processing) return succeed(done.short_url);
    } catch (err) {
      if (id) api("/videos/" + id + "/upload", { method: "DELETE" }).catch(() => {});
      throw err;
    } finally {
      lock?.release();
    }
    // Cloudflare removes the location and camera details. This goes on when the page closes.
    history.replaceState(null, "", "#" + id);
    await poll(id);
  }
  async function start(mode) {
    if ($("go").disabled) return;
    $("shorten").hidden = true;
    const ttl = Number($("ttl").value);
    if (mode === "upload") {
      const file = input.files[0];
      if (!file) return;
      $("go").disabled = true;
      $("result").hidden = true;
      try {
        await upload(file, ttl);
      } catch (err) {
        fail(err.message);
      }
      return;
    }
    // Share buttons often copy a caption together with the link.
    const url = (input.value.match(/https?:\\/\\/\\S+/) || [])[0];
    if (!url) return fail("No link found in the pasted text");
    $("go").disabled = true;
    $("result").hidden = true;
    status(mode === "url" ? "Shortening…" : "Fetching the link…", "fetching");
    try {
      const job = await api(mode === "url" ? "/links" : "/downloads", {
        method: "POST",
        body: JSON.stringify({ url, ttl_hours: ttl }),
      });
      if (mode === "url") return succeed(job.short_url);
      // Keeps the job across a page reload.
      history.replaceState(null, "", "#" + job.id);
      await poll(job.id);
    } catch (err) {
      fail(err.message);
    }
  }
  $("form").addEventListener("submit", (e) => { e.preventDefault(); start(MODE); });
  $("shorten").addEventListener("click", () => start("url"));
  input.addEventListener(MODE === "upload" ? "change" : "paste", () => setTimeout(() => { if ($("token").value) start(MODE); }));
  $("copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("short").href);
      $("copy").textContent = "Copied";
    } catch {
      $("copy").textContent = "Press and hold the link to copy";
    }
    setTimeout(() => { $("copy").textContent = "Copy link"; }, 1800);
  });
  if ($("token").value) {
    if (MODE !== "url" && location.hash.length === 9) poll(location.hash.slice(1));
    // Check the saved token now, so a rejected one shows the field before a link is pasted.
    else api("/health").catch((err) => { if (err.fatal) fail(err.message); });
  }
})();
`,
  });
}
