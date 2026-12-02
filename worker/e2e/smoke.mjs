// Browser smoke test: seeds a link + video through the API, then checks the public pages in Chrome.
// Needs: wrangler dev running (BASE_URL), API_TOKEN, MP4_PATH, and Chrome (CHROME_PATH or system chrome).
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const TOKEN = process.env.API_TOKEN;
const MP4 = process.env.MP4_PATH;
assert(TOKEN && MP4, "API_TOKEN and MP4_PATH are required");

const api = async (path, init = {}) => {
  const res = await fetch(`${BASE}/api${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...init.headers },
  });
  if (!res.ok) assert.fail(`${path} -> ${res.status} ${await res.text()}`);
  return res.json();
};

const link = await api("/links", { method: "POST", body: JSON.stringify({ url: "https://example.com/", ttl_hours: 2 }) });

const bytes = readFileSync(MP4);
const init = await api("/videos", {
  method: "POST",
  body: JSON.stringify({ filename: "smoke.mp4", size: bytes.length, mime: "video/mp4", ttl_hours: 2, duration_s: 2 }),
});
const part = await api(`/videos/${init.id}/parts/1`, {
  method: "PUT",
  headers: { "content-type": "application/octet-stream" },
  body: bytes,
});
await api(`/videos/${init.id}/complete`, {
  method: "POST",
  body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.etag }] }),
});

// Range handling uses the stored size.
const r206 = await fetch(`${BASE}/m/${init.id}`, { headers: { Range: "bytes=0-99" } });
assert.equal(r206.status, 206);
const r416 = await fetch(`${BASE}/m/${init.id}`, { headers: { Range: `bytes=${bytes.length + 10}-` } });
assert.equal(r416.status, 416);

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  channel: process.env.CHROME_PATH ? undefined : "chrome",
  headless: true,
});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(`${BASE}/${init.id}`);
  await page.waitForSelector("video");
  await page.waitForFunction(() => document.querySelector("video").readyState >= 1, null, { timeout: 10000 });
  const v = await page.evaluate(() => {
    const el = document.querySelector("video");
    return { duration: el.duration, error: el.error?.code ?? null };
  });
  assert.equal(v.error, null);
  assert(v.duration > 1, `unexpected duration ${v.duration}`);

  await page.goto(`${BASE}/${link.id}`, { waitUntil: "commit" });
  await page.waitForURL("https://example.com/**", { timeout: 10000 });

  const nf = await page.goto(`${BASE}/NoSuch12`);
  assert.equal(nf.status(), 404);

  assert.deepEqual(errors, []);
  console.log("browser smoke: ok");
} finally {
  await browser.close();
}
