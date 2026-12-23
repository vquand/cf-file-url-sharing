import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { runExpiryCron } from "../src/lib/expire";
import { sniffMedia } from "../src/routes/videos";

const AUTH = { Authorization: "Bearer test-owner-token-1234567890" };
const call = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`http://example.com${path}`, { ...init, headers: { ...AUTH, ...init.headers } });
const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });
const list = async (path: string) => (await (await call(path)).json()) as Record<string, Array<Record<string, unknown>>>;

async function addFile(filename: string, mime: string, bytes: string, extra = {}) {
  const init = await post("/api/videos", { filename, mime, size: bytes.length, private: true });
  const { id } = (await init.json()) as { id: string };
  const part = (await (await call(`/api/videos/${id}/parts/1`, { method: "PUT", body: bytes })).json()) as { etag: string };
  const done = await post(`/api/videos/${id}/complete`, { parts: [{ partNumber: 1, etag: part.etag }], ...extra });
  return { id, done };
}

describe("private clipboard", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM items;");
  });

  it("keeps text for 24 hours and never on a public route or in the share list", async () => {
    const { id } = (await (await post("/api/clips", { text: "secret note" })).json()) as { id: string };
    const { clips } = await list("/api/clips");
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ id, text: "secret note" });
    expect(Number(clips[0].expires_at) - Number(clips[0].created_at)).toBe(24 * 3600 * 1000);

    expect((await list("/api/items")).items).toHaveLength(0);
    for (const path of [`/${id}`, `/m/${id}`, `/t/${id}`]) expect((await SELF.fetch(`http://example.com${path}`)).status).toBe(404);
    expect(await (await SELF.fetch(`http://example.com/api/resolve/${id}`)).json()).toEqual({ state: "notfound" });
    expect((await SELF.fetch("http://example.com/api/clips")).status).toBe(401);
    expect((await post("/api/clips", { text: "  " })).status).toBe(400);
  });

  it("stores any file unchanged, for the owner only, until it expires", async () => {
    const { id, done } = await addFile("page.html", "text/html", "<script>1</script>");
    expect(done.status).toBe(200);
    expect((await SELF.fetch(`http://example.com/api/clips/${id}/file`)).status).toBe(401);
    expect((await SELF.fetch(`http://example.com/m/${id}`)).status).toBe(404);
    const file = await call(`/api/clips/${id}/file`);
    expect(file.headers.get("Content-Disposition")).toBe("attachment");
    expect(await file.text()).toBe("<script>1</script>");

    const later = Date.now() + 25 * 3600 * 1000;
    await runExpiryCron(env, later);
    expect(await env.VIDEOS.head(`v/${id}`)).toBeNull();
    expect((await call(`/api/clips/${id}/file`)).status).toBe(404);
  });

  it("refuses photos that still hold location data", async () => {
    expect((await post("/api/videos", { filename: "a.heic", mime: "image/heic", size: 5, private: true })).status).toBe(400);
    expect((await addFile("a.jpg", "image/jpeg", "photo")).done.status).toBe(400);
    expect((await addFile("a.jpg", "image/jpeg", "photo", { stripped: true })).done.status).toBe(200);
  });

  it("recognises photos and videos by content when the name says nothing", async () => {
    const head = (text: string) => sniffMedia(Uint8Array.from(text.padEnd(189, "\0"), (ch) => ch.charCodeAt(0)));
    for (const photo of ["\xff\xd8\xff\xe1", "II*\0", "MM\0*", "IIRO", "\0\0\0\x18ftypheic", "\0\0\0\x18ftypavif", "\0\0\0\x18ftypcrx ", "RIFF1234WEBP", "\0\0\0\x0cJXL "]) {
      expect(head(photo), JSON.stringify(photo)).toBe("photo");
    }
    for (const video of ["\0\0\0\x14ftypqt  ", "\0\0\0\x18ftypisom", "\x1aE\xdf\xa3", "RIFF1234AVI ", "G" + "\0".repeat(187) + "G", "\0\0\0\x08wide"]) {
      expect(head(video), JSON.stringify(video)).toBe("video");
    }
    for (const other of ["%PDF-1.7", "PK\x03\x04", "RIFF1234WAVE", "\0\0\0\x18ftypM4A ", "IIRC it is May", "MM/DD", "Good morning", "I'm free today", "import x"]) {
      expect(head(other), JSON.stringify(other)).toBeNull();
    }

    const raw = await addFile("IMG_1", "", "II*\0 GPS data here");
    expect(raw.done.status).toBe(400);
    expect(await env.VIDEOS.head(`v/${raw.id}`)).toBeNull();
    // Goes to the container first, and is not listed until its details are gone.
    expect((await addFile("clip", "", "\0\0\0\x18ftypisom0000")).done.status).toBe(202);
    expect((await list("/api/clips")).clips).toHaveLength(0);
    const voice = await addFile("voice.m4a", "", "\0\0\0\x18ftypisom0000");
    expect(voice.done.status).toBe(200);
    expect((await addFile("index.ts", "video/mp2t", "export const a = 1;")).done.status).toBe(200);
  });

  it("shares a separate copy that is only downloaded, never opened as a page", async () => {
    const { id } = await addFile("page.html", "text/html", "<script>1</script>");
    const res = await post(`/api/clips/${id}/share`, {});
    expect(res.status).toBe(201);
    const shared = (await res.json()) as { id: string };
    expect(shared.id).not.toBe(id);
    expect((await list("/api/items")).items.map((i) => i.id)).toEqual([shared.id]);

    await call(`/api/items/${id}`, { method: "DELETE" });
    expect((await list("/api/clips")).clips).toHaveLength(0);

    const file = await SELF.fetch(`http://example.com/m/${shared.id}`);
    expect(await file.text()).toBe("<script>1</script>");
    expect(file.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(file.headers.get("Content-Disposition")).toBe(`attachment; filename="file-${shared.id}.html"`);
    expect(await (await SELF.fetch(`http://example.com/${shared.id}`)).text()).toContain("Shared file");
    // A shared item is not a clipboard entry.
    expect((await post(`/api/clips/${shared.id}/share`, {})).status).toBe(404);
  });
});
