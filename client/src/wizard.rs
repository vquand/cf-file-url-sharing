use crate::api::ApiClient;
use crate::config::AppConfig;
use anyhow::{Context, Result, anyhow};
use rand::RngCore as _;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use futures::channel::mpsc as fmpsc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepStatus {
    Pending,
    Running,
    Done,
    Skipped,
    Failed,
}

#[derive(Debug, Clone)]
pub enum WizardEvent {
    StepState { idx: usize, status: StepStatus },
    Log(String),
    Finished(Result<WizardOutcome, String>),
}

#[derive(Debug, Clone)]
pub struct WizardOutcome {
    pub worker_url: String,
    pub account_id: String,
    pub api_token: String,
    pub cf_api_token: String,
}

pub const WIZARD_STEPS: &[&str] = &[
    "1. Check Node/npm & install dependencies",
    "2. Authenticate with Cloudflare (wrangler login)",
    "3. Detect Cloudflare account ID",
    "4. Provision R2 bucket & D1 database",
    "5. Configure R2 3-day safety lifecycle rule",
    "6. Apply remote D1 migrations",
    "7. Deploy Worker to workers.dev",
    "8. Set Worker API_TOKEN secret",
    "9. Set Worker CF_API_TOKEN secret",
    "10. Save config/keyring & verify /api/health",
];

pub fn check_node_and_npm() -> bool {
    let node_ok = std::process::Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let npm_ok = std::process::Command::new("npm")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    node_ok && npm_ok
}

pub fn generate_random_hex_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn parse_account_id_from_whoami(output: &str) -> Option<String> {
    if let Ok(val) = serde_json::from_str::<Value>(output.trim())
        && let Some(accounts) = val.get("accounts").and_then(|v| v.as_array())
        && let Some(id) = accounts
            .first()
            .and_then(|a| a.get("id"))
            .and_then(|v| v.as_str())
    {
        return Some(id.to_string());
    }
    // Fallback: scan for a 32-char lowercase hex token
    for tok in output.split(|c: char| !c.is_ascii_hexdigit()) {
        if tok.len() == 32 && tok.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(tok.to_ascii_lowercase());
        }
    }
    None
}

pub fn parse_d1_uuid_from_list(json_str: &str, db_name: &str) -> Option<String> {
    let val = serde_json::from_str::<Value>(json_str.trim()).ok()?;
    let arr = val.as_array()?;
    for item in arr {
        if item.get("name").and_then(|v| v.as_str()) == Some(db_name)
            && let Some(uuid) = item.get("uuid").and_then(|v| v.as_str())
        {
            return Some(uuid.to_string());
        }
    }
    None
}

pub fn parse_uuid_from_text(text: &str) -> Option<String> {
    for tok in text.split(|c: char| !(c.is_ascii_hexdigit() || c == '-')) {
        if tok.len() == 36 {
            let bytes = tok.as_bytes();
            if bytes[8] == b'-'
                && bytes[13] == b'-'
                && bytes[18] == b'-'
                && bytes[23] == b'-'
                && tok.chars().all(|c| c == '-' || c.is_ascii_hexdigit())
            {
                return Some(tok.to_string());
            }
        }
    }
    None
}

pub fn parse_workers_dev_url(output: &str) -> Option<String> {
    for tok in output.split_whitespace() {
        let cleaned = tok.trim_matches(|c: char| matches!(c, ',' | '.' | ')' | '"' | '\''));
        if cleaned.starts_with("https://") && cleaned.contains(".workers.dev") {
            return Some(cleaned.trim_end_matches('/').to_string());
        }
    }
    None
}

/// Strip JSONC `//` / `/* */` comments and trailing commas while preserving strings.
fn strip_jsonc_comments(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut no_comments = String::with_capacity(raw.len());
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;

    while i < chars.len() {
        let ch = chars[i];
        if in_string {
            no_comments.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }

        if ch == '"' {
            in_string = true;
            no_comments.push(ch);
            i += 1;
        } else if ch == '/' && chars.get(i + 1) == Some(&'/') {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if ch == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
        } else {
            no_comments.push(ch);
            i += 1;
        }
    }

    // Strip trailing commas outside strings (e.g., `[1, 2,]` or `{"a": 1,}`).
    let clean_chars: Vec<char> = no_comments.chars().collect();
    let mut out = String::with_capacity(no_comments.len());
    let mut j = 0;
    in_string = false;
    escaped = false;

    while j < clean_chars.len() {
        let ch = clean_chars[j];
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            j += 1;
            continue;
        }

        if ch == '"' {
            in_string = true;
            out.push(ch);
        } else if ch == ',' {
            let mut k = j + 1;
            while k < clean_chars.len() && clean_chars[k].is_whitespace() {
                k += 1;
            }
            if !matches!(clean_chars.get(k), Some('}' | ']')) {
                out.push(ch);
            }
        } else {
            out.push(ch);
        }
        j += 1;
    }

    out
}

pub fn patch_wrangler_jsonc(
    raw: &str,
    database_id: Option<&str>,
    account_id: Option<&str>,
    max_upload_bytes: Option<u64>,
    plan_override: Option<&str>,
) -> Result<String> {
    let stripped = strip_jsonc_comments(raw);
    let mut root: Value = serde_json::from_str(&stripped).context("parsing wrangler.jsonc")?;

    if let Some(db_id) = database_id
        && let Some(dbs) = root.get_mut("d1_databases").and_then(|v| v.as_array_mut())
        && let Some(first) = dbs.first_mut().and_then(|v| v.as_object_mut())
    {
        first.insert("database_id".into(), Value::String(db_id.to_string()));
    }

    if let Some(vars) = root.get_mut("vars").and_then(|v| v.as_object_mut()) {
        if let Some(acct) = account_id {
            vars.insert("CF_ACCOUNT_ID".into(), Value::String(acct.to_string()));
        }
        if let Some(max_b) = max_upload_bytes {
            vars.insert("MAX_UPLOAD_BYTES".into(), Value::String(max_b.to_string()));
        }
        if let Some(ovr) = plan_override {
            vars.insert("PLAN_OVERRIDE".into(), Value::String(ovr.to_string()));
        }
    }

    let mut out = serde_json::to_string_pretty(&root)?;
    out.push('\n');
    Ok(out)
}

async fn run_cmd_stream(
    program: &str,
    args: &[&str],
    cwd: &Path,
    stdin_data: Option<&str>,
    tx: &fmpsc::UnboundedSender<WizardEvent>,
) -> Result<(bool, String)> {
    let _ = tx.unbounded_send(WizardEvent::Log(format!("$ {} {}", program, args.join(" "))));

    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .env("WRANGLER_SEND_METRICS", "false")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    let mut child = cmd.spawn().with_context(|| format!("spawning {program}"))?;

    if let Some(data) = stdin_data
        && let Some(mut stdin) = child.stdin.take()
    {
        let _ = stdin.write_all(data.as_bytes()).await;
        let _ = stdin.write_all(b"\n").await;
        drop(stdin);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();

    if let Some(out) = stdout {
        let ltx = line_tx.clone();
        tokio::spawn(async move {
            let mut r = BufReader::new(out).lines();
            while let Ok(Some(l)) = r.next_line().await {
                let _ = ltx.send(l);
            }
        });
    }
    if let Some(err) = stderr {
        let ltx = line_tx.clone();
        tokio::spawn(async move {
            let mut r = BufReader::new(err).lines();
            while let Ok(Some(l)) = r.next_line().await {
                let _ = ltx.send(l);
            }
        });
    }
    drop(line_tx);

    let mut combined = String::new();
    while let Some(line) = line_rx.recv().await {
        combined.push_str(&line);
        combined.push('\n');
        let _ = tx.unbounded_send(WizardEvent::Log(line));
    }

    let status = child.wait().await?;
    Ok((status.success(), combined))
}

pub async fn run_setup_wizard(
    cfg: AppConfig,
    existing_api_token: Option<String>,
    cf_api_token: String,
    tx: fmpsc::UnboundedSender<WizardEvent>,
) {
    let res = run_setup_wizard_inner(cfg, existing_api_token, cf_api_token, &tx).await;
    let _ = tx.unbounded_send(WizardEvent::Finished(res.map_err(|e| e.to_string())));
}

async fn run_setup_wizard_inner(
    cfg: AppConfig,
    existing_api_token: Option<String>,
    cf_api_token: String,
    tx: &fmpsc::UnboundedSender<WizardEvent>,
) -> Result<WizardOutcome> {
    let worker_dir = PathBuf::from(&cfg.worker_dir);
    if !worker_dir.join("wrangler.jsonc").exists() {
        return Err(anyhow!(
            "wrangler.jsonc not found in '{}'. Set Worker repo dir in Connection settings.",
            worker_dir.display()
        ));
    }

    if !check_node_and_npm() {
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 0,
            status: StepStatus::Failed,
        });
        return Err(anyhow!(
            "Node.js and npm are required. Install with: sudo pacman -S nodejs npm"
        ));
    }

    // Step 1: npm install if node_modules missing
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 0,
        status: StepStatus::Running,
    });
    if worker_dir.join("node_modules").exists() {
        let _ = tx.unbounded_send(WizardEvent::Log("node_modules already exists, skipping npm install".into()));
    } else {
        let (ok, _) = run_cmd_stream("npm", &["install"], &worker_dir, None, tx).await?;
        if !ok {
            let _ = tx.unbounded_send(WizardEvent::StepState {
                idx: 0,
                status: StepStatus::Failed,
            });
            return Err(anyhow!("npm install failed"));
        }
    }
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 0,
        status: StepStatus::Done,
    });

    // Step 2: wrangler login if whoami fails
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 1,
        status: StepStatus::Running,
    });
    let (logged_in, whoami_out) =
        run_cmd_stream("npx", &["--yes", "wrangler", "whoami", "--json"], &worker_dir, None, tx)
            .await?;
    let mut final_whoami = whoami_out;
    if !logged_in {
        let _ = tx.unbounded_send(WizardEvent::Log(
            "Opening browser for Cloudflare login…".into(),
        ));
        let (login_ok, _) =
            run_cmd_stream("npx", &["--yes", "wrangler", "login"], &worker_dir, None, tx).await?;
        if !login_ok {
            let _ = tx.unbounded_send(WizardEvent::StepState {
                idx: 1,
                status: StepStatus::Failed,
            });
            return Err(anyhow!("wrangler login failed"));
        }
        let (ok2, out2) =
            run_cmd_stream("npx", &["--yes", "wrangler", "whoami", "--json"], &worker_dir, None, tx)
                .await?;
        if !ok2 {
            let _ = tx.unbounded_send(WizardEvent::StepState {
                idx: 1,
                status: StepStatus::Failed,
            });
            return Err(anyhow!("wrangler whoami failed after login"));
        }
        final_whoami = out2;
    }
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 1,
        status: StepStatus::Done,
    });

    // Step 3: Account ID
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 2,
        status: StepStatus::Running,
    });
    let account_id = parse_account_id_from_whoami(&final_whoami).ok_or_else(|| {
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 2,
            status: StepStatus::Failed,
        });
        anyhow!("Could not parse Cloudflare account ID from wrangler whoami")
    })?;
    let _ = tx.unbounded_send(WizardEvent::Log(format!("Detected account ID: {account_id}")));
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 2,
        status: StepStatus::Done,
    });

    // Step 4: R2 bucket + D1 db
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 3,
        status: StepStatus::Running,
    });
    let (r2_ok, r2_out) = run_cmd_stream(
        "npx",
        &["--yes", "wrangler", "r2", "bucket", "create", "cfshare-videos"],
        &worker_dir,
        None,
        tx,
    )
    .await?;
    if !r2_ok && !r2_out.to_lowercase().contains("already exists") {
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 3,
            status: StepStatus::Failed,
        });
        return Err(anyhow!("Failed to create R2 bucket cfshare-videos"));
    }

    let (d1_list_ok, d1_list_out) = run_cmd_stream(
        "npx",
        &["--yes", "wrangler", "d1", "list", "--json"],
        &worker_dir,
        None,
        tx,
    )
    .await?;
    let mut db_uuid = if d1_list_ok {
        parse_d1_uuid_from_list(&d1_list_out, "cfshare")
    } else {
        None
    };

    if db_uuid.is_none() {
        let (d1_create_ok, d1_create_out) = run_cmd_stream(
            "npx",
            &["--yes", "wrangler", "d1", "create", "cfshare"],
            &worker_dir,
            None,
            tx,
        )
        .await?;
        if !d1_create_ok {
            let _ = tx.unbounded_send(WizardEvent::StepState {
                idx: 3,
                status: StepStatus::Failed,
            });
            return Err(anyhow!("Failed to create D1 database cfshare"));
        }
        db_uuid = parse_uuid_from_text(&d1_create_out);
    }

    let db_uuid = db_uuid.ok_or_else(|| {
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 3,
            status: StepStatus::Failed,
        });
        anyhow!("Could not determine D1 database UUID for cfshare")
    })?;

    let wrangler_path = worker_dir.join("wrangler.jsonc");
    let raw_wrangler = tokio::fs::read_to_string(&wrangler_path).await?;
    let patched = patch_wrangler_jsonc(
        &raw_wrangler,
        Some(&db_uuid),
        Some(&account_id),
        Some(cfg.max_upload_bytes),
        Some(cfg.plan_override.as_worker_var()),
    )?;
    tokio::fs::write(&wrangler_path, patched).await?;
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 3,
        status: StepStatus::Done,
    });

    // Step 5: R2 lifecycle
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 4,
        status: StepStatus::Running,
    });
    let (lc_ok, lc_out) = run_cmd_stream(
        "npx",
        &[
            "--yes",
            "wrangler",
            "r2",
            "bucket",
            "lifecycle",
            "add",
            "cfshare-videos",
            "cfshare-auto-cleanup",
            "--expire-days",
            "3",
            "--abort-multipart-days",
            "1",
            "-y",
        ],
        &worker_dir,
        None,
        tx,
    )
    .await?;
    if !lc_ok && !lc_out.to_lowercase().contains("already") {
        let _ = tx.unbounded_send(WizardEvent::Log(
            "Warning: lifecycle rule returned non-zero (may already exist)".into(),
        ));
    }
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 4,
        status: StepStatus::Done,
    });

    // Step 6: Remote D1 migrations
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 5,
        status: StepStatus::Running,
    });
    let (mig_ok, _) = run_cmd_stream(
        "npx",
        &["--yes", "wrangler", "d1", "migrations", "apply", "cfshare", "--remote", "-y"],
        &worker_dir,
        None,
        tx,
    )
    .await?;
    if !mig_ok {
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 5,
            status: StepStatus::Failed,
        });
        return Err(anyhow!("Remote D1 migrations failed"));
    }
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 5,
        status: StepStatus::Done,
    });

    // Step 7: Deploy Worker first so initial secret put targets an existing script
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 6,
        status: StepStatus::Running,
    });
    let (dep_ok, dep_out) = run_cmd_stream(
        "npx",
        &["--yes", "wrangler", "deploy"],
        &worker_dir,
        None,
        tx,
    )
    .await?;
    if !dep_ok {
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 6,
            status: StepStatus::Failed,
        });
        return Err(anyhow!("wrangler deploy failed"));
    }
    let worker_url = parse_workers_dev_url(&dep_out)
        .or_else(|| (!cfg.worker_url.trim().is_empty()).then(|| cfg.worker_url.clone()))
        .ok_or_else(|| anyhow!("Deploy succeeded but workers.dev URL could not be parsed"))?;
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 6,
        status: StepStatus::Done,
    });

    // Step 8: API_TOKEN secret
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 7,
        status: StepStatus::Running,
    });
    let api_token = existing_api_token
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(generate_random_hex_token);
    let (sec1_ok, _) = run_cmd_stream(
        "npx",
        &["--yes", "wrangler", "secret", "put", "API_TOKEN"],
        &worker_dir,
        Some(&api_token),
        tx,
    )
    .await?;
    if !sec1_ok {
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 7,
            status: StepStatus::Failed,
        });
        return Err(anyhow!("Failed to set API_TOKEN secret"));
    }
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 7,
        status: StepStatus::Done,
    });

    // Step 9: CF_API_TOKEN secret (if supplied)
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 8,
        status: StepStatus::Running,
    });
    if cf_api_token.trim().is_empty() {
        let _ = tx.unbounded_send(WizardEvent::Log(
            "CF_API_TOKEN is empty — skipping (paste it in Connection settings for URL Scanner & Usage analytics)".into(),
        ));
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 8,
            status: StepStatus::Skipped,
        });
    } else {
        let (sec2_ok, _) = run_cmd_stream(
            "npx",
            &["--yes", "wrangler", "secret", "put", "CF_API_TOKEN"],
            &worker_dir,
            Some(cf_api_token.trim()),
            tx,
        )
        .await?;
        if !sec2_ok {
            let _ = tx.unbounded_send(WizardEvent::StepState {
                idx: 8,
                status: StepStatus::Failed,
            });
            return Err(anyhow!("Failed to set CF_API_TOKEN secret"));
        }
        let _ = tx.unbounded_send(WizardEvent::StepState {
            idx: 8,
            status: StepStatus::Done,
        });
    }

    // Step 10: Verify /api/health
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 9,
        status: StepStatus::Running,
    });
    let api = ApiClient::new(&worker_url, &api_token)?;
    api.health().await.context("verifying /api/health")?;
    let _ = tx.unbounded_send(WizardEvent::Log(format!("Verified {worker_url}/api/health OK")));
    let _ = tx.unbounded_send(WizardEvent::StepState {
        idx: 9,
        status: StepStatus::Done,
    });

    Ok(WizardOutcome {
        worker_url,
        account_id,
        api_token,
        cf_api_token: cf_api_token.trim().to_string(),
    })
}

pub async fn rotate_api_token(
    worker_dir: &Path,
    tx: &fmpsc::UnboundedSender<WizardEvent>,
) -> Result<String> {
    if !worker_dir.join("wrangler.jsonc").exists() {
        return Err(anyhow!("wrangler.jsonc not found in {}", worker_dir.display()));
    }
    let new_token = generate_random_hex_token();
    let (ok, _) = run_cmd_stream(
        "npx",
        &["--yes", "wrangler", "secret", "put", "API_TOKEN"],
        worker_dir,
        Some(&new_token),
        tx,
    )
    .await?;
    if !ok {
        return Err(anyhow!("Failed to rotate API_TOKEN via wrangler secret put"));
    }
    Ok(new_token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_64_char_hex_token() {
        let t = generate_random_hex_token();
        assert_eq!(t.len(), 64);
        assert!(t.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn parses_whoami_account_id_and_workers_url() {
        let whoami_json = r#"{"loggedIn":true,"accounts":[{"name":"Me","id":"0123456789abcdef0123456789abcdef"}]}"#;
        assert_eq!(
            parse_account_id_from_whoami(whoami_json).as_deref(),
            Some("0123456789abcdef0123456789abcdef")
        );

        let deploy_out = "Uploaded s (1.2 sec)\nPublished s (0.4 sec)\n  https://s.my-sub.workers.dev\nCurrent Version ID: abc";
        assert_eq!(
            parse_workers_dev_url(deploy_out).as_deref(),
            Some("https://s.my-sub.workers.dev")
        );
    }

    #[test]
    fn parses_d1_uuid_and_patches_wrangler_jsonc() {
        let list = r#"[{"uuid":"11111111-2222-3333-4444-555555555555","name":"cfshare"}]"#;
        assert_eq!(
            parse_d1_uuid_from_list(list, "cfshare").as_deref(),
            Some("11111111-2222-3333-4444-555555555555")
        );

        let raw = r#"{
  "name": "s",
  "d1_databases": [{ "binding": "DB", "database_name": "cfshare", "database_id": "00000000-0000-0000-0000-000000000000" }],
  "vars": { "MAX_UPLOAD_BYTES": "524288000", "CF_ACCOUNT_ID": "", "PLAN_OVERRIDE": "" }
}"#;
        let patched = patch_wrangler_jsonc(
            raw,
            Some("11111111-2222-3333-4444-555555555555"),
            Some("acct-999"),
            Some(104_857_600),
            Some("free"),
        )
        .unwrap();

        let v: Value = serde_json::from_str(&patched).unwrap();
        assert_eq!(
            v["d1_databases"][0]["database_id"].as_str(),
            Some("11111111-2222-3333-4444-555555555555")
        );
        assert_eq!(v["vars"]["CF_ACCOUNT_ID"].as_str(), Some("acct-999"));
        assert_eq!(v["vars"]["MAX_UPLOAD_BYTES"].as_str(), Some("104857600"));
        assert_eq!(v["vars"]["PLAN_OVERRIDE"].as_str(), Some("free"));
    }

    #[test]
    fn patches_jsonc_with_comments_and_trailing_commas() {
        let raw = r#"{
  // top-level comment with "quotes" and https://example.com
  "name": "s",
  /* multi-line
     comment */
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "cfshare",
      "database_id": "00000000-0000-0000-0000-000000000000",
    },
  ],
  "vars": {
    "MAX_UPLOAD_BYTES": "524288000", // inline comment
    "CF_ACCOUNT_ID": "",
    "PLAN_OVERRIDE": "",
  },
}"#;
        let patched = patch_wrangler_jsonc(
            raw,
            Some("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
            Some("acct-123"),
            None,
            Some("paid"),
        )
        .unwrap();
        let v: Value = serde_json::from_str(&patched).unwrap();
        assert_eq!(
            v["d1_databases"][0]["database_id"].as_str(),
            Some("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
        );
        assert_eq!(v["vars"]["CF_ACCOUNT_ID"].as_str(), Some("acct-123"));
        assert_eq!(v["vars"]["PLAN_OVERRIDE"].as_str(), Some("paid"));
    }

    #[test]
    fn wizard_deploys_before_secrets() {
        let deploy_idx = WIZARD_STEPS
            .iter()
            .position(|s| s.contains("Deploy Worker"))
            .unwrap();
        let secret_idx = WIZARD_STEPS
            .iter()
            .position(|s| s.contains("API_TOKEN"))
            .unwrap();
        assert!(deploy_idx < secret_idx);
    }
}
