use crate::api::{ApiClient, CompletedPart, CompleteVideoResponse};
use crate::config::state_dir;
use crate::media::cleanup_temp_file;
use anyhow::{Context, Result, anyhow};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::{Mutex, Semaphore};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartSpec {
    pub part_number: u32,
    pub offset: u64,
    pub len: usize,
}

pub fn compute_parts(total_size: u64, part_size: u64) -> Vec<PartSpec> {
    if total_size == 0 || part_size == 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut offset = 0u64;
    let mut part_number = 1u32;
    while offset < total_size {
        let remaining = total_size - offset;
        let len = remaining.min(part_size) as usize;
        out.push(PartSpec {
            part_number,
            offset,
            len,
        });
        offset += len as u64;
        part_number += 1;
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ResumeState {
    pub id: String,
    pub file_path: PathBuf,
    pub original_filename: String,
    pub mime: String,
    pub file_size: u64,
    pub mtime_secs: u64,
    pub upload_id: String,
    pub part_size: u64,
    pub ttl_hours: u32,
    pub duration_s: Option<f64>,
    pub thumb_path: Option<PathBuf>,
    pub is_temp: bool,
    pub done: Vec<CompletedPart>,
}

fn uploads_state_dir() -> PathBuf {
    state_dir().join("uploads")
}

pub fn resume_file_path(id: &str) -> PathBuf {
    uploads_state_dir().join(format!("{id}.json"))
}

pub fn file_size_and_mtime(path: &Path) -> Result<(u64, u64)> {
    let meta = std::fs::metadata(path).context("reading file metadata")?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Ok((meta.len(), mtime))
}

pub fn save_resume_state_at(path: &Path, state: &ResumeState) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(state)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

pub fn load_resumable_uploads() -> Vec<ResumeState> {
    let dir = uploads_state_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&p) else {
            continue;
        };
        let Ok(state) = serde_json::from_str::<ResumeState>(&raw) else {
            continue;
        };
        if let Ok((size, mtime)) = file_size_and_mtime(&state.file_path)
            && size == state.file_size
            && mtime == state.mtime_secs
        {
            out.push(state);
        }
    }
    out
}

pub fn remove_resume_state(id: &str) {
    let _ = std::fs::remove_file(resume_file_path(id));
}

#[derive(Debug, Clone)]
pub struct UploadProgress {
    pub bytes_sent: u64,
    pub total_bytes: u64,
    pub speed_bps: f64,
    pub eta_secs: u64,
    pub status_label: String,
}

pub struct UploadParams {
    pub api: ApiClient,
    pub file_path: PathBuf,
    pub original_filename: String,
    pub mime: String,
    pub ttl_hours: u32,
    pub duration_s: Option<f64>,
    pub thumb_path: Option<PathBuf>,
    pub is_temp: bool,
    pub parallel_parts: usize,
    pub resume: Option<ResumeState>,
    pub cancel: Arc<AtomicBool>,
    pub progress_tx: futures::channel::mpsc::UnboundedSender<UploadProgress>,
}

pub async fn run_video_upload(params: UploadParams) -> Result<CompleteVideoResponse> {
    let (file_size, mtime_secs) = file_size_and_mtime(&params.file_path)?;

    let mut state = match params.resume {
        Some(existing) => existing,
        None => {
            let _ = params.progress_tx.unbounded_send(UploadProgress {
                bytes_sent: 0,
                total_bytes: file_size,
                speed_bps: 0.0,
                eta_secs: 0,
                status_label: "Initializing multipart upload…".into(),
            });
            let init = match params
                .api
                .init_video(
                    &params.original_filename,
                    file_size,
                    &params.mime,
                    params.ttl_hours,
                    params.duration_s,
                )
                .await
            {
                Ok(v) => v,
                Err(e) => {
                    if params.is_temp {
                        cleanup_temp_file(Some(&params.file_path));
                    }
                    cleanup_temp_file(params.thumb_path.as_ref());
                    return Err(e);
                }
            };
            let st = ResumeState {
                id: init.id,
                file_path: params.file_path.clone(),
                original_filename: params.original_filename.clone(),
                mime: params.mime.clone(),
                file_size,
                mtime_secs,
                upload_id: init.upload_id,
                part_size: init.part_size,
                ttl_hours: params.ttl_hours,
                duration_s: params.duration_s,
                thumb_path: params.thumb_path.clone(),
                is_temp: params.is_temp,
                done: Vec::new(),
            };
            save_resume_state_at(&resume_file_path(&st.id), &st)?;
            st
        }
    };

    let all_parts = compute_parts(state.file_size, state.part_size);
    let done_set: HashSet<u32> = state.done.iter().map(|p| p.part_number).collect();
    let initial_sent: u64 = all_parts
        .iter()
        .filter(|p| done_set.contains(&p.part_number))
        .map(|p| p.len as u64)
        .sum();

    let pending: Vec<PartSpec> = all_parts
        .into_iter()
        .filter(|p| !done_set.contains(&p.part_number))
        .collect();

    let state_arc = Arc::new(Mutex::new(state.clone()));
    let bytes_sent = Arc::new(AtomicU64::new(initial_sent));
    let started = Instant::now();
    let sem = Arc::new(Semaphore::new(params.parallel_parts.clamp(1, 8)));

    let mut handles = Vec::with_capacity(pending.len());
    for part in pending {
        let permit = sem.clone().acquire_owned().await?;
        if params.cancel.load(Ordering::Relaxed) {
            drop(permit);
            break;
        }
        let api = params.api.clone();
        let file_path = state.file_path.clone();
        let item_id = state.id.clone();
        let state_arc = state_arc.clone();
        let bytes_sent = bytes_sent.clone();
        let cancel = params.cancel.clone();
        let tx = params.progress_tx.clone();

        handles.push(tokio::spawn(async move {
            let _permit = permit;
            if cancel.load(Ordering::Relaxed) {
                return Err(anyhow!("Upload cancelled"));
            }

            let buf = {
                let mut raw = vec![0u8; part.len];
                let mut f = tokio::fs::File::open(&file_path).await?;
                f.seek(std::io::SeekFrom::Start(part.offset)).await?;
                f.read_exact(&mut raw).await?;
                bytes::Bytes::from(raw)
            };

            let mut last_err = None;
            let mut uploaded = None;
            for attempt in 0..3 {
                if cancel.load(Ordering::Relaxed) {
                    return Err(anyhow!("Upload cancelled"));
                }
                match api.upload_part(&item_id, part.part_number, buf.clone()).await {
                    Ok(resp) => {
                        uploaded = Some(resp);
                        break;
                    }
                    Err(e) => {
                        last_err = Some(e);
                        let backoff_ms = 500 * (1u64 << attempt);
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    }
                }
            }

            let resp = uploaded.ok_or_else(|| {
                last_err.unwrap_or_else(|| anyhow!("Part {} failed", part.part_number))
            })?;

            {
                let mut st = state_arc.lock().await;
                st.done.push(CompletedPart {
                    part_number: resp.part_number,
                    etag: resp.etag,
                });
                let _ = save_resume_state_at(&resume_file_path(&st.id), &st);
            }

            let total_now = bytes_sent.fetch_add(part.len as u64, Ordering::Relaxed) + part.len as u64;
            let elapsed = started.elapsed().as_secs_f64().max(0.1);
            let session_bytes = total_now.saturating_sub(initial_sent) as f64;
            let speed_bps = session_bytes / elapsed;
            let remaining = file_size.saturating_sub(total_now) as f64;
            let eta_secs = if speed_bps > 1.0 {
                (remaining / speed_bps) as u64
            } else {
                0
            };

            let _ = tx.unbounded_send(UploadProgress {
                bytes_sent: total_now,
                total_bytes: file_size,
                speed_bps,
                eta_secs,
                status_label: "Uploading parts…".into(),
            });

            Ok(())
        }));
    }

    let mut first_err: Option<anyhow::Error> = None;
    for h in handles {
        match h.await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(anyhow!("Worker task panicked: {e}"));
                }
            }
        }
    }

    if params.cancel.load(Ordering::Relaxed) {
        let _ = params.api.abort_video_upload(&state.id).await;
        remove_resume_state(&state.id);
        if state.is_temp {
            cleanup_temp_file(Some(&state.file_path));
        }
        cleanup_temp_file(state.thumb_path.as_ref());
        return Err(anyhow!("Upload cancelled"));
    }

    if let Some(err) = first_err {
        return Err(err);
    }

    state = state_arc.lock().await.clone();
    let _ = params.progress_tx.unbounded_send(UploadProgress {
        bytes_sent: file_size,
        total_bytes: file_size,
        speed_bps: 0.0,
        eta_secs: 0,
        status_label: "Finalizing on Cloudflare…".into(),
    });

    let completed = params.api.complete_video(&state.id, state.done.clone()).await?;
    remove_resume_state(&state.id);

    if let Some(thumb) = state.thumb_path.as_ref() {
        if let Ok(jpeg) = tokio::fs::read(thumb).await {
            let _ = params.api.upload_thumb(&state.id, jpeg).await;
        }
        cleanup_temp_file(Some(thumb));
    }
    if state.is_temp {
        cleanup_temp_file(Some(&state.file_path));
    }

    Ok(completed)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEFAULT_PART_SIZE: u64 = 52_428_800; // 50 MiB

    #[test]
    fn part_split_math_handles_exact_and_remainder() {
        assert!(compute_parts(0, DEFAULT_PART_SIZE).is_empty());

        let exact = compute_parts(2 * DEFAULT_PART_SIZE, DEFAULT_PART_SIZE);
        assert_eq!(exact.len(), 2);
        assert_eq!(exact[0].part_number, 1);
        assert_eq!(exact[0].offset, 0);
        assert_eq!(exact[0].len, DEFAULT_PART_SIZE as usize);
        assert_eq!(exact[1].part_number, 2);
        assert_eq!(exact[1].offset, DEFAULT_PART_SIZE);

        let rem = compute_parts(DEFAULT_PART_SIZE + 1234, DEFAULT_PART_SIZE);
        assert_eq!(rem.len(), 2);
        assert_eq!(rem[1].len, 1234);
    }

    #[test]
    fn resume_state_roundtrips_through_json() {
        let dir = std::env::temp_dir().join("cfshare_resume_test");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("Ab3dE9xQ.json");

        let state = ResumeState {
            id: "Ab3dE9xQ".into(),
            file_path: PathBuf::from("/tmp/video.mp4"),
            original_filename: "video.mp4".into(),
            mime: "video/mp4".into(),
            file_size: 100_000_000,
            mtime_secs: 1_700_000_000,
            upload_id: "u-123".into(),
            part_size: DEFAULT_PART_SIZE,
            ttl_hours: 24,
            duration_s: Some(15.5),
            thumb_path: None,
            is_temp: false,
            done: vec![CompletedPart {
                part_number: 1,
                etag: "etag-1".into(),
            }],
        };

        save_resume_state_at(&path, &state).unwrap();
        let loaded: ResumeState =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(loaded, state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    #[ignore = "requires local wrangler dev server and ffmpeg"]
    async fn integration_upload_against_local_wrangler() {
        let base_url =
            std::env::var("CFSHARE_TEST_URL").unwrap_or_else(|_| "http://127.0.0.1:8787".into());
        let token = std::env::var("CFSHARE_TEST_TOKEN")
            .unwrap_or_else(|_| "dev-local-token-change-me".into());
        let video_path = PathBuf::from(
            std::env::var("CFSHARE_TEST_VIDEO").unwrap_or_else(|_| "/tmp/cfshare-e2e.mp4".into()),
        );

        let probe = crate::media::probe_video(&video_path).await.unwrap();
        let thumb = crate::media::extract_thumbnail(&video_path, probe.duration_s)
            .await
            .unwrap();
        let prep = crate::media::prepare_video_for_upload(&video_path, &probe, true, None, None, None)
            .await
            .unwrap();

        let api = ApiClient::new(&base_url, &token).unwrap();
        use futures::StreamExt as _;
        let (tx, mut rx) = futures::channel::mpsc::unbounded();
        tokio::spawn(async move {
            while rx.next().await.is_some() {}
        });

        let completed = run_video_upload(UploadParams {
            api: api.clone(),
            file_path: prep.upload_path,
            original_filename: "e2e-test.mp4".into(),
            mime: prep.mime,
            ttl_hours: 24,
            duration_s: probe.duration_s,
            thumb_path: Some(thumb),
            is_temp: prep.is_temp,
            parallel_parts: 2,
            resume: None,
            cancel: Arc::new(AtomicBool::new(false)),
            progress_tx: tx,
        })
        .await
        .unwrap();

        let items = api.list_items().await.unwrap();
        assert!(items.iter().any(|i| i.id == completed.id && i.has_thumb));

        let http = reqwest::Client::new();
        let ranged = http
            .get(format!("{base_url}/m/{}", completed.id))
            .header(reqwest::header::RANGE, "bytes=0-99")
            .send()
            .await
            .unwrap();
        assert_eq!(ranged.status().as_u16(), 206);
        assert_eq!(ranged.bytes().await.unwrap().len(), 100);

        let thumb_res = http
            .get(format!("{base_url}/t/{}", completed.id))
            .send()
            .await
            .unwrap();
        assert_eq!(thumb_res.status().as_u16(), 200);

        api.delete_item(&completed.id).await.unwrap();
    }
}
