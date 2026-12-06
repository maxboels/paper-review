#!/usr/bin/env bash
# Install Paper Review for this user: the app in the applications menu and on the desktop, its icon, a
# `paper-review` command in ~/.local/bin, and ~/.config/paper-review/config.json from the example when there is none.
# Run it again after moving this folder. --no-desktop leaves the desktop alone.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$HERE/paper_review.py"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/paper-review"
ENTRY="$DATA/applications/paper-review.desktop"
ICON="$DATA/icons/hicolor/scalable/apps/paper-review.svg"

mkdir -p "$(dirname "$ENTRY")" "$(dirname "$ICON")" "$HOME/.local/bin" "$CONF"
chmod 755 "$APP"
install -m 644 "$HERE/desktop/paper-review.svg" "$ICON"
sed "s|@APP@|$APP|g" "$HERE/desktop/paper-review.desktop.in" > "$ENTRY"
chmod 755 "$ENTRY"
ln -sfn "$APP" "$HOME/.local/bin/paper-review"
if [ ! -f "$CONF/config.json" ]; then
  cp "$HERE/config.example.json" "$CONF/config.json"
  echo "wrote $CONF/config.json from the example: list your documents there"
fi
command -v update-desktop-database >/dev/null && update-desktop-database -q "$DATA/applications" || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t "$DATA/icons/hicolor" 2>/dev/null || true

DESK="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"
if [ "${1:-}" != "--no-desktop" ] && [ -d "$DESK" ]; then
  install -m 755 "$ENTRY" "$DESK/paper-review.desktop"
  gio set "$DESK/paper-review.desktop" metadata::trusted true 2>/dev/null || true   # GNOME: allow launching
  echo "installed $ENTRY and $DESK/paper-review.desktop"
else
  echo "installed $ENTRY"
fi
