import type { Context, Next } from "hono";

const encoder = new TextEncoder();

export async function hashSecret(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifySecretHash(provided: string, expectedHash: string): Promise<boolean> {
  if (!provided || !/^[0-9a-f]{64}$/i.test(expectedHash)) return false;
  const expected = new Uint8Array(expectedHash.match(/../g)!.map((h) => parseInt(h, 16)));
  const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(provided)));
  return crypto.subtle.timingSafeEqual(actual, expected);
}

export async function verifyBearerToken(
  provided: string,
  expected: string,
): Promise<boolean> {
  if (!provided || !expected) return false;
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

export async function requireOwnerAuth(
  c: Context<{ Bindings: Env }>,
  next: Next,
): Promise<Response | void> {
  const expected = c.env.API_TOKEN;
  if (!expected) {
    console.error(JSON.stringify({ message: "API_TOKEN secret is not configured" }));
    return c.json({ error: "Unauthorized" }, 401);
  }

  const authHeader = c.req.header("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const provided = authHeader.slice(7).trim();
  const ok = await verifyBearerToken(provided, expected);
  if (!ok) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  await next();
}
