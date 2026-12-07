import { createExecutionContext, createScheduledController, SELF, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runExpiryCron } from "../src/lib/expire";
import { isValidId } from "../src/lib/id";

const AUTH = { Authorization: "Bearer test-owner-token-1234567890" };

describe("M1 Worker core", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM items;");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://security.cloudflare-dns.com/")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [{ data: "93.184.216.34" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/urlscanner/v2/scan")) {
        return new Response(JSON.stringify({ result: { uuid: "11111111-2222-3333-4444-555555555555" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not mocked: " + url, { status: 500 });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects unauthorized owner API requests with 401", async () => {
    const r1 = await SELF.fetch("http://example.com/api/health");
    expect(r1.status).toBe(401);

    const r2 = await SELF.fetch("http://example.com/api/links", {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com" }),
    });
    expect(r2.status).toBe(401);
  });

  it("returns health metadata when authenticated", async () => {
    const res = await SELF.fetch("http://example.com/api/health", { headers: AUTH });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; max_upload_bytes: number };
    expect(data.ok).toBe(true);
    expect(data.max_upload_bytes).toBe(524_288_000);
  });

  it("validates URL scheme and TTL hours", async () => {
    for (const badUrl of ["javascript:alert(1)", "data:text/html,hi", "ftp://example.com", "not-a-url"]) {
      const res = await SELF.fetch("http://example.com/api/links", {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ url: badUrl, ttl_hours: 24 }),
      });
      expect(res.status).toBe(400);
    }

    for (const badTtl of [1, 3, 72, "24", -5]) {
      const res = await SELF.fetch("http://example.com/api/links", {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com", ttl_hours: badTtl }),
      });
      expect(res.status).toBe(400);
    }
  });

  it("creates link with 8-char base62 ID, serves loading page, and resolves ok", async () => {
    const createRes = await SELF.fetch("http://example.com/api/links", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.org/hello?a=1", ttl_hours: 12 }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; short_url: string; expires_at: number };
    expect(isValidId(created.id)).toBe(true);
    expect(created.short_url).toBe(`http://example.com/${created.id}`);

    const pageRes = await SELF.fetch(created.short_url);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(pageRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const html = await pageRes.text();
    expect(html).toContain("Taking you there");
    expect(html).toContain("https://example.org/hello?a=1");

    const resolveRes = await SELF.fetch(`http://example.com/api/resolve/${created.id}`);
    expect(resolveRes.status).toBe(200);
    expect(await resolveRes.json()).toEqual({
      state: "ok",
      url: "https://example.org/hello?a=1",
    });

    const listRes = await SELF.fetch("http://example.com/api/items", { headers: AUTH });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { items: Array<{ id: string; views: number }> };
    expect(list.items).toHaveLength(1);
    expect(list.items[0].id).toBe(created.id);
    expect(list.items[0].views).toBe(1);
  });

  it("returns warn on stored malicious verdict", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, target_url, created_at, expires_at, scan_status, scan_report)
       VALUES ('AbCd1234', 'url', 'active', 24, 'https://bad.example.com', ?, ?, 'malicious', ?)`,
    )
      .bind(
        now,
        now + 3600_000,
        JSON.stringify({
          verdict: "malicious",
          malicious: true,
          source: "urlscanner",
          categories: ["Phishing"],
          phishing: ["Credential Harvesting"],
        }),
      )
      .run();

    const res = await SELF.fetch("http://example.com/api/resolve/AbCd1234");
    const body = (await res.json()) as { state: string; url: string; report: { malicious: boolean } };
    expect(body.state).toBe("warn");
    expect(body.url).toBe("https://bad.example.com");
    expect(body.report.malicious).toBe(true);
  });

  it("returns 404 for unknown ID and 410 for expired or deleted items", async () => {
    const r404 = await SELF.fetch("http://example.com/NoSuchId");
    expect(r404.status).toBe(404);
    expect(await r404.text()).toContain("Nothing here");

    const createRes = await SELF.fetch("http://example.com/api/links", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/temp" }),
    });
    const { id } = (await createRes.json()) as { id: string };

    const delRes = await SELF.fetch(`http://example.com/api/items/${id}`, {
      method: "DELETE",
      headers: AUTH,
    });
    expect(delRes.status).toBe(200);

    const gonePage = await SELF.fetch(`http://example.com/${id}`);
    expect(gonePage.status).toBe(410);
    expect(await gonePage.text()).toContain("This link took a nap forever");

    const goneResolve = await SELF.fetch(`http://example.com/api/resolve/${id}`);
    expect(await goneResolve.json()).toEqual({ state: "expired", kind: "url" });
  });

  it("cron tombstones expired items, deletes R2 objects, and purges tombstones after 30 days", async () => {
    const now = Date.now();
    await env.VIDEOS.put("v/VidExp01", "video-bytes");
    await env.VIDEOS.put("t/VidExp01", "thumb-bytes");

    await env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, filename, created_at, expires_at)
       VALUES ('VidExp01', 'video', 'active', 2, 'secret-name.mp4', ?, ?)`,
    )
      .bind(now - 10_000, now - 1_000)
      .run();

    await env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, created_at, expires_at, expired_at)
       VALUES ('OldTomb1', 'url', 'expired', 24, ?, ?, ?)`,
    )
      .bind(now - 40 * 86400_000, now - 39 * 86400_000, now - 31 * 86400_000)
      .run();

    const stats = await runExpiryCron(env, now);
    expect(stats.expired).toBe(1);
    expect(stats.purged).toBe(1);

    expect(await env.VIDEOS.get("v/VidExp01")).toBeNull();
    expect(await env.VIDEOS.get("t/VidExp01")).toBeNull();

    const tomb = await env.DB.prepare("SELECT status, filename, target_url FROM items WHERE id = 'VidExp01'").first<{
      status: string;
      filename: string | null;
      target_url: string | null;
    }>();
    expect(tomb).toEqual({ status: "expired", filename: null, target_url: null });

    const purged = await env.DB.prepare("SELECT id FROM items WHERE id = 'OldTomb1'").first();
    expect(purged).toBeNull();

    // Also smoke-test exported scheduled handler
    const ctrl = createScheduledController({ cron: "*/15 * * * *" });
    const ctx = createExecutionContext();
    await worker.scheduled(ctrl, env, ctx);
    await waitOnExecutionContext(ctx);
  });

  it("shares CJK text with escaping, preview, size limit and tombstone", async () => {
    const text = "你好，世界\nこんにちは 世界\n안녕하세요 세계 <b>&</b> 😀";
    const res = await SELF.fetch("http://example.com/api/texts", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ text, ttl_hours: 2 }),
    });
    expect(res.status).toBe(201);
    const { id, short_url } = (await res.json()) as { id: string; short_url: string };
    expect(isValidId(id)).toBe(true);

    const page = await SELF.fetch(short_url);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Type")).toContain("charset=utf-8");
    const html = await page.text();
    expect(html).toContain("你好，世界\nこんにちは 世界\n안녕하세요 세계 &lt;b&gt;&amp;&lt;/b&gt; 😀");
    expect(html).not.toContain("<b>&</b>");

    const list = await SELF.fetch("http://example.com/api/items", { headers: AUTH });
    const items = ((await list.json()) as { items: { id: string; kind: string; text_preview: string }[] }).items;
    expect(items.find((it) => it.id === id)).toMatchObject({ kind: "text", text_preview: text });

    for (const [bad, status] of [
      ["   ", 400],
      ["字".repeat(33_334), 413], // 100_002 UTF-8 bytes
    ] as const) {
      const r = await SELF.fetch("http://example.com/api/texts", {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ text: bad }),
      });
      expect(r.status).toBe(status);
    }

    const del = await SELF.fetch(`http://example.com/api/items/${id}`, { method: "DELETE", headers: AUTH });
    expect(del.status).toBe(200);
    const row = await env.DB.prepare("SELECT text_body FROM items WHERE id = ?").bind(id).first<{ text_body: string | null }>();
    expect(row?.text_body).toBeNull();
    expect((await SELF.fetch(short_url)).status).toBe(410);
  });
});
