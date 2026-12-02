mod api;
mod classify;
mod config;
mod media;
mod qr;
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

fn try_activate_existing_instance(sock: &PathBuf, arg: Option<&str>) -> bool {
    if let Ok(mut stream) = UnixStream::connect(sock) {
        let msg = match arg {
            Some(a) => format!("open:{a}\n"),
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
                        let mut reader = BufReader::new(stream.take(8192));
                        let read = tokio::time::timeout(
                            std::time::Duration::from_secs(1),
                            reader.read_line(&mut line),
                        )
                        .await;
                        // Silent or broken clients must not trigger an activation.
                        let Ok(Ok(_)) = read else { return };
                        let arg = line
                            .trim()
                            .strip_prefix("open:")
                            .map(|s| s.to_string())
                            .filter(|s| !s.is_empty());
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
