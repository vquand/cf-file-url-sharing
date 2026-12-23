use crate::config::cache_dir;
use anyhow::{Context, Result, anyhow};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

#[derive(Debug, Clone, Copy, Default)]
pub struct FfmpegTools {
    pub has_ffmpeg: bool,
    pub has_ffprobe: bool,
}

impl FfmpegTools {
    pub fn detect() -> Self {
        let has_ffmpeg = std::process::Command::new("ffmpeg")
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        let has_ffprobe = std::process::Command::new("ffprobe")
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        Self {
            has_ffmpeg,
            has_ffprobe,
        }
    }

    pub fn available(self) -> bool {
        self.has_ffmpeg && self.has_ffprobe
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepStrategy {
    RemuxMp4,
    RemuxWebm,
    TranscodeMp4,
}

#[derive(Debug, Clone)]
pub struct VideoProbe {
    pub duration_s: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub browser_friendly: bool,
    pub strategy: PrepStrategy,
}

#[derive(Deserialize)]
struct FfprobeOutput {
    format: Option<FfprobeFormat>,
    #[serde(default)]
    streams: Vec<FfprobeStream>,
}

#[derive(Deserialize)]
struct FfprobeFormat {
    duration: Option<String>,
}

#[derive(Deserialize)]
struct FfprobeStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
}

pub(crate) fn select_prep_strategy(
    vcodec: Option<&str>,
    acodec: Option<&str>,
) -> (bool, PrepStrategy) {
    let is_h264_ok = vcodec == Some("h264") && matches!(acodec, None | Some("aac") | Some("mp3"));
    let is_webm_ok = matches!(vcodec, Some("vp9") | Some("av1") | Some("vp8"))
        && matches!(acodec, None | Some("opus") | Some("vorbis"));

    if is_h264_ok {
        (true, PrepStrategy::RemuxMp4)
    } else if is_webm_ok {
        (true, PrepStrategy::RemuxWebm)
    } else {
        (false, PrepStrategy::TranscodeMp4)
    }
}

pub(crate) fn compute_compression_bitrates(target_max_bytes: u64, duration_s: f64) -> (u64, u64) {
    let dur = duration_s.max(1.0);
    let target_bytes = (target_max_bytes as f64) * 0.92;
    let total_bps = (target_bytes * 8.0) / dur;
    let audio_kbps = if total_bps < 300_000.0 { 64 } else { 96 };
    let video_kbps =
        ((total_bps - (audio_kbps as f64 * 1000.0)) / 1000.0).clamp(120.0, 8000.0) as u64;
    (video_kbps, audio_kbps)
}

pub async fn probe_video(path: &Path) -> Result<VideoProbe> {
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(path)
        .output()
        .await
        .context("running ffprobe")?;

    if !out.status.success() {
        return Err(anyhow!("ffprobe failed with exit status {}", out.status));
    }

    let parsed: FfprobeOutput = serde_json::from_slice(&out.stdout).context("parsing ffprobe json")?;
    let duration_s = parsed
        .format
        .and_then(|f| f.duration)
        .and_then(|d| d.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d >= 0.0);

    let vstream = parsed
        .streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("video"));
    let astream = parsed
        .streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("audio"));

    let vcodec = vstream.and_then(|s| s.codec_name.clone()).map(|s| s.to_lowercase());
    let acodec = astream.and_then(|s| s.codec_name.clone()).map(|s| s.to_lowercase());
    let (browser_friendly, strategy) = select_prep_strategy(vcodec.as_deref(), acodec.as_deref());

    Ok(VideoProbe {
        duration_s,
        width: vstream.and_then(|s| s.width),
        height: vstream.and_then(|s| s.height),
        video_codec: vcodec,
        audio_codec: acodec,
        browser_friendly,
        strategy,
    })
}

pub fn temp_media_dir() -> PathBuf {
    cache_dir().join("tmp")
}

/// Names a temp file. The counter keeps two files made in the same millisecond apart.
pub fn unique_stamp() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{ms}-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

pub fn cleanup_temp_file(path: Option<&PathBuf>) {
    if let Some(p) = path {
        let _ = std::fs::remove_file(p);
    }
}

pub fn cleanup_orphaned_temp_files(active: &[crate::upload::ResumeState]) {
    let dir = temp_media_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let mut keep: HashSet<PathBuf> = HashSet::new();
    for r in active {
        keep.insert(r.file_path.clone());
        if let Some(t) = &r.thumb_path {
            keep.insert(t.clone());
        }
    }
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() && !keep.contains(&p) {
            let _ = std::fs::remove_file(&p);
        }
    }
}

pub async fn extract_thumbnail(path: &Path, duration_s: Option<f64>) -> Result<PathBuf> {
    let dir = temp_media_dir();
    tokio::fs::create_dir_all(&dir).await?;
    let stamp = unique_stamp();
    let out_path = dir.join(format!("thumb-{stamp}.jpg"));

    let seek = if duration_s.unwrap_or(0.0) >= 1.5 {
        "1"
    } else {
        "0"
    };

    let status = Command::new("ffmpeg")
        .args(["-y", "-ss", seek, "-i"])
        .arg(path)
        .args(["-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4"])
        .arg(&out_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await?;

    if (!status.success() || !out_path.exists()) && seek != "0" {
        let retry = Command::new("ffmpeg")
            .args(["-y", "-ss", "0", "-i"])
            .arg(path)
            .args(["-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4"])
            .arg(&out_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await?;
        if !retry.success() || !out_path.exists() {
            return Err(anyhow!("ffmpeg thumbnail generation failed"));
        }
    } else if !status.success() || !out_path.exists() {
        return Err(anyhow!("ffmpeg thumbnail generation failed"));
    }

    Ok(out_path)
}

#[derive(Debug, Clone)]
pub struct PreparedVideo {
    pub upload_path: PathBuf,
    pub mime: String,
    pub is_temp: bool,
}

/// Drops location, camera, author, dates and data tracks. The container uses the same options
/// (`worker/src/lib/downloader.ts`).
const STRIP_METADATA: [&str; 11] = [
    // Drones write their position in the subtitles.
    "-sn", "-map_metadata", "-1", "-map_chapters", "-1", "-write_tmcd", "0", "-fflags", "+bitexact", "-movflags", "+faststart",
];

/// Always writes a new file, because the original can hold metadata.
pub async fn prepare_video_for_upload(
    input: &Path,
    probe: &VideoProbe,
    convert_if_needed: bool,
    compress_to_bytes: Option<u64>,
    progress_tx: Option<mpsc::UnboundedSender<f32>>,
    cancel: Option<&AtomicBool>,
) -> Result<PreparedVideo> {
    let dir = temp_media_dir();
    tokio::fs::create_dir_all(&dir).await?;
    let stamp = unique_stamp();

    if let Some(target_max) = compress_to_bytes {
        let dur = probe.duration_s.unwrap_or(10.0);
        let (video_kbps, audio_kbps) = compute_compression_bitrates(target_max, dur);
        let out = dir.join(format!("compressed-{stamp}.mp4"));

        let vbit = format!("{video_kbps}k");
        let maxr = format!("{}k", (video_kbps * 12) / 10);
        let bufs = format!("{}k", video_kbps * 2);
        let abit = format!("{audio_kbps}k");

        let args = vec![
            "-y".to_string(),
            "-i".to_string(),
            input.display().to_string(),
            "-c:v".to_string(),
            "libx264".to_string(),
            "-preset".to_string(),
            "veryfast".to_string(),
            "-b:v".to_string(),
            vbit,
            "-maxrate".to_string(),
            maxr,
            "-bufsize".to_string(),
            bufs,
            "-c:a".to_string(),
            "aac".to_string(),
            "-b:a".to_string(),
            abit,
            "-progress".to_string(),
            "pipe:1".to_string(),
        ];
        run_ffmpeg_with_progress(&args, &out, probe.duration_s, progress_tx, cancel).await?;
        return Ok(PreparedVideo {
            upload_path: out,
            mime: "video/mp4".to_string(),
            is_temp: true,
        });
    }

    match probe.strategy {
        PrepStrategy::RemuxMp4 => {
            let out = dir.join(format!("faststart-{stamp}.mp4"));
            let args = vec![
                "-y".into(),
                "-i".into(),
                input.display().to_string(),
                "-c".into(),
                "copy".into(),
                "-progress".into(),
                "pipe:1".into(),
            ];
            run_ffmpeg_with_progress(&args, &out, probe.duration_s, progress_tx, cancel).await?;
            Ok(PreparedVideo {
                upload_path: out,
                mime: "video/mp4".to_string(),
                is_temp: true,
            })
        }
        PrepStrategy::RemuxWebm => {
            let out = dir.join(format!("remux-{stamp}.webm"));
            let args = vec![
                "-y".into(),
                "-i".into(),
                input.display().to_string(),
                "-c".into(),
                "copy".into(),
                "-progress".into(),
                "pipe:1".into(),
            ];
            run_ffmpeg_with_progress(&args, &out, probe.duration_s, progress_tx, cancel).await?;
            Ok(PreparedVideo {
                upload_path: out,
                mime: "video/webm".to_string(),
                is_temp: true,
            })
        }
        PrepStrategy::TranscodeMp4 => {
            if !convert_if_needed {
                let ext = input.extension().and_then(|e| e.to_str()).unwrap_or("mp4").to_ascii_lowercase();
                let out = dir.join(format!("copy-{stamp}.{ext}"));
                let args = vec![
                    "-y".into(),
                    "-i".into(),
                    input.display().to_string(),
                    "-c".into(),
                    "copy".into(),
                    "-progress".into(),
                    "pipe:1".into(),
                ];
                run_ffmpeg_with_progress(&args, &out, probe.duration_s, progress_tx, cancel).await?;
                return Ok(PreparedVideo {
                    upload_path: out,
                    mime: crate::classify::mime_for_path(input).to_string(),
                    is_temp: true,
                });
            }
            let out = dir.join(format!("converted-{stamp}.mp4"));
            let args = vec![
                "-y".into(),
                "-i".into(),
                input.display().to_string(),
                "-c:v".into(),
                "libx264".into(),
                "-preset".into(),
                "veryfast".into(),
                "-crf".into(),
                "23".into(),
                "-c:a".into(),
                "aac".into(),
                "-b:a".into(),
                "160k".into(),
                "-progress".into(),
                "pipe:1".into(),
            ];
            run_ffmpeg_with_progress(&args, &out, probe.duration_s, progress_tx, cancel).await?;
            Ok(PreparedVideo {
                upload_path: out,
                mime: "video/mp4".to_string(),
                is_temp: true,
            })
        }
    }
}

async fn run_ffmpeg_with_progress(
    args: &[String],
    out_path: &Path,
    duration_s: Option<f64>,
    progress_tx: Option<mpsc::UnboundedSender<f32>>,
    cancel: Option<&AtomicBool>,
) -> Result<()> {
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err(anyhow!("Upload cancelled"));
    }

    let mut child = Command::new("ffmpeg")
        .args(args)
        .args(STRIP_METADATA)
        .arg(out_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("spawning ffmpeg")?;

    let mut poll = tokio::time::interval(Duration::from_millis(200));
    if let Some(stdout) = child.stdout.take() {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                let _ = child.kill().await;
                let _ = child.wait().await;
                let _ = tokio::fs::remove_file(out_path).await;
                return Err(anyhow!("Upload cancelled"));
            }
            tokio::select! {
                line_res = lines.next_line() => {
                    match line_res {
                        Ok(Some(line)) => {
                            if let (Some(tx), Some(dur)) = (&progress_tx, duration_s)
                                && dur > 0.0
                                && let Some(us_str) = line.strip_prefix("out_time_us=")
                                && let Ok(us) = us_str.trim().parse::<f64>()
                            {
                                let pct = ((us / 1_000_000.0) / dur).clamp(0.0, 1.0) as f32;
                                let _ = tx.send(pct);
                            }
                        }
                        Ok(None) | Err(_) => break,
                    }
                }
                _ = poll.tick() => {}
            }
        }
    }

    let status = tokio::select! {
        st = child.wait() => st?,
        _ = async {
            loop {
                poll.tick().await;
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    break;
                }
            }
        } => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = tokio::fs::remove_file(out_path).await;
            return Err(anyhow!("Upload cancelled"));
        }
    };

    if !status.success() {
        let _ = tokio::fs::remove_file(out_path).await;
        return Err(anyhow!("ffmpeg exited with status {status}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_expected_prep_strategies() {
        assert_eq!(
            select_prep_strategy(Some("h264"), Some("aac")),
            (true, PrepStrategy::RemuxMp4)
        );
        assert_eq!(
            select_prep_strategy(Some("vp9"), Some("opus")),
            (true, PrepStrategy::RemuxWebm)
        );
        assert_eq!(
            select_prep_strategy(Some("av1"), Some("opus")),
            (true, PrepStrategy::RemuxWebm)
        );
        assert_eq!(
            select_prep_strategy(Some("hevc"), Some("aac")),
            (false, PrepStrategy::TranscodeMp4)
        );
    }

    #[tokio::test]
    async fn prepared_videos_carry_no_metadata() {
        let dir = std::env::temp_dir().join(format!("cfshare-test-{}-meta", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for (name, codec, convert) in [("a.mov", "libx264", true), ("b.webm", "libvpx", true), ("c.mov", "mpeg4", false)] {
            let input = dir.join(name);
            let made = Command::new("ffmpeg")
                .args(["-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=64x64:rate=10", "-c:v", codec])
                .args(["-pix_fmt", "yuv420p", "-timecode", "10:20:30:00", "-metadata", "location=+10.7769+106.7009/"])
                .args(["-metadata", "artist=SECRET", "-metadata", "creation_time=2024-05-06T07:08:09Z"])
                .args(["-metadata:s:v", "handler_name=SECRET"])
                .arg(&input)
                .output()
                .await
                .unwrap();
            assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
            let has = |path: &Path, text: &[u8]| std::fs::read(path).unwrap().windows(text.len()).any(|w| w == text);
            assert!(has(&input, b"SECRET"));

            let probe = probe_video(&input).await.unwrap();
            let out = prepare_video_for_upload(&input, &probe, convert, None, None, None).await.unwrap();
            assert!(out.is_temp);
            assert!(!has(&out.upload_path, b"SECRET") && !has(&out.upload_path, b"+10.7769"), "{name}");
            let tags = Command::new("ffprobe")
                .args(["-v", "error", "-show_entries", "stream=codec_type:stream_tags:format_tags"])
                .arg(&out.upload_path)
                .output()
                .await
                .unwrap();
            let tags = String::from_utf8_lossy(&tags.stdout).to_lowercase();
            assert!(!tags.contains("creation_time") && !tags.contains("timecode") && !tags.contains("=data"), "{tags}");
            std::fs::remove_file(&out.upload_path).unwrap();
        }
    }

    #[test]
    fn clamps_compression_bitrates_within_safe_bounds() {
        let (v_low, a_low) = compute_compression_bitrates(1_000_000, 1000.0);
        assert_eq!(a_low, 64);
        assert_eq!(v_low, 120);

        let (v_high, a_high) = compute_compression_bitrates(500_000_000, 5.0);
        assert_eq!(a_high, 96);
        assert_eq!(v_high, 8000);
    }
}
