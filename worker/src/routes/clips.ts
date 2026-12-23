import { Hono } from "hono";
import { tombstoneItem } from "../lib/expire";
import { logError, logInfo } from "../lib/headers";
import { ttlHoursToMs } from "../lib/ttl";
import type { ItemRow } from "../types";
import { MAX_TEXT_BYTES, insertWithUniqueId } from "./links";

/** The owner's private clipboard. Files are added through /videos with `private: true`. */
export const clipsRoutes = new Hono<{ Bindings: Env }>();

export const CLIP_TTL_HOURS = 24;

type ClipRow = Pick<ItemRow, "id" | "text_body" | "filename" | "mime" | "size" | "created_at" | "expires_at">;

clipsRoutes.get("/clips", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, text_body, filename, mime, size, created_at, expires_at FROM items
     WHERE private = 1 AND status = 'active' AND expires_at > ?
     ORDER BY created_at DESC`,
  )
    .bind(Date.now())
    .all<ClipRow>();
  return c.json({ clips: results.map(({ text_body, ...row }) => ({ ...row, text: text_body })) });
});

clipsRoutes.post("/clips", async (c) => {
  let body: { text?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const text = typeof body.text === "string" ? body.text : "";
  if (!text.trim()) {
    return c.json({ error: "Non-empty text required" }, 400);
  }
  const size = new TextEncoder().encode(text).length;
  if (size > MAX_TEXT_BYTES) {
    return c.json({ error: `Text must be at most ${MAX_TEXT_BYTES} bytes (UTF-8)` }, 413);
  }

  const now = Date.now();
  const id = await insertWithUniqueId(async (candidate) => {
    await c.env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, text_body, size, created_at, expires_at, private)
       VALUES (?, 'text', 'active', ?, ?, ?, ?, ?, 1)`,
    )
      .bind(candidate, CLIP_TTL_HOURS, text, size, now, now + ttlHoursToMs(CLIP_TTL_HOURS))
      .run();
  });
  logInfo("clip_created", { id, size });
  return c.json({ id }, 201);
});

/** Shares a separate copy of a file, so removing one never touches the other. Text and links use /texts and /links. */
clipsRoutes.post("/clips/:id/share", async (c) => {
  const clip = await c.env.DB.prepare(
    `SELECT id, filename, mime, size FROM items
     WHERE id = ? AND private = 1 AND kind = 'video' AND status = 'active' AND expires_at > ?`,
  )
    .bind(c.req.param("id"), Date.now())
    .first<Pick<ItemRow, "id" | "filename" | "mime" | "size">>();
  const file = clip && (await c.env.VIDEOS.get(`v/${clip.id}`));
  if (!file) {
    return c.json({ error: "Not found" }, 404);
  }

  const now = Date.now();
  const expiresAt = now + ttlHoursToMs(CLIP_TTL_HOURS);
  // 'uploading' until the copy is complete, so the cron cleans up an interrupted one.
  const id = await insertWithUniqueId(async (candidate) => {
    await c.env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, filename, mime, size, created_at, expires_at)
       VALUES (?, 'video', 'uploading', ?, ?, ?, ?, ?, ?)`,
    )
      .bind(candidate, CLIP_TTL_HOURS, clip.filename, clip.mime, clip.size, now, expiresAt)
      .run();
  });
  try {
    await c.env.VIDEOS.put(`v/${id}`, file.body, { httpMetadata: { contentType: clip.mime ?? undefined } });
    const { meta } = await c.env.DB.prepare("UPDATE items SET status = 'active' WHERE id = ? AND status = 'uploading'").bind(id).run();
    // The owner removed the copy while it was being made.
    if (meta.changes === 0) {
      await c.env.VIDEOS.delete(`v/${id}`);
      return c.json({ error: "The copy was removed" }, 409);
    }
  } catch (err) {
    logError("clip_share_failed", err, { id });
    await tombstoneItem(c.env, { id, kind: "video", status: "uploading", upload_id: null });
    return c.json({ error: "Could not copy the file" }, 500);
  }
  logInfo("clip_shared", { id, size: clip.size });
  return c.json({ id, short_url: new URL(`/${id}`, c.req.url).toString(), expires_at: expiresAt }, 201);
});

clipsRoutes.get("/clips/:id/file", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    "SELECT mime FROM items WHERE id = ? AND private = 1 AND kind = 'video' AND status = 'active' AND expires_at > ?",
  )
    .bind(id, Date.now())
    .first<Pick<ItemRow, "mime">>();
  const file = row && (await c.env.VIDEOS.get(`v/${id}`));
  if (!file) {
    return c.json({ error: "Not found" }, 404);
  }
  return new Response(file.body, {
    headers: {
      "Content-Type": row.mime ?? "application/octet-stream",
      "Content-Length": file.size.toString(),
      // Never shown as a page on this origin, whatever the file is.
      "Content-Disposition": "attachment",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
});
