import { qrMatrix } from "../lib/qr";
import { renderLayout } from "./layout";
import { type NimbusVariant, nimbusSvg } from "./nimbus";
import { UPLOAD_SCRIPT } from "./upload-script";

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
  video: { title: "Add video", hint: "Paste a YouTube, Facebook or TikTok link.", action: "Get video link" },
  upload: {
    title: "Share a video or photo",
    hint: "Location, camera and date details are removed before the link works.",
    action: "Upload and get link",
  },
  url: {
    title: "Paste text or URL",
    hint: "Paste text or a web link. A link redirects; text opens a read-only page.",
    action: "Create link",
  },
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
      : mode === "url"
        ? `<label>Text or URL <textarea id="text" placeholder="Type or paste text or a link" required></textarea></label>`
        : `<label>Link <input id="url" type="text" inputmode="url" autocomplete="off" autocapitalize="off" required></label>`;
  return renderLayout({
    title,
    installable: true,
    extraStyle: `
form{display:grid;gap:12px;margin-top:14px;text-align:left}
label{display:grid;gap:4px;font-size:.85rem;color:var(--muted)}
input,select,textarea{
  width:100%;padding:12px;border-radius:10px;border:1px solid var(--border);
  background:var(--bg);color:var(--fg);font:inherit;font-size:1rem;
}
textarea{min-height:96px;resize:vertical}
.btn-accent{background:var(--accent);color:#0b1020}
.btn:disabled{opacity:.6}
#status{overflow-wrap:anywhere;margin-top:14px}
#status.err{color:var(--danger)}
#shorten{width:100%;margin-top:14px}
#result{display:grid;gap:10px;margin-top:14px}
#result a{color:var(--accent);font-weight:600;overflow-wrap:anywhere}
#qr{justify-self:center;width:220px;height:220px;max-width:100%;border-radius:12px;background:#fff;cursor:pointer;image-rendering:pixelated;touch-action:manipulation}
#qr:focus-visible{outline:2px solid var(--accent);outline-offset:4px}
#qr-switch{display:grid;grid-template-columns:1fr 1fr;gap:4px;width:100%;padding:4px;border:1px solid var(--border);border-radius:12px;background:var(--bg)}
#qr-switch[hidden]{display:none}
#qr-switch button{padding:7px 10px;border:0;border-radius:9px;background:none;color:var(--muted);font:inherit;font-weight:600;font-size:.85rem;cursor:pointer}
#qr-switch button[aria-pressed=true]{background:var(--card);color:var(--fg);box-shadow:0 1px 3px rgba(0,0,0,.12)}
#qr-switch button:disabled{opacity:.45;cursor:not-allowed}
#qr-note{text-align:center;font-size:.82rem;color:var(--muted);margin:0}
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
    <img id="qr" alt="QR code" width="220" height="220" role="button" tabindex="0" aria-label="Copy QR code image">
    <div id="qr-switch" role="group" aria-label="QR code content" hidden>
      <button type="button" data-qr="raw" aria-pressed="true">Original</button>
      <button type="button" data-qr="short" aria-pressed="false">Short link</button>
    </div>
    <p id="qr-note" role="status">Tap the QR code to copy the image</p>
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
  const input = $("url") || $("file") || $("text");
  const QR_HINT = "Tap the QR code to copy the image";
  // Wrangler bundles with esbuild keepNames, which wraps local functions with
  // __name(fn, "name") inside qrMatrix.toString(). The browser has no __name helper.
  const __name = (fn) => fn;
  const qrMatrix = ${qrMatrix.toString()};
  const qr = $("qr");
  const qrNote = $("qr-note");
  const qrSwitch = $("qr-switch");
  const qrButtons = [...qrSwitch.querySelectorAll("button")];
  const qrRawBtn = qrSwitch.querySelector('[data-qr="raw"]');
  let qrCanvas = null;
  let qrTargets = { raw: null, short: null };
  let qrMode = "short";
  let qrTimer;

  function qrHint() {
    return qrRawBtn.disabled ? "Raw input is too long for a QR code; showing the short link." : QR_HINT;
  }
  function qrUnavailable() {
    clearTimeout(qrTimer);
    qrCanvas = null;
    qrMode = null;
    qr.hidden = true;
    qr.removeAttribute("src");
    for (const button of qrButtons) button.setAttribute("aria-pressed", "false");
    qrNote.textContent = "Could not draw the QR code.";
  }
  function renderQr(mode) {
    clearTimeout(qrTimer);
    let actual = mode;
    if (actual === "raw" && qrTargets.raw === null) actual = "short";
    try {
      qrCanvas = drawQr(actual === "raw" ? qrTargets.raw : qrTargets.short);
    } catch (err) {
      const tooLong = actual === "raw" && /too long/i.test(String((err && err.message) || err));
      if (!tooLong) return qrUnavailable();
      qrRawBtn.disabled = true;
      qrRawBtn.title = "Too long for a QR code";
      actual = "short";
      try {
        qrCanvas = drawQr(qrTargets.short);
      } catch {
        return qrUnavailable();
      }
    }
    qrMode = actual;
    qr.hidden = false;
    qr.src = qrCanvas.toDataURL("image/png");
    for (const button of qrButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.qr === qrMode));
    }
    qrNote.textContent = qrHint();
  }

  function drawQr(text) {
    const matrix = qrMatrix(text);
    const quiet = 4;
    const count = matrix.length + quiet * 2;
    const scale = Math.max(6, Math.floor(640 / count));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = count * scale;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#000";
    for (let r = 0; r < matrix.length; r++) {
      for (let c = 0; c < matrix[r].length; c++) {
        if (matrix[r][c]) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
    return canvas;
  }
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
  function succeed(shortUrl, raw) {
    status("Ready", "done");
    $("short").textContent = $("short").href = shortUrl;
    qrTargets = { raw: typeof raw === "string" && raw.length ? raw : null, short: shortUrl };
    const hasRaw = qrTargets.raw !== null;
    qrSwitch.hidden = !hasRaw;
    qrRawBtn.disabled = false;
    qrRawBtn.removeAttribute("title");
    renderQr(hasRaw ? "raw" : "short");
    $("result").hidden = false;
    $("go").disabled = false;
    input.value = "";
  }
  async function poll(id, raw) {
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
        return succeed(job.short_url, raw);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
${UPLOAD_SCRIPT}
  async function upload(file, ttl) {
    const { id, done } = await uploadFile(file, { api, token: $("token").value.trim(), status, fields: { ttl_hours: ttl } });
    if (!done.processing) return succeed(done.short_url);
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
    if (mode === "url" || mode === "link") {
      const raw = input.value.trim();
      let payload;
      if (mode === "link") {
        const found = raw.match(/https?:\\/\\/\\S+/);
        if (!found) return fail("No link found in the pasted text");
        payload = { url: found[0] };
      } else {
        if (!raw) return fail("Type or paste text or a link first");
        payload = { text: raw };
        if (/^https?:\\/\\/\\S+$/i.test(raw)) {
          try {
            const parsed = new URL(raw);
            if (parsed.hostname) payload = { url: parsed.toString() };
          } catch {}
        }
      }
      $("go").disabled = true;
      $("result").hidden = true;
      status(payload.url ? "Shortening…" : "Creating link…", "fetching");
      try {
        const job = await api(payload.url ? "/links" : "/texts", {
          method: "POST",
          body: JSON.stringify({ ...payload, ttl_hours: ttl }),
        });
        return succeed(job.short_url, raw);
      } catch (err) {
        fail(err.message);
      }
      return;
    }
    // Share buttons often copy a caption together with the link.
    const raw = input.value.trim();
    const url = (raw.match(/https?:\\/\\/\\S+/) || [])[0];
    if (!url) return fail("No link found in the pasted text");
    $("go").disabled = true;
    $("result").hidden = true;
    status("Fetching the link…", "fetching");
    try {
      const job = await api("/downloads", {
        method: "POST",
        body: JSON.stringify({ url, ttl_hours: ttl }),
      });
      // Keeps the job across a page reload.
      history.replaceState(null, "", "#" + job.id);
      await poll(job.id, raw);
    } catch (err) {
      fail(err.message);
    }
  }
  $("form").addEventListener("submit", (e) => { e.preventDefault(); start(MODE); });
  $("shorten").addEventListener("click", () => start("link"));
  if (MODE === "upload") input.addEventListener("change", () => setTimeout(() => { if ($("token").value) start(MODE); }));
  // The video link input still starts on paste; text editing waits for the button.
  else if (MODE === "video") input.addEventListener("paste", () => setTimeout(() => { if ($("token").value) start(MODE); }));
  $("copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("short").href);
      $("copy").textContent = "Copied";
    } catch {
      $("copy").textContent = "Press and hold the link to copy";
    }
    setTimeout(() => { $("copy").textContent = "Copy link"; }, 1800);
  });
  for (const button of qrButtons) {
    button.addEventListener("click", () => {
      if (!button.disabled && (qr.hidden || button.dataset.qr !== qrMode)) renderQr(button.dataset.qr);
    });
  }
  function qrCopyFailed() {
    qrNote.textContent = "Could not copy the QR image. Press and hold it to save.";
    clearTimeout(qrTimer);
    qrTimer = setTimeout(() => { qrNote.textContent = qrHint(); }, 3000);
  }
  function copyQr() {
    if ($("result").hidden || !qrCanvas) return;
    clearTimeout(qrTimer);
    const canvas = qrCanvas;
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") return qrCopyFailed();
    try {
      const png = new Promise((resolve, reject) => {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("QR unavailable"))), "image/png");
      });
      png.catch(() => {});
      // Start the write during the tap: iPhones require it.
      const write = navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      write.then(() => {
        if (qrCanvas === canvas) qrNote.textContent = "QR image copied";
        qrTimer = setTimeout(() => { if (qrCanvas === canvas) qrNote.textContent = qrHint(); }, 1800);
      }, qrCopyFailed);
    } catch {
      qrCopyFailed();
    }
  }
  qr.addEventListener("click", copyQr);
  qr.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      copyQr();
    }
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
