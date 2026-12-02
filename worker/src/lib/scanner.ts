import type { ScanReport, ScanStatus } from "../types";
import { logError, logInfo } from "./headers";

function cfScannerConfig(env: Env): { accountId: string; token: string } | null {
  const accountId = env.CF_ACCOUNT_ID?.trim();
  const token = env.CF_API_TOKEN?.trim();
  if (!accountId || !token) return null;
  return { accountId, token };
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const label =
        typeof obj.name === "string"
          ? obj.name
          : typeof obj.category === "string"
            ? obj.category
            : typeof obj.type === "string"
              ? obj.type
              : null;
      if (label) out.push(label);
    }
  }
  return Array.from(new Set(out));
}

export function mapScannerResult(uuid: string, raw: Record<string, unknown>): {
  status: Exclude<ScanStatus, "pending" | "error">;
  report: ScanReport;
} {
  const root = (raw.result && typeof raw.result === "object"
    ? raw.result
    : raw) as Record<string, unknown>;

  const verdicts = (root.verdicts ?? {}) as Record<string, unknown>;
  const overall = (verdicts.overall ?? {}) as Record<string, unknown>;
  const page = (root.page ?? {}) as Record<string, unknown>;
  const meta = (root.meta ?? {}) as Record<string, unknown>;
  const processors = (meta.processors ?? {}) as Record<string, unknown>;

  const phishing = normalizeStringList(processors.phishing);
  const categories = normalizeStringList(processors.securityRiskCategories);

  const malicious = overall.malicious === true;
  const suspicious = !malicious && (overall.suspicious === true || phishing.length > 0 || categories.length > 0);
  const status: Exclude<ScanStatus, "pending" | "error"> = malicious
    ? "malicious"
    : suspicious
      ? "suspicious"
      : "clean";

  const report: ScanReport = {
    verdict: status,
    malicious,
    source: "urlscanner",
    categories,
    phishing,
    domain:
      typeof page.domain === "string"
        ? page.domain
        : typeof page.apexDomain === "string"
          ? page.apexDomain
          : undefined,
    ip: typeof page.ip === "string" ? page.ip : undefined,
    country: typeof page.country === "string" ? page.country : undefined,
    page_title: typeof page.title === "string" ? page.title : undefined,
    radar_url: `https://radar.cloudflare.com/scan/${uuid}`,
    has_screenshot: true,
  };

  return { status, report };
}

export async function submitUrlScan(
  env: Env,
  url: string,
): Promise<{ uuid: string } | { error: string }> {
  const cfg = cfScannerConfig(env);
  if (!cfg) {
    return { error: "CF_API_TOKEN or CF_ACCOUNT_ID is not configured" };
  }

  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/urlscanner/v2/scan`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url, visibility: "unlisted" }),
      },
    );

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      return { error: `URL Scanner submit failed (HTTP ${res.status}): ${txt.slice(0, 160)}` };
    }

    const data = (await res.json()) as { uuid?: string; result?: { uuid?: string } };
    const uuid = data.result?.uuid ?? data.uuid;
    if (!uuid) {
      return { error: "URL Scanner response missing scan UUID" };
    }
    return { uuid };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// Default for background callers; the public redirect path passes a shorter one.
const SCAN_FETCH_TIMEOUT_MS = 10_000;

export async function fetchUrlScanResult(
  env: Env,
  uuid: string,
  timeoutMs = SCAN_FETCH_TIMEOUT_MS,
): Promise<
  | { state: "pending" }
  | { state: "done"; status: Exclude<ScanStatus, "pending" | "error">; report: ScanReport }
  | { state: "error"; message: string }
> {
  const cfg = cfScannerConfig(env);
  if (!cfg) {
    return { state: "error", message: "CF_API_TOKEN or CF_ACCOUNT_ID is not configured" };
  }

  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/urlscanner/v2/result/${encodeURIComponent(uuid)}`,
      {
        headers: { Authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );

    if (res.status === 404) {
      return { state: "pending" };
    }
    if (!res.ok) {
      return { state: "error", message: `URL Scanner result HTTP ${res.status}` };
    }

    const raw = (await res.json()) as Record<string, unknown>;
    const mapped = mapScannerResult(uuid, raw);
    return { state: "done", status: mapped.status, report: mapped.report };
  } catch (err) {
    return { state: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

export async function fetchUrlScanScreenshot(env: Env, uuid: string): Promise<Response> {
  const cfg = cfScannerConfig(env);
  if (!cfg) {
    return new Response("Scanner not configured", { status: 404 });
  }

  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/urlscanner/v2/screenshots/${encodeURIComponent(uuid)}.png`,
      {
        headers: { Authorization: `Bearer ${cfg.token}` },
      },
    );
    if (!res.ok || !res.body) {
      return new Response("Screenshot unavailable", { status: 404 });
    }
    return new Response(res.body, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=3600",
      },
    });
  } catch (err) {
    logError("scanner_screenshot_failed", err, { uuid });
    return new Response("Screenshot failed", { status: 502 });
  }
}

export async function submitAndSaveItemScan(env: Env, id: string, url: string): Promise<void> {
  const submitted = await submitUrlScan(env, url);
  const now = Date.now();
  if ("error" in submitted) {
    const report: ScanReport = {
      verdict: "error",
      malicious: false,
      source: "error",
      categories: [],
      phishing: [],
      message: submitted.error,
    };
    await env.DB.prepare(
      `UPDATE items SET scan_status = 'error', scan_report = ?, scanned_at = ? WHERE id = ?`,
    )
      .bind(JSON.stringify(report), now, id)
      .run();
    return;
  }

  await env.DB.prepare(
    `UPDATE items SET scan_uuid = ?, scan_status = 'pending' WHERE id = ?`,
  )
    .bind(submitted.uuid, id)
    .run();
  logInfo("scan_submitted", { id, uuid: submitted.uuid });
}

export const MAX_PENDING_SCAN_AGE_MS = 10 * 60 * 1000;

export async function refreshPendingItemScans(env: Env, limit: number): Promise<number> {
  if (!cfScannerConfig(env)) return 0;

  const minAgeCutoff = Date.now() - 10_000;
  const { results } = await env.DB.prepare(
    `SELECT id, scan_uuid, created_at
     FROM items
     WHERE status = 'active'
       AND kind = 'url'
       AND scan_status = 'pending'
       AND scan_uuid IS NOT NULL
       AND created_at <= ?
     ORDER BY created_at ASC
     LIMIT ?`,
  )
    .bind(minAgeCutoff, limit)
    .all<{ id: string; scan_uuid: string; created_at: number }>();

  let updated = 0;
  for (const row of results) {
    const result = await fetchUrlScanResult(env, row.scan_uuid);
    if (result.state === "pending") {
      if (Date.now() - row.created_at > MAX_PENDING_SCAN_AGE_MS) {
        const timeoutReport: ScanReport = {
          verdict: "error",
          malicious: false,
          source: "error",
          categories: [],
          phishing: [],
          message: "URL scan timed out",
        };
        await env.DB.prepare(
          `UPDATE items SET scan_status = 'error', scan_report = ?, scanned_at = ? WHERE id = ?`,
        )
          .bind(JSON.stringify(timeoutReport), Date.now(), row.id)
          .run();
        updated++;
      }
      continue;
    }

    const now = Date.now();
    if (result.state === "error") {
      const errReport: ScanReport = {
        verdict: "error",
        malicious: false,
        source: "error",
        categories: [],
        phishing: [],
        message: result.message,
      };
      await env.DB.prepare(
        `UPDATE items SET scan_status = 'error', scan_report = ?, scanned_at = ? WHERE id = ?`,
      )
        .bind(JSON.stringify(errReport), now, row.id)
        .run();
      updated++;
      continue;
    }

    await env.DB.prepare(
      `UPDATE items SET scan_status = ?, scan_report = ?, scanned_at = ? WHERE id = ?`,
    )
      .bind(result.status, JSON.stringify(result.report), now, row.id)
      .run();
    updated++;
  }

  return updated;
}
