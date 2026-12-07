use crate::api::{ItemDto, ItemKind, ItemStatus, ScanStatus};
use crate::config::cache_dir;
use crate::qr::{
    copy_qr_with_notice, encode_qr_png, jpeg_to_gpui_image, png_to_gpui_image, save_qr_png_dialog,
};
use crate::runtime::{format_bytes, format_countdown, open_external_url, spawn_tokio};
use crate::state::SharedState;
use crate::ui::theme::{Palette, card_box, pill_badge};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::ActiveTheme as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

struct QrPopover {
    id: String,
    short_url: String,
    png_bytes: Vec<u8>,
    img: Arc<Image>,
    notice: Option<String>,
}

pub struct SharedTab {
    shared: Entity<SharedState>,
    items: Vec<ItemDto>,
    loading: bool,
    error: Option<String>,
    status_note: Option<String>,
    now_ms: i64,
    thumbs: HashMap<String, Arc<Image>>,
    favicons: HashMap<String, Arc<Image>>,
    pending_media: HashSet<String>,
    expanded_report_id: Option<String>,
    report_shots: HashMap<String, Arc<Image>>,
    qr_popover: Option<QrPopover>,
    confirm_delete_id: Option<String>,
    is_active: bool,
}

impl SharedTab {
    pub fn new(shared: Entity<SharedState>, _window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut tab = Self {
            shared,
            items: Vec::new(),
            loading: false,
            error: None,
            status_note: None,
            now_ms: chrono::Utc::now().timestamp_millis(),
            thumbs: HashMap::new(),
            favicons: HashMap::new(),
            pending_media: HashSet::new(),
            expanded_report_id: None,
            report_shots: HashMap::new(),
            qr_popover: None,
            confirm_delete_id: None,
            is_active: false,
        };

        // 1s live countdown ticker + 30s background list refresh (only when visible)
        cx.spawn(async move |this, cx| {
            let mut ticks = 0u32;
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                ticks = ticks.wrapping_add(1);
                let ok = this
                    .update(cx, |this, cx| {
                        if !this.is_active {
                            return;
                        }
                        this.now_ms = chrono::Utc::now().timestamp_millis();
                        if ticks.is_multiple_of(30) {
                            this.refresh(cx);
                        } else if !this.items.is_empty() {
                            cx.notify();
                        }
                    })
                    .is_ok();
                if !ok {
                    break;
                }
            }
        })
        .detach();

        tab.refresh(cx);
        tab
    }

    pub fn set_active(&mut self, active: bool) {
        self.is_active = active;
    }

    pub fn dismiss_overlay(&mut self, cx: &mut Context<Self>) -> bool {
        if self.qr_popover.take().is_some() {
            cx.notify();
            true
        } else {
            false
        }
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        let api = match self.shared.read(cx).api_client() {
            Ok(a) => a,
            Err(_) => {
                self.loading = false;
                return;
            }
        };

        self.loading = true;
        cx.notify();

        let rx = spawn_tokio(async move { api.list_items().await });
        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.await {
                let _ = this.update(cx, |this, cx| {
                    this.loading = false;
                    this.now_ms = chrono::Utc::now().timestamp_millis();
                    match res {
                        Ok(items) => {
                            this.error = None;
                            this.shared.update(cx, |s, _| {
                                s.server_ok = Some(true);
                            });
                            this.items = items;
                            this.prefetch_item_media(cx);
                        }
                        Err(e) => {
                            this.error = Some(e.to_string());
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn prefetch_item_media(&mut self, cx: &mut Context<Self>) {
        let Ok(api) = self.shared.read(cx).api_client() else {
            return;
        };
        for item in &self.items {
            if item.kind == ItemKind::Video && item.has_thumb {
                let id = item.id.clone();
                if !self.thumbs.contains_key(&id) && self.pending_media.insert(format!("t:{id}")) {
                    let api_c = api.clone();
                    let rx = spawn_tokio(async move {
                        let cache_file = cache_dir().join("thumbs").join(format!("{id}.jpg"));
                        if let Ok(bytes) = tokio::fs::read(&cache_file).await {
                            return Ok::<_, anyhow::Error>((id, bytes));
                        }
                        let bytes = api_c.fetch_bytes_public(&format!("/t/{id}")).await?;
                        if let Some(p) = cache_file.parent() {
                            let _ = tokio::fs::create_dir_all(p).await;
                        }
                        let _ = tokio::fs::write(&cache_file, &bytes).await;
                        Ok((id, bytes))
                    });
                    cx.spawn(async move |this, cx| {
                        if let Ok(Ok((id, bytes))) = rx.await {
                            let _ = this.update(cx, |this, cx| {
                                this.thumbs.insert(id, jpeg_to_gpui_image(bytes));
                                cx.notify();
                            });
                        }
                    })
                    .detach();
                }
            } else if item.kind == ItemKind::Url
                && !matches!(
                    item.scan_status,
                    Some(ScanStatus::Pending | ScanStatus::Malicious | ScanStatus::Suspicious)
                )
                && let Some(target) = item.target_url.as_deref()
                && let Ok(parsed) = url::Url::parse(target)
                && let Some(host) = parsed.host_str()
            {
                let host = host.to_lowercase();
                if !self.favicons.contains_key(&host) && self.pending_media.insert(format!("f:{host}"))
                {
                    let rx = spawn_tokio(async move { fetch_or_load_favicon(&host).await });
                    cx.spawn(async move |this, cx| {
                        if let Ok(Some((host, png_bytes))) = rx.await {
                            let _ = this.update(cx, |this, cx| {
                                this.favicons.insert(host, png_to_gpui_image(png_bytes));
                                cx.notify();
                            });
                        }
                    })
                    .detach();
                }
            }
        }
    }

    fn toggle_report(&mut self, item: &ItemDto, cx: &mut Context<Self>) {
        if self.expanded_report_id.as_deref() == Some(item.id.as_str()) {
            self.expanded_report_id = None;
            cx.notify();
            return;
        }
        self.expanded_report_id = Some(item.id.clone());
        if let Some(uuid) = item.scan_uuid.clone()
            && item
                .scan_report
                .as_ref()
                .and_then(|r| r.has_screenshot)
                == Some(true)
            && !self.report_shots.contains_key(&item.id)
            && let Ok(api) = self.shared.read(cx).api_client()
        {
            let id = item.id.clone();
            let rx = spawn_tokio(async move { api.fetch_scan_screenshot(&uuid).await });
            cx.spawn(async move |this, cx| {
                if let Ok(Ok(png)) = rx.await {
                    let _ = this.update(cx, |this, cx| {
                        this.report_shots.insert(id, png_to_gpui_image(png));
                        cx.notify();
                    });
                }
            })
            .detach();
        }
        cx.notify();
    }

    fn open_qr(&mut self, item: &ItemDto, cx: &mut Context<Self>) {
        let Ok(api) = self.shared.read(cx).api_client() else {
            return;
        };
        let short_url = api.full_url(&item.short_path);
        match encode_qr_png(&short_url) {
            Ok(png_bytes) => {
                self.qr_popover = Some(QrPopover {
                    id: item.id.clone(),
                    short_url,
                    img: png_to_gpui_image(png_bytes.clone()),
                    png_bytes,
                    notice: None,
                });
            }
            Err(e) => {
                self.error = Some(format!("QR failed: {e}"));
            }
        }
        cx.notify();
    }

    fn delete_item_confirmed(&mut self, id: String, cx: &mut Context<Self>) {
        let Ok(api) = self.shared.read(cx).api_client() else {
            return;
        };
        self.confirm_delete_id = None;
        self.status_note = Some(format!("Deleting {id}…"));
        cx.notify();

        let rx = spawn_tokio(async move { api.delete_item(&id).await });
        cx.spawn(async move |this, cx| {
            if let Ok(res) = rx.await {
                let _ = this.update(cx, |this, cx| {
                    match res {
                        Ok(()) => {
                            this.status_note = Some("Item deleted".into());
                            this.refresh(cx);
                        }
                        Err(e) => {
                            this.error = Some(e.to_string());
                            this.status_note = None;
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn render_qr_panel(&self, p: &Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let qr = self.qr_popover.as_ref()?;
        let png_copy = qr.png_bytes.clone();
        let png_save = qr.png_bytes.clone();
        let url = qr.short_url.clone();
        let fname = format!("cfshare-{}.png", qr.id);

        Some(
            card_box(p)
                .border_color(p.accent.opacity(0.5))
                .flex()
                .items_center()
                .gap_4()
                .child(
                    div()
                        .p_2()
                        .bg(rgb(0xffffff))
                        .rounded_md()
                        .child(img(qr.img.clone()).w(px(140.)).h(px(140.))),
                )
                .child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .gap_2()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(pill_badge("QR CODE", p.accent))
                                .child(
                                    Button::new("qr-pop-close")
                                        .ghost()
                                        .label("Close")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.qr_popover = None;
                                            cx.notify();
                                        })),
                                ),
                        )
                        .child(
                            div()
                                .text_sm()
                                .font_family(cx.theme().mono_font_family.clone())
                                .child(url),
                        )
                        .when_some(qr.notice.clone(), |this, n| {
                            this.child(div().text_xs().text_color(p.muted).child(n))
                        })
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(
                                    Button::new("qr-pop-copy")
                                        .primary()
                                        .label("Copy QR")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            let notice = copy_qr_with_notice(&png_copy, cx);
                                            if let Some(pop) = this.qr_popover.as_mut() {
                                                pop.notice = Some(notice.into());
                                            }
                                            cx.notify();
                                        })),
                                )
                                .child(
                                    Button::new("qr-pop-save")
                                        .outline()
                                        .label("Save PNG")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            save_qr_png_dialog(png_save.clone(), &fname, cx);
                                            if let Some(pop) = this.qr_popover.as_mut() {
                                                pop.notice = Some("Choose destination to save PNG…".into());
                                            }
                                            cx.notify();
                                        })),
                                ),
                        ),
                )
                .into_any_element(),
        )
    }

    fn render_item_row(
        &self,
        item: &ItemDto,
        base_url: &str,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let short_url = format!("{}{}", base_url.trim_end_matches('/'), item.short_path);
        let (countdown, urgent) = format_countdown(item.expires_at - self.now_ms);
        let is_video = item.kind == ItemKind::Video;
        let is_uploading = item.status == ItemStatus::Uploading;

        let thumb_or_icon = if is_video {
            if let Some(th) = self.thumbs.get(&item.id) {
                img(th.clone())
                    .w(px(64.))
                    .h(px(42.))
                    .rounded_md()
                    .object_fit(ObjectFit::Cover)
                    .into_any_element()
            } else {
                div()
                    .w(px(64.))
                    .h(px(42.))
                    .rounded_md()
                    .bg(p.card_alt)
                    .border_1()
                    .border_color(p.border)
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_xs()
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.accent)
                    .child("VID")
                    .into_any_element()
            }
        } else {
            let host = item
                .target_url
                .as_deref()
                .and_then(|u| url::Url::parse(u).ok())
                .and_then(|u| u.host_str().map(|s| s.to_lowercase()));
            if let Some(fav) = host.as_deref().and_then(|h| self.favicons.get(h)) {
                div()
                    .w(px(42.))
                    .h(px(42.))
                    .rounded_md()
                    .bg(p.card_alt)
                    .border_1()
                    .border_color(p.border)
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(img(fav.clone()).w(px(24.)).h(px(24.)))
                    .into_any_element()
            } else {
                div()
                    .w(px(42.))
                    .h(px(42.))
                    .rounded_md()
                    .bg(p.card_alt)
                    .border_1()
                    .border_color(p.border)
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_xs()
                    .font_weight(FontWeight::BOLD)
                    .text_color(p.accent)
                    .child(if item.kind == ItemKind::Text { "TXT" } else { "URL" })
                    .into_any_element()
            }
        };

        let primary_label = if is_video {
            item.filename
                .clone()
                .unwrap_or_else(|| "Shared video".to_string())
        } else if item.kind == ItemKind::Text {
            // One-line preview: newlines would break the row layout.
            item.text_preview
                .as_deref()
                .unwrap_or_default()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        } else {
            item.target_url.clone().unwrap_or_default()
        };

        let mut meta_parts = Vec::new();
        if let Some(sz) = item.size {
            meta_parts.push(format_bytes(sz));
        }
        meta_parts.push(format!("{} views", item.views));

        let scan_badge = if item.kind == ItemKind::Url {
            match item.scan_status {
                Some(ScanStatus::Clean) => Some(("CLEAN", p.success)),
                Some(ScanStatus::Suspicious) => Some(("SUSPICIOUS", p.warn)),
                Some(ScanStatus::Malicious) => Some(("MALICIOUS", p.danger)),
                Some(ScanStatus::Error) => Some(("SCAN ERR", p.muted)),
                Some(ScanStatus::Pending) | None => Some(("SCANNING…", p.accent)),
            }
        } else {
            None
        };

        let id_copy = short_url.clone();
        let id_open = short_url.clone();
        let item_qr = item.clone();
        let item_rep = item.clone();
        let id_del = item.id.clone();
        let id_confirm = item.id.clone();
        let confirming = self.confirm_delete_id.as_deref() == Some(item.id.as_str());
        let expanded = self.expanded_report_id.as_deref() == Some(item.id.as_str());

        card_box(p)
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .flex_1()
                            .min_w_0()
                            .child(thumb_or_icon)
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_0p5()
                                    .min_w_0()
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_family(cx.theme().mono_font_family.clone())
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .child(short_url.clone()),
                                            )
                                            .when(is_uploading, |this| {
                                                this.child(pill_badge("UPLOADING", p.warn))
                                            })
                                            .when_some(scan_badge, |this, (lbl, col)| {
                                                let rep_id = item.id.clone();
                                                this.child(
                                                    Button::new(SharedString::from(format!(
                                                        "scan-badge-{rep_id}"
                                                    )))
                                                    .ghost()
                                                    .compact()
                                                    .child(pill_badge(lbl, col))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        this.toggle_report(&item_rep, cx);
                                                    })),
                                                )
                                            }),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(p.muted)
                                            .truncate()
                                            .child(primary_label),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .text_xs()
                                            .child(
                                                div()
                                                    .text_color(if urgent { p.warn } else { p.muted })
                                                    .font_weight(if urgent {
                                                        FontWeight::SEMIBOLD
                                                    } else {
                                                        FontWeight::NORMAL
                                                    })
                                                    .child(countdown),
                                            )
                                            .child(
                                                div()
                                                    .text_color(p.muted)
                                                    .child(format!("· {}", meta_parts.join(" · "))),
                                            ),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_1p5()
                            .child(
                                Button::new(SharedString::from(format!("cp-{}", item.id)))
                                    .outline()
                                    .compact()
                                    .label("Copy")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.write_to_clipboard(ClipboardItem::new_string(
                                            id_copy.clone(),
                                        ));
                                        this.status_note = Some(format!("Copied {id_copy}"));
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("qr-{}", item.id)))
                                    .outline()
                                    .compact()
                                    .label("QR")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.open_qr(&item_qr, cx);
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("op-{}", item.id)))
                                    .ghost()
                                    .compact()
                                    .label("Open")
                                    .on_click(move |_, _, _| open_external_url(&id_open)),
                            )
                            .when(!confirming, |this| {
                                this.child(
                                    Button::new(SharedString::from(format!("del-{}", item.id)))
                                        .danger()
                                        .compact()
                                        .label("Delete")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.confirm_delete_id = Some(id_del.clone());
                                            cx.notify();
                                        })),
                                )
                            })
                            .when(confirming, |this| {
                                this.child(
                                    Button::new(SharedString::from(format!(
                                        "del-yes-{}",
                                        item.id
                                    )))
                                    .danger()
                                    .compact()
                                    .label("Confirm?")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.delete_item_confirmed(id_confirm.clone(), cx);
                                    })),
                                )
                                .child(
                                    Button::new(SharedString::from(format!("del-no-{}", item.id)))
                                        .ghost()
                                        .compact()
                                        .label("No")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.confirm_delete_id = None;
                                            cx.notify();
                                        })),
                                )
                            }),
                    ),
            )
            .when(expanded, |this| {
                this.child(self.render_expanded_report(item, p))
            })
            .into_any_element()
    }

    fn render_expanded_report(&self, item: &ItemDto, p: &Palette) -> AnyElement {
        let Some(r) = &item.scan_report else {
            return div()
                .p_3()
                .rounded_md()
                .bg(p.bg)
                .border_1()
                .border_color(p.border)
                .text_xs()
                .text_color(p.muted)
                .child("Scan report not ready yet.")
                .into_any_element();
        };

        let mut parts = Vec::new();
        parts.push(format!("Verdict: {}", r.verdict));
        if let Some(d) = &r.domain {
            parts.push(format!("Domain: {d}"));
        }
        if let Some(ip) = &r.ip {
            parts.push(format!("IP: {ip}"));
        }
        if let Some(c) = &r.country {
            parts.push(format!("Country: {c}"));
        }
        if !r.categories.is_empty() {
            parts.push(format!("Categories: {}", r.categories.join(", ")));
        }
        if !r.phishing.is_empty() {
            parts.push(format!("Phishing: {}", r.phishing.join(", ")));
        }
        if let Some(m) = &r.message {
            parts.push(m.clone());
        }

        let radar = r.radar_url.clone();
        div()
            .p_3()
            .rounded_md()
            .bg(p.bg)
            .border_1()
            .border_color(p.border)
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(div().text_xs().text_color(p.muted).child(parts.join(" · ")))
                    .when_some(radar, |this, rurl| {
                        this.child(
                            Button::new(SharedString::from(format!("radar-{}", item.id)))
                                .outline()
                                .compact()
                                .label("Radar")
                                .on_click(move |_, _, _| open_external_url(&rurl)),
                        )
                    }),
            )
            .when_some(self.report_shots.get(&item.id).cloned(), |this, shot| {
                this.child(
                    img(shot)
                        .w_full()
                        .max_h(px(180.))
                        .rounded_md()
                        .object_fit(ObjectFit::Contain),
                )
            })
            .into_any_element()
    }
}

impl Render for SharedTab {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::from_cx(cx);
        let state = self.shared.read(cx);
        let configured = !state.config.worker_url.trim().is_empty() && state.api_token.is_some();
        let base_url = state.config.worker_url.clone();

        let visible: Vec<&ItemDto> = self
            .items
            .iter()
            .filter(|it| it.expires_at > self.now_ms)
            .collect();

        div()
            .id("shared-tab-scroll")
            .size_full()
            .overflow_y_scrollbar()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .p_5()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_3()
                                    .child(
                                        div()
                                            .text_base()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .child(format!("Active shares ({})", visible.len())),
                                    )
                                    .when_some(self.status_note.clone(), |this, note| {
                                        this.child(div().text_xs().text_color(p.accent).child(note))
                                    }),
                            )
                            .child(
                                Button::new("btn-refresh-shared")
                                    .outline()
                                    .label(if self.loading { "Refreshing…" } else { "Refresh" })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.refresh(cx);
                                    })),
                            ),
                    )
                    .when(!configured, |this| {
                        this.child(
                            card_box(&p).child(
                                div()
                                    .text_sm()
                                    .text_color(p.muted)
                                    .child("Worker URL and API token are not configured yet. Open Settings to connect or run the setup wizard."),
                            ),
                        )
                    })
                    .when_some(self.error.clone(), |this, err| {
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
                    .when_some(self.render_qr_panel(&p, cx), |this, panel| this.child(panel))
                    .when(configured && visible.is_empty() && !self.loading, |this| {
                        this.child(
                            card_box(&p).child(
                                div()
                                    .text_sm()
                                    .text_color(p.muted)
                                    .child("Nothing active right now. Expired links and videos disappear automatically."),
                            ),
                        )
                    })
                    .children(
                        visible
                            .into_iter()
                            .map(|item| self.render_item_row(item, &base_url, &p, cx)),
                    ),
            )
    }
}

async fn fetch_or_load_favicon(host: &str) -> Option<(String, Vec<u8>)> {
    static FAVICON_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    const MAX_FAVICON_BYTES: usize = 256 * 1024;

    let cache_file = cache_dir().join("favicons").join(format!("{host}.png"));
    if let Ok(bytes) = tokio::fs::read(&cache_file).await {
        return Some((host.to_string(), bytes));
    }

    let client = FAVICON_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap_or_default()
    });
    let mut res = client
        .get(format!("https://{host}/favicon.ico"))
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    if res
        .content_length()
        .is_some_and(|n| n > MAX_FAVICON_BYTES as u64)
    {
        return None;
    }
    let mut raw = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if raw.len() + chunk.len() > MAX_FAVICON_BYTES {
            return None;
        }
        raw.extend_from_slice(&chunk);
    }
    let decoded = image::load_from_memory(&raw).ok()?;
    let mut png_bytes = Vec::new();
    let mut cursor = std::io::Cursor::new(&mut png_bytes);
    decoded
        .write_to(&mut cursor, image::ImageFormat::Png)
        .ok()?;

    if let Some(p) = cache_file.parent() {
        let _ = tokio::fs::create_dir_all(p).await;
    }
    let _ = tokio::fs::write(&cache_file, &png_bytes).await;
    Some((host.to_string(), png_bytes))
}
