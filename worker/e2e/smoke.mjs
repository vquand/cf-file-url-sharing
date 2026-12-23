// Browser smoke test: seeds a link + video through the API, then checks the public pages in Chrome.
// Needs: wrangler dev running (BASE_URL), API_TOKEN, MP4_PATH, and Chrome (CHROME_PATH or system chrome).
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const TOKEN = process.env.API_TOKEN;
const MP4 = process.env.MP4_PATH;
const CONTAINERS = process.env.CONTAINERS === "1";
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
  body: JSON.stringify({ parts: [{ partNumber: 1, etag: part.etag }], stripped: true }),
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

  // Owner pages: pick each kind of share from the Add menu.
  await page.goto(BASE);
  const enterToken = async (value) => {
    await page.fill("#new-token", value);
    await page.click("#token-save");
  };
  const savedToken = () => page.evaluate(() => localStorage.getItem("cfshare_token"));
  await page.click("#change-token");
  await enterToken(TOKEN);
  await page.waitForSelector("#token-dialog", { state: "hidden" });
  await page.waitForSelector("#list li");
  await page.click("#change-token");
  await enterToken("wrong");
  await page.waitForFunction(() => document.querySelector("#token-note").textContent === "Wrong API token");
  assert.equal(await savedToken(), TOKEN);
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/token.png` });
  await page.click("#token-cancel");
  // Only the installed app shows the Upgrade button, because browsers have their own reload.
  assert.equal(await page.isVisible("#upgrade"), false);
  const app = await browser.newPage({ viewport: { width: 390, height: 780 } });
  await app.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await app.goto(BASE);
  await app.evaluate((t) => localStorage.setItem("cfshare_token", t), TOKEN);
  if (process.env.SHOT_DIR) await app.screenshot({ path: `${process.env.SHOT_DIR}/app.png` });
  await app.evaluate(() => { window.beforeUpgrade = true; });
  await app.click("#upgrade");
  await app.waitForFunction(() => !window.beforeUpgrade && document.querySelector("#list li"));
  await app.close();
  const share = async (label, act) => {
    await page.goto(BASE);
    await page.click("#add summary");
    await page.click(`text=${label}`);
    await page.waitForSelector("#go");
    await act();
    await page.waitForSelector("#result:not([hidden]), #status.err", { timeout: CONTAINERS ? 90000 : 20000 });
    assert.equal(await page.textContent("#status"), "Ready");
    return page.getAttribute("#short", "href");
  };
  await share("Shorten a URL", async () => {
    await page.fill("#url", "https://example.com/from-phone");
    await page.click("#go");
  });

  // Containers are off in local dev, so the fetch fails and the page offers to shorten the link.
  if (!CONTAINERS) await share("YouTube or Facebook video", async () => {
    await page.fill("#url", "https://www.youtube.com/shorts/blocked");
    await page.click("#go");
    await page.click("#shorten", { timeout: 20000 });
    await page.waitForSelector("#result:not([hidden])");
    assert.equal(await page.isVisible("#shorten"), false);
  });

  // A photo with an Exif block, as phones write it, and no image type, as some send it:
  // the block must not reach the shared file.
  const jpeg = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 5000;
      c.height = 100;
      return c.toDataURL("image/jpeg").split(",")[1];
    }),
    "base64",
  );
  const exif = Buffer.from("\xff\xe1\x00\x13Exif\0\0GPS-SECRET!", "latin1");
  const photo = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
  const photoUrl = await share("Video or photo", () =>
    page.setInputFiles("#file", { name: "IMG_1.jpeg", mimeType: "application/octet-stream", buffer: photo }));
  const stored = Buffer.from(await (await fetch(photoUrl.replace(/\/(\w+)$/, "/m/$1"))).arrayBuffer());
  assert.equal(stored.includes("GPS-SECRET"), false);
  await page.goto(photoUrl);
  await page.waitForFunction(() => document.querySelector("img")?.naturalWidth === 4096);

  // The container removes the metadata of phone videos and GIFs. It is off in local dev, unless CONTAINERS=1.
  if (CONTAINERS) {
    assert(bytes.includes("SECRET"), "MP4_PATH needs a tag that contains SECRET");
    const videoUrl = await share("Video or photo", () => page.setInputFiles("#file", MP4));
    const cleaned = Buffer.from(await (await fetch(videoUrl.replace(/\/(\w+)$/, "/m/$1"))).arrayBuffer());
    assert.equal(cleaned.includes("SECRET") || cleaned.includes("+10.7769"), false);
    await page.goto(videoUrl);
    await page.waitForSelector("video[poster]");
    await page.waitForFunction(() => document.querySelector("video").duration > 2);

    const gif = Buffer.from("R0lGODlhAQABAIAAAP///wAAACH+BlNFQ1JFVAAsAAAAAAEAAQAAAgJEAQA7", "base64");
    assert(gif.includes("SECRET"));
    const gifUrl = await share("Video or photo", () =>
      page.setInputFiles("#file", { name: "a.gif", mimeType: "image/gif", buffer: gif }));
    const cleanGif = Buffer.from(await (await fetch(gifUrl.replace(/\/(\w+)$/, "/m/$1"))).arrayBuffer());
    assert.equal(cleanGif.subarray(0, 4).toString(), "GIF8");
    assert.equal(cleanGif.includes("SECRET"), false);
  } else {
    await page.goto(`${BASE}/add?share=upload`);
    await page.setInputFiles("#file", MP4);
    await page.waitForFunction(() => document.querySelector("#status").textContent === "Containers are not enabled");
    assert.equal(await page.isVisible("#shorten"), false);
  }

  await page.goto(BASE);
  await page.waitForSelector("#list li");
  assert.match(await page.textContent("#list"), /IMG_1\.jpg[\s\S]*from-phone/);
  // A page taller than the screen must still scroll to its top.
  await page.setViewportSize({ width: 390, height: 300 });
  assert((await page.evaluate(() => document.querySelector(".card").getBoundingClientRect().top)) >= 0);
  if (process.env.SHOT_DIR) {
    await page.setViewportSize({ width: 390, height: 780 });
    await page.click("#add summary");
    await page.screenshot({ path: `${process.env.SHOT_DIR}/home.png` });
    await page.goto(`${BASE}/add?share=upload`);
    await page.screenshot({ path: `${process.env.SHOT_DIR}/upload.png` });
  }

  assert.deepEqual(errors, []);
  console.log("browser smoke: ok");
} finally {
  await browser.close();
}
