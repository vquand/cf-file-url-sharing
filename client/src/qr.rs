use anyhow::{Context, Result};
use gpui_kit::{App, ClipboardItem, Image, ImageFormat};
use crate::qr_art::{self, ArtCode};
use crate::qr_theme::{QrTheme, Rgb, THEMES};
use image::RgbImage;
use qrcode::bits::Bits;
use qrcode::{EcLevel, QrCode, Version};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Arc;

/// UTF-8 ECI designator (ISO/IEC 18004).
const ECI_UTF8: u32 = 26;

fn try_build(content: &str, v: i16, ec: EcLevel) -> Option<QrCode> {
    if content.is_ascii() {
        return QrCode::with_version(content.as_bytes(), Version::Normal(v), ec).ok();
    }
    let mut bits = Bits::new(Version::Normal(v));
    (bits.push_eci_designator(ECI_UTF8).is_ok()
        && bits.push_byte_data(content.as_bytes()).is_ok()
        && bits.push_terminator(ec).is_ok())
    .then(|| QrCode::with_bits(bits, ec).ok())
    .flatten()
}

/// Smallest QR (from `min_version` up) that holds `content`. Spare capacity is filled
/// with the standard pad codewords, which scanners ignore: the decoded text is unchanged.
/// Non-ASCII text is forced into byte mode with a UTF-8 ECI header. The default
/// optimizer may pick Kanji mode for UTF-8 CJK bytes that happen to fall in the
/// Shift-JIS ranges, which scanners then decode as mojibake.
fn build_qr(content: &str, min_version: i16) -> Result<QrCode> {
    (min_version.clamp(1, 40)..=40)
        .find_map(|v| try_build(content, v, EcLevel::M))
        .ok_or_else(|| {
            anyhow::anyhow!(
                "Text is too long for an offline QR code ({} bytes UTF-8, max about 2300; about 770 CJK characters). Use a short link instead.",
                content.len()
            )
        })
}

fn plain(code: QrCode) -> ArtCode {
    let w = code.width();
    ArtCode { width: w, modules: code.to_colors(), paint: vec![None; w * w], art_hit: 1.0, halo_hit: 1.0 }
}

/// Art themes: smallest version from the theme minimum whose solved pixel art is at
/// least 95% as drawn with 90% of its empty rings clear (best effort otherwise).
/// Classic, or text that fits no art version: a plain level-M code in the theme colors.
fn plan_qr(content: &str, theme: &QrTheme) -> Result<ArtCode> {
    if theme.art.is_empty() {
        return build_qr(content, theme.min_version).map(plain);
    }
    // Start where the solver's own encoding (byte mode) fits: the plain encoder may pick a
    // denser numeric/alphanumeric mode and a smaller version than the solver can use.
    let Some(first) = (theme.min_version.clamp(1, 40)..=40).find(|&v| qr_art::data_bytes(content, v, EcLevel::M).is_some())
    else {
        return build_qr(content, theme.min_version).map(plain);
    };
    let mut best: Option<ArtCode> = None;
    for v in first..=(first + 4).min(40) {
        let Some(art) = qr_art::build(content, theme, v) else { continue };
        let done = art.art_hit >= 0.95 && art.halo_hit >= 0.9;
        let score = |a: &ArtCode| a.art_hit + a.halo_hit;
        if best.as_ref().is_none_or(|b| score(&art) > score(b)) {
            best = Some(art);
        }
        if done {
            break;
        }
    }
    best.map_or_else(|| build_qr(content, theme.min_version).map(plain), Ok)
}

/// Plain black-on-white QR.
pub fn encode_qr_png(content: &str) -> Result<Vec<u8>> {
    encode_qr_png_themed(content, &THEMES[0])
}

pub fn encode_qr_png_themed(content: &str, theme: &QrTheme) -> Result<Vec<u8>> {
    let ArtCode { modules, width, paint, .. } = plan_qr(content, theme)?;
    let quiet = 4usize;
    let total_modules = width + quiet * 2;
    let scale = (640usize / total_modules).max(6);
    let img_px = (total_modules * scale) as u32;
    let mut img = RgbImage::from_pixel(img_px, img_px, image::Rgb(theme.bg));
    let mut fill = |x: usize, y: usize, color: Rgb, round: bool| {
        let (px0, py0) = (((x + quiet) * scale) as u32, ((y + quiet) * scale) as u32);
        let half = scale as f32 / 2.0;
        let r2 = (half * 0.94).powi(2); // chubby dots: nearly touching
        for dy in 0..scale as u32 {
            for dx in 0..scale as u32 {
                let (cx, cy) = (dx as f32 + 0.5 - half, dy as f32 + 0.5 - half);
                if !round || cx * cx + cy * cy <= r2 {
                    img.put_pixel(px0 + dx, py0 + dy, image::Rgb(color));
                }
            }
        }
    };
    // Finder patterns stay solid squares in the base color: they are what scanners lock onto.
    let near = |i: usize| i < 8;
    let far = |i: usize| i + 8 >= width;
    let is_finder = |x: usize, y: usize| (near(x) && near(y)) || (far(x) && near(y)) || (near(x) && far(y));
    for y in 0..width {
        for x in 0..width {
            let i = y * width + x;
            let round = theme.round_dots && !is_finder(x, y);
            // Alignment/timing modules keep the base color: scanners use them to correct perspective.
            let color = paint[i].or((modules[i] == qrcode::Color::Dark).then_some(theme.dark));
            if let Some(c) = color {
                fill(x, y, c, round);
            }
        }
    }

    let mut out = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut out);
    image::ImageEncoder::write_image(encoder, img.as_raw(), img_px, img_px, image::ExtendedColorType::Rgb8)
        .context("encoding QR PNG")?;
    Ok(out)
}

pub fn png_to_gpui_image(bytes: Vec<u8>) -> Arc<Image> {
    Arc::new(Image::from_bytes(ImageFormat::Png, bytes))
}

pub fn jpeg_to_gpui_image(bytes: Vec<u8>) -> Arc<Image> {
    Arc::new(Image::from_bytes(ImageFormat::Jpeg, bytes))
}

/// Copies a PNG to the GPUI clipboard and, if `wl-copy` is installed, to the Wayland clipboard.
/// Returns whether other apps can paste it.
pub fn copy_png(png_bytes: &[u8], cx: &mut App) -> bool {
    let img = Image::from_bytes(ImageFormat::Png, png_bytes.to_vec());
    cx.write_to_clipboard(ClipboardItem::new_image(&img));

    if let Ok(mut child) = Command::new("wl-copy")
        .arg("--type")
        .arg("image/png")
        .stdin(Stdio::piped())
        .spawn()
    {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(png_bytes);
        }
        child.wait().map(|s| s.success()).unwrap_or(false)
    } else {
        false
    }
}

/// Returns a user-facing status notice describing where the image was copied.
pub fn copy_qr_with_notice(png_bytes: &[u8], cx: &mut App) -> &'static str {
    if copy_png(png_bytes, cx) {
        "QR image copied to clipboard"
    } else {
        "Copied in-app (install wl-clipboard for system image paste)"
    }
}

pub fn save_qr_png_dialog(png_bytes: Vec<u8>, suggested_name: &str, cx: &mut App) {
    let home = dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    let rx = cx.prompt_for_new_path(&home, Some(suggested_name));
    cx.spawn(async move |_| {
        if let Ok(Ok(Some(path))) = rx.await {
            let _ = std::fs::write(path, png_bytes);
        }
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(png: &[u8]) -> String {
        let img = image::load_from_memory_with_format(png, image::ImageFormat::Png).unwrap().to_luma8();
        let mut prepared = rqrr::PreparedImage::prepare(img);
        let grids = prepared.detect_grids();
        assert_eq!(grids.len(), 1, "expected one QR grid");
        grids[0].decode().expect("QR decodes").1
    }

    fn luminance([r, g, b]: Rgb) -> f32 {
        let lin = |c: u8| {
            let c = c as f32 / 255.0;
            if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
        };
        0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }

    #[test]
    fn every_theme_decodes_back_to_exact_text() {
        let payloads = [
            "I love you".to_string(),
            "https://s.example.workers.dev/Ab3dE9xQ".to_string(),
            "你好，世界 こんにちは 안녕하세요 😀".to_string(),
            "line one\nline two".to_string(),
            "a".repeat(1200),
            "a".repeat(1500),
            "A".repeat(800), // alphanumeric: the plain encoder fits it in a smaller version
        ];
        for theme in THEMES {
            for text in &payloads {
                let png = encode_qr_png_themed(text, theme).unwrap();
                assert_eq!(&decode(&png), text, "theme {}", theme.name);
            }
        }
    }

    #[test]
    fn art_is_well_formed() {
        for theme in THEMES.iter().filter(|t| !t.art.is_empty()) {
            let w = theme.art[0].chars().count();
            assert!(theme.art.iter().all(|r| r.chars().count() == w), "{}: ragged rows", theme.name);
            let (h, c) = (theme.art.len(), theme.art[theme.art.len() / 2].chars().nth(w / 2));
            assert!(w % 2 == 1 && h % 2 == 1 && c == Some('A'), "{}: odd size, alignment square in the middle", theme.name);
            for ch in theme.art.iter().flat_map(|r| r.chars()) {
                assert!(" .A".contains(ch) || theme.palette.iter().any(|&(k, _)| k == ch), "{}: no color for {ch:?}", theme.name);
            }
        }
    }

    #[test]
    fn pixel_art_is_solved_into_valid_data() {
        for theme in THEMES.iter().filter(|t| !t.art.is_empty()) {
            for text in ["I love you", "你好，世界 こんにちは 안녕하세요"] {
                let art = plan_qr(text, theme).unwrap();
                assert!(art.art_hit >= 0.95, "{}: art {:.2}", theme.name, art.art_hit);
                assert!(art.halo_hit >= 0.9, "{}: empty rings {:.2}", theme.name, art.halo_hit);
                let v = (art.width as i16 - 17) / 4;
                assert!(v <= theme.min_version + 4, "{}: v{v}", theme.name);
            }
        }
    }

    #[test]
    fn short_text_is_padded_to_the_theme_minimum_size() {
        assert_eq!(build_qr("I love you", 1).unwrap().version(), Version::Normal(1));
        for theme in THEMES.iter().filter(|t| t.min_version > 1) {
            assert!((plan_qr("I love you", theme).unwrap().width as i16 - 17) / 4 >= theme.min_version, "{}", theme.name);
        }
    }

    #[test]
    fn theme_colors_keep_scanner_contrast() {
        for theme in THEMES {
            let darks: Vec<Rgb> = std::iter::once(theme.dark).chain(theme.palette.iter().map(|&(_, c)| c)).collect();
            for &d in &darks {
                let ratio = (luminance(theme.bg) + 0.05) / (luminance(d) + 0.05);
                // Saturated colors darkened to at least 4:1 so phone scanners still see them as dark.
                assert!(ratio >= 4.0, "theme {}: {d:?} on bg contrast {ratio:.2}", theme.name);
            }
        }
    }

    #[test]
    fn cjk_text_uses_utf8_eci_byte_mode_and_rejects_oversize() {
        let text = "你好，世界 こんにちは 안녕하세요";
        let code = build_qr(text, 1).unwrap();
        let mut bits = Bits::new(code.version());
        bits.push_eci_designator(ECI_UTF8).unwrap();
        bits.push_byte_data(text.as_bytes()).unwrap();
        bits.push_terminator(EcLevel::M).unwrap();
        let expected = QrCode::with_bits(bits, EcLevel::M).unwrap();
        assert_eq!(code.to_colors(), expected.to_colors());
        assert!(encode_qr_png(&"字".repeat(1000)).is_err());
    }
}
