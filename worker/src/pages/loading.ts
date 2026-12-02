import { escapeHtml } from "../lib/headers";
import { renderLayout } from "./layout";
import { nimbusSvg } from "./nimbus";

export function renderLoadingPage(id: string, fallbackTargetUrl: string | null): string {
  const safeId = escapeHtml(id);
  const noscriptUrl = fallbackTargetUrl ? escapeHtml(fallbackTargetUrl) : "";

  const extraStyle = `
.card{max-width:540px}
.warn-card{text-align:left;border-color:rgba(229,72,77,.45)}
.warn-head{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.meta{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;font-size:.86rem;margin:12px 0;padding:12px;border-radius:12px;background:rgba(127,140,170,.08)}
.meta dt{color:var(--muted);font-weight:600}
.meta dd{margin:0;word-break:break-word}
.plain-url{display:block;padding:10px 12px;border-radius:10px;background:rgba(127,140,170,.1);font-family:ui-monospace,monospace;font-size:.82rem;word-break:break-all;user-select:all;margin:10px 0 14px;color:var(--fg)}
.shot{width:100%;border-radius:10px;border:1px solid var(--border);margin:10px 0;max-height:240px;object-fit:cover;display:none}
.actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:14px}
.hidden{display:none}
`;

  const body = `<main class="card" id="card">
  <div id="loading-view">
    ${nimbusSvg("loading")}
    <h1>Taking you there…</h1>
    <p id="status-msg">Checking destination safety</p>
    <noscript>
      <p style="margin-top:14px;color:var(--warn)">JavaScript is required to run the safety check before redirecting.</p>
      ${noscriptUrl ? `<code class="plain-url">${noscriptUrl}</code>` : ""}
    </noscript>
  </div>
  <div id="warn-view" class="hidden warn-card">
    <div style="text-align:center">${nimbusSvg("shield")}</div>
    <div class="warn-head">
      <span class="pill" id="w-verdict">Warning</span>
      <span style="font-size:.85rem;color:var(--muted)" id="w-source"></span>
    </div>
    <h1 style="margin-top:0">Destination flagged as unsafe</h1>
    <p id="w-msg">This destination triggered a Cloudflare safety check. Do not proceed unless you trust it.</p>
    <dl class="meta" id="w-meta"></dl>
    <img id="w-shot" class="shot" alt="URL scanner screenshot">
    <div style="font-size:.8rem;color:var(--muted)">Target URL (not clickable):</div>
    <code class="plain-url" id="w-url"></code>
    <div class="actions">
      <button type="button" class="btn btn-danger" id="w-proceed">Proceed anyway</button>
      <a class="btn btn-ghost hidden" id="w-radar" target="_blank" rel="noopener noreferrer">Full report on Cloudflare Radar</a>
    </div>
  </div>
  <div id="expired-link-view" class="hidden">${nimbusSvg("sleepy-chain")}<h1>This link took a nap forever</h1><p>This short link has expired and its destination was cleared.</p></div>
  <div id="expired-video-view" class="hidden">${nimbusSvg("melted-reel")}<h1>This video expired</h1><p>The temporary video has been removed and is no longer available.</p></div>
  <div id="notfound-view" class="hidden">${nimbusSvg("magnifier")}<h1>Nothing here</h1><p>This short link doesn't exist or was removed long ago.</p></div>
</main>`;

  const script = `(() => {
  const id = ${JSON.stringify(safeId)};
  const card = document.getElementById("card");
  const loadingView = document.getElementById("loading-view");
  const statusMsg = document.getElementById("status-msg");
  const slowTimer = setTimeout(() => {
    statusMsg.textContent = "Slow connection, still trying…";
  }, 4000);

  function showOnly(viewId) {
    clearTimeout(slowTimer);
    loadingView.classList.add("hidden");
    document.getElementById(viewId).classList.remove("hidden");
  }

  function addMeta(dl, label, val) {
    if (!val) return;
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = val;
    dl.appendChild(dt);
    dl.appendChild(dd);
  }

  function showWarning(url, report) {
    card.classList.add("warn-card");
    showOnly("warn-view");
    const r = report || {};
    document.getElementById("w-verdict").textContent = (r.verdict || "malicious").toUpperCase();
    document.getElementById("w-source").textContent = r.source === "dns" ? "1.1.1.1 Security DNS" : "Cloudflare URL Scanner";
    if (r.message) document.getElementById("w-msg").textContent = r.message;
    const dl = document.getElementById("w-meta");
    dl.textContent = "";
    const cats = [].concat(r.categories || [], r.phishing || []).filter(Boolean);
    addMeta(dl, "Categories", cats.length ? cats.join(", ") : null);
    addMeta(dl, "Domain", r.domain);
    addMeta(dl, "IP", r.ip);
    addMeta(dl, "Country", r.country);
    addMeta(dl, "Page title", r.page_title);
    if (!dl.children.length) dl.classList.add("hidden");
    if (r.has_screenshot) {
      const img = document.getElementById("w-shot");
      img.src = "/s/" + encodeURIComponent(id) + "/shot";
      img.style.display = "block";
    }
    if (r.radar_url && /^https:\\/\\/radar\\.cloudflare\\.com\\//.test(r.radar_url)) {
      const a = document.getElementById("w-radar");
      a.href = r.radar_url;
      a.classList.remove("hidden");
    }
    document.getElementById("w-url").textContent = url;
    document.getElementById("w-proceed").addEventListener("click", () => {
      location.href = url;
    });
  }

  async function resolveAttempt() {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch("/api/resolve/" + encodeURIComponent(id), {
        signal: ctrl.signal,
        cache: "no-store",
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  async function run() {
    const delays = [500, 1500, 3000];
    let lastErr = null;
    for (let i = 0; i <= delays.length; i++) {
      try {
        const data = await resolveAttempt();
        if (data.state === "ok") {
          clearTimeout(slowTimer);
          location.replace(data.url);
          return;
        }
        if (data.state === "warn") {
          showWarning(data.url, data.report);
          return;
        }
        if (data.state === "expired") {
          showOnly(data.kind === "video" ? "expired-video-view" : "expired-link-view");
          return;
        }
        showOnly("notfound-view");
        return;
      } catch (err) {
        lastErr = err;
        if (i < delays.length) {
          await new Promise((r) => setTimeout(r, delays[i]));
        }
      }
    }
    clearTimeout(slowTimer);
    statusMsg.textContent = "Connection failed (" + (lastErr && lastErr.message ? lastErr.message : "network error") + "). Please reload.";
  }

  run();
})();`;

  return renderLayout({
    title: "Redirecting…",
    body,
    extraStyle,
    script,
  });
}
