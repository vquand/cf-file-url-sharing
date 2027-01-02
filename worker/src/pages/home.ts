import { qrMatrix } from "../lib/qr";
import { TOKEN_KEY } from "./add";
import { CLIPBOARD_BODY, CLIPBOARD_SCRIPT, CLIPBOARD_STYLE } from "./clipboard";
import { cloudIcon, SITE_ICONS } from "./icons";
import { renderLayout } from "./layout";
import { nimbusSvg } from "./nimbus";

/** A cloud with a plus and rising sparks, like a level-up in a game. */
const UPGRADE_ICON = `<svg viewBox="0 0 32 32" width="44" height="44" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path d="M9 27a6 6 0 0 1-.8-11.9 8 8 0 0 1 15.4-1.6A6.8 6.8 0 0 1 23 27z" fill="#ff8a3d" stroke="#c2410c" stroke-width="1.6"/>
<path d="M16 15.5v8M12 19.5h8" stroke="#fff" stroke-width="2.8"/>
<g class="sparks" stroke="#f5a524" stroke-width="1.8"><path d="M27 3v5M24.5 5.5h5"/><path d="M5 5.5v4M3 7.500h4"/></g>
</svg>`;

/** A cloud with a key, between two arrows that swap it. */
const TOKEN_ICON = `<svg viewBox="-8 0 48 32" width="66" height="44" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path d="M9 25a6 6 0 0 1-.8-11.9 8 8 0 0 1 15.4-1.6A6.8 6.8 0 0 1 23 25z" fill="#7c9cff" stroke="#3b5bdb" stroke-width="1.6"/>
<g stroke="#fff" stroke-width="2"><circle cx="12" cy="18" r="2.7"/><path d="M14.7 18h7M21.7 18v2.6M18.6 18v2"/></g>
<g style="stroke:var(--accent)" stroke-width="2"><path id="swap" d="M-2.5 23a10 10 0 0 1 0-13M-6.4 10.7-2.5 10v4"/><use href="#swap" transform="rotate(180 16 16.5)"/></g>
</svg>`;

/** A small QR code with a plus, for logging in another device. */
const LOGIN_OTHER_ICON = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17.5 20.5h3.5v-3.5"/></svg>`;

/** Public shell: the list is private, so the browser loads it with the saved owner token. */
export function renderHomePage(): string {
  return renderLayout({
    title: "cfshare",
    installable: true,
    extraStyle: `
body{flex-direction:column}
main{margin:auto 0}
main[hidden]{display:none}
#views{position:sticky;top:max(8px,env(safe-area-inset-top));z-index:1;display:grid;grid-template-columns:1fr 1fr;gap:4px;width:100%;max-width:480px;margin-bottom:16px;padding:4px;background:var(--card);border:1px solid var(--border);border-radius:16px}
#views button{display:flex;align-items:center;justify-content:center;gap:8px;padding:6px 10px;border:0;border-radius:12px;background:none;color:var(--muted);font:inherit;font-weight:600;font-size:.92rem;cursor:pointer}
#views [aria-pressed=true]{background:var(--bg);color:var(--fg)}
footer{display:flex;align-items:center;gap:12px;padding-top:20px}
footer .btn{padding:6px 14px;background:var(--card)}
footer #upgrade[hidden],footer #login-other[hidden]{display:none}
#login[hidden],#login-qr[hidden],#login-qr-check[hidden],#other-qr[hidden],#add[hidden]{display:none!important}
#login{display:grid;gap:12px}
#login-actions{display:grid;gap:10px}
#login-qr,#other-qr{justify-self:center;display:block;width:220px;height:220px;max-width:100%;border-radius:12px;background:#fff;image-rendering:pixelated}
#login-qr-check{text-align:center;margin:0;font-size:.95rem}
#login-qr-check strong{font-size:1.25rem;letter-spacing:.12em}
#login-qr-note{text-align:center;font-size:.85rem;color:var(--muted)}
@media (prefers-reduced-motion:no-preference){.sparks path{animation:rise 1.6s ease-out infinite}.sparks path+path{animation-delay:.5s}}
@keyframes rise{0%{translate:0 5px;opacity:0}40%{opacity:1}100%{translate:0 -2px;opacity:0}}
#token-form{display:grid;gap:4px}
#token-form label{display:grid;gap:6px;font-size:.88rem;color:var(--muted)}
#token-form input{width:100%;padding:12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font:inherit;font-size:1rem}
#token-form .btn+.btn{margin-top:6px}
.btn:disabled{opacity:.6}
.btn-accent{background:var(--accent);color:#0b1020}
#add{margin-top:8px}
#add summary{width:100%;list-style:none}
#add summary::-webkit-details-marker{display:none}
#add summary::after{content:"▾"}
#add[open] summary::after{content:"▴"}
#add nav{display:grid;margin-top:8px;border:1px solid var(--border);border-radius:10px;overflow:hidden;text-align:left}
#add nav a{padding:13px 14px;color:var(--fg);text-decoration:none}
#add nav .sites{display:flex;gap:18px}
#add nav a+a{border-top:1px solid var(--border)}
/* About three rows. The next one shows partly, so it is clear that the list scrolls. */
#list{list-style:none;margin:18px 0 0;padding:0 6px 0 0;display:grid;gap:10px;text-align:left;max-height:220px;overflow-y:auto;scrollbar-width:thin}
#list li{display:flex;align-items:center;gap:10px;border-top:1px solid var(--border);padding-top:10px}
#cloud{touch-action:manipulation;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}
dialog{width:min(420px,calc(100vw - 32px));background:var(--card);color:var(--fg);border:1px solid var(--border);border-radius:18px;padding:22px}
dialog::backdrop{background:rgba(0,0,0,.5)}
dialog h2{font-size:1.1rem;margin:0 0 12px}
dialog .btn{width:100%;margin-top:16px}
#stats{display:grid;gap:12px}
#stats p{margin:0;font-size:.88rem;overflow-wrap:anywhere}
#stats label{display:grid;gap:4px;font-size:.88rem;font-weight:600}
#stats small{color:var(--muted);font-weight:400}
#stats progress{appearance:none;-webkit-appearance:none;width:100%;height:10px;border:0;border-radius:5px;overflow:hidden;background:var(--border)}
#stats progress::-webkit-progress-bar{background:var(--border)}
#stats progress::-webkit-progress-value{background:var(--accent)}
#stats progress::-moz-progress-bar{background:var(--accent)}
#list .remove{padding:10px;color:var(--danger)}
#list img{width:44px;height:60px;object-fit:cover;border-radius:8px;background:var(--border);flex:none}
#list a{
  flex:1;min-width:0;color:var(--fg);font-size:.95rem;overflow-wrap:anywhere;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;
}
${CLIPBOARD_STYLE}`,
    body: `<nav id="views" aria-label="View">
  <button type="button" data-view="share" aria-pressed="true">${cloudIcon("share", "blue", 40)}Share</button>
  <button type="button" data-view="clipboard" aria-pressed="false">${cloudIcon("clipboard", "pink", 40)}Clipboard</button>
</nav>
<main class="card" id="view-share">
  <div id="cloud">${nimbusSvg("loading")}</div>
  <section id="login" hidden>
    <h1>Log in</h1>
    <p>Use your API token, or show a QR code and scan it with the camera on a device that is already logged in.</p>
    <div id="login-actions">
      <button class="btn btn-accent" id="login-token" type="button">Enter API token</button>
      <button class="btn btn-ghost" id="login-qr-start" type="button">Show login QR code</button>
    </div>
    <img id="login-qr" alt="Login QR code" width="220" height="220" hidden>
    <p id="login-qr-check" hidden>Check code: <strong id="login-qr-code"></strong></p>
    <p id="login-qr-note" role="status"></p>
  </section>
  <details id="add">
    <summary class="btn btn-accent">Add</summary>
    <nav>
      <a href="/add" class="sites" aria-label="Facebook, YouTube or TikTok video">${SITE_ICONS}</a>
      <a href="/add?share=upload">Video or photo from this device</a>
      <a href="/add?share=url">Paste text or URL</a>
    </nav>
  </details>
  <ul id="list"></ul>
  <p id="note" role="status"></p>
  <dialog id="usage" aria-labelledby="usage-title">
    <h2 id="usage-title">Cloudflare usage</h2>
    <div id="stats" role="status"></div>
    <form method="dialog"><button class="btn btn-ghost">Close</button></form>
  </dialog>
  <dialog id="other-dialog" aria-labelledby="other-title">
    <h2 id="other-title">Log in another device</h2>
    <p>Scan this code with the camera on the other device to log it in.</p>
    <img id="other-qr" alt="QR code to log in another device" width="220" height="220" hidden>
    <p id="other-note" role="status"></p>
    <button class="btn btn-ghost" id="other-new" type="button">New QR code</button>
    <form method="dialog"><button class="btn btn-ghost">Close</button></form>
  </dialog>
  <dialog id="token-dialog" aria-labelledby="token-title">
    <h2 id="token-title">Change API token</h2>
    <form id="token-form">
      <label>New API token (saved on this device)
        <input id="new-token" type="password" autocomplete="current-password" required></label>
      <p id="token-note" role="status"></p>
      <button class="btn btn-accent" id="token-save">Save</button>
      <button class="btn btn-ghost" id="token-cancel" type="button">Cancel</button>
    </form>
  </dialog>
  <template id="trash"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg></template>
</main>
${CLIPBOARD_BODY}
<footer><button class="btn btn-ghost" id="upgrade" type="button" title="Upgrade" aria-label="Upgrade" hidden>${UPGRADE_ICON}</button><button class="btn btn-ghost" id="login-other" type="button" title="Log in another device" aria-label="Log in another device" hidden>${LOGIN_OTHER_ICON}</button><button class="btn btn-ghost" id="change-token" type="button" title="Change API token" aria-label="Change API token">${TOKEN_ICON}</button></footer>`,
    script: `
(() => {
  const list = document.getElementById("list");
  const note = document.getElementById("note");

  const KEY = ${JSON.stringify(TOKEN_KEY)};
  const token = () => localStorage.getItem(KEY);
  const REJECTED = "Your saved API token was rejected. Tap the key button below to enter it again.";
  const api = (path, init) => fetch("/api" + path, { ...init, headers: { Authorization: "Bearer " + token() } });
  // Wrangler bundles with esbuild keepNames, which wraps local functions with __name(fn, "name") inside qrMatrix.toString().
  const __name = (fn) => fn;
  const qrMatrix = ${qrMatrix.toString()};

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
  function setLoggedIn(on) {
    document.getElementById("login").hidden = on;
    document.getElementById("add").hidden = !on;
    document.getElementById("login-other").hidden = !on;
    if (on) stopPair();
  }
  function cancelPair(session) {
    if (!session) return;
    fetch("/api/pair/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: session.code, secret: session.secret }),
      keepalive: true,
    }).catch(() => {});
  }
  let pairSession = null;
  let pairTimer = null;
  function stopPair() {
    clearTimeout(pairTimer);
    pairTimer = null;
    const session = pairSession;
    pairSession = null;
    cancelPair(session);
  }

  function row(item) {
    const url = location.origin + item.short_path;
    const link = document.createElement("a");
    link.href = url;
    const name = (item.filename || item.target_url || item.text_preview || item.id).replace(/\\.mp4$/i, "");
    link.textContent = name;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn btn-ghost";
    copy.textContent = "Copy URL";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(url);
        copy.textContent = "Copied";
      } catch {
        copy.textContent = "Copy failed";
      }
      setTimeout(() => { copy.textContent = "Copy URL"; }, 1800);
    });
    const li = document.createElement("li");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn btn-ghost remove";
    remove.title = "Remove";
    remove.setAttribute("aria-label", "Remove " + name);
    remove.append(document.getElementById("trash").content.cloneNode(true));
    remove.addEventListener("click", async () => {
      if (!confirm('Remove "' + name + '"?\\n\\nThe link stops working and any uploaded file is deleted. This cannot be undone.')) return;
      remove.disabled = true;
      try {
        const res = await api("/items/" + item.id, { method: "DELETE" });
        if (!res.ok) throw new Error();
        li.remove();
        note.textContent = list.children.length ? "" : "Nothing shared right now";
      } catch {
        remove.disabled = false;
        note.textContent = "Could not remove it. Try again.";
      }
    });
    if (item.has_thumb) {
      const img = document.createElement("img");
      img.src = "/t/" + item.id;
      img.alt = "";
      img.loading = "lazy";
      li.append(img);
    }
    li.append(link, remove, copy);
    return li;
  }
  async function load() {
    if (!token()) {
      setLoggedIn(false);
      return;
    }
    try {
      const res = await api("/items");
      if (res.status === 401) {
        list.replaceChildren();
        note.textContent = REJECTED;
        setLoggedIn(false);
        return;
      }
      if (!res.ok) throw new Error();
      const { items } = await res.json();
      const active = items.filter((i) => i.status === "active");
      list.replaceChildren(...active.map(row));
      note.textContent = active.length ? "" : "Nothing shared right now";
      setLoggedIn(true);
    } catch {
      note.textContent = "Could not load the list";
    }
  }
  async function fetchPairStatus(session) {
    const res = await fetch("/api/pair/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: session.code, secret: session.secret }),
    });
    return res.json();
  }
  async function pollPair() {
    const session = pairSession;
    if (!session) return;
    try {
      const data = await fetchPairStatus(session);
      if (pairSession !== session) return;
      if (data.state === "approved" && data.token) {
        stopPair();
        localStorage.setItem(KEY, data.token);
        document.getElementById("login-qr-note").textContent = "Logged in.";
        reload();
        return;
      }
      if (data.state !== "pending") {
        stopPair();
        document.getElementById("login-qr-note").textContent = "QR code expired. Tap Show login QR code again.";
        return;
      }
    } catch {}
    if (pairSession === session) pairTimer = setTimeout(pollPair, 1500);
  }
  async function startLoginQr() {
    stopPair();
    const img = document.getElementById("login-qr");
    const check = document.getElementById("login-qr-check");
    const checkCode = document.getElementById("login-qr-code");
    const qrNote = document.getElementById("login-qr-note");
    img.hidden = true;
    check.hidden = true;
    qrNote.textContent = "Creating QR code…";
    try {
      const res = await fetch("/api/pair/start", { method: "POST" });
      if (!res.ok) throw new Error();
      const data = await res.json();
      const url = location.origin + "/pair?code=" + encodeURIComponent(data.code);
      pairSession = data;
      img.src = drawQr(url).toDataURL("image/png");
      img.hidden = false;
      checkCode.textContent = data.check;
      check.hidden = !data.check;
      qrNote.textContent = "Scan this with the camera on a device where you are already logged in. The check code must match before approving. It expires in 2 minutes.";
      pollPair();
    } catch {
      qrNote.textContent = "Could not create a login QR code. Try again.";
    }
  }
  const otherDialog = document.getElementById("other-dialog");
  const otherQr = document.getElementById("other-qr");
  const otherNote = document.getElementById("other-note");
  let otherSession = null;
  let otherGeneration = 0;
  function cancelOther() {
    otherGeneration++;
    const session = otherSession;
    otherSession = null;
    cancelPair(session);
  }
  function discardOther(session) {
    if (otherSession === session) cancelOther();
    else cancelPair(session);
  }
  async function createOtherQr() {
    cancelOther();
    const generation = otherGeneration;
    const current = () => generation === otherGeneration && otherDialog.open;
    let session = null;
    otherQr.hidden = true;
    otherNote.textContent = "Creating QR code…";
    try {
      const started = await fetch("/api/pair/start", {
        method: "POST",
        headers: { Authorization: "Bearer " + token() },
      });
      if (started.status === 401) {
        otherNote.textContent = REJECTED;
        return;
      }
      if (!started.ok) throw new Error();
      const data = await started.json();
      session = data;
      if (!current()) {
        cancelPair(session);
        return;
      }
      otherSession = session;
      const approved = await fetch("/api/pair/approve", {
        method: "POST",
        headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
        body: JSON.stringify({ code: session.code }),
      });
      if (approved.status === 401) {
        discardOther(session);
        otherNote.textContent = REJECTED;
        return;
      }
      if (!approved.ok) throw new Error();
      if (!current()) {
        discardOther(session);
        return;
      }
      // The secret stays in the fragment, which is never sent to the server.
      const url = location.origin + "/pair?code=" + encodeURIComponent(session.code) + "#secret=" + encodeURIComponent(session.secret);
      otherQr.src = drawQr(url).toDataURL("image/png");
      otherQr.hidden = false;
      otherNote.textContent = "It works once and expires in 2 minutes.";
    } catch {
      const active = current();
      if (session) discardOther(session);
      if (active) otherNote.textContent = "Could not create a QR code. Try again.";
    }
  }
  const stats = document.getElementById("stats");
  const num = (n) => Math.round(n).toLocaleString();
  function size(bytes) {
    for (const [unit, div] of [["GB", 1e9], ["MB", 1e6]]) if (bytes >= div) return (bytes / div).toFixed(1) + " " + unit;
    return Math.ceil(bytes / 1e3) + " KB";
  }
  function line(text) {
    const p = document.createElement("p");
    p.textContent = text;
    return p;
  }
  function meter(name, used, included, format) {
    const label = document.createElement("label");
    const detail = document.createElement("small");
    detail.textContent = included === null
      ? format(used) + " used"
      : format(Math.max(0, included - used)) + " left of " + format(included) + " (" + format(used) + " used)";
    label.append(name, detail);
    if (included !== null) {
      const bar = document.createElement("progress");
      bar.max = included;
      bar.value = used;
      label.append(bar);
    }
    return label;
  }
  async function showUsage() {
    document.getElementById("usage").showModal();
    if (!token()) return stats.replaceChildren(line("Save your API token first, with the key button at the bottom of the page."));
    stats.replaceChildren(line("Loading…"));
    try {
      const res = await api("/usage?refresh=1");
      if (res.status === 401) return stats.replaceChildren(line(REJECTED));
      if (!res.ok) throw new Error();
      const u = await res.json();
      const m = u.meters;
      const rows = [
        line("Plan: " + u.plan + " · " + u.live.active_videos + " videos, " + u.live.active_links + " links active"),
        // R2 includes 10 GB; this counts the videos stored by this app right now.
        meter("Video storage", u.live.active_video_bytes, m.r2_storage_gb_month.included * 1e9, size),
        meter("Database", m.d1_storage_bytes.used, m.d1_storage_bytes.included, size),
      ];
      if (u.analytics_available) {
        rows.push(
          meter("Requests this month", m.workers_requests.used, m.workers_requests.included, num),
          meter("CPU time this month (ms)", m.workers_cpu_ms.used, m.workers_cpu_ms.included, num),
          meter("Storage writes this month", m.r2_class_a.used, m.r2_class_a.included, num),
          meter("Storage reads this month", m.r2_class_b.used, m.r2_class_b.included, num),
          line("Expected extra cost: $" + u.total_estimated_overage_usd.toFixed(2) + " (containers not counted) · resets in " + u.billing_period.days_left + " days"),
        );
      } else {
        rows.push(line("Monthly numbers unavailable: " + (u.analytics_error || "unknown error")));
      }
      stats.replaceChildren(...rows);
    } catch {
      stats.replaceChildren(line("Could not load the usage."));
    }
  }
  // The installed app has no reload button. Pages are never cached, so a reload loads the latest version.
  const upgrade = document.getElementById("upgrade");
  upgrade.hidden = !(navigator.standalone || matchMedia("(display-mode: standalone)").matches);
  upgrade.addEventListener("click", () => location.reload());
  const dialog = document.getElementById("token-dialog");
  const newToken = document.getElementById("new-token");
  const tokenNote = document.getElementById("token-note");
  document.getElementById("change-token").addEventListener("click", () => {
    newToken.value = tokenNote.textContent = "";
    dialog.showModal();
  });
  document.getElementById("login-token").addEventListener("click", () => document.getElementById("change-token").click());
  document.getElementById("login-qr-start").addEventListener("click", startLoginQr);
  document.getElementById("login-other").addEventListener("click", () => {
    if (!token()) {
      document.getElementById("change-token").click();
      return;
    }
    otherDialog.showModal();
    createOtherQr();
  });
  document.getElementById("other-new").addEventListener("click", createOtherQr);
  otherDialog.addEventListener("close", cancelOther);
  addEventListener("pagehide", cancelOther);
  document.getElementById("token-cancel").addEventListener("click", () => dialog.close());
  document.getElementById("token-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const save = document.getElementById("token-save");
    const value = newToken.value.trim();
    save.disabled = true;
    tokenNote.textContent = "Checking…";
    try {
      // The saved token stays until the new one is known to work.
      const res = await fetch("/api/health", { headers: { Authorization: "Bearer " + value } });
      if (res.status === 401) {
        tokenNote.textContent = "Wrong API token";
        return;
      }
      if (!res.ok) throw new Error();
      localStorage.setItem(KEY, value);
      newToken.value = "";
      dialog.close();
      reload();
    } catch {
      tokenNote.textContent = "Could not check the token. Try again.";
    } finally {
      save.disabled = false;
    }
  });

  // Hidden gesture: 5 quick taps on the cloud.
  let taps = 0;
  let lastTap = 0;
  document.getElementById("cloud").addEventListener("click", () => {
    const now = Date.now();
    taps = now - lastTap < 600 ? taps + 1 : 1;
    lastTap = now;
    if (taps === 5) {
      taps = 0;
      showUsage();
    }
  });

${CLIPBOARD_SCRIPT}
  // Also fires when the back button restores this page from memory.
  addEventListener("pageshow", () => showView(location.hash === "#clipboard" ? "clipboard" : "share"));
})();
`,
  });
}
