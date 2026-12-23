import { Hono } from "hono";
import { tombstoneItem } from "../lib/expire";
import { logError, logInfo } from "../lib/headers";
import { generateId, isValidId } from "../lib/id";
import { refreshPendingItemScans, submitAndSaveItemScan } from "../lib/scanner";
import { parseHttpUrl, parseTtlHours, ttlHoursToMs } from "../lib/ttl";
import type { ItemRow, OwnerItemDto, ScanReport } from "../types";

export const linksRoutes = new Hono<{ Bindings: Env }>();

export const MAX_TEXT_BYTES = 100_000;
const TEXT_PREVIEW_CHARS = 120;

function parseReport(raw: string | null): ScanReport | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ScanReport;
  } catch {
    return null;
  }
}

export function toOwnerDto(row: ItemRow): OwnerItemDto {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    ttl_hours: row.ttl_hours,
    short_path: `/${row.id}`,
    target_url: row.target_url,
    filename: row.filename,
    mime: row.mime,
    size: row.size,
    duration_s: row.duration_s,
    has_thumb: row.has_thumb === 1,
    created_at: row.created_at,
    expires_at: row.expires_at,
    views: row.views,
    scan_uuid: row.scan_uuid,
    scan_status: row.scan_status,
    scan_report: parseReport(row.scan_report),
    scanned_at: row.scanned_at,
    // Slice by code point so CJK / emoji are never cut mid-character.
    text_preview: row.text_body === null ? null : Array.from(row.text_body).slice(0, TEXT_PREVIEW_CHARS).join(""),
  };
}

export async function insertWithUniqueId(
  buildInsert: (id: string) => Promise<void>,
): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = generateId();
    try {
      await buildInsert(id);
      return id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE") || msg.includes("PRIMARY KEY")) {
        continue;
      }
      throw err;
    }
  }
  throw new Error("Failed to allocate unique short ID after 5 attempts");
}

linksRoutes.get("/health", (c) => {
  const maxUploadBytes = Number(c.env.MAX_UPLOAD_BYTES) || 524_288_000;
  return c.json({
    ok: true,
    version: "0.1.0",
    max_upload_bytes: maxUploadBytes,
  });
});

linksRoutes.post("/links", async (c) => {
  let body: { url?: unknown; ttl_hours?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const parsedUrl = parseHttpUrl(body.url);
  if (!parsedUrl) {
    return c.json({ error: "Valid http:// or https:// URL required" }, 400);
  }

  const ttlHours = parseTtlHours(body.ttl_hours);
  if (ttlHours === null) {
    return c.json({ error: "ttl_hours must be 2, 12, 24, or 48" }, 400);
  }

  const now = Date.now();
  const expiresAt = now + ttlHoursToMs(ttlHours);
  const targetUrl = parsedUrl.toString();

  const id = await insertWithUniqueId(async (candidate) => {
    await c.env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, target_url, created_at, expires_at)
       VALUES (?, 'url', 'active', ?, ?, ?, ?)`,
    )
      .bind(candidate, ttlHours, targetUrl, now, expiresAt)
      .run();
  });

  c.executionCtx.waitUntil(submitAndSaveItemScan(c.env, id, targetUrl));
  logInfo("link_created", { id, ttl_hours: ttlHours });
  const shortUrl = new URL(`/${id}`, c.req.url).toString();
  return c.json({ id, short_url: shortUrl, expires_at: expiresAt }, 201);
});

linksRoutes.post("/texts", async (c) => {
  let body: { text?: unknown; ttl_hours?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const text = typeof body.text === "string" ? body.text : "";
  if (!text.trim()) {
    return c.json({ error: "Non-empty text required" }, 400);
  }
  // Limit by UTF-8 bytes: CJK characters take 3 bytes each.
  const byteLen = new TextEncoder().encode(text).length;
  if (byteLen > MAX_TEXT_BYTES) {
    return c.json({ error: `Text must be at most ${MAX_TEXT_BYTES} bytes (UTF-8)` }, 413);
  }

  const ttlHours = parseTtlHours(body.ttl_hours);
  if (ttlHours === null) {
    return c.json({ error: "ttl_hours must be 2, 12, 24, or 48" }, 400);
  }

  const now = Date.now();
  const expiresAt = now + ttlHoursToMs(ttlHours);
  const id = await insertWithUniqueId(async (candidate) => {
    await c.env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, text_body, size, created_at, expires_at)
       VALUES (?, 'text', 'active', ?, ?, ?, ?, ?)`,
    )
      .bind(candidate, ttlHours, text, byteLen, now, expiresAt)
      .run();
  });

  logInfo("text_created", { id, ttl_hours: ttlHours });
  const shortUrl = new URL(`/${id}`, c.req.url).toString();
  return c.json({ id, short_url: shortUrl, expires_at: expiresAt }, 201);
});

linksRoutes.get("/items", async (c) => {
  await refreshPendingItemScans(c.env, 5).catch((err) => {
    logError("refresh_pending_scans_failed", err);
  });
  const now = Date.now();
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM items
     WHERE private = 0 AND status IN ('active', 'uploading') AND expires_at > ?
     ORDER BY created_at DESC`,
  )
    .bind(now)
    .all<ItemRow>();

  return c.json({ items: results.map(toOwnerDto) });
});

linksRoutes.delete("/items/:id", async (c) => {
  const id = c.req.param("id");
  if (!isValidId(id)) {
    return c.json({ error: "Not found" }, 404);
  }

  const row = await c.env.DB.prepare(
    `SELECT id, kind, status, upload_id FROM items WHERE id = ?`,
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status" | "upload_id">>();

  if (!row) {
    return c.json({ error: "Not found" }, 404);
  }

  if (row.status !== "expired") {
    try {
      await tombstoneItem(c.env, row);
    } catch (err) {
      logError("delete_item_failed", err, { id });
      return c.json({ error: "Failed to delete item" }, 500);
    }
  }

  logInfo("item_deleted", { id });
  return c.json({ ok: true });
});
