#!/usr/bin/env bash
# Builds release/deb/vlink-server_<version>_amd64.deb from the single
# executable (run `npm run build:sea` first).
#
# The package installs:
#   /usr/lib/vlink/vlink                the single executable
#   /usr/lib/vlink/vlink-service        systemd start wrapper (finds the user's claude CLI)
#   /usr/bin/vlink                      -> /usr/lib/vlink/vlink
#   /lib/systemd/system/vlink-server.service
#   /etc/default/vlink                  settings (port, HTTPS, ...)
#
# The service runs as a real user, because VLink Cli works with that user's
# Claude Code login and projects. `sudo apt install ./vlink-server_*.deb`
# records the sudo user in /etc/systemd/system/vlink-server.service.d/user.conf
# and starts it; without that file the service does not start.
#
# It replaces the earlier cloudcli-server package: apt removes that one, and
# the first install carries over its user and its /etc/default/cloudcli
# settings (the old files are left in place).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$ROOT/scripts/deb"
EXECUTABLE="$ROOT/release/sea/vlink-linux-x64"
OUT_DIR="$ROOT/release/deb"
PACKAGE=vlink-server
ARCH=amd64

[ -x "$EXECUTABLE" ] || { echo "Missing $EXECUTABLE — run: npm run build:sea" >&2; exit 1; }
VERSION="$(node -p "require('$ROOT/package.json').version")"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
PKG="$STAGE/${PACKAGE}_${VERSION}_${ARCH}"

install -d "$PKG/DEBIAN" "$PKG/usr/lib/vlink" "$PKG/usr/bin" "$PKG/lib/systemd/system" "$PKG/etc/default"
install -m 0755 "$EXECUTABLE" "$PKG/usr/lib/vlink/vlink"
install -m 0755 "$HERE/files/vlink-service" "$PKG/usr/lib/vlink/vlink-service"
ln -s /usr/lib/vlink/vlink "$PKG/usr/bin/vlink"
install -m 0644 "$HERE/files/vlink-server.service" "$PKG/lib/systemd/system/vlink-server.service"
install -m 0644 "$HERE/files/default" "$PKG/etc/default/vlink"

INSTALLED_KB="$(du -sk "$PKG" | cut -f1)"
cat > "$PKG/DEBIAN/control" <<EOF
Package: $PACKAGE
Version: $VERSION
Architecture: $ARCH
Maintainer: Bernard Rao (vectorlink.cc) <4737019+bernardrao@users.noreply.github.com>
Installed-Size: $INSTALLED_KB
Depends: libc6 (>= 2.28)
Recommends: git
Conflicts: cloudcli-server
Replaces: cloudcli-server
Section: devel
Priority: optional
Homepage: https://github.com/bernardrao/vlink-cli
Description: VLink Cli web UI for Claude Code, as a system service
 Single self-contained executable (Node.js runtime included) plus a
 systemd service, vlink-server, that serves the VLink Cli web UI for
 that user's Claude Code sessions. The claude CLI must be installed for
 that user. Based on CloudCLI UI (https://github.com/siteboon/claudecodeui).
EOF

echo "/etc/default/vlink" > "$PKG/DEBIAN/conffiles"

cat > "$PKG/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
[ "$1" = "configure" ] || exit 0

SETTINGS=/etc/default/vlink
OLD_SETTINGS=/etc/default/cloudcli
MIGRATED_MARK="# --- carried over from $OLD_SETTINGS"

# Moving over from cloudcli-server: append the settings that were in use
# there (uncommented lines) to ours, once. The old file stays as it was.
if [ -z "$2" ] && [ -f "$OLD_SETTINGS" ] && ! grep -qF "$MIGRATED_MARK" "$SETTINGS" 2>/dev/null; then
  active="$(grep -E '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=' "$OLD_SETTINGS" || true)"
  if [ -n "$active" ]; then
    printf '\n%s\n%s\n' "$MIGRATED_MARK" "$active" >> "$SETTINGS"
    echo "Carried over settings from $OLD_SETTINGS to $SETTINGS."
  fi
fi

command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0

UNIT=vlink-server.service
DROPIN_DIR=/etc/systemd/system/$UNIT.d
DROPIN=$DROPIN_DIR/user.conf

write_user() {
  mkdir -p "$DROPIN_DIR"
  printf '# Written by the vlink-server package. Change the user here, then:\n#   sudo systemctl daemon-reload && sudo systemctl restart vlink-server\n[Service]\nUser=%s\n' "$1" > "$DROPIN"
}

# The user an earlier package ran as: cloudcli-server's drop-in, or the even
# older cloudcli@<user> instances (stopped and unlinked here; their unit file
# went away with that package).
old_user="$(sed -n 's/^User=//p' /etc/systemd/system/cloudcli-server.service.d/user.conf 2>/dev/null | tail -n 1)"
for link in /etc/systemd/system/multi-user.target.wants/cloudcli@*.service; do
  [ -e "$link" ] || [ -L "$link" ] || continue
  name="$(basename "$link" .service)"
  [ -n "$old_user" ] || old_user="${name#cloudcli@}"
  systemctl stop "$name.service" 2>/dev/null || true
  rm -f "$link"
done

if [ ! -f "$DROPIN" ]; then
  if [ -n "$old_user" ] && id "$old_user" >/dev/null 2>&1; then
    write_user "$old_user"
  elif [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] && id "$SUDO_USER" >/dev/null 2>&1; then
    write_user "$SUDO_USER"
  fi
fi
systemctl daemon-reload || true

if [ ! -f "$DROPIN" ]; then
  echo "Choose the user VLink Cli runs as, then start it:"
  # printf %s: the \\n in the suggested command must reach the terminal as typed.
  printf '%s\n' "  sudo mkdir -p $DROPIN_DIR && printf '[Service]\\nUser=<user>\\n' | sudo tee $DROPIN"
  echo "  sudo systemctl daemon-reload && sudo systemctl enable --now vlink-server"
  exit 0
fi

user="$(sed -n 's/^User=//p' "$DROPIN" | tail -n 1)"
if [ -z "$2" ] || [ -n "$old_user" ]; then
  # First install, or moving over from cloudcli-server / cloudcli@<user>.
  systemctl enable --now "$UNIT" || true
elif systemctl is-enabled --quiet "$UNIT" 2>/dev/null; then
  # Upgrade: pick up the new build.
  systemctl restart "$UNIT" || true
fi
port="$(sed -n 's/^SERVER_PORT=//p' "$SETTINGS" | tail -n 1)"
echo "VLink Cli runs as $user on port ${port:-3001}:  systemctl status vlink-server"
echo "Its data is in ~$user/.vlink (copied from ~$user/.cloudcli on first start, which is kept)."
exit 0
EOF

cat > "$PKG/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
[ "$1" = "remove" ] || [ "$1" = "purge" ] || exit 0
command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0
systemctl disable --now vlink-server.service || true
exit 0
EOF

cat > "$PKG/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload || true
fi
if [ "$1" = "purge" ]; then
  rm -rf /etc/systemd/system/vlink-server.service.d
  echo "Per-user data (~/.vlink) is kept. To remove it and everything else: scripts/uninstall.sh"
fi
exit 0
EOF
chmod 0755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/prerm" "$PKG/DEBIAN/postrm"

mkdir -p "$OUT_DIR"
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$OUT_DIR/${PACKAGE}_${VERSION}_${ARCH}.deb" >/dev/null
echo "$OUT_DIR/${PACKAGE}_${VERSION}_${ARCH}.deb"
