import { Hono } from "hono";
import { isDownloadableUrl } from "../lib/downloader";
import { logInfo } from "../lib/headers";
import { isValidId } from "../lib/id";
import { parseHttpUrl, parseTtlHours } from "../lib/ttl";
import type { ItemRow } from "../types";
import { insertWithUniqueId } from "./links";
import { STALE_UPLOAD_TTL_MS } from "./videos";

export const downloadsRoutes = new Hono<{ Bindings: Env }>();

downloadsRoutes.post("/downloads", async (c) => {
  let body: { url?: unknown; ttl_hours?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const url = parseHttpUrl(body.url);
  if (!url || !isDownloadableUrl(url)) {
    return c.json({ error: "A YouTube, Facebook or TikTok URL is required" }, 400);
  }
  const ttlHours = parseTtlHours(body.ttl_hours);
  if (ttlHours === null) {
    return c.json({ error: "ttl_hours must be 2, 12, 24, or 48" }, 400);
  }

  const now = Date.now();
  const id = await insertWithUniqueId(async (candidate) => {
    await c.env.DB.prepare(
      `INSERT INTO items (id, kind, status, ttl_hours, target_url, filename, mime, created_at, expires_at)
       VALUES (?, 'video', 'uploading', ?, ?, ?, 'video/mp4', ?, ?)`,
    )
      .bind(candidate, ttlHours, url.toString(), url.hostname, now, now + STALE_UPLOAD_TTL_MS)
      .run();
  });
  await c.env.DOWNLOADER.getByName(id).enqueue({ id, url: url.toString(), ttlHours });

  logInfo("download_started", { id, host: url.hostname, ttl_hours: ttlHours });
  return c.json({ id }, 202);
});

downloadsRoutes.get("/downloads/:id", async (c) => {
  const id = c.req.param("id");
  if (!isValidId(id)) {
    return c.json({ error: "Not found" }, 404);
  }
  const row = await c.env.DB.prepare("SELECT status, expires_at FROM items WHERE id = ? AND kind = 'video'")
    .bind(id)
    .first<Pick<ItemRow, "status" | "expires_at">>();

  if (row?.status === "active") {
    const shortUrl = new URL(`/${id}`, c.req.url).toString();
    return c.json({ state: "done", short_url: shortUrl, expires_at: row.expires_at });
  }
  if (row?.status === "uploading") {
    return c.json({ state: "working", phase: await c.env.DOWNLOADER.getByName(id).getPhase() });
  }
  const error = row ? null : await c.env.DOWNLOADER.getByName(id).getError();
  // `removed`: the owner deleted it, so the desktop app must not fetch it again.
  return c.json({ state: "error", error: error ?? "This download no longer exists", removed: error === null });
});
