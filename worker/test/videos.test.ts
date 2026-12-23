import { runDurableObjectAlarm, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

const AUTH = { Authorization: "Bearer test-owner-token-1234567890" };

describe("M2 Video multipart & streaming", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM items;");
  });

  it("rejects video larger than MAX_UPLOAD_BYTES with 413 and unsupported formats with 400", async () => {
    const big = await SELF.fetch("http://example.com/api/videos", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "huge.mp4",
        size: 600_000_000,
        mime: "video/mp4",
        ttl_hours: 24,
      }),
    });
    expect(big.status).toBe(413);

    const badFmt = await SELF.fetch("http://example.com/api/videos", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "malware.html",
        size: 1024,
        mime: "text/html",
        ttl_hours: 24,
      }),
    });
    expect(badFmt.status).toBe(400);
  });

  it("runs multipart upload (5 MiB + small part), serves player, 200/206 Range, generic download, and thumb", async () => {
    const part1Size = 5 * 1024 * 1024;
    const part2Size = 1024;
    const totalSize = part1Size + part2Size;

    const p1 = new Uint8Array(part1Size);
    for (let i = 0; i < 256; i++) p1[i] = i;
    const p2 = new Uint8Array(part2Size).fill(0xab);

    const initRes = await SELF.fetch("http://example.com/api/videos", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "private-family-holiday.mkv",
        size: totalSize,
        mime: "video/x-matroska",
        ttl_hours: 48,
        duration_s: 12.5,
      }),
    });
    expect(initRes.status).toBe(201);
    const { id, part_size } = (await initRes.json()) as { id: string; part_size: number };
    expect(part_size).toBe(52_428_800);

    // While uploading, public GET /:id and /m/:id return 404
    expect((await SELF.fetch(`http://example.com/${id}`)).status).toBe(404);
    expect((await SELF.fetch(`http://example.com/m/${id}`)).status).toBe(404);

    const up1 = await SELF.fetch(`http://example.com/api/videos/${id}/parts/1`, {
      method: "PUT",
      headers: AUTH,
      body: p1,
    });
    expect(up1.status).toBe(200);
    const r1 = (await up1.json()) as { part_number: number; etag: string };

    const up2 = await SELF.fetch(`http://example.com/api/videos/${id}/parts/2`, {
      method: "PUT",
      headers: AUTH,
      body: p2,
    });
    expect(up2.status).toBe(200);
    const r2 = (await up2.json()) as { part_number: number; etag: string };

    const comp = await SELF.fetch(`http://example.com/api/videos/${id}/complete`, {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({
        parts: [
          { partNumber: r1.part_number, etag: r1.etag },
          { partNumber: r2.part_number, etag: r2.etag },
        ],
        stripped: true,
      }),
    });
    expect(comp.status).toBe(200);

    // Upload thumbnail
    const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const thumbPut = await SELF.fetch(`http://example.com/api/videos/${id}/thumb`, {
      method: "PUT",
      headers: { ...AUTH, "Content-Type": "image/jpeg" },
      body: thumbBytes,
    });
    expect(thumbPut.status).toBe(200);

    const thumbGet = await SELF.fetch(`http://example.com/t/${id}`);
    expect(thumbGet.status).toBe(200);
    expect(thumbGet.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await thumbGet.arrayBuffer())).toEqual(thumbBytes);

    // Player page hides original filename
    const page = await SELF.fetch(`http://example.com/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Shared video");
    expect(html).toContain(`/m/${id}`);
    expect(html).toContain(`/t/${id}`);
    expect(html).not.toContain("private-family-holiday");
    expect(html).not.toContain("og:video");

    // Full stream 200
    const full = await SELF.fetch(`http://example.com/m/${id}`);
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Type")).toBe("video/x-matroska");
    expect(full.headers.get("Accept-Ranges")).toBe("bytes");
    expect(full.headers.get("Content-Length")).toBe(String(totalSize));
    const fullBytes = new Uint8Array(await full.arrayBuffer());
    expect(fullBytes.byteLength).toBe(totalSize);

    // Range 206
    const ranged = await SELF.fetch(`http://example.com/m/${id}`, {
      headers: { Range: "bytes=0-99" },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Range")).toBe(`bytes 0-99/${totalSize}`);
    expect(ranged.headers.get("Content-Length")).toBe("100");
    const slice = new Uint8Array(await ranged.arrayBuffer());
    expect(slice.byteLength).toBe(100);
    expect(slice[0]).toBe(0);
    expect(slice[99]).toBe(99);

    // HEAD /m/:id returns headers with empty body
    const headRes = await SELF.fetch(`http://example.com/m/${id}`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(headRes.headers.get("Content-Length")).toBe(String(totalSize));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // Out-of-range request returns 416 Range Not Satisfiable
    const oob = await SELF.fetch(`http://example.com/m/${id}`, {
      headers: { Range: "bytes=99999999-" },
    });
    expect(oob.status).toBe(416);
    expect(oob.headers.get("Content-Range")).toBe(`bytes */${totalSize}`);

    // Generic download filename
    const dl = await SELF.fetch(`http://example.com/m/${id}?dl=1`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("Content-Disposition")).toBe(`attachment; filename="video-${id}.mkv"`);
    await dl.arrayBuffer();

    // Delete now -> 410 on player & /m
    const del = await SELF.fetch(`http://example.com/api/items/${id}`, {
      method: "DELETE",
      headers: AUTH,
    });
    expect(del.status).toBe(200);

    const gonePage = await SELF.fetch(`http://example.com/${id}`);
    expect(gonePage.status).toBe(410);
    expect(await gonePage.text()).toContain("This video or photo expired");
    expect((await SELF.fetch(`http://example.com/m/${id}`)).status).toBe(410);
  });

  it("keeps an upload private and queues the metadata removal unless the client did it", async () => {
    const post = (path: string, body: unknown) =>
      SELF.fetch(`http://example.com/api${path}`, { method: "POST", headers: AUTH, body: JSON.stringify(body) });
    const { id } = await (await post("/videos", { filename: "a.mov", size: 5, ttl_hours: 2 })).json<{ id: string }>();
    const put = await SELF.fetch(`http://example.com/api/videos/${id}/parts/1`, { method: "PUT", headers: AUTH, body: "video" });
    const { etag } = await put.json<{ etag: string }>();
    const stub = env.DOWNLOADER.getByName(id);
    const done = await post(`/videos/${id}/complete`, { parts: [{ partNumber: 1, etag }] });
    expect(done.status).toBe(202);
    expect(await done.json()).toMatchObject({ processing: true });
    expect((await SELF.fetch(`http://example.com/m/${id}`)).status).toBe(404);
    // Tests have no container, so the job fails: the unprocessed file must go.
    await runDurableObjectAlarm(stub);
    await vi.waitFor(async () => expect(await env.VIDEOS.head(`v/${id}`)).toBeNull());
    expect((await SELF.fetch(`http://example.com/m/${id}`)).status).toBe(404);
  });

  it("shares a photo with its own page and download name, and refuses SVG", async () => {
    const post = (path: string, body: unknown) =>
      SELF.fetch(`http://example.com/api${path}`, { method: "POST", headers: AUTH, body: JSON.stringify(body) });
    expect((await post("/videos", { filename: "x.svg", size: 9, mime: "image/svg+xml" })).status).toBe(400);

    const { id } = await (await post("/videos", { filename: "IMG_1.jpg", size: 5, mime: "image/jpeg" })).json<{ id: string }>();
    const put = await SELF.fetch(`http://example.com/api/videos/${id}/parts/1`, { method: "PUT", headers: AUTH, body: "photo" });
    const { etag } = await put.json<{ etag: string }>();
    expect((await post(`/videos/${id}/complete`, { parts: [{ partNumber: 1, etag }] })).status).toBe(400);
    expect((await post(`/videos/${id}/complete`, { parts: [{ partNumber: 1, etag }], stripped: true })).status).toBe(200);

    const html = await (await SELF.fetch(`http://example.com/${id}`)).text();
    expect(html).toContain(`<img src="/m/${id}"`);
    expect(html).not.toContain("<video");
    expect(html).not.toContain("IMG_1");
    const file = await SELF.fetch(`http://example.com/m/${id}?dl=1`);
    expect(file.headers.get("Content-Type")).toBe("image/jpeg");
    expect(file.headers.get("Content-Disposition")).toBe(`attachment; filename="photo-${id}.jpg"`);
    await file.arrayBuffer();
  });

  it("aborts in-progress upload cleanly", async () => {
    const initRes = await SELF.fetch("http://example.com/api/videos", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "abort-me.mp4",
        size: 1024,
        mime: "video/mp4",
        ttl_hours: 2,
      }),
    });
    const { id } = (await initRes.json()) as { id: string };

    const abortRes = await SELF.fetch(`http://example.com/api/videos/${id}/upload`, {
      method: "DELETE",
      headers: AUTH,
    });
    expect(abortRes.status).toBe(200);
    expect((await SELF.fetch(`http://example.com/${id}`)).status).toBe(404);
  });
});
