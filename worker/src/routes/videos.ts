import { Hono } from "hono";
import { cleanupItemResources } from "../lib/expire";
import { logError, logInfo } from "../lib/headers";
import { isValidId } from "../lib/id";
import { parseTtlHours, ttlHoursToMs } from "../lib/ttl";
import type { ItemRow } from "../types";
import { CLIP_TTL_HOURS } from "./clips";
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

/** False for a file copied from the clipboard, such as a PDF: it is only offered as a download. */
export const isMedia = (mime: string | null) => mime === null || ALLOWED_MIMES.has(mime);

const PLAIN_MIME = "application/octet-stream";

/** The clipboard takes any file, except photo types whose location data cannot be removed. */
function resolvePrivateMime(filename: string, rawMime: unknown): string | null {
  let mime = typeof rawMime === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(rawMime) ? rawMime.toLowerCase() : PLAIN_MIME;
  // Some systems call a TypeScript file video/mp2t. The content check finds the real videos.
  if (mime === "video/mp2t") mime = PLAIN_MIME;
  // The container turns every other video type into a clean MP4.
  if (mime.startsWith("video/") || /\.(avi|3gp|3g2|mts|m2ts|m2v|mpe?g|vob|ogv|wmv|flv)$/i.test(filename)) return "video/mp4";
  if (/\.(hei[cf]|avif|tiff?|dng)$/i.test(filename) || (mime.startsWith("image/") && mime !== "image/svg+xml")) return null;
  return mime;
}

const PHOTO_ERROR = "This photo type can hold location data that cannot be removed. Use a file that ends in .jpg or .png.";

const SNIFF_BYTES = 189;

/** Recognises a photo or video by its first bytes, because a name or type can be missing or wrong. */
export function sniffMedia(head: Uint8Array): "photo" | "video" | null {
  const text = String.fromCharCode(...head);
  // MPEG-TS is a row of 188-byte packets that all start with G.
  if (text[0] === "G" && text[188] === "G") return "video";
  // Old QuickTime files.
  if (/^\0...(moov|mdat|wide|free|skip)/s.test(text)) return "video";
  if (text.slice(4, 8) === "ftyp") {
    const brand = text.slice(8, 12);
    // Audio and the photo types HEIC, AVIF and Canon RAW use the same container as MP4.
    if (/^M4[ABP]/.test(brand)) return null;
    return /^(he[ivxm]|mif|msf|avi|crx)/.test(brand) ? "photo" : "video";
  }
  if (/^(\x1aE\xdf\xa3|RIFF....AVI |0&\xb2u|FLV\x01|\0\0\x01[\xb3\xba])/s.test(text)) return "video";
  // JPEG, PNG, GIF, WebP, TIFF and the RAW types built on it, Fujifilm RAW, JPEG XL, JPEG 2000.
  return /^(\xff\xd8\xff|\x89PNG|GIF8|RIFF....WEBP|II(\*\0|RO|U\0)|MM\0\*|FUJIFILM|\xff\x0a|\0\0\0\x0c(JXL|jP) )/s.test(text) ? "photo" : null;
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
    private?: unknown;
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

  const isPrivate = body.private === true;
  const mime = resolveVideoMime(filename, body.mime) ?? (isPrivate ? resolvePrivateMime(filename, body.mime) : null);
  if (!mime && isPrivate) {
    return c.json({ error: PHOTO_ERROR }, 400);
  }
  if (!mime) {
    return c.json({ error: "Unsupported format (allowed: mp4, mov, webm, mkv, m4v, jpg, png, webp, gif)" }, 400);
  }

  const ttlHours = isPrivate ? CLIP_TTL_HOURS : parseTtlHours(body.ttl_hours);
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
        `INSERT INTO items (id, kind, status, ttl_hours, filename, mime, size, duration_s, upload_id, created_at, expires_at, private)
         VALUES (?, 'video', 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(candidate, ttlHours, filename, mime, size, durationS, mpu.uploadId, now, staleExpiry, isPrivate ? 1 : 0)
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
    `SELECT id, kind, status, ttl_hours, upload_id, mime, filename FROM items WHERE id = ?`,
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status" | "ttl_hours" | "upload_id" | "mime" | "filename">>();

  if (!row || row.kind !== "video") {
    return c.json({ error: "Not found" }, 404);
  }
  if (row.status !== "uploading" || !row.upload_id) {
    return c.json({ error: "Upload is not active" }, 409);
  }
  // `stripped`: the client already removed location, camera and author details.
  // Other clipboard files, such as a PDF, are stored unchanged.
  let stripped = body.stripped === true || !/^(video\/|image\/(?!svg))/.test(row.mime ?? "video/");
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

  // Only the clipboard accepts these types.
  if (!isMedia(row.mime)) {
    const head = await c.env.VIDEOS.get(`v/${id}`, { range: { offset: 0, length: SNIFF_BYTES } });
    const media = head && sniffMedia(new Uint8Array(await head.arrayBuffer()));
    if (media === "photo") {
      await c.env.VIDEOS.delete(`v/${id}`);
      await c.env.DB.prepare("DELETE FROM items WHERE id = ?").bind(id).run();
      return c.json({ error: PHOTO_ERROR }, 400);
    }
    // Audio uses the same containers as video, and is stored unchanged.
    const isAudio = row.mime?.startsWith("audio/") || /\.(m4[abpr]|mka|weba|wma)$/i.test(row.filename ?? "");
    if (media === "video" && !isAudio) {
      await c.env.DB.prepare("UPDATE items SET mime = 'video/mp4' WHERE id = ?").bind(id).run();
      stripped = false;
    }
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
