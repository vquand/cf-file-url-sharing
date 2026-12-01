use crate::state::SharedState;
use crate::ui::theme::{Palette, card_box};
use gpui_kit::*;

pub struct SettingsTab {
    shared: Entity<SharedState>,
}

impl SettingsTab {
    pub fn new(shared: Entity<SharedState>, _window: &mut Window, _cx: &mut Context<Self>) -> Self {
        Self { shared }
    }

    pub fn refresh_usage(&mut self, _force: bool, _cx: &mut Context<Self>) {}
}

impl Render for SettingsTab {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::from_cx(cx);
        let url = self.shared.read(cx).config.worker_url.clone();
        div().p_5().child(
            card_box(&p).child(format!("Settings tab (M6) — Worker URL: {url}")),
        )
    }
}
