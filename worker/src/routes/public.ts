import { Hono } from "hono";
import { isItemExpired } from "../lib/expire";
import { htmlResponse, logError } from "../lib/headers";
import { isValidId } from "../lib/id";
import { renderGonePage } from "../pages/gone";
import { renderLoadingPage } from "../pages/loading";
import { renderNotFoundPage } from "../pages/notfound";
import type { ItemRow, ScanReport } from "../types";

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

  return c.json({ state: "ok", url: row.target_url });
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

  return htmlResponse(renderNotFoundPage(), 404);
});
