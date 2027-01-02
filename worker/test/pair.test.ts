import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_LIVE_PAIR_CODES, pairCheck } from "../src/lib/pair";

const AUTH = { Authorization: "Bearer test-owner-token-1234567890" };

async function startPair() {
  const res = await SELF.fetch("http://example.com/api/pair/start", { method: "POST" });
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return (await res.json()) as { code: string; secret: string; check: string; expires_at: number };
}

function pairPost(path: string, body: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(`http://example.com${path}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("QR login pairing", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM pair_codes;");
  });

  it("starts pending, requires auth to approve, then returns the token once", async () => {
    const { code, secret, check } = await startPair();
    expect(check).toMatch(/^\d{3}$/);
    expect(check).toBe(pairCheck(code));

    const pending = await pairPost("/api/pair/status", { code, secret });
    expect(pending.headers.get("Cache-Control")).toBe("no-store");
    expect(await pending.json()).toEqual({ state: "pending" });

    const denied = await pairPost("/api/pair/approve", { code });
    expect(denied.status).toBe(401);

    const approved = await pairPost("/api/pair/approve", { code }, AUTH);
    expect(approved.status).toBe(200);
    expect(approved.headers.get("Cache-Control")).toBe("no-store");

    const claimed = await pairPost("/api/pair/status", { code, secret });
    expect(claimed.headers.get("Cache-Control")).toBe("no-store");
    expect(await claimed.json()).toEqual({
      state: "approved",
      token: "test-owner-token-1234567890",
    });
    // The code is consumed after the first browser claims it.
    expect(await (await pairPost("/api/pair/status", { code, secret })).json()).toEqual({ state: "expired" });
  });

  it("rejects a wrong secret, non-object bodies, and expired codes", async () => {
    const { code } = await startPair();
    expect(await (await pairPost("/api/pair/status", { code, secret: "wrong" })).json()).toEqual({
      state: "expired",
    });
    expect((await pairPost("/api/pair/approve", null, AUTH)).status).toBe(400);
    expect((await pairPost("/api/pair/status", null)).status).toBe(400);

    await env.DB.prepare("UPDATE pair_codes SET expires_at = ? WHERE code = ?")
      .bind(Date.now() - 1, code)
      .run();
    const expired = await pairPost("/api/pair/approve", { code }, AUTH);
    expect(expired.status).toBe(404);
  });

  it("cancels a pairing session with its secret and blocks new sessions at the live cap", async () => {
    const session = await startPair();
    const wrong = await pairPost("/api/pair/cancel", { code: session.code, secret: "wrong" });
    expect(wrong.status).toBe(200);
    expect(await (await pairPost("/api/pair/status", session)).json()).toEqual({ state: "pending" });

    const cancelled = await pairPost("/api/pair/cancel", session);
    expect(cancelled.status).toBe(200);
    expect(await (await pairPost("/api/pair/status", session)).json()).toEqual({ state: "expired" });

    const now = Date.now();
    await env.DB.prepare(
      `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
       INSERT INTO pair_codes (code, secret_hash, created_at, expires_at)
       SELECT printf('Cap%05d', x), ?, ?, ? FROM seq`,
    )
      .bind(MAX_LIVE_PAIR_CODES, "0".repeat(64), now, now + 60_000)
      .run();
    expect((await SELF.fetch("http://example.com/api/pair/start", { method: "POST" })).status).toBe(429);
  });

  it("serves the public pairing page with the check code", async () => {
    const res = await SELF.fetch("http://example.com/pair?code=AbCd1234");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Approve login");
    expect(html).toContain(pairCheck("AbCd1234"));
    expect(html).toContain("/api/pair/approve");
  });
});
