import type { ItemRow } from "../types";
import { logError, logInfo } from "./headers";
import { refreshPendingItemScans } from "./scanner";

const STALE_UPLOADING_MS = 6 * 3600 * 1000;
const TOMBSTONE_RETENTION_MS = 30 * 24 * 3600 * 1000;

export function isItemExpired(row: Pick<ItemRow, "status" | "expires_at">, now = Date.now()): boolean {
  return row.status === "expired" || row.expires_at <= now;
}

export async function cleanupItemResources(
  env: Env,
  row: Pick<ItemRow, "id" | "kind" | "status" | "upload_id">,
): Promise<void> {
  if (row.kind === "video") {
    if (row.upload_id && row.status === "uploading") {
      try {
        await env.VIDEOS.resumeMultipartUpload(`v/${row.id}`, row.upload_id).abort();
      } catch (err) {
        logError("multipart_abort_failed", err, { id: row.id });
      }
    }
    try {
      await Promise.all([
        env.VIDEOS.delete(`v/${row.id}`),
        env.VIDEOS.delete(`t/${row.id}`),
      ]);
    } catch (err) {
      logError("r2_delete_failed", err, { id: row.id });
    }
  }
}

export async function tombstoneItem(
  env: Env,
  row: Pick<ItemRow, "id" | "kind" | "status" | "upload_id">,
  now = Date.now(),
): Promise<void> {
  await cleanupItemResources(env, row);
  await env.DB.prepare(
    `UPDATE items
     SET status = 'expired',
         expired_at = ?,
         target_url = NULL,
         filename = NULL,
         mime = NULL,
         size = NULL,
         duration_s = NULL,
         has_thumb = 0,
         upload_id = NULL,
         scan_uuid = NULL,
         scan_status = NULL,
         scan_report = NULL,
         scanned_at = NULL,
         text_body = NULL
     WHERE id = ?`,
  )
    .bind(now, row.id)
    .run();
}

export async function runExpiryCron(env: Env, now = Date.now()): Promise<{ expired: number; purged: number }> {
  const staleCutoff = now - STALE_UPLOADING_MS;
  const { results } = await env.DB.prepare(
    `SELECT id, kind, status, upload_id
     FROM items
     WHERE (status = 'active' AND expires_at <= ?)
        OR (status = 'uploading' AND (expires_at <= ? OR created_at <= ?))
     LIMIT 100`,
  )
    .bind(now, now, staleCutoff)
    .all<Pick<ItemRow, "id" | "kind" | "status" | "upload_id">>();

  let expired = 0;
  for (const row of results) {
    await tombstoneItem(env, row, now);
    expired++;
  }

  const purgeCutoff = now - TOMBSTONE_RETENTION_MS;
  const purgeRes = await env.DB.prepare(
    `DELETE FROM items WHERE status = 'expired' AND expired_at IS NOT NULL AND expired_at < ?`,
  )
    .bind(purgeCutoff)
    .run();

  const purged = purgeRes.meta.changes ?? 0;
  await env.DB.prepare("DELETE FROM pair_codes WHERE expires_at <= ?").bind(now).run();
  let scansRefreshed = 0;
  try {
    scansRefreshed = await refreshPendingItemScans(env, 20);
  } catch (err) {
    logError("cron_scan_refresh_failed", err);
  }
  logInfo("cron_expiry_done", { expired, purged, scans_refreshed: scansRefreshed });
  return { expired, purged };
}
