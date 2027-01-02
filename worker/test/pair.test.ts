import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const AUTH = { Authorization: "Bearer test-owner-token-1234567890" };

async function startPair() {
  const res = await SELF.fetch("http://example.com/api/pair/start", { method: "POST" });
  expect(res.status).toBe(200);
  return (await res.json()) as { code: string; secret: string; expires_at: number };
}

describe("QR login pairing", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM pair_codes;");
  });

  it("starts pending, requires auth to approve, then returns the token once", async () => {
    const { code, secret } = await startPair();
    const status = (secretValue: string) =>
      SELF.fetch(
        `http://example.com/api/pair/status?code=${encodeURIComponent(code)}&secret=${encodeURIComponent(secretValue)}`,
      );

    expect(await (await status(secret)).json()).toEqual({ state: "pending" });

    const denied = await SELF.fetch("http://example.com/api/pair/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(denied.status).toBe(401);

    const approved = await SELF.fetch("http://example.com/api/pair/approve", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(approved.status).toBe(200);
    expect(await (await status(secret)).json()).toEqual({
      state: "approved",
      token: "test-owner-token-1234567890",
    });
    // The code is consumed after the first browser claims it.
    expect(await (await status(secret)).json()).toEqual({ state: "expired" });
  });

  it("rejects a wrong secret and expired codes", async () => {
    const { code } = await startPair();
    expect(
      await (
        await SELF.fetch(`http://example.com/api/pair/status?code=${code}&secret=wrong`)
      ).json(),
    ).toEqual({ state: "expired" });

    await env.DB.prepare("UPDATE pair_codes SET expires_at = ? WHERE code = ?")
      .bind(Date.now() - 1, code)
      .run();
    const expired = await SELF.fetch("http://example.com/api/pair/approve", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(expired.status).toBe(404);
  });

  it("serves the public pairing page", async () => {
    const res = await SELF.fetch("http://example.com/pair?code=AbCd1234");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Approve login");
    expect(html).toContain("/api/pair/approve");
  });
});
