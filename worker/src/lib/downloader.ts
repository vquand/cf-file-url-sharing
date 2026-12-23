import { DurableObject } from "cloudflare:workers";
import { logError, logInfo } from "./headers";
import { type AllowedTtlHours, ttlHoursToMs } from "./ttl";

export interface DownloadJob {
  id: string;
  url: string;
  ttlHours: AllowedTtlHours;
  /** Where this attempt must run; unset on the first attempt. */
  region?: RetryRegion;
}

// YouTube refuses some Cloudflare addresses. A jurisdiction is the only documented way to move the container.
const RETRY_REGIONS = ["us", "eu"] as const;
type RetryRegion = (typeof RETRY_REGIONS)[number];

class BotCheckError extends Error {}

const OUT_FILE = "/tmp/v.mp4";
// Alarms are killed after 15 minutes, so the whole job must end before that.
const JOB_TIMEOUT_MS = 12 * 60 * 1000;
const ERROR_RETENTION_MS = 3600 * 1000;

const ALLOWED_HOSTS = ["youtube.com", "youtu.be", "facebook.com", "fb.watch"];

export function isDownloadableUrl(url: URL): boolean {
  return ALLOWED_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`));
}

function isBotCheck(stderr: string): boolean {
  return /confirm you.re not a bot/i.test(stderr);
}

/** One instance (and one container) per download attempt, named by the item id. */
export class Downloader extends DurableObject<Env> {
  private phase: "fetching" | "downloading" = "fetching";

  async getPhase(): Promise<"fetching" | "downloading"> {
    const next = await this.nextAttempt();
    return next ? next.getPhase() : this.phase;
  }

  async enqueue(job: DownloadJob): Promise<void> {
    await this.ctx.storage.put("job", job);
    // An alarm keeps the job running after the phone disconnects.
    await this.ctx.storage.setAlarm(Date.now());
  }

  async getError(): Promise<string | null> {
    const next = await this.nextAttempt();
    return next ? next.getError() : ((await this.ctx.storage.get<string>("error")) ?? null);
  }

  /** The object that took over this download in another region, if any. */
  private async nextAttempt() {
    const next = await this.ctx.storage.get<{ id: string; region: RetryRegion }>("next");
    return next ? this.inRegion(next.region, next.id) : null;
  }

  inRegion(region: RetryRegion, id: string): Pick<DurableObjectStub<Downloader>, "enqueue" | "getPhase" | "getError"> {
    return this.env.DOWNLOADER.jurisdiction(region).getByName(id);
  }

  async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<DownloadJob>("job");
    if (!job) {
      await this.ctx.storage.deleteAll();
      return;
    }
    try {
      const status = await this.itemStatus(job.id);
      if (status === "uploading") await this.run(job);
      // The owner removed the item; an interrupted run may have left files. An active item means
      // Cloudflare repeated a finished alarm, so its files must stay.
      else if (status !== "active") await this.deleteFiles(job.id);
    } catch (err) {
      logError("download_failed", err, { id: job.id });
      // The row can be active even though the update reported an error.
      if ((await this.itemStatus(job.id)) !== "active") {
        const region = err instanceof BotCheckError && RETRY_REGIONS[job.region ? RETRY_REGIONS.indexOf(job.region) + 1 : 0];
        return region ? await this.handOver(job, region) : await this.recordFailure(job.id, err);
      }
    } finally {
      if (this.ctx.container?.running) await this.ctx.container.destroy().catch(() => {});
    }
    await this.ctx.storage.deleteAll();
  }

  private async handOver(job: DownloadJob, region: RetryRegion): Promise<void> {
    await this.inRegion(region, job.id).enqueue({ ...job, region });
    await this.ctx.storage.put("next", { id: job.id, region });
    await this.ctx.storage.delete("job");
    // Polls come through this object, so keep the pointer as long as the next attempts and their error can last.
    await this.ctx.storage.setAlarm(Date.now() + ERROR_RETENTION_MS + RETRY_REGIONS.length * JOB_TIMEOUT_MS);
    logInfo("download_retry", { id: job.id, region });
  }

  private async recordFailure(id: string, err: unknown): Promise<void> {
    // If this throws, the row stays and the alarm retry or the expiry cron removes the files.
    await this.deleteFiles(id);
    // Record the error before the row goes, so a poll never sees neither.
    await this.ctx.storage.put("error", err instanceof Error ? err.message : String(err));
    await this.env.DB.prepare("DELETE FROM items WHERE id = ? AND status = 'uploading'").bind(id).run();
    await this.ctx.storage.delete("job");
    await this.ctx.storage.setAlarm(Date.now() + ERROR_RETENTION_MS);
  }

  private itemStatus(id: string): Promise<string | null> {
    return this.env.DB.prepare("SELECT status FROM items WHERE id = ?").bind(id).first<string>("status");
  }

  private deleteFiles(id: string): Promise<void> {
    return this.env.VIDEOS.delete([`v/${id}`, `t/${id}`]);
  }

  private async run(job: DownloadJob): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("Containers are not enabled");
    this.phase = "fetching";
    // Left over when an earlier attempt of this alarm was interrupted.
    if (container.running) await container.destroy();
    container.start({ image: container.images.base, instance: "standard-1", enableInternet: true });

    const signal = AbortSignal.timeout(JOB_TIMEOUT_MS);
    await this.waitUntilReady(container, signal);
    this.phase = "downloading";

    const maxBytes = Number(this.env.MAX_UPLOAD_BYTES) || 524_288_000;
    const download = [
      "yt-dlp", "-t", "mp4", "--no-playlist", "--playlist-items", "1", "--match-filters", "!is_live",
      "--max-filesize", String(maxBytes), "--ppa", "Merger+ffmpeg_o:-movflags +faststart",
      "--print", "after_move:%(.{title,duration})j", "-o", "/tmp/v.%(ext)s", "--", job.url,
    ];
    let [result] = await Promise.all([this.exec(container, download, signal), this.logLocation(container, job)]);
    if (result.exitCode !== 0 && !isBotCheck(result.stderr)) {
      // Sites change often and break old releases: update yt-dlp, then try once more.
      await this.exec(container, ["pip", "install", "-q", "-U", "yt-dlp[default,deno]"], signal);
      result = await this.exec(container, download, signal);
    }
    if (result.exitCode !== 0) {
      if (isBotCheck(result.stderr)) {
        throw new BotCheckError("YouTube is blocking Cloudflare's servers right now. Try again later.");
      }
      const line = result.stderr.split("\n").filter((l) => l.startsWith("ERROR:")).at(-1);
      throw new Error((line ?? "yt-dlp failed").slice(0, 500));
    }

    const stat = await this.exec(container, ["stat", "-c", "%s", OUT_FILE], signal);
    const size = Number(stat.stdout);
    if (stat.exitCode !== 0 || !size) throw new Error("No video was downloaded (live, or over the size limit)");
    if (size > maxBytes) throw new Error(`Video is ${size} bytes, over the ${maxBytes} byte limit`);
    const meta = JSON.parse(result.stdout) as { title?: string; duration?: number };

    const cat = await container.exec(["cat", OUT_FILE], { signal, stderr: "ignore" });
    // R2 needs the length up front; a short read fails the put instead of storing a cut video.
    const body = new FixedLengthStream(size);
    await Promise.all([
      cat.stdout!.pipeTo(body.writable),
      this.env.VIDEOS.put(`v/${job.id}`, body.readable, { httpMetadata: { contentType: "video/mp4" } }),
    ]);

    const hasThumb = await this.saveThumbnail(container, job.id, signal);

    const { meta: updated } = await this.env.DB.prepare(
      `UPDATE items SET status = 'active', filename = ?, size = ?, duration_s = ?, has_thumb = ?, expires_at = ?
       WHERE id = ? AND status = 'uploading'`,
    )
      .bind(
        `${(meta.title ?? "video").slice(0, 500)}.mp4`,
        size,
        meta.duration ?? null,
        hasThumb ? 1 : 0,
        Date.now() + ttlHoursToMs(job.ttlHours),
        job.id,
      )
      .run();
    // The owner deleted the item while it was downloading. An active item was finished by another attempt.
    if (updated.changes === 0 && (await this.itemStatus(job.id)) !== "active") await this.deleteFiles(job.id);
    logInfo("download_completed", { id: job.id, size });
  }

  /** Shows in the logs which locations YouTube accepts. Has its own time limit, so it cannot use up the job's. */
  private async logLocation(container: Container, job: DownloadJob): Promise<void> {
    const script = "import urllib.request as u; print(u.urlopen('https://www.cloudflare.com/cdn-cgi/trace', timeout=5).read().decode())";
    const trace = await this.exec(container, ["python3", "-c", script], AbortSignal.timeout(10_000)).catch(() => null);
    const colo = trace?.stdout.match(/^colo=(\w+)/m)?.[1] ?? "unknown";
    logInfo("download_attempt", { id: job.id, region: job.region ?? "any", colo });
  }

  /** A missing thumbnail must not lose the video, so failures only return false. */
  private async saveThumbnail(container: Container, id: string, signal: AbortSignal): Promise<boolean> {
    try {
      // The thumbnail filter picks a typical frame, which skips black or blank openings.
      const cmd = [
        "ffmpeg", "-loglevel", "error", "-i", OUT_FILE, "-vf", "thumbnail,scale='min(640,iw)':-2",
        "-frames:v", "1", "-q:v", "4", "-f", "mjpeg", "-",
      ];
      const out = await (await container.exec(cmd, { signal, stderr: "ignore" })).output();
      if (out.exitCode !== 0 || out.stdout.byteLength === 0) return false;
      await this.env.VIDEOS.put(`t/${id}`, out.stdout, { httpMetadata: { contentType: "image/jpeg" } });
      return true;
    } catch (err) {
      logError("thumbnail_failed", err, { id });
      return false;
    }
  }

  private async waitUntilReady(container: Container, signal: AbortSignal): Promise<void> {
    let lastError: unknown;
    for (let i = 0; i < 120; i++) {
      try {
        if ((await this.exec(container, ["true"], signal)).exitCode === 0) return;
      } catch (err) {
        lastError = err;
      }
      await scheduler.wait(500);
    }
    logError("container_not_ready", lastError);
    throw new Error("The downloader did not start. Try again in a few minutes.");
  }

  private async exec(container: Container, cmd: string[], signal: AbortSignal) {
    // exec() does not inherit the image's variables; deno and pip need a home directory.
    const proc = await container.exec(cmd, { signal, env: { HOME: "/tmp" } });
    const out = await proc.output();
    signal.throwIfAborted();
    const decoder = new TextDecoder();
    return { exitCode: out.exitCode, stdout: decoder.decode(out.stdout), stderr: decoder.decode(out.stderr) };
  }
}
