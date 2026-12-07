use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

pub const DEFAULT_MAX_UPLOAD_BYTES: u64 = 524_288_000;
pub const FREE_MAX_UPLOAD_BYTES: u64 = 104_857_600;
const KEYRING_SERVICE: &str = "cfshare";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PlanOverride {
    #[default]
    Auto,
    Paid,
    Free,
}

impl PlanOverride {
    pub fn as_worker_var(&self) -> &'static str {
        match self {
            Self::Auto => "",
            Self::Paid => "paid",
            Self::Free => "free",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub worker_url: String,
    pub worker_dir: String,
    pub plan_override: PlanOverride,
    pub max_upload_bytes: u64,
    pub parallel_parts: usize,
    /// Name of the QR theme in `qr_theme::THEMES`.
    pub qr_theme: String,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            worker_url: String::new(),
            worker_dir: detect_default_worker_dir(),
            plan_override: PlanOverride::Auto,
            max_upload_bytes: DEFAULT_MAX_UPLOAD_BYTES,
            parallel_parts: 4,
            qr_theme: "Rocket".into(),
        }
    }
}

fn detect_default_worker_dir() -> String {
    let candidates = [
        std::env::current_dir().ok().map(|d| d.join("worker")),
        std::env::current_exe()
            .ok()
            .and_then(|e| e.parent()?.parent()?.parent().map(|r| r.join("worker"))),
        Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../worker")),
    ];
    for cand in candidates.into_iter().flatten() {
        if cand.join("wrangler.jsonc").exists() {
            if let Ok(canon) = fs::canonicalize(&cand) {
                return canon.display().to_string();
            }
            return cand.display().to_string();
        }
    }
    "worker".to_string()
}

pub fn config_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("cfshare")
        .join("config.toml")
}

pub fn cache_dir() -> PathBuf {
    dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("cfshare")
}

pub fn state_dir() -> PathBuf {
    dirs::state_dir()
        .or_else(dirs::data_local_dir)
        .unwrap_or_else(std::env::temp_dir)
        .join("cfshare")
}

impl AppConfig {
    pub fn load() -> Self {
        let path = config_path();
        let Ok(raw) = fs::read_to_string(&path) else {
            return Self::default();
        };
        let mut cfg: AppConfig = toml::from_str(&raw).unwrap_or_default();
        if cfg.worker_dir.trim().is_empty() {
            cfg.worker_dir = detect_default_worker_dir();
        }
        cfg.parallel_parts = cfg.parallel_parts.clamp(1, 8);
        if cfg.max_upload_bytes == 0 {
            cfg.max_upload_bytes = DEFAULT_MAX_UPLOAD_BYTES;
        }
        cfg
    }

    pub fn save(&self) -> Result<()> {
        let path = config_path();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).context("creating config directory")?;
        }
        let body = toml::to_string_pretty(self).context("serializing config")?;
        fs::write(&path, body).context("writing config.toml")?;
        Ok(())
    }
}

pub fn get_secret(key: &str) -> Result<Option<String>> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, key)?;
    match entry.get_password() {
        Ok(val) if !val.is_empty() => Ok(Some(val)),
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn set_secret(key: &str, value: &str) -> Result<()> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, key)?;
    if value.is_empty() {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.into()),
        }
    } else {
        entry.set_password(value)?;
        Ok(())
    }
}
