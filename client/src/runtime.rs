use futures::channel::oneshot;
use std::future::Future;
use std::sync::OnceLock;
use tokio::runtime::{Handle, Runtime};

static TOKIO_RT: OnceLock<Runtime> = OnceLock::new();

pub fn tokio_handle() -> &'static Handle {
    TOKIO_RT
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_name("cfshare-tokio")
                .build()
                .expect("failed to build tokio runtime")
        })
        .handle()
}

pub fn spawn_tokio<F, T>(fut: F) -> oneshot::Receiver<T>
where
    F: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let (tx, rx) = oneshot::channel();
    tokio_handle().spawn(async move {
        let out = fut.await;
        let _ = tx.send(out);
    });
    rx
}

pub fn open_external_url(url: &str) {
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
}

pub fn format_bytes(bytes: u64) -> String {
    const KIB: f64 = 1024.0;
    const MIB: f64 = KIB * 1024.0;
    const GIB: f64 = MIB * 1024.0;
    let b = bytes as f64;
    if b >= GIB {
        format!("{:.2} GiB", b / GIB)
    } else if b >= MIB {
        format!("{:.1} MiB", b / MIB)
    } else if b >= KIB {
        format!("{:.1} KiB", b / KIB)
    } else {
        format!("{bytes} B")
    }
}

pub fn format_duration(secs: f64) -> String {
    let total = secs.max(0.0).round() as u64;
    let h = total / 3600;
    let m = (total % 3600) / 60;
    let s = total % 60;
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

#[allow(dead_code)]
pub fn format_countdown(ms_left: i64) -> (String, bool) {
    if ms_left <= 0 {
        return ("expired".to_string(), true);
    }
    let total_s = (ms_left / 1000) as u64;
    let h = total_s / 3600;
    let m = (total_s % 3600) / 60;
    let s = total_s % 60;
    let urgent = total_s < 3600;
    let text = if h > 0 {
        format!("expires in {h}h {m:02}m")
    } else if m > 0 {
        format!("expires in {m}m {s:02}s")
    } else {
        format!("expires in {s}s")
    };
    (text, urgent)
}
