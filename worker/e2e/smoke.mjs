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
    await page.getByRole("link", { name: label }).click();
    await page.waitForSelector("#go");
    await act();
    await page.waitForSelector("#result:not([hidden]), #status.err", { timeout: CONTAINERS ? 90000 : 20000 });
    assert.equal(await page.textContent("#status"), "Ready");
    await page.waitForFunction(() => document.getElementById("qr").naturalWidth > 0);
    assert.match(await page.getAttribute("#qr", "src"), /^data:image\/png;base64,/);
    return page.getAttribute("#short", "href");
  };
  await share("Paste text or URL", async () => {
    await page.fill("#text", "https://example.com/from-phone");
    await page.click("#go");
  });
  const rawQr = await page.getAttribute("#qr", "src");
  assert.equal(await page.getAttribute('#qr-switch [data-qr="raw"]', "aria-pressed"), "true");
  await page.click('#qr-switch [data-qr="short"]');
  await page.waitForFunction((prev) => document.getElementById("qr").getAttribute("src") !== prev, rawQr);
  assert.equal(await page.getAttribute('#qr-switch [data-qr="short"]', "aria-pressed"), "true");
  await page.click('#qr-switch [data-qr="raw"]');
  await page.waitForFunction((prev) => document.getElementById("qr").getAttribute("src") === prev, rawQr);
  const textUrl = await share("Paste text or URL", async () => {
    await page.fill("#text", "hello from the phone\nsecond line");
    await page.click("#go");
  });
  await page.goto(textUrl);
  assert.match(await page.textContent("#text-body"), /hello from the phone\nsecond line/);

  // Containers are off in local dev, so the fetch fails and the page offers to shorten the link.
  if (!CONTAINERS) await share("Facebook, YouTube or TikTok video", async () => {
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
  // A long list scrolls inside the card.
  assert(await page.evaluate(() => { const l = document.querySelector("#list"); l.scrollTop = 1e4; return l.scrollTop > 0; }));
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
  // Clipboard: add, copy, hold menu, share a copy, swipe to remove.
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 780 },
    colorScheme: process.env.DARK ? "dark" : "light",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const clip = await ctx.newPage();
  clip.on("pageerror", (e) => errors.push(`clipboard: ${e.message}`));
  await clip.addInitScript((t) => localStorage.setItem("cfshare_token", t), TOKEN);
  const shot = async (name) => {
    if (process.env.SHOT_DIR) await clip.screenshot({ path: `${process.env.SHOT_DIR}/clip-${name}.png` });
  };
  await clip.goto(`${BASE}/#clipboard`);
  const add = async (fill) => {
    await clip.click("#clip-add");
    await fill();
    await clip.waitForFunction(() => !document.querySelector("#clip-dialog").open);
  };
  for (const text of ["Buy milk\nand eggs", "https://example.com/clip"]) {
    await add(async () => { await clip.fill("#clip-text", text); await clip.click("#clip-save"); });
  }
  const beach = await clip.evaluate(async () => {
    const c = Object.assign(document.createElement("canvas"), { width: 300, height: 200 });
    const g = c.getContext("2d");
    g.fillStyle = "#4dabf7";
    g.fillRect(0, 0, 300, 200);
    return c.toDataURL("image/jpeg").split(",")[1];
  });
  await add(() => clip.setInputFiles("#clip-files", [
    { name: "beach.jpg", mimeType: "image/jpeg", buffer: Buffer.from(beach, "base64") },
    { name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(3_000_000, 1) },
  ]));
  const card = (text) => clip.locator(".clip", { hasText: text });
  await clip.waitForSelector(".clip img");
  assert.equal(await clip.locator(".clip").count(), 4);
  await shot("list");

  await card("Buy milk").locator(".entry").click();
  await clip.waitForSelector(".clip.copied");
  assert.equal(await clip.evaluate(() => navigator.clipboard.readText()), "Buy milk\nand eggs");
  await shot("copied");
  await card("beach.jpg").locator(".entry").click();
  await card("beach.jpg").locator("small", { hasText: "Copied" }).waitFor();
  assert.deepEqual(await clip.evaluate(async () => (await navigator.clipboard.read())[0].types), ["image/png"]);

  const cdp = await ctx.newCDPSession(clip);
  const net = (downloadThroughput) => cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput, uploadThroughput: -1 });
  await cdp.send("Network.enable");
  await net(1_500_000);
  const download = clip.waitForEvent("download");
  await card("report.pdf").locator(".entry").click();
  await clip.waitForFunction(() => Number(document.querySelector(".filling")?.style.getPropertyValue("--p")) > 0.4);
  await clip.waitForTimeout(300);
  await shot("water");
  assert.equal((await download).suggestedFilename(), "report.pdf");
  await net(-1);

  // Holding opens the menu and does not copy.
  const hold = async (text) => {
    await card(text).locator(".entry").hover();
    await clip.mouse.down();
    await clip.waitForSelector("#clip-menu[open]");
    await clip.mouse.up();
  };
  await hold("report.pdf");
  assert.equal(await clip.locator("#menu-share").isVisible(), false);
  await clip.evaluate(() => { document.querySelector("#menu-share").hidden = false; });
  await shot("menu");
  await clip.click("#menu-link");
  await clip.waitForSelector("#menu-result:not([hidden])");
  await shot("shared");
  const copyUrl = await clip.locator("#menu-url").getAttribute("href");
  assert.equal((await fetch(copyUrl.replace(/\/([^/]+)$/, "/m/$1"))).headers.get("content-type"), "application/octet-stream");
  await clip.click("#menu-close");

  await clip.route("**/api/clips/*/file", (r) => r.abort());
  await clip.reload();
  await card("report.pdf").locator(".entry").click();
  await clip.waitForSelector(".clip.failed");
  await shot("failed");
  await clip.unroute("**/api/clips/*/file");

  await clip.click("#clip-edit");
  assert.equal((await clip.locator("#clip-edit").textContent()).trim(), "Done");
  const drag = async (text, dx) => {
    const box = await card(text).locator(".entry").boundingBox();
    await clip.mouse.move(box.x + 200, box.y + 20);
    await clip.mouse.down();
    await clip.mouse.move(box.x + 200 + dx, box.y + 20, { steps: 6 });
    if (dx < -100) await shot("swipe");
    await clip.mouse.up();
  };
  await drag("Buy milk", -40);
  await clip.waitForTimeout(400);
  assert.equal(await clip.locator(".clip").count(), 4);
  const gone = clip.waitForResponse((r) => r.request().method() === "DELETE");
  await drag("Buy milk", -170);
  assert.equal((await gone).status(), 200);
  await clip.click("#clip-edit");
  await hold("beach.jpg");
  await clip.click("#menu-remove");
  await clip.waitForFunction(() => document.querySelectorAll(".clip").length === 2);
  // The clipboard still holds the copied photo. Ctrl+V in the text box and the button both add it.
  await add(() => clip.press("#clip-text", "Control+V"));
  await clip.waitForFunction(() => document.querySelectorAll(".clip").length === 3);
  await add(() => clip.click("#clip-paste"));
  await clip.waitForFunction(() => document.querySelectorAll(".clip").length === 4);
  // The shared copy outlives its clipboard entry and shows in the Share view.
  await clip.click('#views [data-view="share"]');
  await clip.locator("#list li", { hasText: "report.pdf" }).waitFor();
  await shot("share-view");
  assert.deepEqual(errors, []);
  await ctx.close();
} finally {
  await browser.close();
}
