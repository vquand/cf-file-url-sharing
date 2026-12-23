pub mod clip_tab;
pub mod settings_tab;
pub mod share_tab;
pub mod shared_tab;
pub mod theme;

use crate::state::SharedState;
use gpui_kit::component::{TitleBar, WindowExt as _};
use gpui_kit::component::tab::{Tab, TabBar};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use clip_tab::ClipTab;
use settings_tab::SettingsTab;
use share_tab::{AppNotify, PasteToShare, ShareTab};
use shared_tab::SharedTab;
use theme::{Palette, pill_badge};

actions!(cfshare, [CloseWindow]);

pub struct AppShell {
    shared: Entity<SharedState>,
    focus_handle: FocusHandle,
    active_tab: usize,
    share_tab: Entity<ShareTab>,
    shared_tab: Entity<SharedTab>,
    clip_tab: Entity<ClipTab>,
    settings_tab: Entity<SettingsTab>,
    _subs: Vec<Subscription>,
}

impl AppShell {
    pub fn new(
        shared: Entity<SharedState>,
        initial_arg: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus_handle = cx.focus_handle();
        let share_tab = cx.new(|cx| ShareTab::new(shared.clone(), window, cx));
        let shared_tab = cx.new(|cx| SharedTab::new(shared.clone(), window, cx));
        let clip_tab = cx.new(|cx| ClipTab::new(shared.clone(), window, cx));
        let settings_tab = cx.new(|cx| SettingsTab::new(shared.clone(), window, cx));

        if let Some(arg) = initial_arg {
            share_tab.update(cx, |tab, cx| tab.stage_external_input(&arg, window, cx));
        }
        share_tab.update(cx, |tab, cx| tab.focus_input(window, cx));

        let sub = cx.subscribe(&share_tab, |this, _, ev: &AppNotify, cx| {
            if matches!(ev, AppNotify::ShareSucceeded) {
                this.shared_tab.update(cx, |tab, cx| tab.refresh(cx));
            }
        });

        Self {
            shared,
            focus_handle,
            active_tab: 0,
            share_tab,
            shared_tab,
            clip_tab,
            settings_tab,
            _subs: vec![sub],
        }
    }

    pub fn open_external_arg(&mut self, arg: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.select_tab(0, window, cx);
        self.share_tab
            .update(cx, |tab, cx| tab.stage_external_input(arg, window, cx));
    }

    pub fn select_tab(&mut self, idx: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.active_tab = idx;
        self.shared_tab.update(cx, |t, _| t.set_active(idx == 1));
        self.clip_tab.update(cx, |t, cx| t.set_active(idx == 2, cx));
        if idx == 0 {
            self.share_tab.update(cx, |t, cx| t.focus_input(window, cx));
        } else if idx == 1 {
            self.shared_tab.update(cx, |t, cx| t.refresh(cx));
        } else if idx == 3 {
            self.settings_tab.update(cx, |t, cx| t.refresh_usage(false, cx));
        }
        cx.notify();
    }
}

impl Focusable for AppShell {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for AppShell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::from_cx(cx);
        let state = self.shared.read(cx);
        let configured = !state.config.worker_url.trim().is_empty() && state.api_token.is_some();
        let client_decorated = matches!(window.window_decorations(), Decorations::Client { .. });

        let status_pill = match state.server_ok {
            Some(true) => pill_badge("CONNECTED", p.success),
            Some(false) => pill_badge("UNREACHABLE", p.danger),
            None if configured => pill_badge("CONFIGURED", p.accent),
            None => pill_badge("SETUP NEEDED", p.warn),
        };

        let view_entity = cx.entity().clone();

        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(p.bg)
            .text_color(p.fg)
            .track_focus(&self.focus_handle)
            .on_action(cx.listener(|this, _: &CloseWindow, window, cx| {
                if window.has_active_dialog(cx) {
                    window.close_dialog(cx);
                    return;
                }
                if this.shared_tab.update(cx, |t, cx| t.dismiss_overlay(cx))
                    || this.clip_tab.update(cx, |t, cx| t.dismiss_overlay(cx))
                {
                    return;
                }
                if this.share_tab.read(cx).has_active_upload()
                    || this.clip_tab.read(cx).is_adding()
                    || this.settings_tab.read(cx).is_wizard_running()
                {
                    return;
                }
                window.remove_window();
            }))
            .when(self.active_tab == 0, |this| {
                this.key_context("ShareTab").on_action(cx.listener(
                    |this, _: &PasteToShare, window, cx| {
                        this.share_tab
                            .update(cx, |tab, cx| tab.handle_paste_action(window, cx));
                    },
                ))
            })
            .when(self.active_tab == 2, |this| {
                this.key_context("ClipTab").on_action(cx.listener(|this, _: &PasteToShare, _, cx| {
                    this.clip_tab.update(cx, |tab, cx| tab.paste(cx));
                }))
            })
            .when(client_decorated, |this| {
                this.child(
                    TitleBar::new().child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(div().w(px(8.)).h(px(8.)).rounded_full().bg(p.accent))
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(p.fg)
                                    .child("cfshare"),
                            ),
                    ),
                )
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_5()
                    .py_3()
                    .border_b_1()
                    .border_color(p.border)
                    .bg(p.card)
                    .when(!client_decorated, |this| {
                        this.child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2p5()
                                .child(div().w(px(10.)).h(px(10.)).rounded_full().bg(p.accent))
                                .child(
                                    div()
                                        .text_base()
                                        .font_weight(FontWeight::BOLD)
                                        .child("cfshare"),
                                ),
                        )
                    })
                    .child(
                        TabBar::new("main-tabs")
                            .segmented()
                            .selected_index(self.active_tab)
                            .child(Tab::new().label("Share"))
                            .child(Tab::new().label("Shared"))
                            .child(Tab::new().label("Clipboard"))
                            .child(Tab::new().label("Settings"))
                            .on_click(move |idx, window, cx| {
                                view_entity.update(cx, |this, cx| this.select_tab(*idx, window, cx));
                            }),
                    )
                    .child(status_pill),
            )
            .when_some(state.keyring_error.clone(), |this, kerr| {
                this.child(
                    div()
                        .px_5()
                        .py_2()
                        .bg(p.warn.opacity(0.14))
                        .border_b_1()
                        .border_color(p.warn.opacity(0.4))
                        .text_xs()
                        .text_color(p.warn)
                        .child(kerr),
                )
            })
            .child(div().flex_1().min_h_0().child(match self.active_tab {
                1 => self.shared_tab.clone().into_any_element(),
                2 => self.clip_tab.clone().into_any_element(),
                3 => self.settings_tab.clone().into_any_element(),
                _ => self.share_tab.clone().into_any_element(),
            }))
    }
}
