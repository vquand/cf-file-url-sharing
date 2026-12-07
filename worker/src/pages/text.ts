import { escapeHtml } from "../lib/headers";
import type { ItemRow } from "../types";
import { renderLayout } from "./layout";

export function renderTextPage(row: Pick<ItemRow, "expires_at" | "text_body">): string {
  return renderLayout({
    title: "Shared text",
    extraStyle: `
.card.text-card{max-width:760px;text-align:left;padding:18px 20px}
.bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.chip{font-size:.8rem;color:var(--muted);border:1px solid var(--border);padding:4px 10px;border-radius:999px}
.btn-accent{background:var(--accent);color:#0b1020}
.btn-accent:hover{filter:brightness(1.08)}
pre.body{
  margin:0;padding:14px;border-radius:12px;background:var(--bg);border:1px solid var(--border);
  font:inherit;font-size:1rem;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere;
  max-height:calc(100vh - 160px);overflow:auto;
}`,
    body: `<main class="card text-card">
  <div class="bar">
    <span class="chip" id="exp-chip" data-exp="${row.expires_at}">expires soon</span>
    <button class="btn btn-accent" id="copy-btn" type="button">Copy text</button>
  </div>
  <pre class="body" id="text-body">${escapeHtml(row.text_body ?? "")}</pre>
</main>`,
    script: `
(() => {
  const chip = document.getElementById("exp-chip");
  const exp = Number(chip.dataset.exp);
  function tick() {
    const ms = exp - Date.now();
    if (ms <= 0) { chip.textContent = "expired"; return; }
    const totalMin = Math.floor(ms / 60000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    chip.textContent = h > 0 ? "expires in " + h + "h " + m + "m" : "expires in " + Math.max(1, m) + "m";
  }
  tick();
  setInterval(tick, 30000);
  const btn = document.getElementById("copy-btn");
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById("text-body").textContent);
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Select and copy manually";
    }
    setTimeout(() => { btn.textContent = "Copy text"; }, 1800);
  });
})();
`,
  });
}
