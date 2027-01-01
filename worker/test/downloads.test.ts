import { SELF, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type DownloadJob, type Downloader, isDownloadableUrl } from "../src/lib/downloader";
import { beforeEach, describe, expect, it, vi } from "vitest";

const AUTH = { Authorization: "Bearer test-owner-token-1234567890", "Content-Type": "application/json" };
const ID = "Dwnld123";
const REEL = "https://www.facebook.com/reel/1";

const post = (body: unknown, headers: Record<string, string> = AUTH) =>
  SELF.fetch("http://example.com/api/downloads", { method: "POST", headers, body: JSON.stringify(body) });

const poll = async (id: string) =>
  (await SELF.fetch(`http://example.com/api/downloads/${id}`, { headers: AUTH })).json<{
    state: string;
    error?: string;
    short_url?: string; removed?: boolean;
  }>();

type FakeResult = { exitCode?: number; stdout?: string; stderr?: string };

/** Runs the job for ID against a fake container; `reply` answers each exec by its command name. */
async function runJob(
  reply: (cmd: string[]) => FakeResult | undefined | Promise<FakeResult | undefined>,
  repeatAlarm = false,
  setup?: (instance: Downloader) => DownloadJob["region"],
  url = REEL,
) {
  const commands: string[][] = [];
  const encode = (s = "") => new TextEncoder().encode(s);
  const container = {
    running: false,
    images: { base: "img" },
    start() {
      this.running = true;
    },
    destroy: vi.fn(async function (this: { running: boolean }) {
      this.running = false;
    }),
    async exec(cmd: string[]) {
      commands.push(cmd);
      const r = (await reply(cmd)) ?? {};
      return {
        stdout: new Blob([r.stdout ?? ""]).stream(),
        output: async () => ({
          exitCode: r.exitCode ?? 0,
          stdout: encode(r.stdout).buffer,
          stderr: encode(r.stderr).buffer,
        }),
      };
    },
  };
  await env.DB.prepare(
    `INSERT INTO items (id, kind, status, ttl_hours, target_url, created_at, expires_at) VALUES (?, 'video', 'uploading', 2, ?, ?, ?)`,
  )
    .bind(ID, url, Date.now(), Date.now() + 60_000)
    .run();
  await runInDurableObject(env.DOWNLOADER.getByName(ID), async (instance, state) => {
    Object.defineProperty(state, "container", { value: container, configurable: true });
    await state.storage.deleteAll();
    const region = setup?.(instance);
    await state.storage.put("job", { id: ID, url, ttlHours: 2, ...(region && { region }) });
    await instance.alarm();
    if (repeatAlarm) {
      await state.storage.put("job", { id: ID, url: REEL, ttlHours: 2 });
      await instance.alarm();
    }
    if ((await env.DB.prepare("SELECT status FROM items WHERE id = ?").bind(ID).first("status")) === "active") {
      expect((await state.storage.list()).size).toBe(0);
    }
  });
  expect(container.destroy).toHaveBeenCalledOnce();
  return commands;
}

const goodReply = (cmd: string[]): FakeResult | undefined =>
  ({
    "yt-dlp": { stdout: '{"title": "My reel", "duration": 9.5}\n' },
    stat: { stdout: "5\n" },
    cat: { stdout: "hello" },
    ffmpeg: { stdout: "jpeg" },
  })[cmd[0]];

describe("Video downloads", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM items;");
  });

  it("requires the owner token and an allowed host", async () => {
    expect((await post({ url: REEL }, { "Content-Type": "application/json" })).status).toBe(401);
    for (const url of [
      "https://example.com/v",
      "https://notyoutube.com/shorts/x",
      "https://youtube.com.evil.test/x",
      "https://youtube.com@evil.test/x",
      "file:///etc/passwd",
      "--exec=id",
    ]) {
      expect((await post({ url })).status, url).toBe(400);
    }
    expect((await post({ url: REEL, ttl_hours: 3 })).status).toBe(400);
  });

  it("accepts TikTok app and browser links", () => {
    for (const url of ["https://www.tiktok.com/@a/video/1", "https://vm.tiktok.com/ZTR45GpSF/", "https://vt.tiktok.com/ZSe4FqkKd"]) {
      expect(isDownloadableUrl(new URL(url)), url).toBe(true);
    }
    expect(isDownloadableUrl(new URL("https://nottiktok.com/@a/video/1"))).toBe(false);
  });

  it("queues a download with its source link", async () => {
    const res = await post({ url: REEL });
    expect(res.status).toBe(202);
    const { id } = await res.json<{ id: string }>();
    // Without a container the job fails quickly and may already have removed the row.
    const row = await env.DB.prepare("SELECT target_url FROM items WHERE id = ?").bind(id).first();
    if (row) expect(row.target_url).toBe(REEL);
    await vi.waitFor(async () => expect((await poll(id)).error).toBe("Containers are not enabled"));
  });

  it("stores the MP4 and returns the short URL", async () => {
    const commands = await runJob(goodReply);
    expect(commands.find((c) => c[0] === "yt-dlp")!.slice(-2)).toEqual(["--", REEL]);

    const job = await poll(ID);
    expect(job).toMatchObject({ state: "done", short_url: `http://example.com/${ID}` });
    const media = await SELF.fetch(`http://example.com/m/${ID}`);
    expect(media.headers.get("Content-Type")).toBe("video/mp4");
    expect(await media.text()).toBe("hello");
    const row = await env.DB.prepare("SELECT filename, size, duration_s FROM items WHERE id = ?").bind(ID).first();
    expect(row).toEqual({ filename: "My reel.mp4", size: 5, duration_s: 9.5 });
  });

  it("shows a thumbnail in chat previews, and the title only for fetched videos", async () => {
    await runJob((cmd) =>
      cmd[0] === "yt-dlp" ? { stdout: '{"title": "My <b> reel", "duration": 1}' } : goodReply(cmd),
    );
    const thumb = await SELF.fetch(`http://example.com/t/${ID}`);
    expect(thumb.headers.get("Content-Type")).toBe("image/jpeg");
    expect(await thumb.text()).toBe("jpeg");
    const html = await (await SELF.fetch(`http://example.com/${ID}`)).text();
    expect(html).toContain(`<meta property="og:image" content="http://example.com/t/${ID}">`);
    expect(html).toContain('<meta property="og:title" content="My &lt;b&gt; reel">');

    // Without a source link the video is a private upload.
    await env.DB.prepare("UPDATE items SET target_url = NULL WHERE id = ?").bind(ID).run();
    const upload = await (await SELF.fetch(`http://example.com/${ID}`)).text();
    expect(upload).toContain('<meta property="og:title" content="Shared video">');
    expect(upload).not.toContain("reel");
  });

  it("keeps the video when the thumbnail fails", async () => {
    await runJob((cmd) => (cmd.includes("mjpeg") ? { exitCode: 1 } : goodReply(cmd)));
    expect((await poll(ID)).state).toBe("done");
    expect(await (await SELF.fetch(`http://example.com/${ID}`)).text()).not.toContain("og:image");
  });

  it("shares nothing when the metadata cannot be removed", async () => {
    await runJob((cmd) => (cmd.includes("-map_metadata") ? { exitCode: 1 } : goodReply(cmd)));
    expect((await poll(ID)).error).toContain("cannot be removed");
    expect(await env.VIDEOS.head(`v/${ID}`)).toBeNull();
  });

  it("reports the phase while the job runs", async () => {
    const phases: unknown[] = [];
    await runJob(async (cmd) => {
      if (cmd[0] === "true" || cmd[0] === "yt-dlp") phases.push(await poll(ID));
      return goodReply(cmd);
    });
    expect(phases).toEqual([
      { state: "working", phase: "fetching" },
      { state: "working", phase: "downloading" },
    ]);
  });

  it("updates yt-dlp and retries once after a failure", async () => {
    let tries = 0;
    const commands = await runJob((cmd) =>
      cmd[0] === "yt-dlp" && ++tries === 1 ? { exitCode: 1, stderr: "ERROR: old" } : goodReply(cmd),
    );
    expect(commands.map((c) => c[0]).filter((name) => name !== "python3")).toEqual(["true", "yt-dlp", "pip", "yt-dlp", "stat", "ffmpeg", "stat", "cat", "ffmpeg"]);
    expect((await poll(ID)).state).toBe("done");
  });

  it("moves to the next region after a YouTube bot check, and stops after the last", async () => {
    const botCheck = (cmd: string[]) =>
      cmd[0] === "yt-dlp" ? { exitCode: 1, stderr: "ERROR: Sign in to confirm you\u2019re not a bot" } : undefined;
    const stub = env.DOWNLOADER.getByName(ID);
    const next = { enqueue: vi.fn(), getPhase: async () => "downloading", getError: async () => "from next" };
    const attempt = (region?: "us" | "eu") =>
      runJob(botCheck, false, (instance) => {
        vi.spyOn(instance, "inRegion").mockReturnValue(next as never);
        return region;
      });

    const first = await attempt();
    expect(first.some((c) => c[0] === "pip")).toBe(false);
    expect(next.enqueue).toHaveBeenLastCalledWith({ id: ID, url: REEL, ttlHours: 2, region: "us" });
    expect(await poll(ID)).toEqual({ state: "working", phase: "downloading" });

    await env.DB.prepare("DELETE FROM items").run();
    await attempt("us");
    expect(next.enqueue).toHaveBeenLastCalledWith({ id: ID, url: REEL, ttlHours: 2, region: "eu" });

    await env.DB.prepare("DELETE FROM items").run();
    await attempt("eu");
    expect(next.enqueue).toHaveBeenCalledTimes(2);
    expect(await stub.getError()).toContain("is blocking");
    expect((await poll(ID)).state).toBe("error");
  });

  it.each([
    "Your IP address is blocked from accessing this post",
    "Unexpected response from webpage request",
  ])("moves to the next region after: %s", async (message) => {
    const next = { enqueue: vi.fn(), getPhase: async () => "downloading", getError: async () => null };
    await runJob(
      (cmd) =>
        cmd[0] === "yt-dlp"
          ? { exitCode: 1, stderr: `ERROR: [TikTok] 1: ${message}` }
          : undefined,
      false,
      (instance) => void vi.spyOn(instance, "inRegion").mockReturnValue(next as never),
    );
    expect(next.enqueue).toHaveBeenCalledWith(expect.objectContaining({ region: "us" }));
  });

  it("tries TikTok in Southeast Asia, the US and Europe, without a container near the owner", async () => {
    // Its own object, because the spies stay on it.
    const id = "TikTok12";
    const url = "https://vt.tiktok.com/ZSe4FqkKd/";
    const next = { enqueue: vi.fn(), getPhase: async () => "downloading", getError: async () => null };
    await env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, target_url, mime, created_at, expires_at)
       VALUES (?, 'video', 'uploading', 2, ?, 'video/mp4', ?, ?)`,
    ).bind(id, url, Date.now(), Date.now() + 3600_000).run();
    await runInDurableObject(env.DOWNLOADER.getByName(id), async (instance: Downloader, state) => {
      await state.storage.deleteAll();
      const seaId = (instance.inRegion("apac-se", id) as any).id;
      expect(seaId.equals(env.DOWNLOADER.idFromName(id))).toBe(false);

      vi.spyOn(instance, "inRegion").mockReturnValue(next as never);
      const run = vi.spyOn(instance as any, "run");
      await state.storage.put("job", { id, url, ttlHours: 2 });
      // A failed call must reach Cloudflare, which repeats the alarm, and must keep the job.
      next.enqueue.mockRejectedValueOnce(new Error("Network connection lost."));
      await expect(instance.alarm()).rejects.toThrow("Network connection lost.");
      expect(await state.storage.get("job")).toBeDefined();
      expect(await env.DB.prepare("SELECT status FROM items WHERE id = ?").bind(id).first("status")).toBe("uploading");

      await instance.alarm();
      expect(run).not.toHaveBeenCalled();
      expect(next.enqueue).toHaveBeenLastCalledWith({ id, url, ttlHours: 2, region: "apac-se" });
      expect(await instance.getPhase()).toBe("downloading");

      const stderr = "ERROR: Unsupported URL: https://www.tiktok.com/hk/about";
      vi.spyOn(instance as any, "waitUntilReady").mockResolvedValue(undefined);
      vi.spyOn(instance as any, "exec").mockResolvedValue({ exitCode: 1, stdout: "", stderr });
      Object.defineProperty(state, "container", {
        value: { running: false, images: { base: "img" }, start() {} },
        configurable: true,
      });
      for (const [from, to] of [["apac-se", "us"], ["us", "eu"]] as const) {
        await state.storage.put("job", { id, url, ttlHours: 2, region: from });
        await instance.alarm();
        expect(next.enqueue).toHaveBeenLastCalledWith({ id, url, ttlHours: 2, region: to });
      }
    });
    expect((await poll(id)).state).toBe("working");
  });

  it.each([
    "ERROR: [TikTok] 1: Requested format is not available.",
    "ERROR: Unsupported URL: https://www.tiktok.com/@user/photo/1",
  ])("explains that a TikTok photo post has no video: %s", async (stderr) => {
    const reply = (cmd: string[]) => (cmd[0] === "yt-dlp" ? { exitCode: 1, stderr } : undefined);
    await runJob(reply, false, () => "eu", "https://www.tiktok.com/@user/photo/1");
    expect((await poll(ID)).error).toBe("This post has no video");
  });

  it("does not claim that a post on another site has no video", async () => {
    const stderr = "ERROR: [youtube] 1: Requested format is not available.";
    await runJob((cmd) => (cmd[0] === "yt-dlp" ? { exitCode: 1, stderr } : undefined));
    expect((await poll(ID)).error).toBe(stderr);
  });

  it("reports the yt-dlp error, removes the row, then forgets the error", async () => {
    await runJob((cmd) =>
      cmd[0] === "yt-dlp" ? { exitCode: 1, stderr: "WARNING: x\nERROR: Sign in to confirm\n" } : undefined,
    );
    expect(await poll(ID)).toEqual({ state: "error", error: "ERROR: Sign in to confirm", removed: false });
    expect(await env.DB.prepare("SELECT id FROM items WHERE id = ?").bind(ID).first()).toBeNull();

    await runDurableObjectAlarm(env.DOWNLOADER.getByName(ID));
    expect((await poll(ID)).error).toBe("This download no longer exists");
  });

  it("rejects an oversized file and a file cut short", async () => {
    await runJob((cmd) => (cmd[0] === "stat" ? { stdout: "600000000" } : goodReply(cmd)));
    expect((await poll(ID)).error).toContain("limit");

    await runJob((cmd) => (cmd[0] === "stat" ? { stdout: "9" } : goodReply(cmd)));
    expect((await poll(ID)).state).toBe("error");
    expect(await env.VIDEOS.head(`v/${ID}`)).toBeNull();
  });

  it("drops the file when the owner deletes the item mid-download", async () => {
    let deleted: Promise<unknown> | undefined;
    await runJob((cmd) => {
      if (cmd[0] === "cat") deleted = env.DB.prepare("UPDATE items SET status = 'expired' WHERE id = ?").bind(ID).run();
      return goodReply(cmd);
    });
    await deleted;
    expect((await poll(ID)).removed).toBe(true);
    expect(await env.VIDEOS.head(`v/${ID}`)).toBeNull();
    expect(await env.VIDEOS.head(`t/${ID}`)).toBeNull();
  });

  it("keeps a finished video when the alarm repeats", async () => {
    await runJob(goodReply, true);
    expect((await poll(ID)).state).toBe("done");
    expect(await env.VIDEOS.head(`v/${ID}`)).not.toBeNull();
    expect(await env.VIDEOS.head(`t/${ID}`)).not.toBeNull();
  });

  it("cleans up without downloading when the item was removed first", async () => {
    const start = vi.fn();
    await env.VIDEOS.put(`v/${ID}`, "left over");
    await env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, created_at, expires_at) VALUES (?, 'video', 'expired', 2, 0, 0)`,
    )
      .bind(ID)
      .run();
    await runInDurableObject(env.DOWNLOADER.getByName(ID), async (instance, state) => {
      Object.defineProperty(state, "container", { value: { running: false, start }, configurable: true });
      await state.storage.put("job", { id: ID, url: REEL, ttlHours: 2 });
      // A failed delete must keep the job, so the alarm retry can remove the file.
      const failing = vi.spyOn(instance as unknown as { deleteFiles(id: string): Promise<void> }, "deleteFiles");
      failing.mockRejectedValue(new Error("R2 down"));
      await expect(instance.alarm()).rejects.toThrow("R2 down");
      expect(await state.storage.get("job")).toBeDefined();
      failing.mockRestore();
      await instance.alarm();
    });
    expect(start).not.toHaveBeenCalled();
    expect(await env.VIDEOS.head(`v/${ID}`)).toBeNull();
  });

  it("keeps the video when an error follows the switch to active", async () => {
    await runJob(async (cmd) => {
      if (cmd[0] !== "cat") return goodReply(cmd);
      await env.VIDEOS.put(`v/${ID}`, "video");
      await env.DB.prepare("UPDATE items SET status = 'active' WHERE id = ?").bind(ID).run();
      throw new Error("D1 reply lost");
    });
    expect((await poll(ID)).state).toBe("done");
    expect(await env.VIDEOS.head(`v/${ID}`)).not.toBeNull();
  });

  it("serves the home page without any item data", async () => {
    await runJob(goodReply);
    const res = await SELF.fetch("http://example.com/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="/add"');
    expect(html).not.toContain("My reel");
    expect(html).not.toContain(ID);
  });

  it("serves the add page", async () => {
    const res = await SELF.fetch("http://example.com/add");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="url"');
    expect(html).toContain('<a href="/" id="cloud" aria-label="Home">');

    const pageFor = async (mode: string) => (await SELF.fetch(`http://example.com/add?share=${mode}`)).text();
    expect(html).toContain(">Get video link<");
    expect(await pageFor("upload")).toContain('id="file"');
    const urlPage = await pageFor("url");
    expect(urlPage).toContain("Paste text or URL");
    expect(urlPage).toContain('id="text"');
    expect(urlPage).toContain('id="qr"');
    expect(urlPage).toContain('id="qr-switch"');
    expect(urlPage).toContain("toDataURL");
    // esbuild keepNames adds __name(...) calls inside the inlined encoder.
    expect(urlPage).toContain("const __name = (fn) => fn;");
    expect(urlPage.indexOf("const __name = (fn) => fn;")).toBeLessThan(urlPage.indexOf("const qrMatrix"));
    expect(await pageFor("constructor")).toContain("Add video");
  });
});
