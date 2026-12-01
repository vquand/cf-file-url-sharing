use anyhow::{Context, Result};
use gpui_kit::{App, ClipboardItem, Image, ImageFormat};
use image::{ImageBuffer, Luma};
use qrcode::QrCode;
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Arc;

pub fn encode_qr_png(content: &str) -> Result<Vec<u8>> {
    let code = QrCode::new(content.as_bytes()).context("encoding QR code")?;
    let modules = code.to_colors();
    let width = code.width();
    let quiet = 4usize;
    let total_modules = width + quiet * 2;
    let scale = (512usize / total_modules).max(4);
    let img_px = (total_modules * scale) as u32;

    let mut img = ImageBuffer::from_pixel(img_px, img_px, Luma([255u8]));
    for y in 0..width {
        for x in 0..width {
            if modules[y * width + x] == qrcode::Color::Dark {
                let px0 = ((x + quiet) * scale) as u32;
                let py0 = ((y + quiet) * scale) as u32;
                for dy in 0..scale as u32 {
                    for dx in 0..scale as u32 {
                        img.put_pixel(px0 + dx, py0 + dy, Luma([18u8]));
                    }
                }
            }
        }
    }

    let mut out = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut out);
    image::ImageEncoder::write_image(
        encoder,
        img.as_raw(),
        img_px,
        img_px,
        image::ExtendedColorType::L8,
    )
    .context("encoding QR PNG")?;
    Ok(out)
}

pub fn png_to_gpui_image(bytes: Vec<u8>) -> Arc<Image> {
    Arc::new(Image::from_bytes(ImageFormat::Png, bytes))
}

pub fn jpeg_to_gpui_image(bytes: Vec<u8>) -> Arc<Image> {
    Arc::new(Image::from_bytes(ImageFormat::Jpeg, bytes))
}

/// Copies QR PNG to GPUI clipboard and, if `wl-copy` is installed, to the Wayland clipboard.
/// Returns a user-facing status notice describing where the image was copied.
pub fn copy_qr_with_notice(png_bytes: &[u8], cx: &mut App) -> &'static str {
    let img = Image::from_bytes(ImageFormat::Png, png_bytes.to_vec());
    cx.write_to_clipboard(ClipboardItem::new_image(&img));

    let sys_ok = if let Ok(mut child) = Command::new("wl-copy")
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
    };

    if sys_ok {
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

    #[test]
    fn generates_valid_decodable_qr_png() {
        let png = encode_qr_png("https://s.example.workers.dev/Ab3dE9xQ").unwrap();
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
        let decoded = image::load_from_memory_with_format(&png, image::ImageFormat::Png).unwrap();
        assert!(decoded.width() >= 256);
        assert_eq!(decoded.width(), decoded.height());
    }
}
