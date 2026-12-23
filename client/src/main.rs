mod api;
mod classify;
mod clips;
mod config;
mod fetch;
mod media;
mod qr;
mod qr_art;
mod qr_theme;
mod runtime;
mod state;
mod ui;
mod upload;
mod wizard;

use futures::StreamExt as _;
use gpui_kit::assets::Assets;
use gpui_kit::component::{Theme, ThemeMode, TitleBar};
use gpui_kit::*;
use state::SharedState;
use std::io::Write as _;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, BufReader};
use tokio::net::UnixListener;
use ui::{AppShell, CloseWindow};
use ui::share_tab::PasteToShare;
use ui::theme::apply_cfshare_theme;

fn instance_socket_path() -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("cfshare.sock")
}

/// One socket message per line: JSON-quote the arg so multi-line text survives.
fn encode_open_arg(arg: &str) -> String {
    serde_json::to_string(arg).unwrap_or_default()
}

/// Accepts the JSON form and, from older senders, a raw single-line arg.
fn decode_open_arg(raw: &str) -> Option<String> {
    let arg = if raw.starts_with('"') {
        serde_json::from_str::<String>(raw).ok()?
    } else {
        raw.to_string()
    };
    Some(arg).filter(|s| !s.trim().is_empty())
}

// Text shares are capped at 100 000 bytes by the worker; JSON escaping can grow that a few times.
const MAX_SOCKET_MSG_BYTES: u64 = 1024 * 1024;

fn try_activate_existing_instance(sock: &PathBuf, arg: Option<&str>) -> bool {
    if let Ok(mut stream) = UnixStream::connect(sock) {
        let msg = match arg {
            Some(a) => format!("open:{}\n", encode_open_arg(a)),
            None => "activate\n".to_string(),
        };
        let _ = stream.write_all(msg.as_bytes());
        return true;
    }
    let _ = std::fs::remove_file(sock);
    false
}

fn start_single_instance_listener(
    sock: PathBuf,
) -> futures::channel::mpsc::UnboundedReceiver<Option<String>> {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    runtime::tokio_handle().spawn(async move {
        if let Ok(listener) = UnixListener::bind(&sock) {
            loop {
                if let Ok((stream, _)) = listener.accept().await {
                    // Per-connection task + timeout: a silent client must not block the accept loop.
                    let tx = tx.clone();
                    tokio::spawn(async move {
                        let mut line = String::new();
                        // Cap the line so a client streaming without a newline cannot grow memory.
                        let mut reader = BufReader::new(stream.take(MAX_SOCKET_MSG_BYTES));
                        let read = tokio::time::timeout(
                            std::time::Duration::from_secs(1),
                            reader.read_line(&mut line),
                        )
                        .await;
                        // Silent or broken clients must not trigger an activation.
                        let Ok(Ok(_)) = read else { return };
                        let arg = line.trim().strip_prefix("open:").and_then(decode_open_arg);
                        let _ = tx.unbounded_send(arg);
                    });
                }
            }
        }
    });
    rx
}

fn main() {
    let initial_arg = std::env::args()
        .nth(1)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let sock = instance_socket_path();
    if try_activate_existing_instance(&sock, initial_arg.as_deref()) {
        return;
    }
    let mut activate_rx = start_single_instance_listener(sock.clone());

    // Reclaim orphaned ffmpeg/upload temp files left by crashes without touching active resumes.
    media::cleanup_orphaned_temp_files(&upload::load_resumable_uploads());

    application().with_assets(Assets).run(move |cx| {
        cx.set_app_identity("cfshare", "cfshare");
        gpui_kit::init(cx);
        Theme::change(ThemeMode::Dark, None, cx);
        apply_cfshare_theme(cx);
        cx.bind_keys([
            KeyBinding::new("ctrl-v", PasteToShare, Some("ShareTab")),
            KeyBinding::new("ctrl-v", PasteToShare, Some("ClipTab")),
            KeyBinding::new("escape", CloseWindow, None),
        ]);
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();

        let shared = cx.new(|_| SharedState::load());
        let opts = WindowOptions {
            app_id: Some("cfshare".into()),
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                None,
                size(px(960.), px(720.)),
                cx,
            ))),
            window_min_size: Some(size(px(720.), px(540.))),
            titlebar: Some(TitlebarOptions {
                title: Some("cfshare".into()),
                ..TitleBar::title_bar_options()
            }),
            ..TitleBar::window_options()
        };

        let (win_handle, app_shell) = open_window(opts, cx, |window, cx| {
            let init = initial_arg.clone();
            cx.new(|cx| AppShell::new(shared.clone(), init, window, cx))
        })
        .expect("failed to open cfshare window");

        cx.spawn(async move |cx| {
            while let Some(arg) = activate_rx.next().await {
                let _ = win_handle.update(cx, |_, window, cx| {
                    window.activate_window();
                    if let Some(target) = arg.as_deref() {
                        app_shell.update(cx, |shell, cx| {
                            shell.open_external_arg(target, window, cx);
                        });
                    }
                });
            }
        })
        .detach();
    });

    let _ = std::fs::remove_file(sock);
}

#[cfg(test)]
mod tests {
    use super::{decode_open_arg, encode_open_arg};

    #[test]
    fn open_arg_round_trips_multiline_cjk_on_one_line() {
        let arg = "你好\nこんにちは\r\n안녕 \"quoted\" \\ 😀";
        let wire = encode_open_arg(arg);
        assert!(!wire.contains('\n'));
        assert_eq!(decode_open_arg(&wire).as_deref(), Some(arg));
        assert_eq!(decode_open_arg("https://old.sender/x").as_deref(), Some("https://old.sender/x"));
        assert_eq!(decode_open_arg("\"  \""), None);
        assert_eq!(decode_open_arg("\"broken"), None);
    }
}
