import { Hono } from "hono";
import { hashSecret, verifySecretHash } from "../lib/auth";
import { generateId } from "../lib/id";

export const PAIR_TTL_MS = 2 * 60 * 1000;

type PairRow = {
  code: string;
  secret_hash: string;
  expires_at: number;
  approved_at: number | null;
};

function randomSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export const pairRoutes = new Hono<{ Bindings: Env }>();

pairRoutes.post("/pair/start", async (c) => {
  const now = Date.now();
  await c.env.DB.prepare("DELETE FROM pair_codes WHERE expires_at <= ?").bind(now).run();
  const code = generateId();
  const secret = randomSecret();
  const expiresAt = now + PAIR_TTL_MS;
  await c.env.DB.prepare(
    "INSERT INTO pair_codes (code, secret_hash, created_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(code, await hashSecret(secret), now, expiresAt)
    .run();
  return c.json({ code, secret, expires_at: expiresAt });
});

pairRoutes.get("/pair/status", async (c) => {
  const code = c.req.query("code") ?? "";
  const secret = c.req.query("secret") ?? "";
  if (!code || !secret) return c.json({ state: "expired" });

  const row = await c.env.DB.prepare(
    "SELECT code, secret_hash, expires_at, approved_at FROM pair_codes WHERE code = ?",
  )
    .bind(code)
    .first<PairRow>();
  const now = Date.now();
  if (!row || row.expires_at <= now || !(await verifySecretHash(secret, row.secret_hash))) {
    if (row && row.expires_at <= now) {
      await c.env.DB.prepare("DELETE FROM pair_codes WHERE code = ?").bind(code).run();
    }
    return c.json({ state: "expired" });
  }
  if (!row.approved_at) return c.json({ state: "pending" });
  if (!c.env.API_TOKEN) return c.json({ error: "API_TOKEN is not configured" }, 500);

  // One-time claim: the browser waiting for this code is now logged in.
  const claim = await c.env.DB.prepare(
    "DELETE FROM pair_codes WHERE code = ? AND approved_at IS NOT NULL",
  )
    .bind(code)
    .run();
  if ((claim.meta.changes ?? 0) === 0) return c.json({ state: "expired" });
  return c.json({ state: "approved", token: c.env.API_TOKEN });
});

pairRoutes.post("/pair/approve", async (c) => {
  let body: { code?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const code = typeof body.code === "string" ? body.code : "";
  if (!code) return c.json({ error: "Missing code" }, 400);

  const now = Date.now();
  const res = await c.env.DB.prepare(
    "UPDATE pair_codes SET approved_at = ? WHERE code = ? AND expires_at > ? AND approved_at IS NULL",
  )
    .bind(now, code, now)
    .run();
  if ((res.meta.changes ?? 0) > 0) return c.json({ ok: true });

  const existing = await c.env.DB.prepare(
    "SELECT approved_at, expires_at FROM pair_codes WHERE code = ?",
  )
    .bind(code)
    .first<Pick<PairRow, "approved_at" | "expires_at">>();
  if (existing && existing.expires_at > now && existing.approved_at) return c.json({ ok: true });
  return c.json({ error: "QR code expired" }, 404);
});
