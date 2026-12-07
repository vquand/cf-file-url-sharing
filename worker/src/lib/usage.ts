import { logError } from "./headers";

export type PlanKind = "paid" | "free" | "unknown";

export interface UsageMeter {
  used: number;
  included: number | null;
  unit: string;
  pct: number;
  projected_month_end: number;
  overage_cost_usd_estimate: number;
}

export interface UsageReport {
  plan: PlanKind;
  recommended_max_upload_bytes: number;
  billing_period: {
    start_iso: string;
    end_iso: string;
    days_elapsed: number;
    days_in_month: number;
    days_left: number;
  };
  live: {
    active_videos: number;
    active_video_bytes: number;
    active_links: number;
    uploading_count: number;
  };
  meters: {
    r2_storage_gb_month: UsageMeter;
    r2_class_a: UsageMeter;
    r2_class_b: UsageMeter;
    workers_requests: UsageMeter;
    workers_cpu_ms: UsageMeter;
    d1_storage_bytes: UsageMeter;
  };
  total_estimated_overage_usd: number;
  analytics_available: boolean;
  analytics_error?: string;
  updated_at: number;
}

const CLASS_A_OPS = new Set([
  "PutObject",
  "CopyObject",
  "ListObjects",
  "ListObjectsV2",
  "CreateMultipartUpload",
  "UploadPart",
  "UploadPartCopy",
  "CompleteMultipartUpload",
  "ListMultipartUploads",
  "ListParts",
  "PutBucketLifecycle",
  "PutBucketCors",
  "ListBuckets",
  "CreateBucket",
]);

const CLASS_B_OPS = new Set([
  "GetObject",
  "HeadObject",
  "HeadBucket",
  "GetBucketLocation",
  "GetBucketLifecycle",
  "GetBucketCors",
]);

function makeMeter(
  used: number,
  included: number | null,
  unit: string,
  projected: number,
  overagePerUnit: number,
): UsageMeter {
  const pct = included && included > 0 ? Math.min(999, (used / included) * 100) : 0;
  const overageUnits = included !== null ? Math.max(0, projected - included) : 0;
  return {
    used,
    included,
    unit,
    pct: Number(pct.toFixed(2)),
    projected_month_end: Number(projected.toFixed(4)),
    overage_cost_usd_estimate: Number((overageUnits * overagePerUnit).toFixed(4)),
  };
}

async function detectPlan(env: Env, accountId: string, cfToken: string): Promise<PlanKind> {
  const override = env.PLAN_OVERRIDE?.trim().toLowerCase();
  if (override === "paid") return "paid";
  if (override === "free") return "free";
  if (!accountId || !cfToken) return "unknown";

  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/subscriptions`,
      { headers: { Authorization: `Bearer ${cfToken}` } },
    );
    if (!res.ok) return "unknown";
    const json = (await res.json()) as {
      result?: Array<{
        state?: string;
        price?: number;
        rate_plan?: { id?: string; public_name?: string };
      }>;
    };
    const subs = Array.isArray(json.result) ? json.result : [];
    const hasWorkersPaid = subs.some((s) => {
      const id = (s.rate_plan?.id ?? "").toLowerCase();
      const name = (s.rate_plan?.public_name ?? "").toLowerCase();
      const isWorkers = id.includes("worker") || name.includes("worker");
      const isPaid =
        id.includes("paid") ||
        id.includes("ent") ||
        name.includes("paid") ||
        name.includes("enterprise") ||
        (typeof s.price === "number" && s.price > 0);
      return isWorkers && isPaid;
    });
    return hasWorkersPaid ? "paid" : "free";
  } catch (err) {
    logError("detect_plan_failed", err);
    return "unknown";
  }
}

async function queryD1Stats(env: Env, now: number): Promise<{
  live: UsageReport["live"];
  d1Bytes: number;
}> {
  const rows = await env.DB.prepare(
    `SELECT kind, status, COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS bytes
     FROM items
     WHERE (status = 'active' AND expires_at > ?) OR status = 'uploading'
     GROUP BY kind, status`,
  )
    .bind(now)
    .all<{ kind: string; status: string; cnt: number; bytes: number }>();

  const live = {
    active_videos: 0,
    active_video_bytes: 0,
    active_links: 0,
    uploading_count: 0,
  };

  for (const r of rows.results) {
    if (r.status === "uploading") {
      live.uploading_count += Number(r.cnt);
    } else if (r.kind === "video") {
      live.active_videos += Number(r.cnt);
      live.active_video_bytes += Number(r.bytes);
    } else if (r.kind === "url" || r.kind === "text") {
      live.active_links += Number(r.cnt);
    }
  }

  let d1Bytes = 0;
  try {
    const pragma = await env.DB.prepare(
      `SELECT page_count * page_size AS size FROM pragma_page_count(), pragma_page_size()`,
    ).first<{ size: number }>();
    d1Bytes = Number(pragma?.size ?? 0);
  } catch {
    d1Bytes = 0;
  }

  return { live, d1Bytes };
}

interface GraphqlData {
  data?: {
    viewer?: {
      accounts?: Array<{
        r2StorageAdaptiveGroups?: Array<{
          dimensions?: { date?: string; datetime?: string; bucketName?: string };
          max?: { payloadSize?: number; metadataSize?: number };
        }>;
        r2OperationsAdaptiveGroups?: Array<{
          dimensions?: { actionType?: string };
          sum?: { requests?: number };
        }>;
        workersInvocationsAdaptive?: Array<{
          sum?: { requests?: number };
          quantiles?: { cpuTimeP50?: number };
        }>;
      }>;
    };
  };
  errors?: Array<{ message?: string }>;
}

export async function getUsageReport(
  env: Env,
  forceRefresh = false,
  now = Date.now(),
): Promise<UsageReport> {
  const cache = caches.default;
  const cacheKey = new Request(
    `https://usage-cache.internal/v1?acct=${encodeURIComponent(env.CF_ACCOUNT_ID ?? "")}&ovr=${encodeURIComponent(env.PLAN_OVERRIDE ?? "")}`,
  );

  if (!forceRefresh) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        return (await cached.json()) as UsageReport;
      }
    } catch {
      // ignore cache errors
    }
  }

  const nowDate = new Date(now);
  const year = nowDate.getUTCFullYear();
  const month = nowDate.getUTCMonth();
  const monthStart = new Date(Date.UTC(year, month, 1, 0, 0, 0));
  const nextMonthStart = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0));
  const daysInMonth = Math.round((nextMonthStart.getTime() - monthStart.getTime()) / 86_400_000);
  const daysElapsed = Math.max(0.1, (now - monthStart.getTime()) / 86_400_000);
  const daysLeft = Math.max(0, Math.ceil((nextMonthStart.getTime() - now) / 86_400_000));

  const accountId = env.CF_ACCOUNT_ID?.trim() ?? "";
  const cfToken = env.CF_API_TOKEN?.trim() ?? "";

  const [{ live, d1Bytes }, plan] = await Promise.all([
    queryD1Stats(env, now),
    detectPlan(env, accountId, cfToken),
  ]);

  let r2GbMonth = 0;
  let r2AvgGb = 0;
  let classA = 0;
  let classB = 0;
  let workerReqs = 0;
  let workerCpuMs = 0;
  let analyticsAvailable = false;
  let analyticsError: string | undefined;

  if (accountId && cfToken) {
    const query = `query Usage($accountTag: String!, $start: Time!, $end: Time!, $startDate: Date!, $endDate: Date!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          r2StorageAdaptiveGroups(limit: 500, filter: { date_geq: $startDate, date_leq: $endDate }) {
            dimensions { date bucketName }
            max { payloadSize metadataSize }
          }
          r2OperationsAdaptiveGroups(limit: 500, filter: { datetime_geq: $start, datetime_leq: $end }) {
            dimensions { actionType }
            sum { requests }
          }
          workersInvocationsAdaptive(limit: 500, filter: { datetime_geq: $start, datetime_leq: $end }) {
            sum { requests }
            quantiles { cpuTimeP50 }
          }
        }
      }
    }`;

    try {
      const startDate = monthStart.toISOString().slice(0, 10);
      const endDate = nowDate.toISOString().slice(0, 10);
      const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query,
          variables: {
            accountTag: accountId,
            start: monthStart.toISOString(),
            end: nowDate.toISOString(),
            startDate,
            endDate,
          },
        }),
      });

      if (!res.ok) {
        analyticsError = `GraphQL HTTP ${res.status}`;
      } else {
        const gql = (await res.json()) as GraphqlData;
        if (gql.errors?.length) {
          analyticsError = gql.errors[0].message ?? "GraphQL error";
        } else {
          const acct = gql.data?.viewer?.accounts?.[0];
          if (acct) {
            analyticsAvailable = true;
            const storageRows = acct.r2StorageAdaptiveGroups ?? [];
            if (storageRows.length > 0) {
              const byDate = new Map<string, number>();
              for (const g of storageRows) {
                const day = g.dimensions?.date ?? g.dimensions?.datetime?.slice(0, 10) ?? "day";
                const bytes = Number(g.max?.payloadSize ?? 0) + Number(g.max?.metadataSize ?? 0);
                byDate.set(day, (byDate.get(day) ?? 0) + bytes);
              }
              const totalDailyBytes = Array.from(byDate.values()).reduce((a, b) => a + b, 0);
              const avgBytes = totalDailyBytes / Math.max(1, byDate.size);
              r2AvgGb = avgBytes / 1_000_000_000;
              r2GbMonth = r2AvgGb * (daysElapsed / daysInMonth);
            } else {
              r2AvgGb = live.active_video_bytes / 1_000_000_000;
              r2GbMonth = r2AvgGb * (daysElapsed / daysInMonth);
            }

            for (const op of acct.r2OperationsAdaptiveGroups ?? []) {
              const action = op.dimensions?.actionType ?? "";
              const reqs = Number(op.sum?.requests ?? 0);
              if (CLASS_A_OPS.has(action)) classA += reqs;
              else if (CLASS_B_OPS.has(action)) classB += reqs;
            }

            for (const w of acct.workersInvocationsAdaptive ?? []) {
              const reqs = Number(w.sum?.requests ?? 0);
              const p50Us = Number(w.quantiles?.cpuTimeP50 ?? 0);
              workerReqs += reqs;
              workerCpuMs += (reqs * p50Us) / 1000;
            }
          }
        }
      }
    } catch (err) {
      analyticsError = err instanceof Error ? err.message : String(err);
      logError("usage_graphql_failed", err);
    }
  } else {
    analyticsError = "CF_API_TOKEN or CF_ACCOUNT_ID is not configured";
  }

  const paceFactor = daysInMonth / daysElapsed;
  const isPaid = plan === "paid";

  const r2StorageMeter = makeMeter(r2GbMonth, 10, "GB-mo", r2AvgGb, 0.015);
  const r2ClassAMeter = makeMeter(classA, 1_000_000, "ops", classA * paceFactor, 4.5 / 1_000_000);
  const r2ClassBMeter = makeMeter(classB, 10_000_000, "ops", classB * paceFactor, 0.36 / 1_000_000);

  const workersReqMeter = makeMeter(
    workerReqs,
    isPaid ? 10_000_000 : 100_000 * daysInMonth,
    "req",
    workerReqs * paceFactor,
    isPaid ? 0.3 / 1_000_000 : 0,
  );
  const workersCpuMeter = makeMeter(
    Math.round(workerCpuMs),
    isPaid ? 30_000_000 : null,
    "CPU-ms",
    workerCpuMs * paceFactor,
    isPaid ? 0.02 / 1_000_000 : 0,
  );
  const d1Meter = makeMeter(d1Bytes, 5_000_000_000, "bytes", d1Bytes, 0);

  const totalOverage = Number(
    (
      r2StorageMeter.overage_cost_usd_estimate +
      r2ClassAMeter.overage_cost_usd_estimate +
      r2ClassBMeter.overage_cost_usd_estimate +
      workersReqMeter.overage_cost_usd_estimate +
      workersCpuMeter.overage_cost_usd_estimate
    ).toFixed(2),
  );

  const report: UsageReport = {
    plan,
    recommended_max_upload_bytes: plan === "free" ? 104_857_600 : 524_288_000,
    billing_period: {
      start_iso: monthStart.toISOString(),
      end_iso: nextMonthStart.toISOString(),
      days_elapsed: Number(daysElapsed.toFixed(2)),
      days_in_month: daysInMonth,
      days_left: daysLeft,
    },
    live,
    meters: {
      r2_storage_gb_month: r2StorageMeter,
      r2_class_a: r2ClassAMeter,
      r2_class_b: r2ClassBMeter,
      workers_requests: workersReqMeter,
      workers_cpu_ms: workersCpuMeter,
      d1_storage_bytes: d1Meter,
    },
    total_estimated_overage_usd: totalOverage,
    analytics_available: analyticsAvailable,
    analytics_error: analyticsError,
    updated_at: now,
  };

  try {
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(report), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=600",
        },
      }),
    );
  } catch {
    // ignore cache errors
  }

  return report;
}
