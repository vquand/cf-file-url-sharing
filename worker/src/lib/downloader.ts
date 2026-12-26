import { DurableObject } from "cloudflare:workers";
import { logError, logInfo } from "./headers";
import { extFromVideoMime } from "../routes/videos";
import { type AllowedTtlHours, ttlHoursToMs } from "./ttl";

export interface DownloadJob {
  id: string;
  /** Unset for a file that is already in R2 and only needs its metadata removed. */
  url?: string;
  ttlHours: AllowedTtlHours;
  /** Where this attempt must run; unset on the first attempt. */
  region?: RetryRegion;
}

// YouTube and TikTok refuse some Cloudflare addresses. A jurisdiction is the only sure way to move the container.
const RETRY_REGIONS = ["us", "eu"] as const;
// TikTok is closed in some places, such as Hong Kong. The Southeast Asia hint is best effort: Cloudflare can ignore it.
const TIKTOK_REGIONS = ["apac-se", ...RETRY_REGIONS] as const;
type RetryRegion = (typeof TIKTOK_REGIONS)[number];

class BlockedError extends Error {}

interface Source {
  mime: string;
  filename?: string;
  duration?: number;
}

type Phase = "fetching" | "downloading" | "cleaning";

const RAW_FILE = "/tmp/v.mp4";
const CLEAN_FILE = "/tmp/clean";
/** Drops location, camera, author, dates and data tracks. Subtitles go too: drones write their position there. */
const STRIP_METADATA = [
  "-sn", "-map_metadata", "-1", "-map_chapters", "-1", "-write_tmcd", "0", "-fflags", "+bitexact", "-movflags", "+faststart",
];
/** A copied GIF keeps its comments. One palette per frame keeps the colors. */
const REDRAW_GIF = [
  "-filter_complex", "split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1:dither=none",
  "-fps_mode", "passthrough",
];
// Alarms are killed after 15 minutes, so the whole job must end before that.
const JOB_TIMEOUT_MS = 12 * 60 * 1000;
const ERROR_RETENTION_MS = 3600 * 1000;

const ALLOWED_HOSTS = ["youtube.com", "youtu.be", "facebook.com", "fb.watch", "tiktok.com"];

function isOnSite(url: URL, host: string): boolean {
  return url.hostname === host || url.hostname.endsWith(`.${host}`);
}

export function isDownloadableUrl(url: URL): boolean {
  return ALLOWED_HOSTS.some((host) => isOnSite(url, host));
}

function isTikTok(job: DownloadJob): boolean {
  return !!job.url && isOnSite(new URL(job.url), "tiktok.com");
}

function nextRegion(job: DownloadJob): RetryRegion | undefined {
  const regions: readonly RetryRegion[] = isTikTok(job) ? TIKTOK_REGIONS : RETRY_REGIONS;
  return regions[job.region ? regions.indexOf(job.region) + 1 : 0];
}

function isBlocked(stderr: string): boolean {
  // Where TikTok is closed, share links lead to a page such as /hk/about.
  return /confirm you.re not a bot|IP address is blocked|Unsupported URL: \S+tiktok\.com\/[\w-]+\/about/i.test(stderr);
}

/** One instance (and one container) per download attempt, named by the item id. */
export class Downloader extends DurableObject<Env> {
  private phase: Phase = "fetching";

  async getPhase(): Promise<Phase> {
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
    if (region !== "apac-se") return this.env.DOWNLOADER.jurisdiction(region).getByName(id);
    // The plain name belongs to the first object, which never moves.
    return this.env.DOWNLOADER.getByName(`${id}-${region}`, { locationHint: region });
  }

  async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<DownloadJob>("job");
    if (!job) {
      await this.ctx.storage.deleteAll();
      return;
    }
    // The first attempt runs near the owner, where TikTok can be closed.
    // Outside the try, so that Cloudflare repeats the alarm when the call fails.
    if (!job.region && isTikTok(job)) return this.handOver(job, TIKTOK_REGIONS[0]);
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
        const region = err instanceof BlockedError && nextRegion(job);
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
    await this.ctx.storage.setAlarm(Date.now() + ERROR_RETENTION_MS + TIKTOK_REGIONS.length * JOB_TIMEOUT_MS);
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
    const maxBytes = Number(this.env.MAX_UPLOAD_BYTES) || 524_288_000;
    const source = job.url
      ? await this.download(container, job, job.url, maxBytes, signal)
      : await this.loadUpload(container, job.id, signal);

    this.phase = "cleaning";
    // Chrome does not play video/quicktime, which iPhones send; the same streams play as MP4.
    const mime = source.mime === "video/quicktime" ? "video/mp4" : source.mime;
    const cleanFile = `${CLEAN_FILE}.${extFromVideoMime(mime)}`;
    const codec = mime === "image/gif" ? REDRAW_GIF : ["-c", "copy"];
    const strip = await this.exec(
      container,
      ["ffmpeg", "-loglevel", "error", "-y", "-i", RAW_FILE, ...codec, ...STRIP_METADATA, cleanFile],
      signal,
    );
    if (strip.exitCode !== 0) {
      logError("strip_failed", strip.stderr.slice(0, 500), { id: job.id });
      throw new Error("The location and camera details of this video type cannot be removed, so it was not added. Try MP4 or MOV (H.264 or HEVC).");
    }
    const size = await this.fileSize(container, cleanFile, signal);
    if (!size) throw new Error("The video is empty");

    const cat = await container.exec(["cat", cleanFile], { signal, stderr: "ignore" });
    // R2 needs the length up front; a short read fails the put instead of storing a cut video.
    const body = new FixedLengthStream(size);
    await Promise.all([
      cat.stdout!.pipeTo(body.writable),
      this.env.VIDEOS.put(`v/${job.id}`, body.readable, { httpMetadata: { contentType: mime } }),
    ]);

    // The phone sends its own thumbnail.
    const hasThumb = job.url ? await this.saveThumbnail(container, job.id, cleanFile, signal) : false;

    const { meta: updated } = await this.env.DB.prepare(
      `UPDATE items SET status = 'active', filename = COALESCE(?, filename), size = ?, duration_s = COALESCE(?, duration_s),
         has_thumb = MAX(has_thumb, ?), expires_at = ?, mime = ?
       WHERE id = ? AND status = 'uploading'`,
    )
      .bind(
        source.filename ?? null,
        size,
        source.duration ?? null,
        hasThumb ? 1 : 0,
        Date.now() + ttlHoursToMs(job.ttlHours),
        mime,
        job.id,
      )
      .run();
    // The owner deleted the item while it was downloading. An active item was finished by another attempt.
    if (updated.changes === 0 && (await this.itemStatus(job.id)) !== "active") await this.deleteFiles(job.id);
    logInfo("download_completed", { id: job.id, size });
  }

  private async loadUpload(container: Container, id: string, signal: AbortSignal): Promise<Source> {
    const file = await this.env.VIDEOS.get(`v/${id}`);
    if (!file) throw new Error("The upload is missing");
    const saved = await this.exec(container, ["sh", "-c", `cat > ${RAW_FILE}`], signal, file.body);
    if (saved.exitCode !== 0 || (await this.fileSize(container, RAW_FILE, signal)) !== file.size) {
      throw new Error("The upload could not be processed. Try again.");
    }
    const row = await this.env.DB.prepare("SELECT filename, mime FROM items WHERE id = ?")
      .bind(id)
      .first<{ filename: string | null; mime: string | null }>();
    const mime = row?.mime ?? "video/mp4";
    // MOV, AVI and other types become MP4, so the name must say so too.
    const isMp4 = mime === "video/mp4" || mime === "video/quicktime";
    return { mime, filename: isMp4 ? row?.filename?.replace(/(\.\w{2,4})?$/, ".mp4") : undefined };
  }

  private async fileSize(container: Container, path: string, signal: AbortSignal): Promise<number> {
    const stat = await this.exec(container, ["stat", "-c", "%s", path], signal);
    return stat.exitCode === 0 ? Number(stat.stdout) : 0;
  }

  private async download(
    container: Container,
    job: DownloadJob,
    url: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Source> {
    this.phase = "downloading";
    const download = [
      // Without this format, a TikTok photo post is saved as an MP4 that only has its music.
      // The middle choice prefers a video with sound over a larger one without.
      "yt-dlp", "-t", "mp4", "-f", "bv*+ba/b[vcodec!=none]/bv*", "--no-playlist", "--playlist-items", "1", "--match-filters", "!is_live",
      "--max-filesize", String(maxBytes),
      "--print", "after_move:%(.{title,duration})j", "-o", "/tmp/v.%(ext)s", "--", url,
    ];
    let [result] = await Promise.all([this.exec(container, download, signal), this.logLocation(container, job)]);
    if (result.exitCode !== 0 && !isBlocked(result.stderr)) {
      // Sites change often and break old releases: update yt-dlp, then try once more.
      await this.exec(container, ["pip", "install", "-q", "-U", "yt-dlp[default,deno,curl-cffi]"], signal);
      result = await this.exec(container, download, signal);
    }
    if (result.exitCode !== 0) {
      // The last text is what yt-dlp says about a full TikTok link where TikTok is closed, but also when yt-dlp is too old.
      if (isBlocked(result.stderr) || result.stderr.includes("Unexpected response from webpage request")) {
        // yt-dlp also reports a deleted TikTok post as a blocked address.
        throw new BlockedError("The site is blocking Cloudflare's servers, or the post was deleted. Check the link or try again later.");
      }
      // On other sites, a missing format can also mean that yt-dlp could not read the video.
      if (isTikTok(job) && /Requested format is not available|Unsupported URL: \S+\/photo\//.test(result.stderr)) {
        throw new Error("This post has no video");
      }
      const line = result.stderr.split("\n").filter((l) => l.startsWith("ERROR:")).at(-1);
      throw new Error((line ?? "yt-dlp failed").slice(0, 500));
    }

    const size = await this.fileSize(container, RAW_FILE, signal);
    if (!size) throw new Error("No video was downloaded (live, or over the size limit)");
    if (size > maxBytes) throw new Error(`Video is ${size} bytes, over the ${maxBytes} byte limit`);
    const meta = JSON.parse(result.stdout) as { title?: string; duration?: number };
    return { mime: "video/mp4", filename: `${(meta.title ?? "video").slice(0, 500)}.mp4`, duration: meta.duration };
  }

  /** Shows in the logs which locations the sites accept. Has its own time limit, so it cannot use up the job's. */
  private async logLocation(container: Container, job: DownloadJob): Promise<void> {
    const script = "import urllib.request as u; print(u.urlopen('https://www.cloudflare.com/cdn-cgi/trace', timeout=5).read().decode())";
    const trace = await this.exec(container, ["python3", "-c", script], AbortSignal.timeout(10_000)).catch(() => null);
    const colo = trace?.stdout.match(/^colo=(\w+)/m)?.[1] ?? "unknown";
    logInfo("download_attempt", { id: job.id, region: job.region ?? "any", colo });
  }

  /** A missing thumbnail must not lose the video, so failures only return false. */
  private async saveThumbnail(container: Container, id: string, file: string, signal: AbortSignal): Promise<boolean> {
    try {
      // The thumbnail filter picks a typical frame, which skips black or blank openings.
      const cmd = [
        "ffmpeg", "-loglevel", "error", "-i", file, "-vf", "thumbnail,scale='min(640,iw)':-2",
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

  private async exec(container: Container, cmd: string[], signal: AbortSignal, stdin?: ReadableStream) {
    // exec() does not inherit the image's variables; deno and pip need a home directory.
    const proc = await container.exec(cmd, { signal, stdin, env: { HOME: "/tmp" } });
    const out = await proc.output();
    signal.throwIfAborted();
    const decoder = new TextDecoder();
    return { exitCode: out.exitCode, stdout: decoder.decode(out.stdout), stderr: decoder.decode(out.stderr) };
  }
}
