import { escapeHtml } from "../lib/headers";
import { pairCheck } from "../lib/pair";
import { renderLayout } from "./layout";

export function renderPairPage(code: string): string {
  const check = code ? pairCheck(code) : "";
  return renderLayout({
    title: "Pair device",
    extraStyle: `
#pair-approve[hidden],#pair-claim[hidden],#pair-approve-btn[hidden],#pair-check[hidden]{display:none!important}
#pair-check{font-size:1.05rem;margin:12px 0 0}
#pair-check strong{font-size:1.35rem;letter-spacing:.12em}
#pair-actions{display:grid;gap:10px;margin-top:16px}
#pair-status{margin-top:14px;overflow-wrap:anywhere}
`,
    body: `<main class="card">
  <h1>Log in another device</h1>
  <div id="pair-claim" hidden>
    <p class="pair-copy">Logging you in…</p>
    <p id="claim-status" role="status"></p>
  </div>
  <div id="pair-approve" hidden>
    <p class="pair-copy">Only approve if you just scanned a QR code shown on the device you want to log in, and the check code matches.</p>
    ${check ? `<p id="pair-check" hidden>Check code on the other device: <strong>${escapeHtml(check)}</strong></p>` : ""}
    <div id="pair-actions">
      <button class="btn btn-accent" id="pair-approve-btn" type="button">Approve login</button>
      <a class="btn btn-ghost" href="/">Cancel</a>
    </div>
    <p id="pair-status" role="status"></p>
  </div>
</main>`,
    script: `(() => {
  const params = new URLSearchParams(location.search);
  const code = params.get("code") || "";
  // The secret stays in the URL fragment, which browsers never send to the server.
  const secret = new URLSearchParams(location.hash.slice(1)).get("secret");
  const KEY = "cfshare_token";
  const claim = document.getElementById("pair-claim");
  const approve = document.getElementById("pair-approve");
  const claimStatus = document.getElementById("claim-status");
  const status = document.getElementById("pair-status");
  const approveBtn = document.getElementById("pair-approve-btn");
  const check = document.getElementById("pair-check");

  async function fetchStatus() {
    const res = await fetch("/api/pair/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, secret }),
    });
    return res.json();
  }

  if (!code) {
    approve.hidden = false;
    approveBtn.hidden = true;
    status.textContent = "This login link is missing its code. Show a new QR code and scan it again.";
    return;
  }

  if (secret) {
    claim.hidden = false;
    document.querySelector(".pair-copy").textContent = "Logging you in…";
    (async () => {
      const deadline = Date.now() + 150000;
      for (;;) {
        try {
          const data = await fetchStatus();
          if (data.state === "approved" && data.token) {
            localStorage.setItem(KEY, data.token);
            location.replace("/");
            return;
          }
          if (data.state !== "pending") break;
        } catch {}
        if (Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
      claimStatus.textContent = "This QR code expired. Show a new code on the logged-in device.";
    })();
    return;
  }

  approve.hidden = false;
  if (check) check.hidden = false;
  const token = localStorage.getItem(KEY);
  if (!token) {
    approveBtn.hidden = true;
    status.textContent = "Open this link in the browser where you are already logged in, then scan the QR code again.";
    return;
  }
  approveBtn.addEventListener("click", async () => {
    approveBtn.disabled = true;
    status.textContent = "Approving…";
    try {
      const res = await fetch("/api/pair/approve", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      if (res.ok) {
        approveBtn.hidden = true;
        status.textContent = "Approved. The other device is now logged in. You can close this page.";
        return;
      }
      if (res.status === 401) {
        status.textContent = "Your saved API token was rejected. Log in on this browser again, then scan a new code.";
        return;
      }
      status.textContent = "This QR code expired. Show a new code on the other device.";
    } catch {
      status.textContent = "Could not approve it. Check your connection and try again.";
      approveBtn.disabled = false;
    }
  });
})();`,
  });
}
