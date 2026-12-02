import { Hono } from "hono";
import { fetchUrlScanResult, fetchUrlScanScreenshot, submitUrlScan } from "../lib/scanner";
import { parseHttpUrl } from "../lib/ttl";
import { getUsageReport } from "../lib/usage";

export const scanAndUsageRoutes = new Hono<{ Bindings: Env }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

scanAndUsageRoutes.post("/scan", async (c) => {
  let body: { url?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const parsed = parseHttpUrl(body.url);
  if (!parsed) {
    return c.json({ error: "Valid http:// or https:// URL required" }, 400);
  }

  const res = await submitUrlScan(c.env, parsed.toString());
  if ("error" in res) {
    return c.json({ error: res.error }, 502);
  }

  return c.json({ scan_uuid: res.uuid }, 202);
});

scanAndUsageRoutes.get("/scan/:uuid", async (c) => {
  const uuid = c.req.param("uuid");
  if (!UUID_RE.test(uuid)) {
    return c.json({ error: "Invalid scan UUID" }, 400);
  }

  const result = await fetchUrlScanResult(c.env, uuid);
  if (result.state === "pending") {
    return c.json({ status: "pending" });
  }
  if (result.state === "error") {
    return c.json({ error: result.message }, 502);
  }

  return c.json({ status: "done", report: result.report });
});

scanAndUsageRoutes.get("/scan/:uuid/shot", async (c) => {
  const uuid = c.req.param("uuid");
  if (!UUID_RE.test(uuid)) {
    return c.text("Invalid scan UUID", 400);
  }
  return fetchUrlScanScreenshot(c.env, uuid);
});

scanAndUsageRoutes.get("/usage", async (c) => {
  const force = c.req.query("refresh") === "1";
  const report = await getUsageReport(c.env, force);
  return c.json(report);
});
