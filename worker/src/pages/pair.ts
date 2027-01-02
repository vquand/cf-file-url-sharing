import { renderLayout } from "./layout";

export function renderPairPage(): string {
  return renderLayout({
    title: "Pair device",
    extraStyle: `
#pair-approve[hidden],#pair-claim[hidden],#pair-approve-btn[hidden]{display:none!important}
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
    <p class="pair-copy">Only approve if you just scanned a QR code shown on the device you want to log in.</p>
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
  const secret = params.get("secret");
  const KEY = "cfshare_token";
  const claim = document.getElementById("pair-claim");
  const approve = document.getElementById("pair-approve");
  const claimStatus = document.getElementById("claim-status");
  const status = document.getElementById("pair-status");
  const approveBtn = document.getElementById("pair-approve-btn");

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
      for (let i = 0; i < 40; i++) {
        try {
          const res = await fetch("/api/pair/status?code=" + encodeURIComponent(code) + "&secret=" + encodeURIComponent(secret));
          const data = await res.json();
          if (data.state === "approved" && data.token) {
            localStorage.setItem(KEY, data.token);
            location.replace("/");
            return;
          }
          if (data.state !== "pending") break;
        } catch {}
        await new Promise((r) => setTimeout(r, 1500));
      }
      claimStatus.textContent = "This QR code expired. Show a new code on the logged-in device.";
    })();
    return;
  }

  approve.hidden = false;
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
