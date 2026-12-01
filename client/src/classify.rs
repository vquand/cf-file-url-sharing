use percent_encoding::percent_decode_str;
use std::path::{Path, PathBuf};
use url::Url;

pub const ALLOWED_VIDEO_EXTS: &[&str] = &["mp4", "mov", "webm", "mkv", "m4v"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StagedInput {
    Url(String),
    Video(PathBuf),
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

pub fn classify_input(raw: &str) -> Result<StagedInput, String> {
    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .ok_or_else(|| "Paste a URL or drop/enter a video path.".to_string())?;

    // Strip optional surrounding quotes from pasted paths
    let unquoted = line
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| line.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(line);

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
            other => {
                return Err(format!("Unsupported URL scheme '{other}:'. Only http(s):// and file:// are supported."));
            }
        }
    }

    let expanded = if let Some(rest) = unquoted.strip_prefix("~/") {
        let home = dirs::home_dir().ok_or_else(|| "Could not resolve home directory.".to_string())?;
        home.join(rest)
    } else if unquoted.starts_with('/') {
        PathBuf::from(unquoted)
    } else {
        return Err("Enter an http(s):// URL or an absolute / ~/ video file path.".to_string());
    };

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
    fn classifies_http_and_https_urls() {
        assert_eq!(
            classify_input("  https://example.org/watch?v=1  "),
            Ok(StagedInput::Url("https://example.org/watch?v=1".into()))
        );
        assert_eq!(
            classify_input("# comment\n\nhttp://localhost:8787/abc\nsecond"),
            Ok(StagedInput::Url("http://localhost:8787/abc".into()))
        );
    }

    #[test]
    fn rejects_dangerous_schemes_and_invalid_text() {
        assert!(classify_input("javascript:alert(1)").is_err());
        assert!(classify_input("data:text/html,hi").is_err());
        assert!(classify_input("just some text").is_err());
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
