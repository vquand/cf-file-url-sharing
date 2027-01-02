import { Hono } from "hono";
import { checkSecurityDns } from "../lib/dns";
import { isItemExpired } from "../lib/expire";
import { htmlResponse, logError } from "../lib/headers";
import { isValidId } from "../lib/id";
import { MAX_PENDING_SCAN_AGE_MS, fetchUrlScanResult, fetchUrlScanScreenshot } from "../lib/scanner";
import { isAddMode, renderAddPage } from "../pages/add";
import { renderGonePage } from "../pages/gone";
import { renderHomePage } from "../pages/home";
import { renderLoadingPage } from "../pages/loading";
import { renderNotFoundPage } from "../pages/notfound";
import { renderPairPage } from "../pages/pair";
import { renderPlayerPage } from "../pages/player";
import { renderTextPage } from "../pages/text";
import type { ItemRow, ScanReport } from "../types";
import { extFromVideoMime, isMedia } from "./videos";

export const publicRoutes = new Hono<{ Bindings: Env }>();

async function incrementViews(env: Env, id: string): Promise<void> {
  try {
    await env.DB.prepare("UPDATE items SET views = views + 1 WHERE id = ?").bind(id).run();
  } catch (err) {
    logError("increment_views_failed", err, { id });
  }
}

function rangeNotSatisfiable(totalSize: number): Response {
  return new Response("Range Not Satisfiable", {
    status: 416,
    headers: {
      "Content-Range": `bytes */${totalSize}`,
      "Accept-Ranges": "bytes",
    },
  });
}

publicRoutes.get("/", () => htmlResponse(renderHomePage()));

publicRoutes.get("/pair", (c) => htmlResponse(renderPairPage(c.req.query("code") ?? "")));

publicRoutes.get("/add", (c) => {
  const mode = c.req.query("share");
  return htmlResponse(renderAddPage(isAddMode(mode) ? mode : "video"));
});

publicRoutes.get("/api/resolve/:id", async (c) => {
  const id = c.req.param("id");
  if (!isValidId(id)) {
    return c.json({ state: "notfound" });
  }

  const row = await c.env.DB.prepare("SELECT * FROM items WHERE id = ? AND private = 0")
    .bind(id)
    .first<ItemRow>();

  if (!row || row.status === "uploading") {
    return c.json({ state: "notfound" });
  }

  if (isItemExpired(row)) {
    return c.json({ state: "expired", kind: row.kind });
  }

  if (row.kind !== "url" || !row.target_url) {
    return c.json({ state: "notfound" });
  }

  c.executionCtx.waitUntil(incrementViews(c.env, id));

  if (row.scan_status === "malicious" || row.scan_status === "suspicious") {
    let report: ScanReport | null = null;
    if (row.scan_report) {
      try {
        report = JSON.parse(row.scan_report) as ScanReport;
      } catch {
        report = null;
      }
    }
    return c.json({
      state: "warn",
      url: row.target_url,
      report: report ?? {
        verdict: row.scan_status,
        malicious: row.scan_status === "malicious",
        source: "urlscanner",
        categories: [],
        phishing: [],
      },
    });
  }

  // Only young scans are checked live; older ones are left to the cron timeout.
  if (
    row.scan_status === "pending" &&
    row.scan_uuid &&
    Date.now() - row.created_at < MAX_PENDING_SCAN_AGE_MS
  ) {
    const liveScan = await fetchUrlScanResult(c.env, row.scan_uuid, 2000);
    if (liveScan.state === "done") {
      c.executionCtx.waitUntil(
        c.env.DB.prepare(
          `UPDATE items SET scan_status = ?, scan_report = ?, scanned_at = ? WHERE id = ?`,
        )
          .bind(liveScan.status, JSON.stringify(liveScan.report), Date.now(), id)
          .run()
          .catch((err) => logError("resolve_scan_save_failed", err, { id })),
      );
      if (liveScan.status === "malicious" || liveScan.status === "suspicious") {
        return c.json({ state: "warn", url: row.target_url, report: liveScan.report });
      }
    }
  }

  const hostname = new URL(row.target_url).hostname;
  const dns = await checkSecurityDns(hostname);
  if (dns.blocked) {
    return c.json({
      state: "warn",
      url: row.target_url,
      report: {
        verdict: "malicious",
        malicious: true,
        source: "dns",
        categories: ["Malware / Phishing"],
        phishing: [],
        domain: hostname,
        message: "Blocked by Cloudflare 1.1.1.1 Security DNS (malware/phishing)",
      } satisfies ScanReport,
    });
  }

  return c.json({ state: "ok", url: row.target_url });
});

publicRoutes.get("/s/:id{[0-9A-Za-z]{8}}/shot", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    "SELECT status, expires_at, scan_uuid, scan_status FROM items WHERE id = ? AND private = 0",
  )
    .bind(id)
    .first<Pick<ItemRow, "status" | "expires_at" | "scan_uuid" | "scan_status">>();

  if (
    !row ||
    row.status !== "active" ||
    isItemExpired(row) ||
    !row.scan_uuid ||
    (row.scan_status !== "malicious" && row.scan_status !== "suspicious")
  ) {
    return c.text("Not found", 404);
  }

  return fetchUrlScanScreenshot(c.env, row.scan_uuid);
});

publicRoutes.on(["GET", "HEAD"], "/m/:id{[0-9A-Za-z]{8}}", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    "SELECT id, kind, status, filename, mime, size, expires_at FROM items WHERE id = ? AND private = 0",
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status" | "filename" | "mime" | "size" | "expires_at">>();

  if (!row || row.status === "uploading" || row.kind !== "video") {
    return c.text("Not found", 404);
  }

  if (isItemExpired(row)) {
    return c.text("Expired", 410);
  }

  const rangeHeader = c.req.header("Range");
  const hasRange = Boolean(rangeHeader);

  if (c.req.method === "HEAD") {
    const head = await c.env.VIDEOS.head(`v/${id}`);
    if (!head) {
      return c.text("Not found", 404);
    }
    const headers = new Headers();
    head.writeHttpMetadata(headers);
    headers.set("Content-Type", isMedia(row.mime) ? row.mime || "video/mp4" : "application/octet-stream");
    headers.set("ETag", head.httpEtag);
    headers.set("Accept-Ranges", "bytes");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Robots-Tag", "noindex");
    headers.set("Cache-Control", "private, max-age=300");
    headers.set("Content-Length", head.size.toString());
    return new Response(null, { status: 200, headers });
  }

  // Validate single byte-range syntax against stored size (fall back to R2 head if unset)
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (m && m[1] !== "") {
      const start = Number(m[1]);
      const endReq = m[2] !== "" ? Number(m[2]) : null;
      let totalSize = row.size;
      if (totalSize === null) {
        const head = await c.env.VIDEOS.head(`v/${id}`);
        if (!head) return c.text("Not found", 404);
        totalSize = head.size;
      }
      if ((endReq !== null && endReq < start) || start >= totalSize) {
        return rangeNotSatisfiable(totalSize);
      }
    }
  }

  let obj: R2ObjectBody | R2Object | null;
  try {
    obj = await c.env.VIDEOS.get(`v/${id}`, {
      range: c.req.raw.headers,
      onlyIf: c.req.raw.headers,
    });
  } catch (err) {
    if (hasRange) {
      const head = await c.env.VIDEOS.head(`v/${id}`);
      if (!head) return c.text("Not found", 404);
      return rangeNotSatisfiable(head.size);
    }
    logError("r2_get_failed", err, { id });
    return c.text("Failed to read video", 502);
  }

  if (!obj) {
    return c.text("Not found", 404);
  }

  if (!("body" in obj)) {
    const status = c.req.header("If-None-Match") ? 304 : 412;
    return new Response(null, { status });
  }

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  const mime = isMedia(row.mime) ? row.mime || "video/mp4" : "application/octet-stream";
  headers.set("Content-Type", mime);
  headers.set("ETag", obj.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Robots-Tag", "noindex");
  headers.set("Cache-Control", "private, max-age=300");

  if (!isMedia(row.mime)) {
    // Never opened as a page: an HTML file here could read the owner's saved token.
    const ext = /\.[a-z0-9]{1,8}$/i.exec(row.filename ?? "")?.[0] ?? "";
    headers.set("Content-Disposition", `attachment; filename="file-${id}${ext}"`);
  } else if (c.req.query("dl") === "1") {
    const ext = extFromVideoMime(row.mime);
    headers.set("Content-Disposition", `attachment; filename="${mime.startsWith("image/") ? "photo" : "video"}-${id}.${ext}"`);
  } else {
    headers.set("Content-Disposition", "inline");
  }

  let status = 200;
  if (obj.range && hasRange) {
    let offset = 0;
    let length = obj.size;
    if ("suffix" in obj.range && obj.range.suffix !== undefined) {
      length = Math.min(obj.range.suffix, obj.size);
      offset = obj.size - length;
    } else {
      const r = obj.range as { offset?: number; length?: number };
      offset = r.offset ?? 0;
      length = r.length ?? obj.size - offset;
    }
    if (obj.size === 0 || offset < 0 || offset >= obj.size || length <= 0) {
      await obj.body.cancel().catch(() => {});
      return rangeNotSatisfiable(obj.size);
    }
    const end = offset + length - 1;
    status = 206;
    headers.set("Content-Range", `bytes ${offset}-${end}/${obj.size}`);
    headers.set("Content-Length", length.toString());
  } else {
    headers.set("Content-Length", obj.size.toString());
  }

  return new Response(obj.body, { status, headers });
});

publicRoutes.get("/t/:id{[0-9A-Za-z]{8}}", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    "SELECT id, kind, status, has_thumb, expires_at FROM items WHERE id = ? AND private = 0",
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status" | "has_thumb" | "expires_at">>();

  if (!row || row.status === "uploading" || row.kind !== "video" || row.has_thumb !== 1 || isItemExpired(row)) {
    return c.text("Not found", 404);
  }

  const obj = await c.env.VIDEOS.get(`t/${id}`);
  if (!obj) {
    return c.text("Not found", 404);
  }

  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
      "Cache-Control": "public, max-age=3600",
    },
  });
});

publicRoutes.get("/:id{[0-9A-Za-z]{8}}", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT * FROM items WHERE id = ? AND private = 0")
    .bind(id)
    .first<ItemRow>();

  if (!row || row.status === "uploading") {
    return htmlResponse(renderNotFoundPage(), 404);
  }

  if (isItemExpired(row)) {
    return htmlResponse(renderGonePage(row.kind), 410);
  }

  if (row.kind === "url") {
    return htmlResponse(renderLoadingPage(row.id, row.target_url), 200);
  }

  c.executionCtx.waitUntil(incrementViews(c.env, id));
  if (row.kind === "text") {
    return htmlResponse(renderTextPage(row), 200);
  }
  return htmlResponse(renderPlayerPage(row, new URL(c.req.url).origin), 200);
});
