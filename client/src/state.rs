use crate::api::{ApiClient, ItemDto};
use crate::config::{AppConfig, get_secret, set_secret};
use crate::media::FfmpegTools;
use anyhow::Result;

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct SharedState {
    pub config: AppConfig,
    pub api_token: Option<String>,
    pub cf_api_token: Option<String>,
    pub keyring_error: Option<String>,
    pub ffmpeg: FfmpegTools,
    pub server_ok: Option<bool>,
    pub items_cache: Vec<ItemDto>,
}

impl SharedState {
    pub fn load() -> Self {
        let config = AppConfig::load();
        let mut keyring_error = None;
        let api_token = match get_secret("api_token") {
            Ok(v) => v,
            Err(e) => {
                keyring_error = Some(format!("Keyring unavailable: {e}"));
                None
            }
        };
        let cf_api_token = match get_secret("cf_api_token") {
            Ok(v) => v,
            Err(e) => {
                if keyring_error.is_none() {
                    keyring_error = Some(format!("Keyring unavailable: {e}"));
                }
                None
            }
        };

        Self {
            config,
            api_token,
            cf_api_token,
            keyring_error,
            ffmpeg: FfmpegTools::detect(),
            server_ok: None,
            items_cache: Vec::new(),
        }
    }

    pub fn api_client(&self) -> Result<ApiClient> {
        let tok = self.api_token.as_deref().unwrap_or("");
        ApiClient::new(&self.config.worker_url, tok)
    }

    #[allow(dead_code)]
    pub fn save_secrets(&mut self, api_token: String, cf_api_token: String) -> Result<()> {
        set_secret("api_token", api_token.trim())?;
        set_secret("cf_api_token", cf_api_token.trim())?;
        self.api_token = (!api_token.trim().is_empty()).then(|| api_token.trim().to_string());
        self.cf_api_token = (!cf_api_token.trim().is_empty()).then(|| cf_api_token.trim().to_string());
        self.keyring_error = None;
        Ok(())
    }
}

pub fn ttl_hours_for_index(idx: usize) -> u32 {
    match idx {
        0 => 2,
        1 => 12,
        2 => 24,
        3 => 48,
        _ => 24,
    }
}
