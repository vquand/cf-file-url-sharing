use crate::api::ScanReport;
use crate::classify::{StagedInput, classify_input, classify_paths, mime_for_path};
use crate::media::{
    PrepStrategy, VideoProbe, cleanup_temp_file, extract_thumbnail, prepare_video_for_upload,
    probe_video,
};
use crate::qr::{copy_qr_image_to_clipboard, encode_qr_png, jpeg_to_gpui_image, png_to_gpui_image};
use crate::runtime::{format_bytes, format_duration, open_external_url, spawn_tokio};
use crate::state::{SharedState, ttl_hours_for_index};
use crate::ui::theme::{Palette, card_box, pill_badge};
use crate::upload::{
    ResumeState, UploadParams, UploadProgress, file_size_and_mtime, load_resumable_uploads,
    remove_resume_state, run_video_upload,
};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::progress::Progress;
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::select::{SearchableVec, Select, SelectEvent, SelectState};
use gpui_kit::component::{ActiveTheme as _, Disableable as _, IndexPath, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::mpsc;

actions!(cfshare, [PasteToShare]);

#[derive(Clone)]
pub enum ShareSuccessKind {
    ShortLink,
    Video,
    OriginalQr,
}

#[derive(Clone)]
pub struct ShareResultCard {
    pub kind: ShareSuccessKind,
    pub url: String,
    pub qr_png: Vec<u8>,
    pub qr_img: Arc<Image>,
    pub notice: Option<String>,
}

#[derive(Clone)]
pub struct StagedVideoInfo {
    pub path: PathBuf,
    pub filename: String,
    pub size: u64,
    pub mime: String,
    pub probe: Option<VideoProbe>,
    pub probing: bool,
    pub thumb_path: Option<PathBuf>,
    pub thumb_img: Option<Arc<Image>>,
    pub convert_for_browsers: bool,
    pub compress_to_fit: bool,
}

#[derive(Clone)]
pub struct ScanCard {
    pub url: String,
    pub scanning: bool,
    pub report: Option<ScanReport>,
    pub screenshot: Option<Arc<Image>>,
    pub error: Option<String>,
}

#[derive(Clone)]
pub struct ActiveUpload {
    pub filename: String,
    pub progress: UploadProgress,
    pub cancel: Arc<AtomicBool>,
}

pub enum AppNotify {
    ShareSucceeded,
}

impl EventEmitter<AppNotify> for ShareTab {}

pub struct ShareTab {
    shared: Entity<SharedState>,
    input: Entity<InputState>,
    ttl_select: Entity<SelectState<SearchableVec<SharedString>>>,
    selected_ttl_idx: usize,
    staged_url: Option<String>,
    staged_video: Option<StagedVideoInfo>,
    stage_error: Option<String>,
    busy_label: Option<String>,
    active_upload: Option<ActiveUpload>,
    result_card: Option<ShareResultCard>,
    scan_card: Option<ScanCard>,
    resumable: Vec<ResumeState>,
    is_dragging: bool,
    _subs: Vec<Subscription>,
}

impl ShareTab {
    pub fn new(
        shared: Entity<SharedState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Drop a video file here, or paste a URL / file path (Ctrl+V)…")
        });

        let ttl_items = SearchableVec::new(vec![
            SharedString::from("2 hours"),
            SharedString::from("12 hours"),
            SharedString::from("24 hours (default)"),
            SharedString::from("48 hours"),
        ]);
        let ttl_select =
            cx.new(|cx| SelectState::new(ttl_items, Some(IndexPath::default().row(2)), window, cx));

        let sub_in = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, window, cx| {
            match ev {
                InputEvent::Change => {
                    let val = this.input.read(cx).value().to_string();
                    if val.trim().is_empty() {
                        this.clear_staging(cx);
                    } else {
                        this.stage_from_text(&val, window, cx);
                    }
                }
                InputEvent::PressEnter { .. } => {
                    if this.staged_url.is_some() {
                        this.shorten_staged_url(cx);
                    } else if this.staged_video.is_some() {
                        this.start_video_upload(false, cx);
                    }
                }
                _ => {}
            }
        });

        let sub_sel = cx.subscribe(&ttl_select, |this, sel, ev: &SelectEvent<SearchableVec<SharedString>>, cx| {
            let SelectEvent::Confirm(_) = ev;
            let s = sel.read(cx);
                let val = s.selected_value().map(|v| v.as_ref()).unwrap_or("");
                this.selected_ttl_idx = if val.starts_with("2 ") {
                    0
                } else if val.starts_with("12 ") {
                    1
                } else if val.starts_with("48 ") {
                    3
                } else {
                    2
                };
                cx.notify();
        });

        let resumable = load_resumable_uploads();

        Self {
            shared,
            input,
            ttl_select,
            selected_ttl_idx: 2,
            staged_url: None,
            staged_video: None,
            stage_error: None,
            busy_label: None,
            active_upload: None,
            result_card: None,
            scan_card: None,
            resumable,
            is_dragging: false,
            _subs: vec![sub_in, sub_sel],
        }
    }

    pub fn handle_paste_action(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(focused) = window.focused(cx)
            && focused != self.input.read(cx).focus_handle(cx)
        {
            return;
        }
        if let Some(item) = cx.read_from_clipboard()
            && let Some(text) = item.text()
        {
            let trimmed = text.trim().to_string();
            if !trimmed.is_empty() {
                self.input
                    .update(cx, |state, cx| state.set_value(trimmed.clone(), window, cx));
                self.stage_from_text(&trimmed, window, cx);
            }
        }
    }

    fn clear_staging(&mut self, cx: &mut Context<Self>) {
        if let Some(v) = self.staged_video.take() {
            cleanup_temp_file(v.thumb_path.as_ref());
        }
        self.staged_url = None;
        self.stage_error = None;
        cx.notify();
    }

    fn stage_from_text(&mut self, raw: &str, _window: &mut Window, cx: &mut Context<Self>) {
        self.stage_error = None;
        self.scan_card = None;
        match classify_input(raw) {
            Ok(StagedInput::Url(url)) => {
                if let Some(v) = self.staged_video.take() {
                    cleanup_temp_file(v.thumb_path.as_ref());
                }
                self.staged_url = Some(url);
                cx.notify();
            }
            Ok(StagedInput::Video(path)) => {
                self.stage_video_path(path, cx);
            }
            Err(err) => {
                if let Some(v) = self.staged_video.take() {
                    cleanup_temp_file(v.thumb_path.as_ref());
                }
                self.staged_url = None;
                self.stage_error = Some(err);
                cx.notify();
            }
        }
    }

    fn stage_dropped_paths(&mut self, paths: &[PathBuf], window: &mut Window, cx: &mut Context<Self>) {
        self.is_dragging = false;
        self.stage_error = None;
        self.scan_card = None;
        match classify_paths(paths) {
            Ok(StagedInput::Video(path)) => {
                let disp = path.display().to_string();
                self.input.update(cx, |s, cx| s.set_value(disp, window, cx));
                self.stage_video_path(path, cx);
            }
            Ok(StagedInput::Url(url)) => {
                self.staged_url = Some(url);
                cx.notify();
            }
            Err(err) => {
                self.stage_error = Some(err);
                cx.notify();
            }
        }
    }

    fn stage_video_path(&mut self, path: PathBuf, cx: &mut Context<Self>) {
        if let Some(v) = self.staged_video.take() {
            cleanup_temp_file(v.thumb_path.as_ref());
        }
        self.staged_url = None;

        let filename = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("video.mp4")
            .to_string();
        let size = file_size_and_mtime(&path).map(|(s, _)| s).unwrap_or(0);
        let mime = mime_for_path(&path).to_string();
        let has_ffmpeg = self.shared.read(cx).ffmpeg.available();

        self.staged_video = Some(StagedVideoInfo {
            path: path.clone(),
            filename,
            size,
            mime,
            probe: None,
            probing: has_ffmpeg,
            thumb_path: None,
            thumb_img: None,
            convert_for_browsers: true,
            compress_to_fit: false,
        });
        cx.notify();

        if !has_ffmpeg {
            return;
        }

        let rx = spawn_tokio(async move {
            let probe = probe_video(&path).await.ok();
            let dur = probe.as_ref().and_then(|p| p.duration_s);
            let thumb_path = extract_thumbnail(&path, dur).await.ok();
            let thumb_bytes = if let Some(tp) = thumb_path.as_ref() {
                tokio::fs::read(tp).await.ok()
            } else {
                None
            };
            (path, probe, thumb_path, thumb_bytes)
        });

        cx.spawn(async move |this, cx| {
            if let Ok((probed_path, probe, thumb_path, thumb_bytes)) = rx.await {
                let _ = this.update(cx, |this, cx| {
                    if let Some(v) = this.staged_video.as_mut() {
                        if v.path == probed_path {
                            v.probing = false;
                            v.probe = probe;
                            v.thumb_path = thumb_path;
                            v.thumb_img = thumb_bytes.map(jpeg_to_gpui_image);
                            cx.notify();
                        } else {
                            cleanup_temp_file(thumb_path.as_ref());
                        }
                    } else {
                        cleanup_temp_file(thumb_path.as_ref());
                    }
                });
            }
        })
        .detach();
    }

    fn current_ttl_hours(&self) -> u32 {
        ttl_hours_for_index(self.selected_ttl_idx)
    }

    fn shorten_staged_url(&mut self, cx: &mut Context<Self>) {
        let Some(url) = self.staged_url.clone() else {
            return;
        };
        let api = match self.shared.read(cx).api_client() {
            Ok(a) => a,
            Err(e) => {
                self.stage_error = Some(e.to_string());
                cx.notify();
                return;
            }
        };

        let ttl = self.current_ttl_hours();
        self.busy_label = Some("Shortening URL…".into());
        self.stage_error = None;
        cx.notify();

        let rx = spawn_tokio(async move {
            let created = api.create_link(&url, ttl).await?;
            let qr_png = encode_qr_png(&created.short_url)?;
            Ok::<_, anyhow::Error>((created, qr_png))
        });

        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.await {
                let _ = this.update(cx, |this, cx| {
                    this.busy_label = None;
                    match res {
                        Ok((created, qr_png)) => {
                            cx.write_to_clipboard(ClipboardItem::new_string(created.short_url.clone()));
                            send_notification("Short link ready", &created.short_url);
                            this.result_card = Some(ShareResultCard {
                                kind: ShareSuccessKind::ShortLink,
                                url: created.short_url,
                                qr_img: png_to_gpui_image(qr_png.clone()),
                                qr_png,
                                notice: Some("Short URL copied to clipboard".into()),
                            });
                            this.staged_url = None;
                            cx.emit(AppNotify::ShareSucceeded);
                        }
                        Err(e) => {
                            this.stage_error = Some(e.to_string());
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn generate_original_qr(&mut self, cx: &mut Context<Self>) {
        let Some(url) = self.staged_url.clone() else {
            return;
        };
        match encode_qr_png(&url) {
            Ok(qr_png) => {
                self.result_card = Some(ShareResultCard {
                    kind: ShareSuccessKind::OriginalQr,
                    url,
                    qr_img: png_to_gpui_image(qr_png.clone()),
                    qr_png,
                    notice: Some("QR generated locally (original URL)".into()),
                });
                self.stage_error = None;
            }
            Err(e) => {
                self.stage_error = Some(format!("QR failed: {e}"));
            }
        }
        cx.notify();
    }

    fn scan_only_staged_url(&mut self, cx: &mut Context<Self>) {
        let Some(url) = self.staged_url.clone() else {
            return;
        };
        let api = match self.shared.read(cx).api_client() {
            Ok(a) => a,
            Err(e) => {
                self.stage_error = Some(e.to_string());
                cx.notify();
                return;
            }
        };

        self.stage_error = None;
        self.scan_card = Some(ScanCard {
            url: url.clone(),
            scanning: true,
            report: None,
            screenshot: None,
            error: None,
        });
        cx.notify();

        let rx = spawn_tokio(async move {
            let sub = api.submit_scan(&url).await?;
            for _ in 0..40 {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                let poll = api.poll_scan(&sub.scan_uuid).await?;
                if poll.status == "done" {
                    let report = poll
                        .report
                        .ok_or_else(|| anyhow::anyhow!("Scan completed without report"))?;
                    let shot = if report.has_screenshot == Some(true) {
                        api.fetch_scan_screenshot(&sub.scan_uuid).await.ok()
                    } else {
                        None
                    };
                    return Ok::<_, anyhow::Error>((report, shot));
                }
            }
            Err(anyhow::anyhow!("URL scan timed out after 2 minutes"))
        });

        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.await {
                let _ = this.update(cx, |this, cx| {
                    if let Some(card) = this.scan_card.as_mut() {
                        card.scanning = false;
                        match res {
                            Ok((report, shot)) => {
                                card.report = Some(report);
                                card.screenshot = shot.map(png_to_gpui_image);
                            }
                            Err(e) => {
                                card.error = Some(e.to_string());
                            }
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn start_video_upload(&mut self, compress_override: bool, cx: &mut Context<Self>) {
        let Some(staged) = self.staged_video.clone() else {
            return;
        };
        let state_read = self.shared.read(cx);
        let api = match state_read.api_client() {
            Ok(a) => a,
            Err(e) => {
                self.stage_error = Some(e.to_string());
                cx.notify();
                return;
            }
        };
        let max_bytes = state_read.config.max_upload_bytes;
        let parallel_parts = state_read.config.parallel_parts;
        let has_ffmpeg = state_read.ffmpeg.available();
        let ttl = self.current_ttl_hours();

        let compress = compress_override || staged.compress_to_fit;
        if staged.size > max_bytes && !compress {
            self.stage_error = Some(format!(
                "File ({}) exceeds limit ({}).",
                format_bytes(staged.size),
                format_bytes(max_bytes)
            ));
            cx.notify();
            return;
        }

        let cancel = Arc::new(AtomicBool::new(false));
        let (prog_tx, mut prog_rx) = mpsc::unbounded_channel::<UploadProgress>();

        self.stage_error = None;
        self.active_upload = Some(ActiveUpload {
            filename: staged.filename.clone(),
            progress: UploadProgress {
                bytes_sent: 0,
                total_bytes: staged.size,
                speed_bps: 0.0,
                eta_secs: 0,
                status_label: if has_ffmpeg {
                    "Preparing video with ffmpeg…".into()
                } else {
                    "Starting upload…".into()
                },
            },
            cancel: cancel.clone(),
        });
        cx.notify();

        let (done_tx, done_rx) = futures::channel::oneshot::channel();
        let (ui_prog_tx, ui_prog_rx) = futures::channel::mpsc::unbounded::<UploadProgress>();

        crate::runtime::tokio_handle().spawn(async move {
            let fwd_tx = ui_prog_tx.clone();
            let fwd = tokio::spawn(async move {
                while let Some(p) = prog_rx.recv().await {
                    let _ = fwd_tx.unbounded_send(p);
                }
            });

            let result = async {
                let mut upload_path = staged.path.clone();
                let mut mime = staged.mime.clone();
                let mut is_temp = false;
                let duration_s = staged.probe.as_ref().and_then(|p| p.duration_s);

                if has_ffmpeg && let Some(probe) = staged.probe.as_ref() {
                        let (ff_tx, mut ff_rx) = mpsc::unbounded_channel::<f32>();
                        let ff_ui_tx = ui_prog_tx.clone();
                        let total_for_ff = staged.size;
                        let label = if compress {
                            "Compressing video to fit limit…"
                        } else if probe.strategy == PrepStrategy::TranscodeMp4 && staged.convert_for_browsers {
                            "Converting video for browsers…"
                        } else {
                            "Remuxing faststart MP4…"
                        };
                        let ff_fwd = tokio::spawn(async move {
                            while let Some(pct) = ff_rx.recv().await {
                                let _ = ff_ui_tx.unbounded_send(UploadProgress {
                                    bytes_sent: ((pct as f64) * (total_for_ff as f64)) as u64,
                                    total_bytes: total_for_ff,
                                    speed_bps: 0.0,
                                    eta_secs: 0,
                                    status_label: format!("{label} {:.0}%", pct * 100.0),
                                });
                            }
                        });
                        let prep = prepare_video_for_upload(
                            &staged.path,
                            probe,
                            staged.convert_for_browsers,
                            compress.then_some(max_bytes),
                            Some(ff_tx),
                        )
                        .await?;
                        let _ = ff_fwd.await;
                        upload_path = prep.upload_path;
                        mime = prep.mime;
                        is_temp = prep.is_temp;
                }

                let final_size = file_size_and_mtime(&upload_path)?.0;
                if final_size > max_bytes {
                    if is_temp {
                        cleanup_temp_file(Some(&upload_path));
                    }
                    return Err(anyhow::anyhow!(
                        "Prepared file ({}) still exceeds max limit ({})",
                        format_bytes(final_size),
                        format_bytes(max_bytes)
                    ));
                }

                let completed = run_video_upload(UploadParams {
                    api,
                    file_path: upload_path,
                    original_filename: staged.filename,
                    mime,
                    ttl_hours: ttl,
                    duration_s,
                    thumb_path: staged.thumb_path,
                    is_temp,
                    parallel_parts,
                    resume: None,
                    cancel,
                    progress_tx: prog_tx,
                })
                .await?;
                let qr_png = encode_qr_png(&completed.short_url)?;
                Ok::<_, anyhow::Error>((completed, qr_png))
            }
            .await;

            drop(fwd);
            let _ = done_tx.send(result);
        });

        self.attach_upload_listeners(ui_prog_rx, done_rx, true, cx);
    }

    fn resume_unfinished_upload(&mut self, resume: ResumeState, cx: &mut Context<Self>) {
        let state_read = self.shared.read(cx);
        let api = match state_read.api_client() {
            Ok(a) => a,
            Err(e) => {
                self.stage_error = Some(e.to_string());
                cx.notify();
                return;
            }
        };
        let parallel_parts = state_read.config.parallel_parts;
        let cancel = Arc::new(AtomicBool::new(false));
        let (prog_tx, mut prog_rx) = mpsc::unbounded_channel::<UploadProgress>();
        let (ui_prog_tx, ui_prog_rx) = futures::channel::mpsc::unbounded::<UploadProgress>();
        let (done_tx, done_rx) = futures::channel::oneshot::channel();

        self.active_upload = Some(ActiveUpload {
            filename: resume.original_filename.clone(),
            progress: UploadProgress {
                bytes_sent: 0,
                total_bytes: resume.file_size,
                speed_bps: 0.0,
                eta_secs: 0,
                status_label: "Resuming upload…".into(),
            },
            cancel: cancel.clone(),
        });
        cx.notify();

        crate::runtime::tokio_handle().spawn(async move {
            tokio::spawn(async move {
                while let Some(p) = prog_rx.recv().await {
                    let _ = ui_prog_tx.unbounded_send(p);
                }
            });
            let res = async {
                let completed = run_video_upload(UploadParams {
                    api,
                    file_path: resume.file_path.clone(),
                    original_filename: resume.original_filename.clone(),
                    mime: resume.mime.clone(),
                    ttl_hours: resume.ttl_hours,
                    duration_s: resume.duration_s,
                    thumb_path: resume.thumb_path.clone(),
                    is_temp: resume.is_temp,
                    parallel_parts,
                    resume: Some(resume),
                    cancel,
                    progress_tx: prog_tx,
                })
                .await?;
                let qr_png = encode_qr_png(&completed.short_url)?;
                Ok::<_, anyhow::Error>((completed, qr_png))
            }
            .await;
            let _ = done_tx.send(res);
        });

        self.attach_upload_listeners(ui_prog_rx, done_rx, false, cx);
    }

    fn attach_upload_listeners(
        &mut self,
        mut ui_prog_rx: futures::channel::mpsc::UnboundedReceiver<UploadProgress>,
        done_rx: futures::channel::oneshot::Receiver<anyhow::Result<(crate::api::CompleteVideoResponse, Vec<u8>)>>,
        clear_staged_on_success: bool,
        cx: &mut Context<Self>,
    ) {
        use futures::StreamExt as _;
        cx.spawn(async move |this, cx| {
            while let Some(prog) = ui_prog_rx.next().await {
                let Ok(()) = this.update(cx, |this, cx| {
                    if let Some(active) = this.active_upload.as_mut() {
                        active.progress = prog;
                        cx.notify();
                    }
                }) else {
                    break;
                };
            }
        })
        .detach();

        cx.spawn(async move |this, cx| {
            if let Ok(res) = done_rx.await {
                let _ = this.update(cx, |this, cx| {
                    this.active_upload = None;
                    this.resumable = load_resumable_uploads();
                    match res {
                        Ok((completed, qr_png)) => {
                            cx.write_to_clipboard(ClipboardItem::new_string(completed.short_url.clone()));
                            send_notification("Video uploaded", &completed.short_url);
                            this.result_card = Some(ShareResultCard {
                                kind: ShareSuccessKind::Video,
                                url: completed.short_url,
                                qr_img: png_to_gpui_image(qr_png.clone()),
                                qr_png,
                                notice: Some("Video URL copied to clipboard".into()),
                            });
                            if clear_staged_on_success {
                                this.staged_video = None;
                            }
                            cx.emit(AppNotify::ShareSucceeded);
                        }
                        Err(e) => {
                            this.stage_error = Some(e.to_string());
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn discard_resumable(&mut self, id: String, cx: &mut Context<Self>) {
        if let Ok(api) = self.shared.read(cx).api_client() {
            let id_clone = id.clone();
            drop(spawn_tokio(async move {
                let _ = api.abort_video_upload(&id_clone).await;
            }));
        }
        remove_resume_state(&id);
        self.resumable = load_resumable_uploads();
        cx.notify();
    }

    fn render_resumable_banners(&self, p: &Palette, cx: &mut Context<Self>) -> impl IntoElement {
        v_flex().gap_2().children(self.resumable.iter().map(|r| {
            let r_clone = r.clone();
            let id_del = r.id.clone();
            let total_parts = crate::upload::compute_parts(r.file_size, r.part_size).len();
            card_box(p)
                .border_color(p.warn.opacity(0.5))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_3()
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child(format!("Unfinished upload: {}", r.original_filename)),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .text_color(p.muted)
                                        .child(format!(
                                            "{} of {} parts uploaded ({})",
                                            r.done.len(),
                                            total_parts,
                                            format_bytes(r.file_size)
                                        )),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(
                                    Button::new(SharedString::from(format!("resume-{}", r.id)))
                                        .primary()
                                        .label("Resume")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.resume_unfinished_upload(r_clone.clone(), cx);
                                        })),
                                )
                                .child(
                                    Button::new(SharedString::from(format!("discard-{}", r.id)))
                                        .ghost()
                                        .label("Discard")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.discard_resumable(id_del.clone(), cx);
                                        })),
                                ),
                        ),
                )
        }))
    }

    fn render_staging_card(&self, p: &Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.staged_url.is_none() && self.staged_video.is_none() {
            return None;
        }

        let ttl_bar = div()
            .flex()
            .items_center()
            .gap_3()
            .child(div().text_sm().text_color(p.muted).child("Expires after"))
            .child(div().w(px(190.)).child(Select::new(&self.ttl_select)));

        if let Some(url) = &self.staged_url {
            let busy = self.busy_label.is_some();
            return Some(
                card_box(p)
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(pill_badge("URL READY", p.accent))
                            .child(ttl_bar),
                    )
                    .child(
                        div()
                            .p_2p5()
                            .rounded_md()
                            .bg(p.bg)
                            .border_1()
                            .border_color(p.border)
                            .text_sm()
                            .font_family(cx.theme().mono_font_family.clone())
                            .child(url.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_2()
                            .child(
                                Button::new("btn-shorten")
                                    .primary()
                                    .label(self.busy_label.clone().unwrap_or_else(|| "Shorten URL".into()))
                                    .disabled(busy)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.shorten_staged_url(cx);
                                    })),
                            )
                            .child(
                                Button::new("btn-qr-orig")
                                    .outline()
                                    .label("QR of original")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.generate_original_qr(cx);
                                    })),
                            )
                            .child(
                                Button::new("btn-scan-only")
                                    .outline()
                                    .label("Scan only")
                                    .disabled(busy)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.scan_only_staged_url(cx);
                                    })),
                            ),
                    )
                    .into_any_element(),
            );
        }

        if let Some(v) = &self.staged_video {
            let state_read = self.shared.read(cx);
            let max_bytes = state_read.config.max_upload_bytes;
            let has_ffmpeg = state_read.ffmpeg.available();
            let over_limit = v.size > max_bytes;
            let busy = self.active_upload.is_some();

            let meta_line = if v.probing {
                "Inspecting codecs with ffprobe…".to_string()
            } else if let Some(pr) = &v.probe {
                let dur = pr.duration_s.map(format_duration).unwrap_or_else(|| "?".into());
                let res = match (pr.width, pr.height) {
                    (Some(w), Some(h)) => format!("{w}×{h}"),
                    _ => "unknown res".into(),
                };
                let vc = pr.video_codec.as_deref().unwrap_or("?");
                let ac = pr.audio_codec.as_deref().unwrap_or("none");
                format!("{} · {dur} · {res} · {vc}/{ac}", format_bytes(v.size))
            } else if !has_ffmpeg {
                format!("{} · {} (ffmpeg not found — uploading as-is)", format_bytes(v.size), v.mime)
            } else {
                format!("{} · {}", format_bytes(v.size), v.mime)
            };

            let compat_badge = if !has_ffmpeg {
                if v.mime == "video/mp4" || v.mime == "video/webm" {
                    pill_badge("DIRECT UPLOAD", p.accent)
                } else {
                    pill_badge("MAY NOT PLAY IN BROWSERS", p.warn)
                }
            } else if let Some(pr) = &v.probe {
                if pr.browser_friendly {
                    pill_badge("FASTSTART READY", p.success)
                } else {
                    pill_badge("NEEDS TRANSCODE", p.warn)
                }
            } else {
                pill_badge("VIDEO", p.accent)
            };

            let needs_convert_toggle = v
                .probe
                .as_ref()
                .map(|pr| !pr.browser_friendly)
                .unwrap_or(false);

            return Some(
                card_box(p)
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(compat_badge)
                            .child(ttl_bar),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_4()
                            .when_some(v.thumb_img.clone(), |this, thumb| {
                                this.child(
                                    img(thumb)
                                        .w(px(144.))
                                        .h(px(84.))
                                        .rounded_md()
                                        .object_fit(ObjectFit::Cover),
                                )
                            })
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .child(
                                        div()
                                            .text_base()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .child(v.filename.clone()),
                                    )
                                    .child(div().text_xs().text_color(p.muted).child(meta_line))
                                    .when(over_limit, |this| {
                                        this.child(
                                            div()
                                                .text_xs()
                                                .text_color(p.danger)
                                                .child(format!(
                                                    "Exceeds limit of {} (adjust in Settings or compress).",
                                                    format_bytes(max_bytes)
                                                )),
                                        )
                                    }),
                            ),
                    )
                    .when(needs_convert_toggle, |this| {
                        this.child(
                            Checkbox::new("chk-convert")
                                .label("Convert for browsers (H.264 / AAC faststart)")
                                .checked(v.convert_for_browsers)
                                .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                    if let Some(vid) = this.staged_video.as_mut() {
                                        vid.convert_for_browsers = *checked;
                                        cx.notify();
                                    }
                                })),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_2()
                            .child(
                                Button::new("btn-upload-video")
                                    .primary()
                                    .label("Upload video")
                                    .disabled(busy || over_limit)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.start_video_upload(false, cx);
                                    })),
                            )
                            .when(over_limit && has_ffmpeg, |this| {
                                this.child(
                                    Button::new("btn-compress-fit")
                                        .outline()
                                        .label(format!("Compress to fit {}", format_bytes(max_bytes)))
                                        .disabled(busy)
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.start_video_upload(true, cx);
                                        })),
                                )
                            }),
                    )
                    .into_any_element(),
            );
        }

        None
    }

    fn render_active_upload(&self, p: &Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let active = self.active_upload.as_ref()?;
        let total = active.progress.total_bytes.max(1);
        let pct = ((active.progress.bytes_sent as f64 / total as f64) * 100.0).clamp(0.0, 100.0) as f32;
        let speed_mb = active.progress.speed_bps / (1024.0 * 1024.0);
        let cancel = active.cancel.clone();

        Some(
            card_box(p)
                .border_color(p.accent.opacity(0.5))
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(format!("{} — {}", active.filename, active.progress.status_label)),
                        )
                        .child(
                            Button::new("btn-cancel-upload")
                                .danger()
                                .label("Cancel")
                                .on_click(cx.listener(move |_, _, _, _| {
                                    cancel.store(true, Ordering::Relaxed);
                                })),
                        ),
                )
                .child(Progress::new("upload-progress").value(pct).color(p.accent))
                .child(
                    div()
                        .flex()
                        .justify_between()
                        .text_xs()
                        .text_color(p.muted)
                        .child(format!(
                            "{} / {} ({pct:.1}%)",
                            format_bytes(active.progress.bytes_sent),
                            format_bytes(active.progress.total_bytes)
                        ))
                        .child(if speed_mb > 0.01 {
                            format!("{speed_mb:.2} MiB/s · ETA {}s", active.progress.eta_secs)
                        } else {
                            String::new()
                        }),
                )
                .into_any_element(),
        )
    }

    fn render_scan_card(&self, p: &Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let scan = self.scan_card.as_ref()?;
        let mut box_el = card_box(p).flex().flex_col().gap_3();

        if scan.scanning {
            box_el = box_el
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(pill_badge("SCANNING URL…", p.accent))
                        .child(div().text_xs().text_color(p.muted).child("Polling Cloudflare URL Scanner")),
                )
                .child(Progress::new("scan-loading").loading(true).color(p.accent))
                .child(div().text_xs().text_color(p.muted).child(scan.url.clone()));
            return Some(box_el.into_any_element());
        }

        if let Some(err) = &scan.error {
            box_el = box_el
                .border_color(p.danger.opacity(0.6))
                .child(pill_badge("SCAN ERROR", p.danger))
                .child(div().text_sm().text_color(p.danger).child(err.clone()));
            return Some(box_el.into_any_element());
        }

        if let Some(r) = &scan.report {
            let color = match r.verdict.as_str() {
                "malicious" => p.danger,
                "suspicious" => p.warn,
                _ => p.success,
            };
            let mut details = Vec::new();
            if let Some(d) = &r.domain {
                details.push(format!("Domain: {d}"));
            }
            if let Some(ip) = &r.ip {
                details.push(format!("IP: {ip}"));
            }
            if let Some(c) = &r.country {
                details.push(format!("Country: {c}"));
            }
            if !r.categories.is_empty() {
                details.push(format!("Categories: {}", r.categories.join(", ")));
            }
            if !r.phishing.is_empty() {
                details.push(format!("Phishing: {}", r.phishing.join(", ")));
            }

            let radar_url = r.radar_url.clone();
            box_el = box_el
                .border_color(color.opacity(0.55))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(pill_badge(r.verdict.to_uppercase(), color))
                        .when_some(radar_url, |this, rurl| {
                            this.child(
                                Button::new("btn-open-radar")
                                    .outline()
                                    .label("Open Radar report")
                                    .on_click(move |_, _, _| open_external_url(&rurl)),
                            )
                        }),
                )
                .child(
                    div()
                        .text_sm()
                        .font_family(cx.theme().mono_font_family.clone())
                        .child(scan.url.clone()),
                )
                .when(!details.is_empty(), |this| {
                    this.child(div().text_xs().text_color(p.muted).child(details.join(" · ")))
                })
                .when_some(scan.screenshot.clone(), |this, shot| {
                    this.child(
                        img(shot)
                            .w_full()
                            .max_h(px(220.))
                            .rounded_md()
                            .object_fit(ObjectFit::Contain),
                    )
                });
        }

        Some(box_el.into_any_element())
    }

    fn render_result_card(&self, p: &Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let card = self.result_card.as_ref()?;
        let badge = match &card.kind {
            ShareSuccessKind::ShortLink => pill_badge("SHORT LINK READY", p.success),
            ShareSuccessKind::Video => pill_badge("VIDEO READY", p.success),
            ShareSuccessKind::OriginalQr => pill_badge("OFFLINE QR", p.accent),
        };
        let url_copy = card.url.clone();
        let url_open = card.url.clone();
        let qr_copy = card.qr_png.clone();
        let qr_save = card.qr_png.clone();

        Some(
            card_box(p)
                .border_color(p.accent.opacity(0.45))
                .flex()
                .items_center()
                .gap_5()
                .child(
                    div()
                        .p_2()
                        .bg(rgb(0xffffff))
                        .rounded_md()
                        .child(img(card.qr_img.clone()).w(px(164.)).h(px(164.))),
                )
                .child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .gap_2p5()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(badge)
                                .when_some(card.notice.clone(), |this, n| {
                                    this.child(div().text_xs().text_color(p.muted).child(n))
                                }),
                        )
                        .child(
                            div()
                                .p_2p5()
                                .rounded_md()
                                .bg(p.bg)
                                .border_1()
                                .border_color(p.border)
                                .text_sm()
                                .font_family(cx.theme().mono_font_family.clone())
                                .child(card.url.clone()),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap_2()
                                .child(
                                    Button::new("res-copy-url")
                                        .primary()
                                        .label("Copy URL")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.write_to_clipboard(ClipboardItem::new_string(url_copy.clone()));
                                            if let Some(rc) = this.result_card.as_mut() {
                                                rc.notice = Some("Copied URL".into());
                                            }
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("res-copy-qr")
                                        .outline()
                                        .label("Copy QR")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            let sys = copy_qr_image_to_clipboard(&qr_copy, cx);
                                            if let Some(rc) = this.result_card.as_mut() {
                                                rc.notice = Some(if sys {
                                                    "QR image copied to clipboard".into()
                                                } else {
                                                    "Copied in-app (install wl-clipboard for system image paste)".into()
                                                });
                                            }
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("res-save-png")
                                        .outline()
                                        .label("Save PNG")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            let png = qr_save.clone();
                                            let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
                                            let rx = cx.prompt_for_new_path(&home, Some("cfshare-qr.png"));
                                            cx.spawn(async move |_, _| {
                                                if let Ok(Ok(Some(path))) = rx.await {
                                                    let _ = std::fs::write(path, png);
                                                }
                                            })
                                            .detach();
                                            if let Some(rc) = this.result_card.as_mut() {
                                                rc.notice = Some("Choose destination to save PNG…".into());
                                            }
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("res-open")
                                        .ghost()
                                        .label("Open")
                                        .on_click(move |_, _, _| open_external_url(&url_open)),
                                ),
                        ),
                )
                .into_any_element(),
        )
    }
}

impl Render for ShareTab {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::from_cx(cx);
        let drop_border = if self.is_dragging {
            p.accent
        } else {
            p.border
        };
        let drop_bg = if self.is_dragging {
            p.accent.opacity(0.08)
        } else {
            p.card
        };

        div()
            .id("share-tab-scroll")
            .size_full()
            .overflow_y_scrollbar()
            .on_action(cx.listener(|this, _: &PasteToShare, window, cx| {
                this.handle_paste_action(window, cx);
            }))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_4()
                    .p_5()
                    .when(!self.resumable.is_empty(), |this| {
                        this.child(self.render_resumable_banners(&p, cx))
                    })
                    .child(
                        div()
                            .id("drop-zone")
                            .flex()
                            .flex_col()
                            .gap_3()
                            .p_5()
                            .rounded_xl()
                            .bg(drop_bg)
                            .border_2()
                            .border_dashed()
                            .border_color(drop_border)
                            .drag_over::<ExternalPaths>(move |style, _, _, _| {
                                style.border_color(p.accent).bg(p.accent.opacity(0.08))
                            })
                            .on_drop(cx.listener(|this, paths: &ExternalPaths, window, cx| {
                                this.stage_dropped_paths(paths.paths(), window, cx);
                            }))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .flex()
                                            .flex_col()
                                            .gap_0p5()
                                            .child(
                                                div()
                                                    .text_base()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .child("Drop a video or paste a URL / file path"),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(p.muted)
                                                    .child("Accepted videos: mp4, mov, webm, mkv, m4v · Drag links won't cross Wayland, use Ctrl+V"),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .gap_2()
                                            .child(
                                                Button::new("btn-paste")
                                                    .outline()
                                                    .label("Paste (Ctrl+V)")
                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                        if let Some(item) = cx.read_from_clipboard()
                                                            && let Some(txt) = item.text()
                                                        {
                                                            let t = txt.trim().to_string();
                                                            this.input.update(cx, |s, cx| {
                                                                s.set_value(t.clone(), window, cx);
                                                            });
                                                            this.stage_from_text(&t, window, cx);
                                                        }
                                                    })),
                                            )
                                            .child(
                                                Button::new("btn-clear-input")
                                                    .ghost()
                                                    .label("Clear")
                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                        this.input.update(cx, |s, cx| s.set_value("", window, cx));
                                                        this.clear_staging(cx);
                                                        this.scan_card = None;
                                                    })),
                                            ),
                                    ),
                            )
                            .child(Input::new(&self.input)),
                    )
                    .when_some(self.stage_error.clone(), |this, err| {
                        this.child(
                            div()
                                .p_3()
                                .rounded_lg()
                                .bg(p.danger.opacity(0.12))
                                .border_1()
                                .border_color(p.danger.opacity(0.45))
                                .text_sm()
                                .text_color(p.danger)
                                .child(err),
                        )
                    })
                    .when_some(self.render_staging_card(&p, cx), |this, card| this.child(card))
                    .when_some(self.render_active_upload(&p, cx), |this, card| this.child(card))
                    .when_some(self.render_scan_card(&p, cx), |this, card| this.child(card))
                    .when_some(self.render_result_card(&p, cx), |this, card| this.child(card)),
            )
    }
}

fn send_notification(summary: &str, body: &str) {
    let summary = summary.to_string();
    let body = body.to_string();
    std::thread::spawn(move || {
        let _ = notify_rust::Notification::new()
            .summary(&summary)
            .body(&body)
            .show();
    });
}
