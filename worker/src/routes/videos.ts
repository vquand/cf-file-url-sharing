import { Hono } from "hono";
import { cleanupItemResources } from "../lib/expire";
import { logError, logInfo } from "../lib/headers";
import { isValidId } from "../lib/id";
import { parseTtlHours, ttlHoursToMs } from "../lib/ttl";
import type { ItemRow } from "../types";
import { insertWithUniqueId } from "./links";

export const videosRoutes = new Hono<{ Bindings: Env }>();

export const PART_SIZE_BYTES = 52_428_800; // 50 MiB
const MAX_PART_BODY_BYTES = 60 * 1024 * 1024;
const MAX_THUMB_BYTES = 1_048_576; // 1 MiB
export const STALE_UPLOAD_TTL_MS = 6 * 3600 * 1000;

const EXT_TO_MIME: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  // Photos are stored as kind 'video' with an image type. A new kind would break installed desktop apps.
  // SVG stays out: it can run scripts.
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

const ALLOWED_MIMES = new Set(Object.values(EXT_TO_MIME));

function resolveVideoMime(filename: string, rawMime: unknown): string | null {
  const dot = filename.lastIndexOf(".");
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
  if (ext && EXT_TO_MIME[ext]) {
    return EXT_TO_MIME[ext];
  }
  if (typeof rawMime === "string") {
    const clean = rawMime.split(";")[0].trim().toLowerCase();
    if (clean === "video/matroska") return "video/x-matroska";
    if (ALLOWED_MIMES.has(clean)) return clean;
  }
  return null;
}

export function extFromVideoMime(mime: string | null): string {
  switch (mime) {
    case "video/quicktime":
      return "mov";
    case "video/webm":
      return "webm";
    case "video/x-matroska":
      return "mkv";
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return "mp4";
  }
}

videosRoutes.post("/videos", async (c) => {
  let body: {
    filename?: unknown;
    size?: unknown;
    mime?: unknown;
    ttl_hours?: unknown;
    duration_s?: unknown;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const filename = typeof body.filename === "string" ? body.filename.trim() : "";
  if (!filename || filename.length > 512) {
    return c.json({ error: "Valid filename is required" }, 400);
  }

  const size = typeof body.size === "number" ? body.size : NaN;
  if (!Number.isInteger(size) || size <= 0) {
    return c.json({ error: "Valid positive integer size is required" }, 400);
  }

  const maxUploadBytes = Number(c.env.MAX_UPLOAD_BYTES) || 524_288_000;
  if (size > maxUploadBytes) {
    return c.json(
      { error: `File size ${size} exceeds maximum allowed ${maxUploadBytes} bytes` },
      413,
    );
  }

  const mime = resolveVideoMime(filename, body.mime);
  if (!mime) {
    return c.json({ error: "Unsupported format (allowed: mp4, mov, webm, mkv, m4v, jpg, png, webp, gif)" }, 400);
  }

  const ttlHours = parseTtlHours(body.ttl_hours);
  if (ttlHours === null) {
    return c.json({ error: "ttl_hours must be 2, 12, 24, or 48" }, 400);
  }

  const durationS =
    typeof body.duration_s === "number" && Number.isFinite(body.duration_s) && body.duration_s >= 0
      ? body.duration_s
      : null;

  const now = Date.now();
  const staleExpiry = now + STALE_UPLOAD_TTL_MS;
  let uploadId = "";

  const id = await insertWithUniqueId(async (candidate) => {
    const mpu = await c.env.VIDEOS.createMultipartUpload(`v/${candidate}`, {
      httpMetadata: { contentType: mime },
    });
    try {
      await c.env.DB.prepare(
        `INSERT INTO items (id, kind, status, ttl_hours, filename, mime, size, duration_s, upload_id, created_at, expires_at)
         VALUES (?, 'video', 'uploading', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(candidate, ttlHours, filename, mime, size, durationS, mpu.uploadId, now, staleExpiry)
        .run();
      uploadId = mpu.uploadId;
    } catch (err) {
      await mpu.abort().catch(() => {});
      throw err;
    }
  });

  logInfo("video_upload_started", { id, size, mime, ttl_hours: ttlHours });
  return c.json({ id, upload_id: uploadId, part_size: PART_SIZE_BYTES }, 201);
});

videosRoutes.put("/videos/:id/parts/:n", async (c) => {
  const id = c.req.param("id");
  const nRaw = c.req.param("n");
  if (!isValidId(id)) {
    return c.json({ error: "Not found" }, 404);
  }
  const partNumber = Number(nRaw);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return c.json({ error: "Invalid part number" }, 400);
  }

  const contentLenHeader = c.req.header("Content-Length");
  if (contentLenHeader !== undefined) {
    const contentLen = Number(contentLenHeader);
    if (Number.isFinite(contentLen) && contentLen > MAX_PART_BODY_BYTES) {
      return c.json({ error: "Part exceeds maximum part size" }, 413);
    }
  }

  const row = await c.env.DB.prepare(
    `SELECT id, kind, status, upload_id FROM items WHERE id = ?`,
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status" | "upload_id">>();

  if (!row || row.kind !== "video") {
    return c.json({ error: "Not found" }, 404);
  }
  if (row.status !== "uploading" || !row.upload_id) {
    return c.json({ error: "Upload is not active" }, 409);
  }

  const mpu = c.env.VIDEOS.resumeMultipartUpload(`v/${id}`, row.upload_id);
  const body = c.req.raw.body;
  if (!body) {
    return c.json({ error: "Empty part body" }, 400);
  }

  let uploaded: R2UploadedPart;
  if (contentLenHeader !== undefined) {
    try {
      uploaded = await mpu.uploadPart(partNumber, body);
    } catch (err) {
      logError("upload_part_stream_failed", err, { id, partNumber });
      return c.json({ error: "Failed to upload part" }, 502);
    }
  } else {
    const buf = await c.req.arrayBuffer();
    if (buf.byteLength > MAX_PART_BODY_BYTES) {
      return c.json({ error: "Part exceeds maximum part size" }, 413);
    }
    try {
      uploaded = await mpu.uploadPart(partNumber, buf);
    } catch (err) {
      logError("upload_part_buffer_failed", err, { id, partNumber });
      return c.json({ error: "Failed to upload part" }, 502);
    }
  }

  return c.json({ part_number: uploaded.partNumber, etag: uploaded.etag });
});

videosRoutes.post("/videos/:id/complete", async (c) => {
  const id = c.req.param("id");
  if (!isValidId(id)) {
    return c.json({ error: "Not found" }, 404);
  }

  let body: { parts?: Array<{ partNumber?: unknown; etag?: unknown }>; stripped?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  if (!Array.isArray(body.parts) || body.parts.length === 0) {
    return c.json({ error: "Non-empty parts array is required" }, 400);
  }

  const parts: R2UploadedPart[] = [];
  for (const p of body.parts) {
    if (
      typeof p?.partNumber !== "number" ||
      !Number.isInteger(p.partNumber) ||
      p.partNumber < 1 ||
      typeof p.etag !== "string" ||
      !p.etag
    ) {
      return c.json({ error: "Invalid part descriptor" }, 400);
    }
    parts.push({ partNumber: p.partNumber, etag: p.etag });
  }
  parts.sort((a, b) => a.partNumber - b.partNumber);

  const row = await c.env.DB.prepare(
    `SELECT id, kind, status, ttl_hours, upload_id, mime FROM items WHERE id = ?`,
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status" | "ttl_hours" | "upload_id" | "mime">>();

  if (!row || row.kind !== "video") {
    return c.json({ error: "Not found" }, 404);
  }
  if (row.status !== "uploading" || !row.upload_id) {
    return c.json({ error: "Upload is not active" }, 409);
  }
  // `stripped`: the client already removed location, camera and author details.
  const stripped = body.stripped === true;
  if (!stripped && row.mime?.startsWith("image/") && row.mime !== "image/gif") {
    return c.json({ error: "Remove the photo's metadata before uploading it" }, 400);
  }

  const mpu = c.env.VIDEOS.resumeMultipartUpload(`v/${id}`, row.upload_id);
  let completedObj: R2Object;
  try {
    completedObj = await mpu.complete(parts);
  } catch (err) {
    logError("multipart_complete_failed", err, { id });
    return c.json({ error: "Failed to complete multipart upload" }, 400);
  }

  const maxUploadBytes = Number(c.env.MAX_UPLOAD_BYTES) || 524_288_000;
  if (completedObj.size > maxUploadBytes) {
    await Promise.all([
      c.env.VIDEOS.delete(`v/${id}`).catch(() => {}),
      c.env.VIDEOS.delete(`t/${id}`).catch(() => {}),
    ]);
    await c.env.DB.prepare("DELETE FROM items WHERE id = ?").bind(id).run();
    return c.json(
      { error: `Uploaded size ${completedObj.size} exceeds maximum allowed ${maxUploadBytes} bytes` },
      413,
    );
  }

  const now = Date.now();
  const ttlHours = parseTtlHours(row.ttl_hours) ?? 24;
  const expiresAt = now + ttlHoursToMs(ttlHours);

  const shortUrl = new URL(`/${id}`, c.req.url).toString();

  if (!stripped) {
    // Stays private until the container has removed the metadata.
    await c.env.DB.prepare("UPDATE items SET size = ?, upload_id = NULL WHERE id = ?").bind(completedObj.size, id).run();
    await c.env.DOWNLOADER.getByName(id).enqueue({ id, ttlHours });
    logInfo("video_strip_started", { id, size: completedObj.size });
    return c.json({ id, short_url: shortUrl, expires_at: expiresAt, processing: true }, 202);
  }

  await c.env.DB.prepare(
    `UPDATE items
     SET status = 'active', size = ?, upload_id = NULL, expires_at = ?
     WHERE id = ?`,
  )
    .bind(completedObj.size, expiresAt, id)
    .run();

  logInfo("video_upload_completed", { id, size: completedObj.size, parts: parts.length, ttl_hours: ttlHours });
  return c.json({ id, short_url: shortUrl, expires_at: expiresAt });
});

videosRoutes.delete("/videos/:id/upload", async (c) => {
  const id = c.req.param("id");
  if (!isValidId(id)) {
    return c.json({ error: "Not found" }, 404);
  }

  const row = await c.env.DB.prepare(
    `SELECT id, kind, status, upload_id FROM items WHERE id = ?`,
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status" | "upload_id">>();

  if (!row || row.kind !== "video") {
    return c.json({ error: "Not found" }, 404);
  }
  if (row.status !== "uploading") {
    return c.json({ error: "Upload already finalized" }, 409);
  }

  await cleanupItemResources(c.env, row);
  await c.env.DB.prepare("DELETE FROM items WHERE id = ?").bind(id).run();

  logInfo("video_upload_aborted", { id });
  return c.json({ ok: true });
});

videosRoutes.put("/videos/:id/thumb", async (c) => {
  const id = c.req.param("id");
  if (!isValidId(id)) {
    return c.json({ error: "Not found" }, 404);
  }

  const ct = (c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (ct !== "image/jpeg") {
    return c.json({ error: "Content-Type must be image/jpeg" }, 400);
  }

  const lenHeader = c.req.header("Content-Length");
  if (lenHeader !== undefined && Number(lenHeader) > MAX_THUMB_BYTES) {
    return c.json({ error: "Thumbnail exceeds 1 MiB limit" }, 413);
  }

  const row = await c.env.DB.prepare(
    `SELECT id, kind, status FROM items WHERE id = ?`,
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status">>();

  if (!row || row.kind !== "video" || row.status === "expired") {
    return c.json({ error: "Not found" }, 404);
  }

  const buf = await c.req.arrayBuffer();
  if (buf.byteLength === 0 || buf.byteLength > MAX_THUMB_BYTES) {
    return c.json({ error: "Thumbnail must be between 1 byte and 1 MiB" }, buf.byteLength > MAX_THUMB_BYTES ? 413 : 400);
  }

  await c.env.VIDEOS.put(`t/${id}`, buf, {
    httpMetadata: { contentType: "image/jpeg" },
  });
  await c.env.DB.prepare("UPDATE items SET has_thumb = 1 WHERE id = ?").bind(id).run();

  return c.json({ ok: true });
});
