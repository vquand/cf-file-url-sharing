import { escapeHtml } from "../lib/headers";
import { isMedia } from "../routes/videos";
import type { ItemRow } from "../types";

export function renderPlayerPage(row: Pick<ItemRow, "id" | "expires_at" | "has_thumb" | "mime" | "filename" | "target_url">, origin: string): string {
  const id = escapeHtml(row.id);
  const isFile = !isMedia(row.mime);
  const isPhoto = !isFile && (row.mime?.startsWith("image/") ?? false);
  const label = isFile ? "Shared file" : isPhoto ? "Shared photo" : "Shared video";
  const posterAttr = row.has_thumb === 1 ? ` poster="/t/${id}"` : "";
  // Only a video fetched from a public site shows its title; an uploaded file name stays private.
  const title = escapeHtml(
    row.target_url && row.filename
      ? Array.from(row.filename.replace(/\.mp4$/i, "")).slice(0, 100).join("")
      : label,
  );
  // Chat apps need an absolute image URL.
  const previewTags =
    row.has_thumb === 1
      ? `
<meta property="og:title" content="${title}">
<meta property="og:type" content="website">
<meta property="og:url" content="${escapeHtml(origin)}/${id}">
<meta property="og:image" content="${escapeHtml(origin)}/t/${id}">
<meta property="og:image:type" content="image/jpeg">
<meta name="twitter:card" content="summary_large_image">`
      : "";
  const mime = escapeHtml(row.mime ?? "video/mp4");

  const media = isFile
    ? "<p>Press Download to get this file.</p>"
    : isPhoto
    ? `<img src="/m/${id}" alt="Shared photo">`
    : `<video controls playsinline preload="metadata"${posterAttr}>
    <source src="/m/${id}" type="${mime}">
  </video>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${label}</title>${previewTags}
<style>
:root{
  --bg:#0b0e15;--panel:#131823;--border:#232b3e;--fg:#eef2ff;--muted:#93a0bd;--accent:#7c9cff;
}
*{box-sizing:border-box}
html,body{height:100%;margin:0;background:var(--bg);color:var(--fg);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
body{display:flex;flex-direction:column}
header{
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  padding:12px 18px;background:var(--panel);border-bottom:1px solid var(--border);
  flex-wrap:wrap;
}
.title{display:flex;align-items:center;gap:10px;font-weight:600;font-size:.95rem}
.dot{width:9px;height:9px;border-radius:50%;background:var(--accent);display:inline-block}
.right{display:flex;align-items:center;gap:10px}
.chip{
  font-size:.82rem;color:var(--muted);background:rgba(124,156,255,.12);
  border:1px solid rgba(124,156,255,.28);padding:5px 11px;border-radius:999px;
}
.btn{
  display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:9px;
  background:var(--accent);color:#0b1020;font-weight:600;font-size:.86rem;text-decoration:none;
}
.btn:hover{filter:brightness(1.08)}
main{
  flex:1;display:flex;align-items:center;justify-content:center;padding:12px;min-height:0;
}
video{
  max-width:100%;max-height:100%;width:100%;height:auto;max-height:calc(100vh - 84px);
  border-radius:12px;background:#000;outline:none;
}
img{max-width:100%;max-height:calc(100vh - 84px);border-radius:12px}
</style>
</head>
<body>
<header>
  <div class="title"><span class="dot"></span><span>${label}</span></div>
  <div class="right">
    <span class="chip" id="exp-chip" data-exp="${row.expires_at}">expires soon</span>
    <a class="btn" href="/m/${id}?dl=1">Download</a>
  </div>
</header>
<main>
  ${media}
</main>
<script>
(() => {
  const chip = document.getElementById("exp-chip");
  const exp = Number(chip.dataset.exp);
  function tick() {
    const ms = exp - Date.now();
    if (ms <= 0) {
      chip.textContent = "expired";
      return;
    }
    const totalMin = Math.floor(ms / 60000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    chip.textContent = h > 0 ? "expires in " + h + "h " + m + "m" : "expires in " + Math.max(1, m) + "m";
  }
  tick();
  setInterval(tick, 30000);
})();
</script>
</body>
</html>`;
}
