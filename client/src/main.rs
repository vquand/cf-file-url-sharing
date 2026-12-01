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
use gpui_kit::component::{Theme, ThemeMode};
use gpui_kit::*;
use state::SharedState;
use std::io::Write as _;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use tokio::net::UnixListener;
use ui::AppShell;
use ui::share_tab::PasteToShare;
use ui::theme::apply_cfshare_theme;

fn instance_socket_path() -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("cfshare.sock")
}

fn try_activate_existing_instance(sock: &PathBuf) -> bool {
    if let Ok(mut stream) = UnixStream::connect(sock) {
        let _ = stream.write_all(b"activate\n");
        return true;
    }
    let _ = std::fs::remove_file(sock);
    false
}

fn start_single_instance_listener(
    sock: PathBuf,
) -> futures::channel::mpsc::UnboundedReceiver<()> {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    runtime::tokio_handle().spawn(async move {
        if let Ok(listener) = UnixListener::bind(&sock) {
            loop {
                if let Ok((_stream, _)) = listener.accept().await {
                    let _ = tx.unbounded_send(());
                }
            }
        }
    });
    rx
}

fn main() {
    let sock = instance_socket_path();
    if try_activate_existing_instance(&sock) {
        return;
    }
    let mut activate_rx = start_single_instance_listener(sock.clone());

    // Reclaim orphaned ffmpeg/upload temp files left by crashes without touching active resumes.
    media::cleanup_orphaned_temp_files(&upload::load_resumable_uploads());

    application().with_assets(Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::change(ThemeMode::Dark, None, cx);
        apply_cfshare_theme(cx);
        cx.bind_keys([KeyBinding::new("ctrl-v", PasteToShare, Some("ShareTab"))]);

        let shared = cx.new(|_| SharedState::load());
        let opts = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                None,
                size(px(960.), px(720.)),
                cx,
            ))),
            window_min_size: Some(size(px(720.), px(540.))),
            titlebar: Some(TitlebarOptions {
                title: Some("cfshare".into()),
                ..Default::default()
            }),
            ..Default::default()
        };

        let (win_handle, _) = open_window(opts, cx, |window, cx| {
            cx.new(|cx| AppShell::new(shared.clone(), window, cx))
        })
        .expect("failed to open cfshare window");

        cx.spawn(async move |cx| {
            while let Some(()) = activate_rx.next().await {
                let _ = win_handle.update(cx, |_, window, _| {
                    window.activate_window();
                });
            }
        })
        .detach();
    });

    let _ = std::fs::remove_file(sock);
}
