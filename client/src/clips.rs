//! The private clipboard: cleans files on this PC, then uploads them where only the owner can read them.

use crate::api::{ApiClient, CompletedPart};
use crate::classify::is_allowed_video_path;
use crate::media::{cleanup_temp_file, prepare_video_for_upload, probe_video, temp_media_dir, unique_stamp};
use anyhow::{Context, Result};
use image::{DynamicImage, ImageDecoder as _, ImageFormat, ImageReader};
use std::io::{Cursor, Write as _};
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt as _;

struct CleanFile {
    path: PathBuf,
    name: String,
    mime: &'static str,
    /// False when the Worker still has to check or clean the file.
    stripped: bool,
    is_temp: bool,
}

/// Decodes the photo and turns it upright, because the rotation is part of the removed metadata.
fn decode_upright(path: &Path) -> Result<DynamicImage> {
    let mut decoder = ImageReader::open(path)?.with_guessed_format()?.into_decoder()?;
    let orientation = decoder.orientation()?;
    let mut photo = DynamicImage::from_decoder(decoder)?;
    photo.apply_orientation(orientation);
    Ok(photo)
}

/// Any supported picture as PNG, the format that every clipboard accepts.
pub fn to_png(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    image::load_from_memory(bytes)?.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)?;
    Ok(out)
}

fn redraw_photo(path: &Path, format: ImageFormat) -> Result<(PathBuf, &'static str)> {
    let photo = decode_upright(path).context("This photo could not be read")?;
    std::fs::create_dir_all(temp_media_dir())?;
    let out = temp_media_dir().join(format!("photo-{}", unique_stamp()));
    let mut file = std::io::BufWriter::new(std::fs::File::create(&out)?);
    let mime = if format == ImageFormat::Jpeg {
        photo.write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(&mut file, 90))?;
        "image/jpeg"
    } else {
        photo.write_to(&mut file, ImageFormat::Png)?;
        "image/png"
    };
    file.flush()?;
    Ok((out, mime))
}

async fn clean(path: &Path) -> Result<CleanFile> {
    let name = path.file_name().context("Not a file")?.to_string_lossy().into_owned();
    let renamed = |ext: &str| Path::new(&name).with_extension(ext).to_string_lossy().into_owned();

    // The content decides, because a photo can have a wrong extension or none.
    let format = ImageReader::open(path)?.with_guessed_format()?.format();
    if let Some(format @ (ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP)) = format {
        let src = path.to_path_buf();
        let (path, mime) = tokio::task::spawn_blocking(move || redraw_photo(&src, format)).await??;
        let name = renamed(if mime == "image/jpeg" { "jpg" } else { "png" });
        return Ok(CleanFile { path, name, mime, stripped: true, is_temp: true });
    }
    if is_allowed_video_path(path) {
        let probe = probe_video(path).await?;
        let video = prepare_video_for_upload(path, &probe, false, None, None, None).await?;
        let ext = video.upload_path.extension().and_then(|e| e.to_str()).unwrap_or("mp4");
        let name = renamed(ext);
        return Ok(CleanFile { path: video.upload_path, name, mime: "video/mp4", stripped: true, is_temp: video.is_temp });
    }
    let mime = match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        _ if format == Some(ImageFormat::Gif) => "image/gif",
        Some("pdf") => "application/pdf",
        Some("txt") => "text/plain",
        Some("zip") => "application/zip",
        _ => "application/octet-stream",
    };
    // The Worker trusts the ending, and would take a GIF called .jpg for a photo.
    let name = if mime == "image/gif" { renamed("gif") } else { name };
    Ok(CleanFile { path: path.to_path_buf(), name, mime, stripped: false, is_temp: false })
}

pub async fn upload(api: &ApiClient, path: &Path, on_status: impl Fn(String)) -> Result<()> {
    on_status("Preparing…".into());
    let file = clean(path).await?;
    let result = send(api, &file, on_status).await;
    if file.is_temp {
        cleanup_temp_file(Some(&file.path));
    }
    result
}

async fn send(api: &ApiClient, file: &CleanFile, on_status: impl Fn(String)) -> Result<()> {
    let size = tokio::fs::metadata(&file.path).await?.len();
    // A Worker without the clipboard would ignore `private` and make a public link.
    api.list_clips().await.context("Redeploy the Worker first, in Settings")?;
    let job = api.init_clip(&file.name, size, file.mime).await?;
    let result = async {
        let mut reader = tokio::fs::File::open(&file.path).await?;
        let mut parts = Vec::new();
        let mut sent = 0;
        while sent < size {
            on_status(format!("Uploading {}%", sent * 100 / size));
            let mut buf = vec![0; (size - sent).min(job.part_size) as usize];
            reader.read_exact(&mut buf).await?;
            sent += buf.len() as u64;
            let bytes = bytes::Bytes::from(buf);
            let number = parts.len() as u32 + 1;
            let mut attempt = 0;
            let part = loop {
                attempt += 1;
                match api.upload_part(&job.id, number, bytes.clone()).await {
                    Ok(part) => break part,
                    Err(e) if attempt == 3 => return Err(e),
                    Err(_) => tokio::time::sleep(std::time::Duration::from_secs(attempt)).await,
                }
            };
            parts.push(CompletedPart { part_number: part.part_number, etag: part.etag });
        }
        api.complete_upload(&job.id, parts, file.stripped).await
    }
    .await;
    match result {
        Ok(done) if done.processing => {
            on_status("Removing location and camera details…".into());
            api.wait_for_download(&job.id, |_| {}).await.map(|_| ())
        }
        Ok(_) => Ok(()),
        Err(e) => {
            let _ = api.abort_video_upload(&job.id).await;
            Err(e)
        }
    }
}

/// Saves a clipboard file in `dir` without replacing a file that is already there.
pub async fn save_to(api: &ApiClient, id: &str, filename: &str, dir: &Path, on_chunk: impl Fn(u64)) -> Result<PathBuf> {
    let partial = dir.join(format!(".cfshare-{id}.part"));
    let result = async {
        let mut file = std::fs::File::create(&partial)?;
        api.fetch_clip(id, |chunk| {
            on_chunk(chunk.len() as u64);
            Ok(file.write_all(chunk)?)
        })
        .await?;
        let target = free_path(dir, filename);
        std::fs::rename(&partial, &target)?;
        Ok(target)
    }
    .await;
    if result.is_err() {
        cleanup_temp_file(Some(&partial));
    }
    result
}

fn free_path(dir: &Path, filename: &str) -> PathBuf {
    // Only the last part of the name counts, so a name can never leave `dir`.
    let name = Path::new(filename).file_name().map(PathBuf::from).unwrap_or_else(|| "file".into());
    let stem = name.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let ext = name.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    std::iter::once(dir.join(&name))
        .chain((1..).map(|n| dir.join(format!("{stem} ({n}){ext}"))))
        .find(|p| !p.exists())
        .expect("endless names")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn photos_lose_their_metadata_but_keep_their_rotation() {
        let dir = temp_media_dir().join(format!("test-{}", unique_stamp()));
        std::fs::create_dir_all(&dir).unwrap();
        // No extension: the content must be enough to recognise the photo.
        let path = dir.join("photo");
        let mut jpeg = Vec::new();
        DynamicImage::new_rgb8(40, 20).write_to(&mut Cursor::new(&mut jpeg), ImageFormat::Jpeg).unwrap();
        // EXIF with orientation 6 (rotate 90 degrees) and a marker standing in for private details.
        let mut exif = b"Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0".to_vec();
        exif.extend(b"SECRET");
        let mut tagged = jpeg[..2].to_vec();
        tagged.extend([0xff, 0xe1]);
        tagged.extend(((exif.len() + 2) as u16).to_be_bytes());
        tagged.extend(exif);
        tagged.extend(&jpeg[2..]);
        std::fs::write(&path, tagged).unwrap();

        let cleaned = clean(&path).await.unwrap();
        let bytes = std::fs::read(&cleaned.path).unwrap();
        assert!(cleaned.stripped);
        assert_eq!((cleaned.name.as_str(), cleaned.mime), ("photo.jpg", "image/jpeg"));
        assert!(!bytes.windows(6).any(|w| w == b"SECRET"));
        let photo = image::load_from_memory(&bytes).unwrap();
        assert_eq!((photo.width(), photo.height()), (20, 40));
        cleanup_temp_file(Some(&cleaned.path));

        let pdf = dir.join("a.pdf");
        std::fs::write(&pdf, "x").unwrap();
        let cleaned = clean(&pdf).await.unwrap();
        assert_eq!((cleaned.mime, cleaned.stripped, cleaned.is_temp), ("application/pdf", false, false));

        assert_eq!(free_path(&dir, "a.pdf"), dir.join("a (1).pdf"));
        assert_eq!(free_path(&dir, "../../b.pdf"), dir.join("b.pdf"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn an_old_worker_never_gets_the_file() {
        // Its only answer is a 404, so a second request would fail with another error.
        let url = crate::api::tests::serve(vec![(404, r#"{"error":"Not found"}"#)]);
        let path = temp_media_dir().join(format!("test-{}.txt", unique_stamp()));
        std::fs::create_dir_all(temp_media_dir()).unwrap();
        std::fs::write(&path, "private").unwrap();
        let err = upload(&ApiClient::new(&url, "t").unwrap(), &path, |_| {}).await.unwrap_err();
        std::fs::remove_file(&path).unwrap();
        assert!(format!("{err:#}").contains("404"), "{err:#}");
    }

    #[tokio::test]
    #[ignore = "requires local wrangler dev server and ffmpeg"]
    async fn integration_clipboard_against_local_wrangler() {
        let var = |k: &str| std::env::var(k).unwrap();
        let api = ApiClient::new(&var("CFSHARE_TEST_URL"), &var("CFSHARE_TEST_TOKEN")).unwrap();
        let dir = temp_media_dir().join(format!("test-{}", unique_stamp()));
        std::fs::create_dir_all(&dir).unwrap();
        let pdf = dir.join("report.pdf");
        std::fs::write(&pdf, vec![7u8; 3_000_000]).unwrap();
        for path in [&pdf, &PathBuf::from(var("CFSHARE_TEST_VIDEO"))] {
            upload(&api, path, |_| {}).await.unwrap();
        }
        api.add_clip_text("note").await.unwrap();

        let clips = api.list_clips().await.unwrap();
        assert_eq!(clips[0].text.as_deref(), Some("note"));
        assert_eq!(clips[1].mime.as_deref(), Some("video/mp4"));
        let saved = save_to(&api, &clips[1].id, "clip.mp4", &dir, |_| {}).await.unwrap();
        assert!(!std::fs::read(&saved).unwrap().windows(6).any(|w| w == b"SECRET"));
        let saved = save_to(&api, &clips[2].id, "report.pdf", &dir, |_| {}).await.unwrap();
        assert_eq!(saved, dir.join("report (1).pdf"));
        assert_eq!(std::fs::read(&saved).unwrap(), std::fs::read(&pdf).unwrap());

        let link = api.share_clip_file(&clips[2].id).await.unwrap();
        for clip in &clips[..3] {
            api.delete_item(&clip.id).await.unwrap();
        }
        assert!(api.list_items().await.unwrap().iter().any(|i| link.short_url.ends_with(&i.id)));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
