import { Hono } from "hono";
import { checkSecurityDns } from "../lib/dns";
import { isItemExpired } from "../lib/expire";
import { htmlResponse, logError } from "../lib/headers";
import { isValidId } from "../lib/id";
import { fetchUrlScanScreenshot } from "../lib/scanner";
import { renderGonePage } from "../pages/gone";
import { renderLoadingPage } from "../pages/loading";
import { renderNotFoundPage } from "../pages/notfound";
import { renderPlayerPage } from "../pages/player";
import type { ItemRow, ScanReport } from "../types";
import { extFromVideoMime } from "./videos";

export const publicRoutes = new Hono<{ Bindings: Env }>();

async function incrementViews(env: Env, id: string): Promise<void> {
  try {
    await env.DB.prepare("UPDATE items SET views = views + 1 WHERE id = ?").bind(id).run();
  } catch (err) {
    logError("increment_views_failed", err, { id });
  }
}

publicRoutes.get("/", () => htmlResponse(renderNotFoundPage(), 404));

publicRoutes.get("/api/resolve/:id", async (c) => {
  const id = c.req.param("id");
  if (!isValidId(id)) {
    return c.json({ state: "notfound" });
  }

  const row = await c.env.DB.prepare("SELECT * FROM items WHERE id = ?")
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
    "SELECT status, expires_at, scan_uuid, scan_status FROM items WHERE id = ?",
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
    "SELECT id, kind, status, mime, expires_at FROM items WHERE id = ?",
  )
    .bind(id)
    .first<Pick<ItemRow, "id" | "kind" | "status" | "mime" | "expires_at">>();

  if (!row || row.status === "uploading" || row.kind !== "video") {
    return c.text("Not found", 404);
  }

  if (isItemExpired(row)) {
    return c.text("Expired", 410);
  }

  const obj = await c.env.VIDEOS.get(`v/${id}`, {
    range: c.req.raw.headers,
    onlyIf: c.req.raw.headers,
  });

  if (!obj) {
    return c.text("Not found", 404);
  }

  if (!("body" in obj)) {
    const status = c.req.header("If-None-Match") ? 304 : 412;
    return new Response(null, { status });
  }

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  const mime = row.mime || "video/mp4";
  headers.set("Content-Type", mime);
  headers.set("ETag", obj.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Robots-Tag", "noindex");
  headers.set("Cache-Control", "private, max-age=300");

  if (c.req.query("dl") === "1") {
    const ext = extFromVideoMime(row.mime);
    headers.set("Content-Disposition", `attachment; filename="video-${id}.${ext}"`);
  } else {
    headers.set("Content-Disposition", "inline");
  }

  let status = 200;
  if (obj.range && c.req.header("Range") && obj.size > 0) {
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
    const end = offset + length - 1;
    status = 206;
    headers.set("Content-Range", `bytes ${offset}-${end}/${obj.size}`);
    headers.set("Content-Length", length.toString());
  } else {
    headers.set("Content-Length", obj.size.toString());
  }

  if (c.req.method === "HEAD") {
    return new Response(null, { status, headers });
  }

  return new Response(obj.body, { status, headers });
});

publicRoutes.get("/t/:id{[0-9A-Za-z]{8}}", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    "SELECT id, kind, status, has_thumb, expires_at FROM items WHERE id = ?",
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
  const row = await c.env.DB.prepare("SELECT * FROM items WHERE id = ?")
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
  return htmlResponse(renderPlayerPage(row), 200);
});
