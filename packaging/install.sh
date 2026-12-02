#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_SRC="$ROOT_DIR/target/release/cfshare"
BIN_DEST="$HOME/.local/bin/cfshare"
ICON_DIR="$HOME/.local/share/icons/hicolor/scalable/apps"
APP_DIR="$HOME/.local/share/applications"

if [ ! -x "$BIN_SRC" ]; then
  echo "Building cfshare release binary..."
  cargo build --release -p cfshare --manifest-path "$ROOT_DIR/Cargo.toml"
fi

mkdir -p "$HOME/.local/bin" "$ICON_DIR" "$APP_DIR"
install -m 755 "$BIN_SRC" "$BIN_DEST"
install -m 644 "$ROOT_DIR/packaging/cfshare.svg" "$ICON_DIR/cfshare.svg"

sed "s|__BIN_PATH__|$BIN_DEST|g" "$ROOT_DIR/packaging/cfshare.desktop" > "$APP_DIR/cfshare.desktop"
chmod 644 "$APP_DIR/cfshare.desktop"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APP_DIR" || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f "$HOME/.local/share/icons/hicolor" || true
fi

echo "Installed cfshare to $BIN_DEST"
echo "Desktop entry installed at $APP_DIR/cfshare.desktop"
