use anyhow::{Context, Result, anyhow};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct HealthResponse {
    pub ok: bool,
    pub version: String,
    pub max_upload_bytes: u64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct CreateLinkResponse {
    pub id: String,
    pub short_url: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Url,
    Video,
    Text,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ItemStatus {
    Uploading,
    Active,
    Expired,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ScanStatus {
    Pending,
    Clean,
    Suspicious,
    Malicious,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanReport {
    pub verdict: String,
    pub malicious: bool,
    pub source: String,
    #[serde(default)]
    pub categories: Vec<String>,
    #[serde(default)]
    pub phishing: Vec<String>,
    pub domain: Option<String>,
    pub ip: Option<String>,
    pub country: Option<String>,
    pub page_title: Option<String>,
    pub radar_url: Option<String>,
    pub has_screenshot: Option<bool>,
    pub message: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct ItemDto {
    pub id: String,
    pub kind: ItemKind,
    pub status: ItemStatus,
    pub ttl_hours: u32,
    pub short_path: String,
    pub target_url: Option<String>,
    pub filename: Option<String>,
    pub mime: Option<String>,
    pub size: Option<u64>,
    pub duration_s: Option<f64>,
    pub has_thumb: bool,
    pub created_at: i64,
    pub expires_at: i64,
    pub views: u64,
    pub scan_uuid: Option<String>,
    pub scan_status: Option<ScanStatus>,
    pub scan_report: Option<ScanReport>,
    pub scanned_at: Option<i64>,
    #[serde(default)]
    pub text_preview: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct ItemsResponse {
    pub items: Vec<ItemDto>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ScanSubmitResponse {
    pub scan_uuid: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ScanPollResponse {
    pub status: String,
    pub report: Option<ScanReport>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct InitVideoResponse {
    pub id: String,
    pub upload_id: String,
    pub part_size: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PartResponse {
    pub part_number: u32,
    pub etag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompletedPart {
    #[serde(rename = "partNumber")]
    pub part_number: u32,
    pub etag: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct CompleteVideoResponse {
    pub id: String,
    pub short_url: String,
    pub expires_at: i64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct UsageMeter {
    pub used: f64,
    pub included: Option<f64>,
    pub unit: String,
    pub pct: f64,
    pub projected_month_end: f64,
    pub overage_cost_usd_estimate: f64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct BillingPeriod {
    pub start_iso: String,
    pub end_iso: String,
    pub days_elapsed: f64,
    pub days_in_month: u32,
    pub days_left: u32,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct LiveStats {
    pub active_videos: u64,
    pub active_video_bytes: u64,
    pub active_links: u64,
    pub uploading_count: u64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct UsageMeters {
    pub r2_storage_gb_month: UsageMeter,
    pub r2_class_a: UsageMeter,
    pub r2_class_b: UsageMeter,
    pub workers_requests: UsageMeter,
    pub workers_cpu_ms: UsageMeter,
    pub d1_storage_bytes: UsageMeter,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct UsageResponse {
    pub plan: String,
    pub recommended_max_upload_bytes: u64,
    pub billing_period: BillingPeriod,
    pub live: LiveStats,
    pub meters: UsageMeters,
    pub total_estimated_overage_usd: f64,
    pub analytics_available: bool,
    pub analytics_error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct ApiClient {
    base_url: String,
    token: String,
    http: Client,
}

#[derive(Deserialize)]
struct ApiErrorBody {
    error: Option<String>,
}

#[allow(dead_code)]
impl ApiClient {
    pub fn new(base_url: &str, token: &str) -> Result<Self> {
        let base = base_url.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            return Err(anyhow!("Worker URL is not configured (go to Settings)"));
        }
        let tok = token.trim().to_string();
        if tok.is_empty() {
            return Err(anyhow!("API token is not configured (go to Settings)"));
        }
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .context("building HTTP client")?;
        Ok(Self {
            base_url: base,
            token: tok,
            http,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn full_url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    async fn check_json<T: for<'de> Deserialize<'de>>(res: reqwest::Response) -> Result<T> {
        let status = res.status();
        if !status.is_success() {
            let text = res.text().await.unwrap_or_default();
            if let Ok(err) = serde_json::from_str::<ApiErrorBody>(&text)
                && let Some(msg) = err.error
            {
                return Err(anyhow!("HTTP {}: {}", status.as_u16(), msg));
            }
            return Err(anyhow!("HTTP {}: {}", status.as_u16(), text));
        }
        res.json::<T>().await.context("decoding API JSON")
    }

    pub async fn health(&self) -> Result<HealthResponse> {
        let res = self
            .http
            .get(format!("{}/api/health", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .context("connecting to worker")?;
        Self::check_json(res).await
    }

    pub async fn create_link(&self, url: &str, ttl_hours: u32) -> Result<CreateLinkResponse> {
        let res = self
            .http
            .post(format!("{}/api/links", self.base_url))
            .bearer_auth(&self.token)
            .json(&serde_json::json!({ "url": url, "ttl_hours": ttl_hours }))
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::check_json(res).await
    }

    pub async fn create_text(&self, text: &str, ttl_hours: u32) -> Result<CreateLinkResponse> {
        let res = self
            .http
            .post(format!("{}/api/texts", self.base_url))
            .bearer_auth(&self.token)
            .json(&serde_json::json!({ "text": text, "ttl_hours": ttl_hours }))
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::check_json(res).await
    }

    pub async fn list_items(&self) -> Result<Vec<ItemDto>> {
        let res = self
            .http
            .get(format!("{}/api/items", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        let data: ItemsResponse = Self::check_json(res).await?;
        Ok(data.items)
    }

    pub async fn delete_item(&self, id: &str) -> Result<()> {
        let res = self
            .http
            .delete(format!("{}/api/items/{id}", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        if !res.status().is_success() {
            let status = res.status();
            let txt = res.text().await.unwrap_or_default();
            return Err(anyhow!("HTTP {}: {}", status.as_u16(), txt));
        }
        Ok(())
    }

    pub async fn submit_scan(&self, url: &str) -> Result<ScanSubmitResponse> {
        let res = self
            .http
            .post(format!("{}/api/scan", self.base_url))
            .bearer_auth(&self.token)
            .json(&serde_json::json!({ "url": url }))
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::check_json(res).await
    }

    pub async fn poll_scan(&self, uuid: &str) -> Result<ScanPollResponse> {
        let res = self
            .http
            .get(format!("{}/api/scan/{uuid}", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::check_json(res).await
    }

    pub async fn fetch_scan_screenshot(&self, uuid: &str) -> Result<Vec<u8>> {
        let res = self
            .http
            .get(format!("{}/api/scan/{uuid}/shot", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(anyhow!("Screenshot HTTP {}", res.status().as_u16()));
        }
        Ok(res.bytes().await?.to_vec())
    }

    pub async fn init_video(
        &self,
        filename: &str,
        size: u64,
        mime: &str,
        ttl_hours: u32,
        duration_s: Option<f64>,
    ) -> Result<InitVideoResponse> {
        let res = self
            .http
            .post(format!("{}/api/videos", self.base_url))
            .bearer_auth(&self.token)
            .json(&serde_json::json!({
                "filename": filename,
                "size": size,
                "mime": mime,
                "ttl_hours": ttl_hours,
                "duration_s": duration_s,
            }))
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::check_json(res).await
    }

    pub async fn upload_part(
        &self,
        id: &str,
        part_number: u32,
        bytes: bytes::Bytes,
    ) -> Result<PartResponse> {
        let len = bytes.len();
        let res = self
            .http
            .put(format!("{}/api/videos/{id}/parts/{part_number}", self.base_url))
            .bearer_auth(&self.token)
            .header(reqwest::header::CONTENT_LENGTH, len)
            .body(reqwest::Body::from(bytes))
            .timeout(Duration::from_secs(300))
            .send()
            .await?;
        Self::check_json(res).await
    }

    pub async fn complete_video(
        &self,
        id: &str,
        parts: Vec<CompletedPart>,
    ) -> Result<CompleteVideoResponse> {
        let res = self
            .http
            .post(format!("{}/api/videos/{id}/complete", self.base_url))
            .bearer_auth(&self.token)
            .json(&serde_json::json!({ "parts": parts }))
            .timeout(Duration::from_secs(60))
            .send()
            .await?;
        Self::check_json(res).await
    }

    pub async fn abort_video_upload(&self, id: &str) -> Result<()> {
        let res = self
            .http
            .delete(format!("{}/api/videos/{id}/upload", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(anyhow!("Abort HTTP {}", res.status().as_u16()));
        }
        Ok(())
    }

    pub async fn upload_thumb(&self, id: &str, jpeg_bytes: Vec<u8>) -> Result<()> {
        let res = self
            .http
            .put(format!("{}/api/videos/{id}/thumb", self.base_url))
            .bearer_auth(&self.token)
            .header(reqwest::header::CONTENT_TYPE, "image/jpeg")
            .body(jpeg_bytes)
            .timeout(Duration::from_secs(30))
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(anyhow!("Thumb HTTP {}", res.status().as_u16()));
        }
        Ok(())
    }

    pub async fn fetch_bytes_public(&self, path: &str) -> Result<Vec<u8>> {
        let res = self
            .http
            .get(self.full_url(path))
            .timeout(Duration::from_secs(10))
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(anyhow!("HTTP {}", res.status().as_u16()));
        }
        Ok(res.bytes().await?.to_vec())
    }

    pub async fn usage(&self, refresh: bool) -> Result<UsageResponse> {
        let qs = if refresh { "?refresh=1" } else { "" };
        let res = self
            .http
            .get(format!("{}/api/usage{qs}", self.base_url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(25))
            .send()
            .await?;
        Self::check_json(res).await
    }
}
