use crate::api::ClipDto;
use crate::clips;
use crate::media::{cleanup_temp_file, temp_media_dir, unique_stamp};
use crate::qr::copy_png;
use crate::runtime::{format_bytes, format_countdown, spawn_tokio};
use crate::state::SharedState;
use crate::ui::theme::{Palette, card_box};
use futures::StreamExt as _;
use futures::channel::mpsc;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Textarea, TextareaState};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use percent_encoding::percent_decode_str;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// Photos up to this size load by themselves, as their own preview.
const PREVIEW_BYTES: u64 = 5_000_000;
const LOAD_ERROR: &str = "Could not load the clipboard";

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Icon {
    Text,
    Link,
    Photo,
    Video,
    File,
    Trash,
    Add,
    Clipboard,
}

/// The same chubby clouds as on the web page (worker/src/pages/icons.ts).
fn cloud_icon(icon: Icon) -> Arc<Image> {
    let (fill, stroke, glyph) = match icon {
        Icon::Text => ("#7c9cff", "#3b5bdb", r#"<path d="M11.5 16.2h9M11.5 19.7h9M11.5 23.2h5"/>"#),
        Icon::Link => (
            "#51cf66",
            "#2b8a3e",
            r#"<path d="m14.3 21.5 3.4-3.4M15 17.2l1.2-1.2a2.5 2.5 0 0 1 3.5 3.5l-1.2 1.2M17 22.4l-1.2 1.2a2.5 2.5 0 0 1-3.5-3.5l1.2-1.2"/>"#,
        ),
        Icon::Photo => (
            "#f783ac",
            "#c2255c",
            r##"<path d="m10.5 24 3.5-4.5 2.5 2.7 1.7-1.9 3.3 3.7z" fill="#fff"/><circle cx="19" cy="16.3" r="1"/>"##,
        ),
        Icon::Video => ("#ff8a3d", "#c2410c", r##"<path d="M13.8 15.8v7.4l6.2-3.7z" fill="#fff"/>"##),
        Icon::File => ("#7c9cff", "#3b5bdb", r#"<path d="M12.3 14.3h4.7l3 3v7.2h-7.7zM16.8 14.5v3h3"/>"#),
        Icon::Trash => (
            "#ff8787",
            "#c92a2a",
            r#"<path d="M11.5 16.5h9M14.3 16.3v-1.5h3.4v1.5M12.7 16.7l.6 7.5h5.4l.6-7.5"/>"#,
        ),
        Icon::Add => ("#ff8a3d", "#c2410c", r#"<path d="M16 15.5v8M12 19.5h8"/>"#),
        Icon::Clipboard => (
            "#f783ac",
            "#c2255c",
            r#"<rect x="11.8" y="15" width="8.4" height="9.5" rx="1.6"/><path d="M14.4 14.6h3.2M14.4 18.8h3.2M14.4 21.6h3.2"/>"#,
        ),
    };
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 3 32 26" width="128" height="104" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M9 27a6 6 0 0 1-.8-11.9 8 8 0 0 1 15.4-1.6A6.8 6.8 0 0 1 23 27z" fill="{fill}" stroke="{stroke}" stroke-width="1.6"/><g stroke="#fff" stroke-width="2">{glyph}</g></svg>"##
    );
    Arc::new(Image::from_bytes(ImageFormat::Svg, svg.into_bytes()))
}

fn kind_of(clip: &ClipDto) -> Icon {
    if let Some(text) = &clip.text {
        let t = text.trim();
        let is_url = (t.starts_with("http://") || t.starts_with("https://")) && !t.contains(char::is_whitespace);
        return if is_url { Icon::Link } else { Icon::Text };
    }
    match clip.mime.as_deref().unwrap_or_default() {
        "image/png" | "image/jpeg" | "image/webp" => Icon::Photo,
        m if m.starts_with("video/") => Icon::Video,
        _ => Icon::File,
    }
}

fn title_of(clip: &ClipDto) -> String {
    clip.text.as_ref().or(clip.filename.as_ref()).map(|t| t.chars().take(200).collect()).unwrap_or_default()
}

enum CardState {
    /// 0 to 1.
    Loading(f32),
    Done(String),
    Failed(String),
}

struct Menu {
    clip: ClipDto,
    short_url: Option<String>,
    note: String,
    busy: bool,
}

enum NewClip {
    Text(String),
    File { path: PathBuf, is_temp: bool },
}

pub struct ClipTab {
    shared: Entity<SharedState>,
    input: Entity<TextareaState>,
    icons: HashMap<Icon, Arc<Image>>,
    clips: Vec<ClipDto>,
    /// Encoded bytes of photos that were already loaded.
    photos: HashMap<String, (Vec<u8>, Arc<Image>)>,
    states: HashMap<String, (u64, CardState)>,
    /// Makes each wiggle and each press unique.
    counter: u64,
    note: String,
    adding: Option<String>,
    editing: bool,
    press: Option<(u64, String, Point<Pixels>)>,
    /// Swipe in edit mode: entry, start, distance.
    drag: Option<(String, Pixels, Pixels)>,
    menu: Option<Menu>,
    is_active: bool,
    /// The typed text stays until it is saved.
    clear_input: bool,
}

impl ClipTab {
    pub fn new(shared: Entity<SharedState>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| TextareaState::new(window, cx).placeholder("Type text, or paste text, a URL or a picture").auto_grow(1, 8));
        // Picks up entries added on the phone, and updates the time left.
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(30)).await;
                let alive = this.update(cx, |this, cx| {
                    if this.is_active && this.drag.is_none() {
                        this.refresh(cx);
                    }
                });
                if alive.is_err() {
                    break;
                }
            }
        })
        .detach();
        Self {
            shared,
            input,
            icons: HashMap::new(),
            clips: Vec::new(),
            photos: HashMap::new(),
            states: HashMap::new(),
            counter: 0,
            note: String::new(),
            adding: None,
            editing: false,
            press: None,
            drag: None,
            menu: None,
            is_active: false,
            clear_input: false,
        }
    }

    pub fn set_active(&mut self, active: bool, cx: &mut Context<Self>) {
        self.is_active = active;
        self.note.clear();
        self.editing = false;
        self.menu = None;
        if active {
            self.refresh(cx);
        }
    }

    pub fn is_adding(&self) -> bool {
        self.adding.is_some()
    }

    pub fn dismiss_overlay(&mut self, cx: &mut Context<Self>) -> bool {
        let open = self.menu.take().is_some();
        if open {
            cx.notify();
        }
        open
    }

    fn icon(&mut self, icon: Icon) -> Arc<Image> {
        self.icons.entry(icon).or_insert_with(|| cloud_icon(icon)).clone()
    }

    /// Runs `work` in the background, then `done` with its result.
    fn run<T: Send + 'static>(
        &mut self,
        work: impl Future<Output = anyhow::Result<T>> + Send + 'static,
        done: impl FnOnce(&mut Self, anyhow::Result<T>, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let rx = spawn_tokio(work);
        cx.spawn(async move |this, cx| {
            let result = rx.await.unwrap_or_else(|_| Err(anyhow::anyhow!("The task stopped")));
            let _ = this.update(cx, |this, cx| {
                done(this, result, cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        // Other messages stay until the next action, because this also runs by itself every 30 seconds.
        if self.note.starts_with(LOAD_ERROR) {
            self.note.clear();
        }
        let api = match self.shared.read(cx).api_client() {
            Ok(api) => api,
            Err(e) => {
                self.note = e.to_string();
                return;
            }
        };
        let work = async move { api.list_clips().await };
        self.run(
            work,
            |this, result, cx| match result {
                Ok(clips) => {
                    this.photos.retain(|id, _| clips.iter().any(|c| &c.id == id));
                    this.clips = clips;
                    this.load_previews(cx);
                }
                Err(e) => this.note = format!("{LOAD_ERROR}: {e}"),
            },
            cx,
        );
    }

    fn load_previews(&mut self, cx: &mut Context<Self>) {
        let Ok(api) = self.shared.read(cx).api_client() else { return };
        for clip in self.clips.clone() {
            let small = clip.size.is_some_and(|s| s < PREVIEW_BYTES);
            if kind_of(&clip) != Icon::Photo || !small || self.photos.contains_key(&clip.id) {
                continue;
            }
            let (api, id) = (api.clone(), clip.id.clone());
            let work = async move {
                let mut bytes = Vec::new();
                api.fetch_clip(&id, |chunk| {
                    bytes.extend_from_slice(chunk);
                    Ok(())
                })
                .await?;
                Ok(bytes)
            };
            self.run(work, move |this, result, _| if let Ok(bytes) = result { this.keep_photo(&clip, bytes) }, cx);
        }
    }

    fn keep_photo(&mut self, clip: &ClipDto, bytes: Vec<u8>) {
        let format = match clip.mime.as_deref() {
            Some("image/png") => ImageFormat::Png,
            Some("image/webp") => ImageFormat::Webp,
            _ => ImageFormat::Jpeg,
        };
        let img = Arc::new(Image::from_bytes(format, bytes.clone()));
        self.photos.insert(clip.id.clone(), (bytes, img));
    }

    fn set_state(&mut self, id: &str, state: CardState, cx: &mut Context<Self>) {
        self.counter += 1;
        let turn = self.counter;
        let clears = !matches!(state, CardState::Loading(_));
        self.states.insert(id.to_string(), (turn, state));
        cx.notify();
        if clears {
            let id = id.to_string();
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_millis(1800)).await;
                let _ = this.update(cx, |this, cx| {
                    if this.states.get(&id).is_some_and(|s| s.0 == turn) {
                        this.states.remove(&id);
                        cx.notify();
                    }
                });
            })
            .detach();
        }
    }

    /// Text, URLs and photos are copied; other files are saved in Downloads.
    fn use_clip(&mut self, clip: ClipDto, cx: &mut Context<Self>) {
        if matches!(self.states.get(&clip.id), Some((_, CardState::Loading(_)))) {
            return;
        }
        if let Some(text) = clip.text {
            cx.write_to_clipboard(ClipboardItem::new_string(text));
            self.set_state(&clip.id, CardState::Done("Copied".into()), cx);
            return;
        }
        let photo = kind_of(&clip) == Icon::Photo;
        if photo && let Some((bytes, _)) = self.photos.get(&clip.id) {
            let bytes = bytes.clone();
            self.copy_photo(&clip.id, bytes, cx);
            return;
        }
        let api = match self.shared.read(cx).api_client() {
            Ok(api) => api,
            Err(e) => return self.set_state(&clip.id, CardState::Failed(e.to_string()), cx),
        };
        self.set_state(&clip.id, CardState::Loading(0.), cx);

        let (tx, mut rx) = mpsc::unbounded::<f32>();
        let total = clip.size.unwrap_or(1).max(1);
        let got = std::sync::atomic::AtomicU64::new(0);
        let progress = move |n: u64| {
            let before = got.fetch_add(n, std::sync::atomic::Ordering::Relaxed);
            // One update per percent is enough.
            if before * 100 / total != (before + n) * 100 / total {
                let _ = tx.unbounded_send((before + n) as f32 / total as f32);
            }
        };
        let id = clip.id.clone();
        cx.spawn(async move |this, cx| {
            while let Some(p) = rx.next().await {
                let _ = this.update(cx, |this, cx| {
                    if let Some((_, CardState::Loading(level))) = this.states.get_mut(&id) {
                        *level = p;
                        cx.notify();
                    }
                });
            }
        })
        .detach();

        let id = clip.id.clone();
        if photo {
            let work = async move {
                let mut bytes = Vec::new();
                api.fetch_clip(&id, |chunk| {
                    progress(chunk.len() as u64);
                    bytes.extend_from_slice(chunk);
                    Ok(())
                })
                .await?;
                Ok(bytes)
            };
            self.run(
                work,
                move |this, result, cx| match result {
                    Ok(bytes) => {
                        this.copy_photo(&clip.id, bytes.clone(), cx);
                        this.keep_photo(&clip, bytes);
                    }
                    Err(e) => this.set_state(&clip.id, CardState::Failed(format!("Could not load it: {e}")), cx),
                },
                cx,
            );
            return;
        }
        let name = clip.filename.clone().unwrap_or_default();
        let dir = dirs::download_dir().or_else(dirs::home_dir).unwrap_or_else(std::env::temp_dir);
        let work = async move { clips::save_to(&api, &id, &name, &dir, progress).await };
        self.run(
            work,
            move |this, result, cx| {
                let state = match result {
                    Ok(path) => CardState::Done(format!("Saved to {}", path.display())),
                    Err(e) => CardState::Failed(format!("Could not load it: {e}")),
                };
                this.set_state(&clip.id, state, cx);
            },
            cx,
        );
    }

    fn copy_photo(&mut self, id: &str, bytes: Vec<u8>, cx: &mut Context<Self>) {
        let id = id.to_string();
        // Converting a large photo takes a while and must not freeze the window.
        let work = async move { tokio::task::spawn_blocking(move || clips::to_png(&bytes)).await? };
        self.run(
            work,
            move |this, result, cx| {
                let state = match result {
                    Ok(png) if copy_png(&png, cx) => CardState::Done("Copied".into()),
                    Ok(_) => CardState::Done("Copied. If pasting fails, install wl-clipboard".into()),
                    Err(e) => CardState::Failed(format!("Could not copy it: {e}")),
                };
                this.set_state(&id, state, cx);
            },
            cx,
        );
    }

    fn add(&mut self, items: Vec<NewClip>, typed: bool, cx: &mut Context<Self>) {
        if items.is_empty() {
            return;
        }
        if self.adding.is_some() {
            discard_temp(&items);
            self.note = "Still adding the last one. Try again when it is done.".into();
            cx.notify();
            return;
        }
        let api = match self.shared.read(cx).api_client() {
            Ok(api) => api,
            Err(e) => {
                discard_temp(&items);
                self.note = e.to_string();
                cx.notify();
                return;
            }
        };
        self.adding = Some("Saving…".into());
        self.note = String::new();
        cx.notify();
        let (tx, mut rx) = mpsc::unbounded::<String>();
        cx.spawn(async move |this, cx| {
            while let Some(status) = rx.next().await {
                let _ = this.update(cx, |this, cx| {
                    if this.adding.is_some() {
                        this.adding = Some(status);
                        cx.notify();
                    }
                });
            }
        })
        .detach();
        let work = async move {
            // One bad file must not stop the others.
            let mut failed = Vec::new();
            for item in items {
                match item {
                    NewClip::Text(text) => {
                        if let Err(e) = api.add_clip_text(&text).await {
                            failed.push(e.to_string());
                        }
                    }
                    NewClip::File { path, is_temp } => {
                        if let Err(e) = clips::upload(&api, &path, |s| drop(tx.unbounded_send(s))).await {
                            let name = path.file_name().unwrap_or_default().to_string_lossy();
                            failed.push(format!("{name}: {e:#}"));
                        }
                        if is_temp {
                            cleanup_temp_file(Some(&path));
                            let _ = path.parent().map(std::fs::remove_dir);
                        }
                    }
                }
            }
            if failed.is_empty() { Ok(()) } else { Err(anyhow::anyhow!(failed.join(" · "))) }
        };
        self.run(
            work,
            move |this, result, cx| {
                this.adding = None;
                this.clear_input = typed && result.is_ok();
                this.refresh(cx);
                if let Err(e) = result {
                    this.note = format!("Not added: {e:#}");
                }
            },
            cx,
        );
    }

    pub fn paste(&mut self, cx: &mut Context<Self>) {
        let mut items = Vec::new();
        for entry in cx.read_from_clipboard().map(|i| i.into_entries().collect::<Vec<_>>()).unwrap_or_default() {
            match entry {
                ClipboardEntry::String(s) if copied_files(s.text()).is_some() => {
                    items.extend(files(&copied_files(s.text()).unwrap_or_default()));
                }
                ClipboardEntry::String(s) if !s.text().trim().is_empty() => items.push(NewClip::Text(s.text().clone())),
                ClipboardEntry::Image(image) => {
                    let dir = temp_media_dir().join(format!("paste-{}", unique_stamp()));
                    let path = dir.join(format!("Pasted image.{}", image.format.extension()));
                    if std::fs::create_dir_all(&dir).and_then(|()| std::fs::write(&path, image.bytes())).is_ok() {
                        items.push(NewClip::File { path, is_temp: true });
                    }
                }
                ClipboardEntry::ExternalPaths(paths) => items.extend(files(paths.paths())),
                _ => {}
            }
        }
        // Copied files often come with their path as text too.
        if items.iter().any(|i| matches!(i, NewClip::File { .. })) {
            items.retain(|i| matches!(i, NewClip::File { .. }));
        }
        if items.is_empty() {
            self.note = "The clipboard is empty, or holds something that cannot be added.".into();
            cx.notify();
        }
        self.add(items, false, cx);
    }

    fn choose_files(&mut self, cx: &mut Context<Self>) {
        let rx = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: true, prompt: None });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = rx.await {
                let _ = this.update(cx, |this, cx| this.add(files(&paths), false, cx));
            }
        })
        .detach();
    }

    fn remove(&mut self, id: String, cx: &mut Context<Self>) {
        let Ok(api) = self.shared.read(cx).api_client() else { return };
        self.clips.retain(|c| c.id != id);
        self.photos.remove(&id);
        self.note.clear();
        cx.notify();
        let work = async move { api.delete_item(&id).await };
        self.run(
            work,
            |this, result, cx| {
                if result.is_err() {
                    this.refresh(cx);
                    this.note = "Could not remove it. Try again.".into();
                }
            },
            cx,
        );
    }

    fn open_menu(&mut self, clip: ClipDto, cx: &mut Context<Self>) {
        self.press = None;
        if !self.editing {
            self.menu = Some(Menu { clip, short_url: None, note: String::new(), busy: false });
            cx.notify();
        }
    }

    /// Adds a separate copy to the shared items. The clipboard entry stays private.
    fn share_copy(&mut self, cx: &mut Context<Self>) {
        let Ok(api) = self.shared.read(cx).api_client() else { return };
        let Some(menu) = self.menu.as_mut().filter(|m| !m.busy) else { return };
        menu.busy = true;
        menu.note = "Working…".into();
        cx.notify();
        let clip = menu.clip.clone();
        let id = clip.id.clone();
        let work = async move {
            match (kind_of(&clip), &clip.text) {
                (Icon::Link, Some(url)) => api.create_link(url.trim(), 24).await,
                (_, Some(text)) => api.create_text(text, 24).await,
                _ => api.share_clip_file(&clip.id).await,
            }
        };
        self.run(
            work,
            move |this, result, cx| {
                let Some(menu) = this.menu.as_mut().filter(|m| m.clip.id == id) else { return };
                menu.busy = false;
                match result {
                    Ok(link) => {
                        cx.write_to_clipboard(ClipboardItem::new_string(link.short_url.clone()));
                        menu.note = "Copied. It is in the Shared tab for 24 hours.".into();
                        menu.short_url = Some(link.short_url);
                    }
                    Err(e) => menu.note = format!("Could not share it: {e}"),
                }
            },
            cx,
        );
    }

    fn mouse_down(&mut self, clip: ClipDto, at: Point<Pixels>, cx: &mut Context<Self>) {
        if self.editing {
            self.drag = Some((clip.id, at.x, px(0.)));
            return;
        }
        self.counter += 1;
        let turn = self.counter;
        self.press = Some((turn, clip.id.clone(), at));
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(500)).await;
            let _ = this.update(cx, |this, cx| {
                if this.press.as_ref().is_some_and(|p| p.0 == turn) {
                    this.open_menu(clip, cx);
                }
            });
        })
        .detach();
    }

    fn mouse_move(&mut self, at: Point<Pixels>, cx: &mut Context<Self>) {
        if let Some((_, start, dx)) = self.drag.as_mut() {
            *dx = at.x - *start;
            cx.notify();
        }
        if self.press.as_ref().is_some_and(|p| (at.x - p.2.x).abs() > px(10.) || (at.y - p.2.y).abs() > px(10.)) {
            self.press = None;
        }
    }

    fn mouse_up(&mut self, cx: &mut Context<Self>) {
        if let Some((id, _, dx)) = self.drag.take() {
            if dx.abs() > px(120.) {
                self.remove(id, cx);
            }
            cx.notify();
        }
        if let Some((_, id, _)) = self.press.take()
            && let Some(clip) = self.clips.iter().find(|c| c.id == id).cloned()
        {
            self.use_clip(clip, cx);
        }
    }

    fn render_card(&mut self, clip: ClipDto, p: &Palette, cx: &mut Context<Self>) -> AnyElement {
        let picture = match self.photos.get(&clip.id) {
            Some((_, photo)) => img(photo.clone()).w(px(48.)).h(px(48.)).rounded_md().object_fit(ObjectFit::Cover),
            None => img(self.icon(kind_of(&clip))).w(px(48.)).h(px(39.)),
        };
        let left = format_countdown(clip.expires_at - chrono::Utc::now().timestamp_millis()).0;
        let mut info = match clip.size.filter(|_| clip.text.is_none()) {
            Some(size) => format!("{} · {left}", format_bytes(size)),
            None => left,
        };
        let (mut bg, mut border, mut level, mut wiggle) = (p.card, p.border, None, None);
        match self.states.get(&clip.id) {
            Some((_, CardState::Loading(l))) => level = Some(*l),
            Some((turn, CardState::Done(text))) => {
                (bg, border, wiggle) = (p.card.blend(p.success.opacity(0.3)), p.success, Some(*turn));
                info = text.clone();
            }
            Some((turn, CardState::Failed(text))) => {
                (bg, border, wiggle) = (p.card.blend(p.danger.opacity(0.18)), p.danger, Some(*turn));
                info = text.clone();
            }
            None => {}
        }
        let dx = self.drag.as_ref().filter(|d| d.0 == clip.id).map(|d| d.2);
        let id = clip.id.clone();
        let (for_menu, for_press, for_remove) = (clip.clone(), clip.clone(), clip.id.clone());
        let card = div()
            .id(SharedString::from(format!("clip-{id}")))
            .debug_selector(|| format!("clip-{id}"))
            .relative()
            .overflow_hidden()
            .flex()
            .items_center()
            .gap_3()
            .p_3()
            .bg(bg)
            .border_1()
            .border_color(border)
            .rounded_lg()
            .cursor_pointer()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, e: &MouseDownEvent, _, cx| this.mouse_down(for_press.clone(), e.position, cx)),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, _: &MouseDownEvent, _, cx| this.open_menu(for_menu.clone(), cx)),
            )
            .when_some(level, |this, level| this.child(water(&id, level)))
            .child(picture)
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_w_0()
                    .child(div().text_sm().line_clamp(3).child(title_of(&clip)))
                    .child(div().text_xs().text_color(p.muted).child(info)),
            )
            .when(self.editing, |this| {
                this.child(
                    div().on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation()).child(
                        Button::new(SharedString::from(format!("clip-del-{id}"))).danger().compact().label("Remove").on_click(
                            cx.listener(move |this, _, _, cx| this.remove(for_remove.clone(), cx)),
                        ),
                    ),
                )
            })
            .when_some(dx, |this, dx| this.left(dx));
        let card = match wiggle {
            Some(turn) => card
                .with_animation(
                    SharedString::from(format!("wiggle-{turn}")),
                    Animation::new(Duration::from_millis(450)),
                    |this, t| this.left(px((t * std::f32::consts::TAU * 3.).sin() * 5. * (1. - t))),
                )
                .into_any_element(),
            None => card.into_any_element(),
        };
        // Red shows behind a card that is being swiped away.
        div().rounded_lg().when(dx.is_some_and(|d| d.abs() > px(8.)), |this| this.bg(p.danger)).child(card).into_any_element()
    }

    fn render_menu(&mut self, p: &Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (trash, link) = (self.icon(Icon::Trash), self.icon(Icon::Link));
        let menu = self.menu.as_ref()?;
        let id = menu.clip.id.clone();
        let big = |name: &'static str, icon: Arc<Image>, label: &'static str| {
            div()
                .id(name)
                .flex()
                .items_center()
                .gap_4()
                .p_4()
                .border_1()
                .border_color(p.border)
                .rounded_lg()
                .cursor_pointer()
                .hover(|s| s.bg(p.card_alt))
                .child(img(icon).w(px(52.)).h(px(42.)))
                .child(div().font_weight(FontWeight::SEMIBOLD).child(label))
        };
        Some(
            div()
                .absolute()
                .inset_0()
                .occlude()
                .bg(black().opacity(0.5))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    card_box(p)
                        .w(px(380.))
                        .flex()
                        .flex_col()
                        .gap_3()
                        .child(div().text_sm().line_clamp(2).child(title_of(&menu.clip)))
                        .child(big("clip-menu-remove", trash, "Remove").on_click(cx.listener(move |this, _, _, cx| {
                            this.menu = None;
                            this.remove(id.clone(), cx);
                        })))
                        .when(menu.short_url.is_none(), |this| {
                            this.child(
                                big("clip-menu-link", link, "Share with a short URL")
                                    .on_click(cx.listener(|this, _, _, cx| this.share_copy(cx))),
                            )
                        })
                        .when_some(menu.short_url.clone(), |this, url| this.child(div().text_sm().child(url)))
                        .when(!menu.note.is_empty(), |this| {
                            this.child(div().text_xs().text_color(p.muted).child(menu.note.clone()))
                        })
                        .child(Button::new("clip-menu-close").ghost().label("Close").on_click(cx.listener(|this, _, _, cx| {
                            this.dismiss_overlay(cx);
                        }))),
                )
                .into_any_element(),
        )
    }
}

/// A pasted picture is written to disk before the upload.
fn discard_temp(items: &[NewClip]) {
    for item in items {
        if let NewClip::File { path, is_temp: true } = item {
            cleanup_temp_file(Some(path));
            let _ = path.parent().map(std::fs::remove_dir);
        }
    }
}

/// On Wayland, files copied in a file manager arrive as text: one path or file:// URI per line.
fn copied_files(text: &str) -> Option<Vec<PathBuf>> {
    let paths: Option<Vec<PathBuf>> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            let path = match line.strip_prefix("file://") {
                Some(uri) => PathBuf::from(percent_decode_str(uri).decode_utf8_lossy().as_ref()),
                None => PathBuf::from(line),
            };
            (path.is_absolute() && path.is_file()).then_some(path)
        })
        .collect();
    paths.filter(|p| !p.is_empty())
}

/// The text box only takes text, so pictures and files go straight to the list.
fn is_file_paste(item: &ClipboardItem) -> bool {
    match item.text().filter(|text| !text.is_empty()) {
        Some(text) => copied_files(&text).is_some(),
        None => !item.entries().is_empty(),
    }
}

fn files(paths: &[PathBuf]) -> Vec<NewClip> {
    paths.iter().filter(|p| p.is_file()).map(|p| NewClip::File { path: p.clone(), is_temp: false }).collect()
}

/// Water that rises in the card as a file loads, with a sine and a cosine wave as its surface.
fn water(id: &str, level: f32) -> impl IntoElement {
    div().absolute().inset_0().with_animation(
        SharedString::from(format!("water-{id}")),
        Animation::new(Duration::from_millis(2400)).repeat(),
        move |this, t| {
            let turn = t * std::f32::consts::TAU;
            this.child(
                canvas(
                    |_, _, _| (),
                    move |area, _, window, _| {
                        // Whole turns, so that the loop has no visible jump.
                        wave(area, level, rgb(0xffb866).into(), std::f32::consts::FRAC_PI_2 - turn, window);
                        wave(area, level, rgb(0xff8a1f).into(), turn * 2., window);
                    },
                )
                .size_full(),
            )
        },
    )
}

fn wave(area: Bounds<Pixels>, level: f32, color: Hsla, phase: f32, window: &mut Window) {
    let (width, height) = (f32::from(area.size.width), f32::from(area.size.height));
    let surface = |x: f32| {
        let y = height * (1. - level) - 5. * (x / 96. * std::f32::consts::TAU + phase).sin();
        area.origin + point(px(x), px(y.clamp(0., height)))
    };
    let mut path = PathBuilder::fill();
    path.move_to(area.bottom_left());
    let mut x = 0.;
    while x < width {
        path.line_to(surface(x));
        x += 4.;
    }
    path.line_to(surface(width));
    path.line_to(area.bottom_right());
    path.close();
    if let Ok(path) = path.build() {
        window.paint_path(path, color.opacity(0.5));
    }
}

impl Render for ClipTab {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if std::mem::take(&mut self.clear_input) {
            self.input.update(cx, |state, cx| state.set_value("", window, cx));
        }
        let p = Palette::from_cx(cx);
        let (cloud, plus) = (self.icon(Icon::Clipboard), self.icon(Icon::Add));
        let cards: Vec<_> = self.clips.clone().into_iter().map(|c| self.render_card(c, &p, cx)).collect();
        let empty = cards.is_empty() && self.note.is_empty();
        let busy = self.adding.is_some();
        let menu = self.render_menu(&p, cx);
        let hint = if self.editing { "Swipe an entry sideways to remove it." } else { "Click to copy or save. Hold or right-click for more." };
        div()
            .relative()
            .size_full()
            .child(
                div().id("clip-tab-scroll").size_full().overflow_y_scrollbar().child(
                    div()
                        .id("clip-tab")
                        .flex()
                        .flex_col()
                        .gap_4()
                        .p_5()
                        .on_mouse_move(cx.listener(|this, e: &MouseMoveEvent, _, cx| this.mouse_move(e.position, cx)))
                        .on_mouse_up(MouseButton::Left, cx.listener(|this, _: &MouseUpEvent, _, cx| this.mouse_up(cx)))
                        .on_mouse_up_out(
                            MouseButton::Left,
                            cx.listener(|this, _: &MouseUpEvent, _, cx| {
                                this.press = None;
                                this.mouse_up(cx);
                            }),
                        )
                        .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| this.add(files(paths.paths()), false, cx)))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_3()
                                .child(img(cloud).w(px(64.)).h(px(52.)))
                                .child(
                                    div()
                                        .flex_1()
                                        .child(div().text_sm().child("Your private vault"))
                                        .child(div().text_xs().text_color(p.muted).child(hint)),
                                )
                                .child(
                                    Button::new("clip-edit")
                                        .outline()
                                        .label(if self.editing { "Done" } else { "Edit" })
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.editing = !this.editing;
                                            cx.notify();
                                        })),
                                ),
                        )
                        .child(
                            card_box(&p)
                                .flex()
                                .flex_col()
                                .gap_3()
                                .child(Textarea::new(&self.input).on_paste({
                                    let tab = cx.entity();
                                    move |item, _, cx| {
                                        let is_file = is_file_paste(item);
                                        if is_file {
                                            tab.update(cx, |tab, cx| tab.paste(cx));
                                        }
                                        is_file
                                    }
                                }))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(img(plus).w(px(36.)).h(px(29.)))
                                        .child(Button::new("clip-add").primary().label("Add").disabled(busy).on_click(cx.listener(
                                            |this, _, _, cx| {
                                                let text = this.input.read(cx).value().to_string();
                                                if !text.trim().is_empty() {
                                                    this.add(vec![NewClip::Text(text)], true, cx);
                                                }
                                            },
                                        )))
                                        .child(
                                            Button::new("clip-paste")
                                                .outline()
                                                .label("Take latest clipboard entry")
                                                .disabled(busy)
                                                .on_click(cx.listener(|this, _, _, cx| this.paste(cx))),
                                        )
                                        .child(
                                            Button::new("clip-files")
                                                .outline()
                                                .label("Choose files")
                                                .disabled(busy)
                                                .on_click(cx.listener(|this, _, _, cx| this.choose_files(cx))),
                                        ),
                                )
                                .when_some(self.adding.clone(), |this, status| {
                                    this.child(div().text_xs().text_color(p.muted).child(status))
                                }),
                        )
                        .when(!self.note.is_empty(), |this| {
                            this.child(div().text_sm().text_color(p.warn).child(self.note.clone()))
                        })
                        .when(empty, |this| this.child(div().text_sm().text_color(p.muted).child("Nothing here yet")))
                        .children(cards),
                ),
            )
            .children(menu)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppConfig;
    use crate::media::FfmpegTools;
    // gpui_kit::* also exports a `test` macro, which would expand forever.
    use core::prelude::v1::test;

    fn clip(id: &str, text: Option<&str>, mime: Option<&str>) -> ClipDto {
        ClipDto {
            id: id.into(),
            text: text.map(Into::into),
            filename: mime.map(|_| "report.pdf".into()),
            mime: mime.map(Into::into),
            size: Some(9_000_000),
            expires_at: chrono::Utc::now().timestamp_millis() + 3_600_000,
        }
    }

    #[test]
    fn copied_files_are_told_apart_from_text() {
        let dir = std::env::temp_dir().join(format!("cfshare-copied-{}", unique_stamp()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("my report.pdf");
        std::fs::write(&file, "x").unwrap();
        let path = file.display().to_string();
        let uri = format!("file://{}", path.replace(' ', "%20"));
        assert_eq!(copied_files(&format!("{path}\r\n{uri}\n")), Some(vec![file.clone(), file.clone()]));
        for text in ["", "buy milk", "/no/such/file", &format!("see\n{path}"), &dir.display().to_string()] {
            assert_eq!(copied_files(text), None, "{text}");
        }
        assert!(is_file_paste(&ClipboardItem::new_string(uri)));
        assert!(!is_file_paste(&ClipboardItem::new_string("a\nb".into())));
        assert!(!is_file_paste(&ClipboardItem::new_string(" \n".into())));

        let image = dir.join("paste-1").join("Pasted image.png");
        std::fs::create_dir_all(image.parent().unwrap()).unwrap();
        std::fs::write(&image, "x").unwrap();
        discard_temp(&[NewClip::File { path: image.clone(), is_temp: true }, NewClip::File { path: file.clone(), is_temp: false }]);
        assert!(!image.parent().unwrap().exists() && file.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[gpui_kit::test]
    async fn click_copies_hold_opens_the_menu_and_a_swipe_removes(cx: &mut TestAppContext) {
        cx.executor().allow_parking();
        cx.update(gpui_kit::init);
        let shared = cx.new(|_| SharedState {
            // Nothing listens there, so no request leaves this PC.
            config: AppConfig { worker_url: "http://127.0.0.1:1".into(), ..Default::default() },
            api_token: Some("t".into()),
            cf_api_token: None,
            keyring_error: None,
            ffmpeg: FfmpegTools::detect(),
            server_ok: None,
        });
        let (tab, cx) = cx.add_window_view(|window, cx| ClipTab::new(shared, window, cx));
        tab.update(cx, |tab, cx| {
            tab.clips = vec![
                clip("note", Some("buy milk"), None),
                clip("file", None, Some("application/pdf")),
                clip("link", Some("https://example.com/"), None),
            ];
            tab.set_state("file", CardState::Loading(0.5), cx);
        });
        cx.run_until_parked();

        let at = cx.debug_bounds("clip-note").unwrap().center();
        cx.simulate_click(at, Modifiers::none());
        assert_eq!(cx.read_from_clipboard().and_then(|i| i.text()).as_deref(), Some("buy milk"));
        tab.read_with(cx, |tab, _| assert!(matches!(tab.states["note"].1, CardState::Done(_))));

        cx.write_to_clipboard(ClipboardItem::new_string("untouched".into()));
        cx.simulate_mouse_down(at, MouseButton::Left, Modifiers::none());
        cx.executor().advance_clock(Duration::from_millis(600));
        cx.run_until_parked();
        cx.simulate_mouse_up(at, MouseButton::Left, Modifiers::none());
        tab.update(cx, |tab, cx| {
            assert_eq!(tab.menu.as_ref().unwrap().clip.id, "note");
            assert!(tab.dismiss_overlay(cx));
            tab.editing = true;
            cx.notify();
        });
        assert_eq!(cx.read_from_clipboard().and_then(|i| i.text()).as_deref(), Some("untouched"));
        cx.run_until_parked();

        // A picture pasted into the text box is added; text stays in the box.
        cx.update(|window, cx| tab.read(cx).input.clone().update(cx, |state, cx| state.focus(window, cx)));
        cx.run_until_parked();
        cx.update(|_, cx| tab.update(cx, |tab, _| tab.adding = Some("busy".into())));
        cx.write_to_clipboard(ClipboardItem::new_string("a\nb".into()));
        cx.dispatch_action(gpui_kit::component::input::Paste);
        tab.read_with(cx, |tab, cx| {
            assert_eq!(tab.input.read(cx).value().to_string(), "a\nb");
            assert!(tab.note.is_empty());
        });
        cx.write_to_clipboard(ClipboardItem::new_image(&Image::from_bytes(ImageFormat::Png, vec![1])));
        cx.dispatch_action(gpui_kit::component::input::Paste);
        tab.update(cx, |tab, _| {
            assert!(tab.note.starts_with("Still adding"), "the picture reached the list");
            tab.adding = None;
        });

        // Line breaks must survive the text box.
        cx.update(|window, cx| {
            let input = tab.read(cx).input.clone();
            input.update(cx, |state, cx| state.set_value("a\nb", window, cx));
            assert_eq!(input.read(cx).value().to_string(), "a\nb");
        });

        let mut swipe = |distance: f32| {
            let from = cx.debug_bounds("clip-note").unwrap().center();
            let to = from + point(px(distance), px(0.));
            cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::none());
            cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::none());
            cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::none());
            tab.read_with(cx, |tab, _| tab.clips.iter().any(|c| c.id == "note"))
        };
        assert!(swipe(60.), "a short swipe keeps the entry");
        assert!(!swipe(-200.), "a long swipe removes it");
    }
}
