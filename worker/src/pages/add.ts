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

export function renderAddPage(): string {
  return renderLayout({
    title: "Add video",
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
  <h1>Add video</h1>
  <p>Paste a YouTube or Facebook link.</p>
  <form id="form">
    <label>Link <input id="url" type="text" inputmode="url" autocomplete="off" autocapitalize="off" required></label>
    <label>Expires after
      <select id="ttl">
        <option value="2">2 hours</option><option value="12">12 hours</option>
        <option value="24" selected>24 hours</option><option value="48">48 hours</option>
      </select>
    </label>
    <label id="token-row">API token (saved on this device)
      <input id="token" type="password" autocomplete="current-password" required></label>
    <button class="btn btn-accent" id="go" type="submit">Get short link</button>
  </form>
  <p id="status" role="status"></p>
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
  async function poll(id) {
    $("go").disabled = true;
    status("Fetching the link…", "fetching");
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
      if (job && job.state === "error") {
        history.replaceState(null, "", location.pathname);
        return fail(job.error);
      }
      if (job && job.state === "done") {
        status("Ready", "done");
        $("short").textContent = $("short").href = job.short_url;
        $("result").hidden = false;
        $("go").disabled = false;
        $("url").value = "";
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  async function start() {
    if ($("go").disabled) return;
    // Share buttons often copy a caption together with the link.
    const url = ($("url").value.match(/https?:\\/\\/\\S+/) || [])[0];
    if (!url) return fail("No link found in the pasted text");
    $("go").disabled = true;
    $("result").hidden = true;
    status("Fetching the link…", "fetching");
    try {
      const job = await api("/downloads", {
        method: "POST",
        body: JSON.stringify({ url, ttl_hours: Number($("ttl").value) }),
      });
      // Keeps the job across a page reload.
      history.replaceState(null, "", "#" + job.id);
      await poll(job.id);
    } catch (err) {
      fail(err.message);
    }
  }
  $("form").addEventListener("submit", (e) => { e.preventDefault(); start(); });
  $("url").addEventListener("paste", () => setTimeout(() => { if ($("token").value) start(); }));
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
    if (location.hash.length === 9) poll(location.hash.slice(1));
    // Check the saved token now, so a rejected one shows the field before a link is pasted.
    else api("/health").catch((err) => { if (err.fatal) fail(err.message); });
  }
})();
`,
  });
}
