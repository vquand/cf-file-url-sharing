use crate::config::cache_dir;
use anyhow::{Context, Result, anyhow};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;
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
    DirectUpload,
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
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let is_h264_ok = vcodec.as_deref() == Some("h264")
        && matches!(acodec.as_deref(), None | Some("aac") | Some("mp3"));
    let is_webm_ok = matches!(vcodec.as_deref(), Some("vp9") | Some("av1") | Some("vp8"))
        && matches!(acodec.as_deref(), None | Some("opus") | Some("vorbis"));

    let (browser_friendly, strategy) = if is_h264_ok {
        (true, PrepStrategy::RemuxMp4)
    } else if is_webm_ok {
        if ext == "webm" {
            (true, PrepStrategy::DirectUpload)
        } else {
            (true, PrepStrategy::RemuxWebm)
        }
    } else {
        (false, PrepStrategy::TranscodeMp4)
    };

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

pub fn cleanup_temp_file(path: Option<&PathBuf>) {
    if let Some(p) = path {
        let _ = std::fs::remove_file(p);
    }
}

pub async fn extract_thumbnail(path: &Path, duration_s: Option<f64>) -> Result<PathBuf> {
    let dir = temp_media_dir();
    tokio::fs::create_dir_all(&dir).await?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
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

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct PreparedVideo {
    pub upload_path: PathBuf,
    pub mime: String,
    pub size: u64,
    pub is_temp: bool,
}

pub async fn prepare_video_for_upload(
    input: &Path,
    probe: &VideoProbe,
    convert_if_needed: bool,
    compress_to_bytes: Option<u64>,
    progress_tx: Option<mpsc::UnboundedSender<f32>>,
) -> Result<PreparedVideo> {
    let dir = temp_media_dir();
    tokio::fs::create_dir_all(&dir).await?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

    if let Some(target_max) = compress_to_bytes {
        let dur = probe.duration_s.unwrap_or(10.0).max(1.0);
        let target_bytes = (target_max as f64) * 0.92;
        let total_bps = (target_bytes * 8.0) / dur;
        let audio_kbps = if total_bps < 300_000.0 { 64 } else { 96 };
        let video_kbps = ((total_bps - (audio_kbps as f64 * 1000.0)) / 1000.0).clamp(120.0, 8000.0) as u64;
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
            "-movflags".to_string(),
            "+faststart".to_string(),
            "-progress".to_string(),
            "pipe:1".to_string(),
            out.display().to_string(),
        ];
        run_ffmpeg_with_progress(&args, probe.duration_s, progress_tx).await?;
        let meta = tokio::fs::metadata(&out).await?;
        return Ok(PreparedVideo {
            upload_path: out,
            mime: "video/mp4".to_string(),
            size: meta.len(),
            is_temp: true,
        });
    }

    match probe.strategy {
        PrepStrategy::DirectUpload => {
            let meta = tokio::fs::metadata(input).await?;
            Ok(PreparedVideo {
                upload_path: input.to_path_buf(),
                mime: crate::classify::mime_for_path(input).to_string(),
                size: meta.len(),
                is_temp: false,
            })
        }
        PrepStrategy::RemuxMp4 => {
            let out = dir.join(format!("faststart-{stamp}.mp4"));
            let args = vec![
                "-y".into(),
                "-i".into(),
                input.display().to_string(),
                "-c".into(),
                "copy".into(),
                "-movflags".into(),
                "+faststart".into(),
                "-progress".into(),
                "pipe:1".into(),
                out.display().to_string(),
            ];
            run_ffmpeg_with_progress(&args, probe.duration_s, progress_tx).await?;
            let meta = tokio::fs::metadata(&out).await?;
            Ok(PreparedVideo {
                upload_path: out,
                mime: "video/mp4".to_string(),
                size: meta.len(),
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
                out.display().to_string(),
            ];
            run_ffmpeg_with_progress(&args, probe.duration_s, progress_tx).await?;
            let meta = tokio::fs::metadata(&out).await?;
            Ok(PreparedVideo {
                upload_path: out,
                mime: "video/webm".to_string(),
                size: meta.len(),
                is_temp: true,
            })
        }
        PrepStrategy::TranscodeMp4 => {
            if !convert_if_needed {
                let meta = tokio::fs::metadata(input).await?;
                return Ok(PreparedVideo {
                    upload_path: input.to_path_buf(),
                    mime: crate::classify::mime_for_path(input).to_string(),
                    size: meta.len(),
                    is_temp: false,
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
                "-movflags".into(),
                "+faststart".into(),
                "-progress".into(),
                "pipe:1".into(),
                out.display().to_string(),
            ];
            run_ffmpeg_with_progress(&args, probe.duration_s, progress_tx).await?;
            let meta = tokio::fs::metadata(&out).await?;
            Ok(PreparedVideo {
                upload_path: out,
                mime: "video/mp4".to_string(),
                size: meta.len(),
                is_temp: true,
            })
        }
    }
}

async fn run_ffmpeg_with_progress(
    args: &[String],
    duration_s: Option<f64>,
    progress_tx: Option<mpsc::UnboundedSender<f32>>,
) -> Result<()> {
    let mut child = Command::new("ffmpeg")
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("spawning ffmpeg")?;

    if let Some(stdout) = child.stdout.take() {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let (Some(tx), Some(dur)) = (&progress_tx, duration_s)
                && dur > 0.0
                && let Some(us_str) = line.strip_prefix("out_time_us=")
                && let Ok(us) = us_str.trim().parse::<f64>()
            {
                let pct = ((us / 1_000_000.0) / dur).clamp(0.0, 1.0) as f32;
                let _ = tx.send(pct);
            }
        }
    }

    let status = child.wait().await?;
    if !status.success() {
        return Err(anyhow!("ffmpeg exited with status {status}"));
    }
    Ok(())
}
