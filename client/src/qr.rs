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
/// Returns `true` if system-wide image copy (`wl-copy`) succeeded, `false` if only GPUI clipboard was used.
pub fn copy_qr_image_to_clipboard(png_bytes: &[u8], cx: &mut App) -> bool {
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
        return child.wait().map(|s| s.success()).unwrap_or(false);
    }
    false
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
