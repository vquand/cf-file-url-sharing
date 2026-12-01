use gpui_kit::component::{ActiveTheme as _, Theme};
use gpui_kit::*;

#[allow(dead_code)]
#[derive(Clone)]
pub struct Palette {
    pub bg: Hsla,
    pub card: Hsla,
    pub card_alt: Hsla,
    pub border: Hsla,
    pub fg: Hsla,
    pub muted: Hsla,
    pub accent: Hsla,
    pub success: Hsla,
    pub warn: Hsla,
    pub danger: Hsla,
}

impl Palette {
    pub fn from_cx(cx: &App) -> Self {
        let t = cx.theme();
        let accent = rgb(0x7c9cff).into();
        Self {
            bg: t.background,
            card: t.secondary,
            card_alt: t.muted,
            border: t.border,
            fg: t.foreground,
            muted: t.muted_foreground,
            accent,
            success: rgb(0x22c55e).into(),
            warn: rgb(0xf59e0b).into(),
            danger: rgb(0xef4444).into(),
        }
    }
}

pub fn apply_cfshare_theme(cx: &mut App) {
    let accent: Hsla = rgb(0x7c9cff).into();
    let accent_hover: Hsla = rgb(0x91adff).into();
    let accent_active: Hsla = rgb(0x6386f5).into();
    let dark_fg: Hsla = rgb(0x0b1020).into();
    let theme = Theme::global_mut(cx);
    theme.colors.primary = accent;
    theme.colors.primary_hover = accent_hover;
    theme.colors.primary_active = accent_active;
    theme.colors.primary_foreground = dark_fg;
    theme.colors.button_primary = accent;
    theme.colors.button_primary_hover = accent_hover;
    theme.colors.button_primary_active = accent_active;
    theme.colors.button_primary_foreground = dark_fg;
    theme.colors.ring = accent;
    theme.radius = px(10.);
    theme.radius_lg = px(14.);
}

pub fn card_box(p: &Palette) -> Div {
    div()
        .bg(p.card)
        .border_1()
        .border_color(p.border)
        .rounded_lg()
        .p_4()
}

pub fn pill_badge(label: impl Into<SharedString>, color: Hsla) -> Div {
    div()
        .px_2p5()
        .py_0p5()
        .rounded_full()
        .bg(color.opacity(0.16))
        .border_1()
        .border_color(color.opacity(0.38))
        .text_xs()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(color)
        .child(label.into())
}
