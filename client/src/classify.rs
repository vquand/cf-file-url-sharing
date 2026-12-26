use percent_encoding::percent_decode_str;
use std::path::{Path, PathBuf};
use url::Url;

pub const ALLOWED_VIDEO_EXTS: &[&str] = &["mp4", "mov", "webm", "mkv", "m4v"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StagedInput {
    Url(String),
    Video(PathBuf),
    Text(String),
}

/// YouTube, Facebook and TikTok links the Worker can fetch as a video; same hosts as `worker/src/lib/downloader.ts`.
pub fn is_downloadable_url(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else { return false };
    let Some(host) = parsed.host_str() else { return false };
    ["youtube.com", "youtu.be", "facebook.com", "fb.watch", "tiktok.com"]
        .iter()
        .any(|h| host.strip_suffix(h).is_some_and(|rest| rest.is_empty() || rest.ends_with('.')))
}

pub fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        _ => "video/mp4",
    }
}

pub fn is_allowed_video_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| {
            let lower = s.to_ascii_lowercase();
            ALLOWED_VIDEO_EXTS.contains(&lower.as_str())
        })
        .unwrap_or(false)
}

pub fn classify_paths(paths: &[PathBuf]) -> Result<StagedInput, String> {
    let first = paths
        .first()
        .ok_or_else(|| "No files were dropped.".to_string())?;
    validate_video_path(first)
}

/// One line that is an http(s) URL or a video path/file:// URI stages that;
/// anything else (multi-line, CJK, prose, other schemes) stages as plain text.
pub fn classify_input(raw: &str) -> Result<StagedInput, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Paste a URL, some text, or drop/enter a video path.".to_string());
    }
    if trimmed.contains('\n') {
        return Ok(StagedInput::Text(trimmed.to_string()));
    }

    // Strip optional surrounding quotes from pasted paths
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| trimmed.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(trimmed);

    if let Ok(parsed) = Url::parse(unquoted) {
        match parsed.scheme() {
            "http" | "https" => {
                if parsed.host_str().is_none() {
                    return Err("URL is missing a hostname.".to_string());
                }
                return Ok(StagedInput::Url(parsed.to_string()));
            }
            "file" => {
                let decoded = percent_decode_str(parsed.path()).decode_utf8_lossy();
                return validate_video_path(Path::new(decoded.as_ref()));
            }
            // "Note: buy milk" also parses as a URL with scheme "note".
            _ => return Ok(StagedInput::Text(trimmed.to_string())),
        }
    }

    let expanded = if let Some(rest) = unquoted.strip_prefix("~/") {
        let home = dirs::home_dir().ok_or_else(|| "Could not resolve home directory.".to_string())?;
        home.join(rest)
    } else if unquoted.starts_with('/') {
        PathBuf::from(unquoted)
    } else {
        return Ok(StagedInput::Text(trimmed.to_string()));
    };

    // "/tmp is full" is a note; only an existing path or a video name is treated as a file.
    if !expanded.exists() && !is_allowed_video_path(&expanded) {
        return Ok(StagedInput::Text(trimmed.to_string()));
    }
    validate_video_path(&expanded)
}

fn validate_video_path(path: &Path) -> Result<StagedInput, String> {
    if !path.exists() {
        return Err(format!("File does not exist: {}", path.display()));
    }
    if !path.is_file() {
        return Err(format!("Path is not a file: {}", path.display()));
    }
    if !is_allowed_video_path(path) {
        return Err("Unsupported file type. Allowed video formats: mp4, mov, webm, mkv, m4v.".to_string());
    }
    Ok(StagedInput::Video(path.to_path_buf()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn only_supported_site_urls_are_downloadable() {
        for url in [
            "https://www.youtube.com/shorts/abc",
            "https://youtu.be/abc",
            "https://m.facebook.com/reel/1",
            "https://fb.watch/x/",
            "https://www.tiktok.com/@a/video/1",
            "https://vm.tiktok.com/ZTR45GpSF/",
        ] {
            assert!(is_downloadable_url(url), "{url}");
        }
        for url in ["https://notyoutube.com/x", "https://nottiktok.com/x", "https://youtube.com.evil.test/x", "https://youtube.com@evil.test/x", "text"] {
            assert!(!is_downloadable_url(url), "{url}");
        }
    }

    #[test]
    fn classifies_http_and_https_urls() {
        assert_eq!(
            classify_input("  https://example.org/watch?v=1  "),
            Ok(StagedInput::Url("https://example.org/watch?v=1".into()))
        );
        assert_eq!(
            classify_input("\n  http://localhost:8787/abc  \n"),
            Ok(StagedInput::Url("http://localhost:8787/abc".into()))
        );
    }

    #[test]
    fn non_url_input_becomes_text_never_a_link() {
        for raw in [
            "javascript:alert(1)",
            "data:text/html,hi",
            "just some text",
            "Note: buy milk",
            "你好，世界",
            "こんにちは",
            "안녕하세요",
            "https://example.org\nsecond line",
        ] {
            assert_eq!(classify_input(raw), Ok(StagedInput::Text(raw.into())), "{raw}");
        }
        assert_eq!(classify_input("  中文\n日本語\n한국어  "), Ok(StagedInput::Text("中文\n日本語\n한국어".into())));
        assert!(classify_input("   ").is_err());
        assert!(classify_input("/no/such/video.mp4").is_err());
        for note in ["/tmp is full", "~/buy milk"] {
            assert_eq!(classify_input(note), Ok(StagedInput::Text(note.into())), "{note}");
        }
    }

    #[test]
    fn classifies_existing_video_path_and_file_uri() {
        let dir = std::env::temp_dir().join("cfshare_classify_test");
        let _ = fs::create_dir_all(&dir);
        let vid = dir.join("clip test.mp4");
        let txt = dir.join("notes.txt");
        fs::write(&vid, b"dummy").unwrap();
        fs::write(&txt, b"hello").unwrap();

        assert_eq!(classify_input(&vid.display().to_string()), Ok(StagedInput::Video(vid.clone())));

        let encoded = format!(
            "file://{}",
            vid.display().to_string().replace(' ', "%20")
        );
        assert_eq!(classify_input(&encoded), Ok(StagedInput::Video(vid.clone())));

        assert!(classify_input(&txt.display().to_string()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
