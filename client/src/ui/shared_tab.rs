use crate::state::SharedState;
use crate::ui::theme::{Palette, card_box};
use gpui_kit::*;

pub struct SharedTab {
    shared: Entity<SharedState>,
}

impl SharedTab {
    pub fn new(shared: Entity<SharedState>, _window: &mut Window, _cx: &mut Context<Self>) -> Self {
        Self { shared }
    }

    pub fn refresh(&mut self, _cx: &mut Context<Self>) {}
}

impl Render for SharedTab {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = Palette::from_cx(cx);
        let count = self.shared.read(cx).items_cache.len();
        div().p_5().child(
            card_box(&p).child(format!("Shared tab (M5) — {count} cached items")),
        )
    }
}
