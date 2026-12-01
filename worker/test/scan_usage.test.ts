import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AUTH = { Authorization: "Bearer test-owner-token-1234567890" };

describe("M3 Scanning & Usage", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM items;");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks domains resolved to 0.0.0.0 by 1.1.1.1 Security DNS and caches decision", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, target_url, created_at, expires_at)
       VALUES ('DnsBad01', 'url', 'active', 24, 'https://malware-test-unique.example.test/x', ?, ?)`,
    )
      .bind(now, now + 3600_000)
      .run();

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(
        JSON.stringify({
          Status: 0,
          Answer: [{ name: "malware-test-unique.example.test", type: 1, data: "0.0.0.0" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const r1 = await SELF.fetch("http://example.com/api/resolve/DnsBad01");
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as { state: string; report: { source: string; malicious: boolean } };
    expect(j1.state).toBe("warn");
    expect(j1.report.source).toBe("dns");
    expect(j1.report.malicious).toBe(true);

    // Second hit should use Cache API without calling fetch again
    const r2 = await SELF.fetch("http://example.com/api/resolve/DnsBad01");
    expect(((await r2.json()) as { state: string }).state).toBe("warn");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("submits URL Scanner on link creation, refreshes via /api/items, and proxies screenshot only for unsafe links", async () => {
    const scanUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/urlscanner/v2/scan")) {
        return new Response(JSON.stringify({ result: { uuid: scanUuid } }), { status: 200 });
      }
      if (url.endsWith(`/urlscanner/v2/result/${scanUuid}`)) {
        return new Response(
          JSON.stringify({
            page: { domain: "evil.example", ip: "198.51.100.2", country: "RU", title: "Fake Login" },
            meta: { processors: { phishing: ["Brand Impersonation"], securityRiskCategories: ["Phishing"] } },
            verdicts: { overall: { malicious: true } },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/urlscanner/v2/screenshots/${scanUuid}.png`)) {
        return new Response(fakePng, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("not mocked", { status: 404 });
    });

    const createRes = await SELF.fetch("http://example.com/api/links", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://evil.example/login", ttl_hours: 24 }),
    });
    expect(createRes.status).toBe(201);
    const { id } = (await createRes.json()) as { id: string };

    // Wait briefly or backdate created_at > 10s so /api/items lazily refreshes it
    await env.DB.prepare("UPDATE items SET created_at = ? WHERE id = ?")
      .bind(Date.now() - 20_000, id)
      .run();

    const listRes = await SELF.fetch("http://example.com/api/items", { headers: AUTH });
    const list = (await listRes.json()) as {
      items: Array<{ id: string; scan_status: string; scan_report: { categories: string[]; radar_url: string } }>;
    };
    expect(list.items[0].scan_status).toBe("malicious");
    expect(list.items[0].scan_report.categories).toContain("Phishing");
    expect(list.items[0].scan_report.radar_url).toBe(`https://radar.cloudflare.com/scan/${scanUuid}`);

    // Screenshot proxy works for malicious item
    const shotRes = await SELF.fetch(`http://example.com/s/${id}/shot`);
    expect(shotRes.status).toBe(200);
    expect(shotRes.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await shotRes.arrayBuffer())).toEqual(fakePng);
  });

  it("supports standalone scan-only API without persisting to items", async () => {
    const scanUuid = "12345678-1234-1234-1234-1234567890ab";
    let resultCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/urlscanner/v2/scan")) {
        return new Response(JSON.stringify({ result: { uuid: scanUuid } }), { status: 200 });
      }
      if (url.endsWith(`/urlscanner/v2/result/${scanUuid}`)) {
        resultCalls++;
        if (resultCalls === 1) {
          return new Response("Not found", { status: 404 });
        }
        return new Response(
          JSON.stringify({
            page: { domain: "clean.example", ip: "93.184.216.34", country: "US", title: "Example" },
            meta: { processors: {} },
            verdicts: { overall: { malicious: false } },
          }),
          { status: 200 },
        );
      }
      return new Response("not mocked", { status: 404 });
    });

    const start = await SELF.fetch("http://example.com/api/scan", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://clean.example" }),
    });
    expect(start.status).toBe(202);
    expect(await start.json()).toEqual({ scan_uuid: scanUuid });

    // Confirm nothing inserted into items table
    const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM items").first<{ c: number }>();
    expect(count?.c).toBe(0);

    const p1 = await SELF.fetch(`http://example.com/api/scan/${scanUuid}`, { headers: AUTH });
    expect(await p1.json()).toEqual({ status: "pending" });

    const p2 = await SELF.fetch(`http://example.com/api/scan/${scanUuid}`, { headers: AUTH });
    const j2 = (await p2.json()) as { status: string; report: { verdict: string; malicious: boolean } };
    expect(j2.status).toBe("done");
    expect(j2.report.verdict).toBe("clean");
    expect(j2.report.malicious).toBe(false);
  });

  it("computes plan-aware /api/usage from D1 live stats, subscriptions, and GraphQL analytics", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, size, created_at, expires_at)
       VALUES ('VidLive1', 'video', 'active', 24, 104857600, ?, ?)`,
    )
      .bind(now, now + 3600_000)
      .run();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/subscriptions")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ state: "Paid", price: 5, rate_plan: { id: "workers_paid", public_name: "Workers Paid" } }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              viewer: {
                accounts: [
                  {
                    r2StorageAdaptiveGroups: [
                      { dimensions: { date: "2026-12-01", bucketName: "cfshare-videos" }, max: { payloadSize: 500_000_000, metadataSize: 10_000 } },
                    ],
                    r2OperationsAdaptiveGroups: [
                      { dimensions: { actionType: "PutObject" }, sum: { requests: 200 } },
                      { dimensions: { actionType: "GetObject" }, sum: { requests: 5000 } },
                    ],
                    workersInvocationsAdaptive: [
                      { sum: { requests: 12000 }, quantiles: { cpuTimeP50: 1500 } },
                    ],
                  },
                ],
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not mocked", { status: 404 });
    });

    const res = await SELF.fetch("http://example.com/api/usage?refresh=1", { headers: AUTH });
    expect(res.status).toBe(200);
    const u = (await res.json()) as {
      plan: string;
      recommended_max_upload_bytes: number;
      analytics_available: boolean;
      live: { active_videos: number; active_video_bytes: number };
      meters: {
        r2_class_a: { used: number; included: number };
        r2_class_b: { used: number; included: number };
        workers_requests: { used: number; included: number };
        workers_cpu_ms: { used: number; included: number };
      };
      total_estimated_overage_usd: number;
    };

    expect(u.plan).toBe("paid");
    expect(u.recommended_max_upload_bytes).toBe(524_288_000);
    expect(u.analytics_available).toBe(true);
    expect(u.live.active_videos).toBe(1);
    expect(u.live.active_video_bytes).toBe(104_857_600);
    expect(u.meters.r2_class_a.used).toBe(200);
    expect(u.meters.r2_class_a.included).toBe(1_000_000);
    expect(u.meters.r2_class_b.used).toBe(5000);
    expect(u.meters.workers_requests.used).toBe(12000);
    expect(u.meters.workers_requests.included).toBe(10_000_000);
    expect(u.meters.workers_cpu_ms.used).toBe(18000);
    expect(u.total_estimated_overage_usd).toBe(0);
  });

  it("handles unknown plan and GraphQL failures without downgrading 500 MB default", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/subscriptions")) {
        return new Response("forbidden", { status: 403 });
      }
      if (url.endsWith("/graphql")) {
        return new Response("upstream error", { status: 502 });
      }
      return new Response("not mocked", { status: 404 });
    });

    const res = await SELF.fetch("http://example.com/api/usage?refresh=1", { headers: AUTH });
    expect(res.status).toBe(200);
    const u = (await res.json()) as {
      plan: string;
      recommended_max_upload_bytes: number;
      analytics_available: boolean;
      analytics_error?: string;
    };
    expect(u.plan).toBe("unknown");
    expect(u.recommended_max_upload_bytes).toBe(524_288_000);
    expect(u.analytics_available).toBe(false);
    expect(u.analytics_error).toContain("502");
  });
});
