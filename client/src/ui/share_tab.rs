use crate::api::ScanReport;
use crate::classify::{StagedInput, classify_input, classify_paths, is_downloadable_url, mime_for_path};
use crate::fetch::{FetchParams, FetchStep, FetchedLink, get_video_link};
use crate::media::{
    PrepStrategy, VideoProbe, cleanup_temp_file, extract_thumbnail, prepare_video_for_upload,
    probe_video,
};
use crate::qr::{
    copy_qr_with_notice, encode_qr_png_themed, jpeg_to_gpui_image, png_to_gpui_image, save_qr_png_dialog,
};
use crate::qr_theme::{QrTheme, THEMES};
use crate::runtime::{format_bytes, format_duration, open_external_url, spawn_tokio};
use crate::state::{SharedState, ttl_hours_for_index};
use crate::ui::theme::{Palette, card_box, pill_badge};
use crate::upload::{
    ResumeState, UploadParams, UploadProgress, file_size_and_mtime, load_resumable_uploads,
    remove_resume_state, run_video_upload,
};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{InputEvent, Textarea, TextareaState};
use gpui_kit::component::popover::Popover;
use gpui_kit::component::progress::Progress;
use gpui_kit::component::{IconName, WindowExt as _};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::select::{SearchableVec, Select, SelectEvent, SelectState};
use gpui_kit::component::{ActiveTheme as _, Disableable as _, IndexPath, Sizable as _, v_flex};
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
    TextLink,
    TextQr,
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
    input: Entity<TextareaState>,
    ttl_select: Entity<SelectState<SearchableVec<SharedString>>>,
    selected_ttl_idx: usize,
    staged_url: Option<String>,
    staged_text: Option<String>,
    staged_video: Option<StagedVideoInfo>,
    stage_error: Option<String>,
    busy_label: Option<String>,
    active_upload: Option<ActiveUpload>,
    /// What is happening to the YouTube/Facebook link being fetched.
    active_download: Option<FetchStep>,
    result_card: Option<ShareResultCard>,
    scan_card: Option<ScanCard>,
    resumable: Vec<ResumeState>,
    _subs: Vec<Subscription>,
}

impl ShareTab {
    pub fn new(
        shared: Entity<SharedState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .placeholder("Drop a video, or paste a URL, YouTube / Facebook link, file path or any text (Ctrl+V)…")
                .auto_grow(1, 8)
                .submit_on_enter(true)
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
                InputEvent::PressEnter { shift, .. } => {
                    // Shift+Enter inserted a newline; plain Enter submits.
                    if *shift || this.active_upload.is_some() || this.busy_label.is_some() {
                        return;
                    }
                    if this.staged_url.as_deref().is_some_and(is_downloadable_url) {
                        this.fetch_staged_video(cx);
                    } else if this.staged_url.is_some() || this.staged_text.is_some() {
                        this.shorten_staged(cx);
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
            staged_text: None,
            staged_video: None,
            stage_error: None,
            busy_label: None,
            active_upload: None,
            active_download: None,
            result_card: None,
            scan_card: None,
            resumable,
            _subs: vec![sub_in, sub_sel],
        }
    }

    pub fn focus_input(&self, window: &mut Window, cx: &mut App) {
        let handle = self.input.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
    }

    pub fn has_active_upload(&self) -> bool {
        self.active_upload.is_some() || self.active_download.is_some_and(FetchStep::on_this_pc)
    }

    pub fn stage_external_input(&mut self, raw: &str, window: &mut Window, cx: &mut Context<Self>) {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            self.input
                .update(cx, |state, cx| state.set_value(trimmed.clone(), window, cx));
            self.stage_from_text(&trimmed, window, cx);
        }
    }

    pub fn handle_paste_action(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(item) = cx.read_from_clipboard()
            && let Some(text) = item.text()
        {
            self.stage_external_input(&text, window, cx);
        }
    }

    fn clear_staging(&mut self, cx: &mut Context<Self>) {
        if let Some(v) = self.staged_video.take() {
            cleanup_temp_file(v.thumb_path.as_ref());
        }
        self.staged_url = None;
        self.staged_text = None;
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
                self.staged_text = None;
                self.staged_url = Some(url);
                cx.notify();
            }
            Ok(StagedInput::Text(text)) => {
                if let Some(v) = self.staged_video.take() {
                    cleanup_temp_file(v.thumb_path.as_ref());
                }
                self.staged_url = None;
                self.staged_text = Some(text);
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
                self.staged_text = None;
                self.stage_error = Some(err);
                cx.notify();
            }
        }
    }

    fn stage_dropped_paths(&mut self, paths: &[PathBuf], window: &mut Window, cx: &mut Context<Self>) {
        self.stage_error = None;
        self.scan_card = None;
        match classify_paths(paths) {
            Ok(StagedInput::Video(path)) => {
                let disp = path.display().to_string();
                self.input.update(cx, |s, cx| s.set_value(disp, window, cx));
                self.stage_video_path(path, cx);
            }
            Ok(StagedInput::Url(_) | StagedInput::Text(_)) => {
                unreachable!("classify_paths only yields videos")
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
        self.staged_text = None;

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

    fn qr_theme(&self, cx: &App) -> &'static QrTheme {
        let name = &self.shared.read(cx).config.qr_theme;
        THEMES.iter().find(|t| t.name == name).unwrap_or(&THEMES[1])
    }

    /// Remember the theme and redraw the QR on screen with it.
    fn set_qr_theme(&mut self, theme: &'static QrTheme, cx: &mut Context<Self>) {
        let saved = self.shared.update(cx, |s, _| {
            s.config.qr_theme = theme.name.into();
            s.config.save()
        });
        let Some(url) = self.result_card.as_ref().map(|rc| rc.url.clone()) else {
            cx.notify();
            return;
        };
        let notice = match saved {
            Ok(()) => format!("{} theme", theme.name),
            Err(e) => format!("{} theme (not saved: {e})", theme.name),
        };
        // The art solver can take ~0.5 s for long text: keep it off the UI thread.
        let rx = spawn_tokio({
            let url = url.clone();
            async move { encode_qr_png_themed(&url, theme) }
        });
        cx.spawn(async move |this, cx| {
            let Ok(res) = rx.await else { return };
            let _ = this.update(cx, |this, cx| {
                // Ignore a result for a card or theme that has changed since.
                if this.qr_theme(cx).name != theme.name {
                    return;
                }
                let Some(rc) = this.result_card.as_mut().filter(|rc| rc.url == url) else { return };
                match res {
                    Ok(png) => {
                        rc.qr_img = png_to_gpui_image(png.clone());
                        rc.qr_png = png;
                        rc.notice = Some(notice);
                    }
                    Err(e) => rc.notice = Some(format!("QR failed: {e}")),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn current_ttl_hours(&self) -> u32 {
        ttl_hours_for_index(self.selected_ttl_idx)
    }

    /// Staged URL or text payload; `true` when it is text.
    fn staged_payload(&self) -> Option<(String, bool)> {
        self.staged_url
            .clone()
            .map(|u| (u, false))
            .or_else(|| self.staged_text.clone().map(|t| (t, true)))
    }

    fn shorten_staged(&mut self, cx: &mut Context<Self>) {
        let Some((payload, is_text)) = self.staged_payload() else {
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
        self.busy_label = Some(if is_text { "Creating text link…" } else { "Shortening URL…" }.into());
        self.stage_error = None;
        cx.notify();

        let theme = self.qr_theme(cx);
        let rx = spawn_tokio(async move {
            let created = if is_text {
                api.create_text(&payload, ttl).await?
            } else {
                api.create_link(&payload, ttl).await?
            };
            let qr_png = encode_qr_png_themed(&created.short_url, theme)?;
            Ok::<_, anyhow::Error>((created, qr_png))
        });

        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.await {
                let _ = this.update(cx, |this, cx| {
                    this.busy_label = None;
                    match res {
                        Ok((created, qr_png)) => {
                            cx.write_to_clipboard(ClipboardItem::new_string(created.short_url.clone()));
                            send_notification(
                                if is_text { "Text link ready" } else { "Short link ready" },
                                &created.short_url,
                            );
                            this.result_card = Some(ShareResultCard {
                                kind: if is_text { ShareSuccessKind::TextLink } else { ShareSuccessKind::ShortLink },
                                url: created.short_url,
                                qr_img: png_to_gpui_image(qr_png.clone()),
                                qr_png,
                                notice: Some("Short URL copied to clipboard".into()),
                            });
                            this.staged_url = None;
                            this.staged_text = None;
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

    /// Same job as the phone's Add page, but this PC takes over when Cloudflare cannot get the video.
    fn fetch_staged_video(&mut self, cx: &mut Context<Self>) {
        if self.active_download.is_some() {
            return;
        }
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
        let config = &self.shared.read(cx).config;
        let params = FetchParams {
            api,
            url: url.clone(),
            ttl_hours: self.current_ttl_hours(),
            max_bytes: config.max_upload_bytes,
            parallel_parts: config.parallel_parts,
            ytdlp: "yt-dlp".into(),
        };
        let theme = self.qr_theme(cx);
        self.active_download = Some(FetchStep::CloudFetching);
        self.stage_error = None;
        cx.notify();

        let (step_tx, mut step_rx) = futures::channel::mpsc::unbounded::<FetchStep>();
        let rx = spawn_tokio(async move {
            let link = get_video_link(params, move |step| {
                let _ = step_tx.unbounded_send(step);
            })
            .await?;
            let (FetchedLink::Video(short_url) | FetchedLink::Short { url: short_url, .. }) = &link;
            let qr_png = encode_qr_png_themed(short_url, theme)?;
            Ok::<_, anyhow::Error>((link, qr_png))
        });

        cx.spawn(async move |this, cx| {
            use futures::StreamExt as _;
            // Ends when the job ends, because that drops the sender.
            while let Some(step) = step_rx.next().await {
                let _ = this.update(cx, |this, cx| {
                    this.active_download = Some(step);
                    cx.notify();
                });
            }
            let Ok(res) = rx.await else { return };
            let _ = this.update(cx, |this, cx| {
                this.active_download = None;
                // A failed upload from this PC can be resumed; a finished one must leave the list.
                this.resumable = load_resumable_uploads();
                match res {
                    Ok((link, qr_png)) => {
                        let (kind, short_url, title, notice) = match link {
                            FetchedLink::Video(url) => {
                                (ShareSuccessKind::Video, url, "Video link ready", "Video URL copied to clipboard")
                            }
                            FetchedLink::Short { url, reason } => {
                                this.stage_error = Some(format!(
                                    "Could not get the video, so the short link opens the original page. {reason}"
                                ));
                                (
                                    ShareSuccessKind::ShortLink,
                                    url,
                                    "Short link ready, without the video",
                                    "Short URL copied to clipboard",
                                )
                            }
                        };
                        cx.write_to_clipboard(ClipboardItem::new_string(short_url.clone()));
                        send_notification(title, &short_url);
                        this.result_card = Some(ShareResultCard {
                            kind,
                            url: short_url,
                            qr_img: png_to_gpui_image(qr_png.clone()),
                            qr_png,
                            notice: Some(notice.into()),
                        });
                        // Something else may be staged by now.
                        if this.staged_url.as_ref() == Some(&url) {
                            this.staged_url = None;
                        }
                        cx.emit(AppNotify::ShareSucceeded);
                    }
                    Err(e) => {
                        let msg = format!("Could not get the video: {e:#}");
                        send_notification("Video download failed", &msg);
                        this.stage_error = Some(msg);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn generate_original_qr(&mut self, cx: &mut Context<Self>) {
        let Some((payload, is_text)) = self.staged_payload() else {
            return;
        };
        // Busy blocks Shorten / Create text link / Enter, so a late result can't replace a newer card.
        if self.busy_label.is_some() {
            return;
        }
        self.busy_label = Some("Drawing QR…".into());
        cx.notify();
        let theme = self.qr_theme(cx);
        let rx = spawn_tokio({
            let payload = payload.clone();
            async move { encode_qr_png_themed(&payload, theme) }
        });
        cx.spawn(async move |this, cx| {
            let res = rx.await;
            let _ = this.update(cx, |this, cx| {
                this.busy_label = None;
                // Cleared or edited while drawing: keep the card that is on screen.
                let current = this.staged_payload();
                let Some(res) = res.ok().filter(|_| current.as_ref() == Some(&(payload.clone(), is_text))) else {
                    cx.notify();
                    return;
                };
                match res {
                    Ok(qr_png) => {
                        this.result_card = Some(ShareResultCard {
                            kind: if is_text { ShareSuccessKind::TextQr } else { ShareSuccessKind::OriginalQr },
                            url: payload,
                            qr_img: png_to_gpui_image(qr_png.clone()),
                            qr_png,
                            notice: Some(
                                if is_text { "QR generated locally (text inside)" } else { "QR generated locally (original URL)" }
                                    .into(),
                            ),
                        });
                        this.stage_error = None;
                    }
                    Err(e) => this.stage_error = Some(format!("QR failed: {e}")),
                }
                cx.notify();
            });
        })
        .detach();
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
        if self.active_upload.is_some() || self.busy_label.is_some() {
            return;
        }
        let Some(staged_ref) = self.staged_video.as_ref() else {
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

        let compress = compress_override;
        if staged_ref.size > max_bytes && !compress {
            self.stage_error = Some(format!(
                "File ({}) exceeds limit ({}).",
                format_bytes(staged_ref.size),
                format_bytes(max_bytes)
            ));
            cx.notify();
            return;
        }

        let Some(staged) = self.staged_video.take() else {
            return;
        };

        let restore = staged.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let (ui_prog_tx, ui_prog_rx) = futures::channel::mpsc::unbounded::<UploadProgress>();
        let (done_tx, done_rx) = futures::channel::oneshot::channel();
        let cancel_prep = cancel.clone();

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

        let theme = self.qr_theme(cx);
        crate::runtime::tokio_handle().spawn(async move {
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
                            Some(cancel_prep.as_ref()),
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
                    progress_tx: ui_prog_tx,
                })
                .await?;
                let qr_png = encode_qr_png_themed(&completed.short_url, theme)?;
                Ok::<_, anyhow::Error>((completed, qr_png))
            }
            .await;

            let _ = done_tx.send(result);
        });

        self.attach_upload_listeners(ui_prog_rx, done_rx, Some(restore), cx);
    }

    fn resume_unfinished_upload(&mut self, resume: ResumeState, cx: &mut Context<Self>) {
        if self.active_upload.is_some() || self.busy_label.is_some() {
            return;
        }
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

        let theme = self.qr_theme(cx);
        crate::runtime::tokio_handle().spawn(async move {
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
                    progress_tx: ui_prog_tx,
                })
                .await?;
                let qr_png = encode_qr_png_themed(&completed.short_url, theme)?;
                Ok::<_, anyhow::Error>((completed, qr_png))
            }
            .await;
            let _ = done_tx.send(res);
        });

        self.attach_upload_listeners(ui_prog_rx, done_rx, None, cx);
    }

    fn attach_upload_listeners(
        &mut self,
        mut ui_prog_rx: futures::channel::mpsc::UnboundedReceiver<UploadProgress>,
        done_rx: futures::channel::oneshot::Receiver<anyhow::Result<(crate::api::CompleteVideoResponse, Vec<u8>)>>,
        restore_on_err: Option<StagedVideoInfo>,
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
                            cx.emit(AppNotify::ShareSucceeded);
                        }
                        Err(e) => {
                            this.stage_error = Some(e.to_string());
                            // Keep the video staged for retry, unless a resume entry now owns it
                            // (it shows in the Resume list) or the user already staged something else.
                            if let Some(mut v) = restore_on_err
                                && this.staged_video.is_none()
                                && !this.resumable.iter().any(|r| {
                                    r.file_path == v.path
                                        || (v.thumb_path.is_some() && r.thumb_path == v.thumb_path)
                                })
                            {
                                v.thumb_path = v.thumb_path.filter(|p| p.exists());
                                this.staged_video = Some(v);
                            }
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn discard_resumable(&mut self, id: String, cx: &mut Context<Self>) {
        if let Some(r) = self.resumable.iter().find(|r| r.id == id) {
            if r.is_temp {
                cleanup_temp_file(Some(&r.file_path));
            }
            cleanup_temp_file(r.thumb_path.as_ref());
        }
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
        // The upload in progress has a resume entry too; resuming or discarding it now would break it.
        let uploading = self.active_upload.is_some() || self.active_download == Some(FetchStep::PcUploading);
        v_flex().gap_2().children(self.resumable.iter().filter(move |_| !uploading).map(|r| {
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
        if self.staged_url.is_none() && self.staged_text.is_none() && self.staged_video.is_none() {
            return None;
        }

        let ttl_bar = div()
            .flex()
            .items_center()
            .gap_3()
            .child(div().text_sm().text_color(p.muted).child("Expires after"))
            .child(div().w(px(190.)).child(Select::new(&self.ttl_select)));

        if let Some(text) = &self.staged_text {
            let busy = self.busy_label.is_some();
            let chars = text.chars().count();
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
                            .child(pill_badge("TEXT READY", p.accent))
                            .child(ttl_bar),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(p.muted)
                            .child(format!("{chars} characters · {} bytes UTF-8", text.len())),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_2()
                            .child(
                                Button::new("btn-text-link")
                                    .primary()
                                    .label(self.busy_label.clone().unwrap_or_else(|| "Create text link".into()))
                                    .disabled(busy)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.shorten_staged(cx);
                                    })),
                            )
                            .child(
                                Button::new("btn-text-qr")
                                    .outline()
                                    .label("Offline QR of text")
                                    .disabled(busy)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.generate_original_qr(cx);
                                    })),
                            ),
                    )
                    .into_any_element(),
            );
        }

        if let Some(url) = &self.staged_url {
            let busy = self.busy_label.is_some();
            let downloadable = is_downloadable_url(url);
            let shorten = Button::new("btn-shorten");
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
                            .child(pill_badge(if downloadable { "VIDEO LINK" } else { "URL READY" }, p.accent))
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
                            .when(downloadable, |this| {
                                this.child(
                                    Button::new("btn-fetch-video")
                                        .primary()
                                        .label("Get video link")
                                        .disabled(busy || self.active_download.is_some())
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.fetch_staged_video(cx);
                                        })),
                                )
                            })
                            .child(
                                if downloadable { shorten.outline() } else { shorten.primary() }
                                    .label(self.busy_label.clone().unwrap_or_else(|| "Shorten URL".into()))
                                    // While fetching, this would share the same video twice.
                                    .disabled(busy || (downloadable && self.active_download.is_some()))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.shorten_staged(cx);
                                    })),
                            )
                            .child(
                                Button::new("btn-qr-orig")
                                    .outline()
                                    .label("QR of original")
                                    .disabled(busy)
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

    fn render_active_download(&self, p: &Palette) -> Option<AnyElement> {
        let step = self.active_download?;
        Some(
            card_box(p)
                .border_color(p.accent.opacity(0.5))
                .flex()
                .flex_col()
                .gap_1()
                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(step.label()))
                .child(
                    div()
                        .text_xs()
                        .text_color(p.muted)
                        .child(if step.on_this_pc() {
                            "This runs on your PC. Keep the app open until it is done."
                        } else {
                            "This runs on Cloudflare. If you close the app, find the video in the Shared tab later."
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

    /// Enlarged result QR in a window-level dialog (Esc or click outside closes it).
    fn open_qr_zoom(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.entity().downgrade();
        window.open_dialog(cx, move |dialog, window, cx| {
            let Some(card) = this.upgrade().and_then(|t| t.read(cx).result_card.clone()) else {
                return dialog;
            };
            let side = (window.viewport_size().height - px(220.)).clamp(px(240.), px(600.));
            let (png_copy, png_save) = (card.qr_png.clone(), card.qr_png.clone());
            let (this_copy, this_save) = (this.clone(), this.clone());
            let set_notice = |this: &WeakEntity<ShareTab>, notice: String, cx: &mut App| {
                let _ = this.update(cx, |t, cx| {
                    if let Some(rc) = t.result_card.as_mut() {
                        rc.notice = Some(notice);
                    }
                    cx.notify();
                });
            };
            dialog
                .w(side + px(64.))
                .overlay_closable(true)
                .child(
                    v_flex()
                        .items_center()
                        .gap_3()
                        .child(div().p_3().bg(rgb(0xffffff)).rounded_lg().child(img(card.qr_img.clone()).size(side)))
                        .when_some(card.notice.clone(), |this, n| {
                            this.child(div().text_xs().text_color(cx.theme().muted_foreground).child(n))
                        })
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(Button::new("zoom-copy").primary().label("Copy image").on_click(
                                    move |_, _, cx| {
                                        let notice = copy_qr_with_notice(&png_copy, cx);
                                        set_notice(&this_copy, notice.into(), cx);
                                    },
                                ))
                                .child(Button::new("zoom-save").outline().label("Save PNG").on_click(
                                    move |_, _, cx| {
                                        save_qr_png_dialog(png_save.clone(), "cfshare-qr.png", cx);
                                        set_notice(&this_save, "Choose destination to save PNG…".into(), cx);
                                    },
                                ))
                                .child(
                                    Button::new("zoom-close")
                                        .ghost()
                                        .label("Close (Esc)")
                                        .on_click(|_, window, cx| window.close_dialog(cx)),
                                ),
                        ),
                )
        });
    }

    fn render_result_card(&self, p: &Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let card = self.result_card.as_ref()?;
        let badge = match &card.kind {
            ShareSuccessKind::ShortLink => pill_badge("SHORT LINK READY", p.success),
            ShareSuccessKind::Video => pill_badge("VIDEO READY", p.success),
            ShareSuccessKind::OriginalQr => pill_badge("OFFLINE QR", p.accent),
            ShareSuccessKind::TextLink => pill_badge("TEXT LINK READY", p.success),
            ShareSuccessKind::TextQr => pill_badge("OFFLINE TEXT QR", p.accent),
        };
        let is_text_qr = matches!(card.kind, ShareSuccessKind::TextQr);
        let current_theme = self.qr_theme(cx).name;
        let busy = self.busy_label.is_some();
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
                        .id("qr-thumb")
                        .p_2()
                        .bg(rgb(0xffffff))
                        .rounded_md()
                        .border_2()
                        .border_color(transparent_black())
                        .cursor_pointer()
                        .hover(|s| s.border_color(p.accent))
                        .tooltip(|window, cx| gpui_kit::component::tooltip::Tooltip::new("Click to enlarge").build(window, cx))
                        .on_click(cx.listener(|this, _, window, cx| this.open_qr_zoom(window, cx)))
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
                                .max_h(px(140.))
                                .overflow_hidden()
                                .when(!is_text_qr, |d| d.font_family(cx.theme().mono_font_family.clone()))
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
                                        .label(if is_text_qr { "Copy text" } else { "Copy URL" })
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.write_to_clipboard(ClipboardItem::new_string(url_copy.clone()));
                                            if let Some(rc) = this.result_card.as_mut() {
                                                rc.notice = Some(if is_text_qr { "Copied text" } else { "Copied URL" }.into());
                                            }
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("res-copy-qr")
                                        .outline()
                                        .label("Copy QR")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            let notice = copy_qr_with_notice(&qr_copy, cx);
                                            if let Some(rc) = this.result_card.as_mut() {
                                                rc.notice = Some(notice.into());
                                            }
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("res-save-png")
                                        .outline()
                                        .label("Save PNG")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            save_qr_png_dialog(qr_save.clone(), "cfshare-qr.png", cx);
                                            if let Some(rc) = this.result_card.as_mut() {
                                                rc.notice = Some("Choose destination to save PNG…".into());
                                            }
                                            cx.notify();
                                        })),
                                )
                                .when(!is_text_qr, |row| {
                                    row.child(
                                        Button::new("res-open")
                                            .ghost()
                                            .label("Open")
                                            .on_click(move |_, _, _| open_external_url(&url_open)),
                                    )
                                }),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .items_center()
                                .gap_1()
                                .child(div().text_xs().text_color(p.muted).mr_1().child("QR theme"))
                                .children(THEMES.iter().enumerate().map(|(i, theme)| {
                                    let btn = Button::new(("qr-theme", i)).xsmall().label(theme.name).disabled(busy).on_click(
                                        cx.listener(move |this, _, _, cx| this.set_qr_theme(theme, cx)),
                                    );
                                    if theme.name == current_theme { btn.primary() } else { btn.ghost() }
                                })),
                        ),
                )
                .into_any_element(),
        )
    }
}

impl Render for ShareTab {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::from_cx(cx);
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
                            .bg(p.card)
                            .border_2()
                            .border_dashed()
                            .border_color(p.border)
                            .drag_over::<ExternalPaths>(move |style, _, _, _| {
                                style.border_color(p.accent).bg(p.accent.opacity(0.08))
                            })
                            .on_drop(cx.listener(|this, paths: &ExternalPaths, window, cx| {
                                this.stage_dropped_paths(paths.paths(), window, cx);
                            }))
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .items_center()
                                    .justify_between()
                                    .gap_3()
                                    .child(
                                        div()
                                            .flex()
                                            .flex_1()
                                            .items_center()
                                            .gap_1()
                                            .min_w_0()
                                            .child(
                                                div()
                                                    .text_base()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .child("Drop a video, or paste a URL / file path / text"),
                                            )
                                            .child(
                                                Popover::new("share-help")
                                                    .trigger(Button::new("btn-share-help").ghost().xsmall().icon(IconName::Info))
                                                    .content(|_, _, cx| {
                                                        let muted = cx.theme().muted_foreground;
                                                        v_flex()
                                                            .gap_1()
                                                            .max_w(px(340.))
                                                            .text_sm()
                                                            .child("Videos: mp4, mov, webm, mkv, m4v.")
                                                            .child("YouTube and Facebook links: get the video, or shorten the URL.")
                                                            .child("Any other text (CJK too) shares as a note.")
                                                            .child("Enter shares, Shift+Enter adds a new line.")
                                                            .child(div().text_color(muted).child(
                                                                "Dragging links won't cross Wayland: use Ctrl+V.",
                                                            ))
                                                    }),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .flex_none()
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
                            .child(Textarea::new(&self.input)),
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
                    .when_some(self.render_active_download(&p), |this, card| this.child(card))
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
