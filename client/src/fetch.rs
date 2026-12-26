//! Turns a YouTube, Facebook or TikTok link into a short link: Cloudflare first, then this PC, then a plain short link.
use crate::api::{ApiClient, DownloadFailed};
use crate::media::{cleanup_temp_file, extract_thumbnail, prepare_video_for_upload, probe_video, temp_media_dir, unique_stamp};
use crate::upload::{UploadParams, file_size_and_mtime, run_video_upload};
use anyhow::{Context, Result, anyhow, bail};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Duration;
use tokio::process::Command;

const PC_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FetchStep {
    CloudFetching,
    CloudDownloading,
    PcDownloading,
    PcUploading,
    Shortening,
}

impl FetchStep {
    pub fn label(self) -> &'static str {
        match self {
            Self::CloudFetching => "Fetching the link…",
            Self::CloudDownloading => "Downloading. This can take a minute or two…",
            Self::PcDownloading => "Cloudflare could not get it. Downloading on this PC…",
            Self::PcUploading => "Uploading the video from this PC…",
            Self::Shortening => "This PC could not get it either. Shortening the URL…",
        }
    }

    /// The step stops when the app closes.
    pub fn on_this_pc(self) -> bool {
        !matches!(self, Self::CloudFetching | Self::CloudDownloading)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum FetchedLink {
    Video(String),
    /// A plain short link to the original page, and why there is no video.
    Short { url: String, reason: String },
}

pub struct FetchParams {
    pub api: ApiClient,
    pub url: String,
    pub ttl_hours: u32,
    pub max_bytes: u64,
    pub parallel_parts: usize,
    pub ytdlp: PathBuf,
}

pub async fn get_video_link(p: FetchParams, on_step: impl Fn(FetchStep)) -> Result<FetchedLink> {
    let on_phase = |phase: &str| {
        if phase == "downloading" {
            on_step(FetchStep::CloudDownloading);
        }
    };
    let cloud_error = match p.api.download_video(&p.url, p.ttl_hours, on_phase).await {
        Ok(url) => return Ok(FetchedLink::Video(url)),
        // Any other error must not share it here: a lost connection may leave the job running, or the owner deleted it.
        Err(e) => e.downcast::<DownloadFailed>()?,
    };

    on_step(FetchStep::PcDownloading);
    let video = match download_without_metadata(&p.ytdlp, &p.url, p.max_bytes).await {
        Ok(v) => v,
        Err(pc_error) => {
            on_step(FetchStep::Shortening);
            let reason = format!(
                "Cloudflare: {}. This PC: {pc_error:#}",
                cloud_error.0.trim_end_matches('.')
            );
            let created = p.api.create_link(&p.url, p.ttl_hours).await.with_context(|| reason.clone())?;
            return Ok(FetchedLink::Short { url: created.short_url, reason });
        }
    };

    on_step(FetchStep::PcUploading);
    let thumb_path = extract_thumbnail(&video.path, video.duration_s).await.ok();
    let (progress_tx, _) = futures::channel::mpsc::unbounded();
    let completed = run_video_upload(UploadParams {
        api: p.api,
        file_path: video.path,
        original_filename: video.filename,
        mime: "video/mp4".into(),
        ttl_hours: p.ttl_hours,
        duration_s: video.duration_s,
        thumb_path,
        is_temp: true,
        parallel_parts: p.parallel_parts,
        resume: None,
        cancel: Arc::new(AtomicBool::new(false)),
        progress_tx,
    })
    .await
    .context("The video was downloaded on this PC, but the upload failed")?;
    Ok(FetchedLink::Video(completed.short_url))
}

struct PcVideo {
    path: PathBuf,
    filename: String,
    duration_s: Option<f64>,
}

#[derive(Deserialize)]
struct YtdlpMeta {
    title: Option<String>,
    duration: Option<f64>,
}

async fn download_without_metadata(ytdlp: &Path, url: &str, max_bytes: u64) -> Result<PcVideo> {
    let raw = download_on_pc(ytdlp, &temp_media_dir(), url, max_bytes).await?;
    let clean = async {
        let probe = probe_video(&raw.path).await?;
        prepare_video_for_upload(&raw.path, &probe, false, None, None, None).await
    }
    .await;
    cleanup_temp_file(Some(&raw.path));
    Ok(PcVideo { path: clean.context("removing the metadata")?.upload_path, ..raw })
}

/// Same `yt-dlp` options as the Worker's container (`worker/src/lib/downloader.ts`).
async fn download_on_pc(ytdlp: &Path, dir: &Path, url: &str, max_bytes: u64) -> Result<PcVideo> {
    tokio::fs::create_dir_all(dir).await?;
    let prefix = format!("fetched-{}.", unique_stamp());
    let result = run_ytdlp(ytdlp, dir, &prefix, url, max_bytes).await;
    if result.is_err() {
        remove_with_prefix(dir, &prefix);
    }
    result
}

async fn run_ytdlp(ytdlp: &Path, dir: &Path, prefix: &str, url: &str, max_bytes: u64) -> Result<PcVideo> {
    let max = max_bytes.to_string();
    let run = Command::new(ytdlp)
        .args(["--ignore-config", "-t", "mp4", "-f", "bv*+ba/b[vcodec!=none]/bv*", "--no-playlist", "--playlist-items", "1"])
        .args(["--match-filters", "!is_live", "--max-filesize", &max])
        .args(["--print", "after_move:%(.{title,duration})j", "-o", &format!("{prefix}%(ext)s"), "-P"])
        .arg(dir)
        .args(["--", url])
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = match tokio::time::timeout(PC_DOWNLOAD_TIMEOUT, run).await {
        Err(_) => bail!("the download took too long"),
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => bail!("yt-dlp is not installed"),
        Ok(out) => out.context("running yt-dlp")?,
    };
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        // An old yt-dlp reports an unknown option without the "ERROR:" prefix.
        let last = |prefix: &str| stderr.lines().rev().find(|l| !l.trim().is_empty() && l.starts_with(prefix));
        let line = last("ERROR:").or_else(|| last("")).unwrap_or("yt-dlp failed");
        bail!("{}", line.chars().take(300).collect::<String>());
    }

    let path = dir.join(format!("{prefix}mp4"));
    let size = file_size_and_mtime(&path).map(|(size, _)| size).unwrap_or(0);
    if size == 0 {
        bail!("no video was downloaded (live, or over the size limit)");
    }
    if size > max_bytes {
        bail!("the video is over the size limit");
    }
    let meta: YtdlpMeta =
        serde_json::from_slice(&out.stdout).map_err(|e| anyhow!("unexpected yt-dlp output: {e}"))?;
    let title: String = meta.title.as_deref().unwrap_or("video").chars().take(200).collect();
    Ok(PcVideo { path, filename: format!("{title}.mp4"), duration_s: meta.duration })
}

fn remove_with_prefix(dir: &Path, prefix: &str) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(prefix) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::tests::serve;
    use std::os::unix::fs::PermissionsExt as _;
    use std::sync::Mutex;

    /// A stand-in for yt-dlp. `$out` is the path prefix of the output file.
    fn fake_ytdlp(name: &str, body: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("cfshare-test-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("yt-dlp");
        let find_out = r#"while [ $# -gt 0 ]; do case "$1" in -o) o="$2";; -P) d="$2";; esac; shift; done; out="$d/${o%%%(ext)s}""#;
        std::fs::write(&bin, format!("#!/bin/sh\n{find_out}\n{body}\n")).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        (bin, dir.join("out"))
    }

    fn params(base: &str, ytdlp: PathBuf) -> FetchParams {
        FetchParams {
            api: ApiClient::new(base, "t").unwrap(),
            url: "https://youtu.be/x".into(),
            ttl_hours: 24,
            max_bytes: 1000,
            parallel_parts: 1,
            ytdlp,
        }
    }

    #[tokio::test]
    async fn shortens_the_url_when_cloudflare_and_this_pc_both_fail() {
        let base = serve(vec![
            (202, r#"{"id":"Ab3dE9xQ"}"#),
            (200, r#"{"state":"error","error":"Blocked."}"#),
            (200, r#"{"id":"Zz3dE9xQ","short_url":"https://s.test/Zz3dE9xQ","expires_at":1}"#),
        ]);
        let steps = Mutex::new(vec![]);
        let link = get_video_link(params(&base, "/nonexistent/yt-dlp".into()), |s| steps.lock().unwrap().push(s)).await;
        assert_eq!(
            link.unwrap(),
            FetchedLink::Short {
                url: "https://s.test/Zz3dE9xQ".into(),
                reason: "Cloudflare: Blocked. This PC: yt-dlp is not installed".into(),
            }
        );
        assert_eq!(*steps.lock().unwrap(), [FetchStep::PcDownloading, FetchStep::Shortening]);
    }

    #[tokio::test]
    async fn does_not_fall_back_when_the_request_itself_fails() {
        let base = serve(vec![(401, r#"{"error":"Unauthorized"}"#)]);
        let steps = Mutex::new(vec![]);
        let link = get_video_link(params(&base, "/nonexistent/yt-dlp".into()), |s| steps.lock().unwrap().push(s)).await;
        assert!(link.is_err());
        assert!(steps.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn does_not_share_a_video_that_the_owner_deleted() {
        let base = serve(vec![
            (202, r#"{"id":"Ab3dE9xQ"}"#),
            (200, r#"{"state":"error","error":"This download no longer exists","removed":true}"#),
        ]);
        let steps = Mutex::new(vec![]);
        let link = get_video_link(params(&base, "/nonexistent/yt-dlp".into()), |s| steps.lock().unwrap().push(s)).await;
        assert_eq!(link.unwrap_err().to_string(), "This download no longer exists");
        assert!(steps.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn uploads_the_video_from_this_pc_when_cloudflare_fails() {
        let (bin, dir) =
            fake_ytdlp("upload", r#"ffmpeg -loglevel error -f lavfi -i testsrc=duration=1:size=64x64:rate=10 -pix_fmt yuv420p "${out}mp4"
echo "${out}mp4" > "$0.path"; echo '{"title":"A"}'"#);
        let base = serve(vec![
            (202, r#"{"id":"Ab3dE9xQ"}"#),
            (200, r#"{"state":"error","error":"Blocked."}"#),
            (201, r#"{"id":"TestPcUp","upload_id":"u","part_size":1000000}"#),
            (200, r#"{"part_number":1,"etag":"e"}"#),
            (200, r#"{"id":"TestPcUp","short_url":"https://s.test/TestPcUp","expires_at":1}"#),
            (200, "{}"),
        ]);
        let steps = Mutex::new(vec![]);
        let p = FetchParams { max_bytes: 1_000_000, ..params(&base, bin) };
        let link = get_video_link(p, |s| steps.lock().unwrap().push(s)).await;
        assert_eq!(link.unwrap(), FetchedLink::Video("https://s.test/TestPcUp".into()));
        assert_eq!(*steps.lock().unwrap(), [FetchStep::PcDownloading, FetchStep::PcUploading]);
        let file = std::fs::read_to_string(dir.with_file_name("yt-dlp.path")).unwrap();
        assert!(!Path::new(file.trim()).exists());
    }

    #[tokio::test]
    async fn pc_download_returns_the_file_and_title() {
        let (bin, dir) = fake_ytdlp("ok", r#"printf video > "${out}mp4"; echo '{"title":"A/B","duration":3}'"#);
        let v = download_on_pc(&bin, &dir, "https://youtu.be/x", 1000).await.unwrap();
        assert_eq!(std::fs::read(&v.path).unwrap(), b"video");
        assert_eq!((v.filename.as_str(), v.duration_s), ("A/B.mp4", Some(3.0)));
    }

    #[tokio::test]
    async fn failed_pc_download_reports_the_error_and_leaves_no_files() {
        let (bin, dir) = fake_ytdlp("fail", r#"printf x > "${out}mp4.part"; echo "ERROR: Sign in" >&2; exit 1"#);
        let err = download_on_pc(&bin, &dir, "https://youtu.be/x", 1000).await.err().unwrap();
        assert_eq!(err.to_string(), "ERROR: Sign in");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);

        let (bin, dir) = fake_ytdlp("old", r#"echo "yt-dlp: error: no such option: -t" >&2; exit 2"#);
        let err = download_on_pc(&bin, &dir, "https://youtu.be/x", 1000).await.err().unwrap();
        assert_eq!(err.to_string(), "yt-dlp: error: no such option: -t");

        let (bin, dir) = fake_ytdlp("big", r#"printf toolarge > "${out}mp4"; echo '{}'"#);
        assert!(download_on_pc(&bin, &dir, "https://youtu.be/x", 3).await.is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    }

    /// CFSHARE_TEST_URL, CFSHARE_TEST_BASE and CFSHARE_TEST_TOKEN point at a video and a local `wrangler dev`.
    #[tokio::test]
    #[ignore = "requires local wrangler dev server, yt-dlp and network"]
    async fn live_fetch() {
        let var = |k: &str| std::env::var(k).unwrap();
        let p = FetchParams {
            api: ApiClient::new(&var("CFSHARE_TEST_BASE"), &var("CFSHARE_TEST_TOKEN")).unwrap(),
            url: var("CFSHARE_TEST_URL"),
            max_bytes: 100_000_000,
            ..params("http://unused", "yt-dlp".into())
        };
        println!("{:?}", get_video_link(p, |s| println!("{s:?}")).await.unwrap());
    }
}
