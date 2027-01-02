import { Hono, type Context } from "hono";
import { hashSecret, verifyBearerToken, verifySecretHash } from "../lib/auth";
import { generateId } from "../lib/id";
import { MAX_LIVE_ANONYMOUS_PAIR_CODES, MAX_LIVE_PAIR_CODES_PER_CLIENT, PAIR_TTL_MS, pairCheck, pairClientKey } from "../lib/pair";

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

function pairJson(c: Context<{ Bindings: Env }>, data: unknown, status = 200): Response {
  return c.json(data, status as 200, { "Cache-Control": "no-store" });
}

async function readPairBody(c: Context<{ Bindings: Env }>): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringField(body: Record<string, unknown> | null, key: string): string {
  const value = body?.[key];
  return typeof value === "string" ? value : "";
}

async function isOwnerRequest(c: Context<{ Bindings: Env }>): Promise<boolean> {
  const expected = c.env.API_TOKEN;
  if (!expected) return false;
  const header = c.req.header("Authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  return verifyBearerToken(header.slice(7).trim(), expected);
}

export const pairRoutes = new Hono<{ Bindings: Env }>();

pairRoutes.post("/pair/start", async (c) => {
  const now = Date.now();
  await c.env.DB.prepare("DELETE FROM pair_codes WHERE expires_at <= ?").bind(now).run();

  // The owner's browser gets an unlimited code; anonymous requests are capped per /64 or IP and globally.
  const owner = await isOwnerRequest(c);
  const code = generateId();
  const secret = randomSecret();
  const expiresAt = now + PAIR_TTL_MS;
  if (owner) {
    await c.env.DB.prepare(
      "INSERT INTO pair_codes (code, secret_hash, client_hash, created_at, expires_at) VALUES (?, ?, '', ?, ?)",
    )
      .bind(code, await hashSecret(secret), now, expiresAt)
      .run();
  } else {
    const ip = (c.req.header("CF-Connecting-IP") ?? "unknown").trim() || "unknown";
    const clientHash = await hashSecret(pairClientKey(ip));
    // Single statement so parallel requests cannot race past either cap.
    const result = await c.env.DB.prepare(
      `INSERT INTO pair_codes (code, secret_hash, client_hash, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM pair_codes WHERE client_hash = ? AND expires_at > ?) < ?
         AND (SELECT COUNT(*) FROM pair_codes WHERE client_hash <> '' AND expires_at > ?) < ?`,
    )
      .bind(
        code,
        await hashSecret(secret),
        clientHash,
        now,
        expiresAt,
        clientHash,
        now,
        MAX_LIVE_PAIR_CODES_PER_CLIENT,
        now,
        MAX_LIVE_ANONYMOUS_PAIR_CODES,
      )
      .run();
    if ((result.meta.changes ?? 0) === 0) {
      return pairJson(c, { error: "Too many login codes. Try again soon." }, 429);
    }
  }
  return pairJson(c, { code, secret, check: pairCheck(code), expires_at: expiresAt });
});

pairRoutes.post("/pair/status", async (c) => {
  const body = await readPairBody(c);
  if (!body) return pairJson(c, { error: "Invalid JSON body" }, 400);
  const code = stringField(body, "code");
  const secret = stringField(body, "secret");
  if (!code || !secret) return pairJson(c, { state: "expired" });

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
    return pairJson(c, { state: "expired" });
  }
  if (!row.approved_at) return pairJson(c, { state: "pending" });
  if (!c.env.API_TOKEN) return pairJson(c, { error: "API_TOKEN is not configured" }, 500);

  // One-time claim: the browser waiting for this code is now logged in.
  const claim = await c.env.DB.prepare(
    "DELETE FROM pair_codes WHERE code = ? AND approved_at IS NOT NULL",
  )
    .bind(code)
    .run();
  if ((claim.meta.changes ?? 0) === 0) return pairJson(c, { state: "expired" });
  return pairJson(c, { state: "approved", token: c.env.API_TOKEN });
});

pairRoutes.post("/pair/approve", async (c) => {
  const body = await readPairBody(c);
  if (!body) return pairJson(c, { error: "Invalid JSON body" }, 400);
  const code = stringField(body, "code");
  if (!code) return pairJson(c, { error: "Missing code" }, 400);

  const now = Date.now();
  const res = await c.env.DB.prepare(
    "UPDATE pair_codes SET approved_at = ? WHERE code = ? AND expires_at > ? AND approved_at IS NULL",
  )
    .bind(now, code, now)
    .run();
  if ((res.meta.changes ?? 0) > 0) return pairJson(c, { ok: true });

  const existing = await c.env.DB.prepare(
    "SELECT approved_at, expires_at FROM pair_codes WHERE code = ?",
  )
    .bind(code)
    .first<Pick<PairRow, "approved_at" | "expires_at">>();
  if (existing && existing.expires_at > now && existing.approved_at) return pairJson(c, { ok: true });
  return pairJson(c, { error: "QR code expired" }, 404);
});

pairRoutes.post("/pair/cancel", async (c) => {
  const body = await readPairBody(c);
  if (!body) return pairJson(c, { error: "Invalid JSON body" }, 400);
  const code = stringField(body, "code");
  const secret = stringField(body, "secret");
  if (!code || !secret) return pairJson(c, { error: "Missing code" }, 400);

  const row = await c.env.DB.prepare("SELECT secret_hash FROM pair_codes WHERE code = ?")
    .bind(code)
    .first<Pick<PairRow, "secret_hash">>();
  if (row && (await verifySecretHash(secret, row.secret_hash))) {
    await c.env.DB.prepare("DELETE FROM pair_codes WHERE code = ?").bind(code).run();
  }
  return pairJson(c, { ok: true });
});
