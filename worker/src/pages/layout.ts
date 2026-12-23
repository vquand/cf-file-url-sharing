import { escapeHtml } from "../lib/headers";

// Only the owner's pages: visitors of a shared link should not be offered the app.
const APP_HEAD = `<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<meta name="apple-mobile-web-app-title" content="cfshare">
<meta name="theme-color" content="#ff6b4a">`;

export function renderLayout(opts: {
  title: string;
  body: string;
  extraStyle?: string;
  script?: string;
  installable?: boolean;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(opts.title)}</title>
${opts.installable ? APP_HEAD : ""}
<style>
:root{
  --bg:#f5f7fc;--card:#ffffff;--border:#e2e8f5;--fg:#171c2b;--muted:#64708a;
  --accent:#7c9cff;--cloud:#ffffff;--stroke:#2c3550;--blush:#ff8ea6;
  --danger:#e5484d;--danger-bg:rgba(229,72,77,.12);--warn:#f59e0b;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#0d1017;--card:#151a26;--border:#242c3f;--fg:#eef2ff;--muted:#93a0bd;
    --accent:#7c9cff;--cloud:#eef2ff;--stroke:#1e2638;--blush:#ff7a99;
    --danger:#ff5d63;--danger-bg:rgba(255,93,99,.14);--warn:#fbbf24;
  }
}
*{box-sizing:border-box}
html{height:100%}
body{
  margin:0;min-height:100%;
  font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans","Noto Sans CJK SC","Noto Sans CJK JP","Noto Sans CJK KR","PingFang SC","Hiragino Sans","Microsoft YaHei","Yu Gothic","Malgun Gothic",sans-serif;
  background:var(--bg);color:var(--fg);
  display:flex;align-items:center;justify-content:center;padding:20px;line-height:1.5;
}
.card{
  width:100%;max-width:480px;background:var(--card);border:1px solid var(--border);
  border-radius:18px;padding:28px 24px;text-align:center;
  box-shadow:0 18px 50px rgba(0,0,0,.12);
}
h1{font-size:1.3rem;margin:8px 0 6px;font-weight:700}
p{margin:6px 0;color:var(--muted);font-size:.95rem}
.nimbus{display:block;margin:0 auto 6px}
.cloud-body{animation:bounce 1.4s ease-in-out infinite}
.anim-float{animation:floaty 2.2s ease-in-out infinite}
@keyframes bounce{0%,100%{transform:translateY(0)}50%{transform:translateY(-8px)}}
@keyframes floaty{0%,100%{transform:translateY(0);opacity:.5}50%{transform:translateY(-6px);opacity:1}}
@media (prefers-reduced-motion:reduce){.cloud-body,.anim-float{animation:none}}
.btn{
  display:inline-flex;align-items:center;justify-content:center;gap:8px;
  padding:10px 18px;border-radius:10px;border:1px solid transparent;
  font-weight:600;font-size:.92rem;cursor:pointer;text-decoration:none;
}
.btn-danger{background:var(--danger);color:#fff}
.btn-danger:hover{filter:brightness(1.08)}
.btn-ghost{background:transparent;border-color:var(--border);color:var(--fg)}
.pill{
  display:inline-block;padding:3px 10px;border-radius:999px;font-size:.78rem;
  font-weight:600;background:var(--danger-bg);color:var(--danger);
}
${opts.extraStyle ?? ""}
</style>
</head>
<body>
${opts.body}
${opts.script ? `<script>${opts.script}</script>` : ""}
</body>
</html>`;
}
