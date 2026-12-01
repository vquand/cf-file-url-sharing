pub mod settings_tab;
pub mod share_tab;
pub mod shared_tab;
pub mod theme;

use crate::state::SharedState;
use gpui_kit::component::tab::{Tab, TabBar};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use settings_tab::SettingsTab;
use share_tab::{AppNotify, ShareTab};
use shared_tab::SharedTab;
use theme::{Palette, pill_badge};

pub struct AppShell {
    shared: Entity<SharedState>,
    active_tab: usize,
    share_tab: Entity<ShareTab>,
    shared_tab: Entity<SharedTab>,
    settings_tab: Entity<SettingsTab>,
    _subs: Vec<Subscription>,
}

impl AppShell {
    pub fn new(shared: Entity<SharedState>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let share_tab = cx.new(|cx| ShareTab::new(shared.clone(), window, cx));
        let shared_tab = cx.new(|cx| SharedTab::new(shared.clone(), window, cx));
        let settings_tab = cx.new(|cx| SettingsTab::new(shared.clone(), window, cx));

        let sub = cx.subscribe(&share_tab, |this, _, ev: &AppNotify, cx| {
            if matches!(ev, AppNotify::ShareSucceeded) {
                this.shared_tab.update(cx, |tab, cx| tab.refresh(cx));
            }
        });

        Self {
            shared,
            active_tab: 0,
            share_tab,
            shared_tab,
            settings_tab,
            _subs: vec![sub],
        }
    }

    pub fn select_tab(&mut self, idx: usize, cx: &mut Context<Self>) {
        self.active_tab = idx;
        if idx == 1 {
            self.shared_tab.update(cx, |t, cx| t.refresh(cx));
        } else if idx == 2 {
            self.settings_tab.update(cx, |t, cx| t.refresh_usage(false, cx));
        }
        cx.notify();
    }
}

impl Render for AppShell {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::from_cx(cx);
        let state = self.shared.read(cx);
        let configured = !state.config.worker_url.trim().is_empty() && state.api_token.is_some();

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
                    .child(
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
                    .child(
                        TabBar::new("main-tabs")
                            .segmented()
                            .selected_index(self.active_tab)
                            .child(Tab::new().label("Share"))
                            .child(Tab::new().label("Shared"))
                            .child(Tab::new().label("Settings"))
                            .on_click(move |idx, _, cx| {
                                view_entity.update(cx, |this, cx| this.select_tab(*idx, cx));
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
                2 => self.settings_tab.clone().into_any_element(),
                _ => self.share_tab.clone().into_any_element(),
            }))
    }
}
