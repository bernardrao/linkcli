#!/usr/bin/env bash
# Builds release/deb/cloudcli-server_<version>_amd64.deb from the single
# executable (run `npm run build:sea` first).
#
# The package installs:
#   /usr/lib/cloudcli/cloudcli          the single executable
#   /usr/lib/cloudcli/cloudcli-service  systemd start wrapper (finds the user's claude CLI)
#   /usr/bin/cloudcli                   -> /usr/lib/cloudcli/cloudcli
#   /lib/systemd/system/cloudcli-server.service
#   /etc/default/cloudcli               settings (port, HTTPS, ...)
#
# The service runs as a real user, because CloudCLI works with that user's
# Claude Code login and projects. `sudo apt install ./cloudcli-server_*.deb`
# records the sudo user in /etc/systemd/system/cloudcli-server.service.d/user.conf
# and starts it; without that file the service does not start.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$ROOT/scripts/deb"
EXECUTABLE="$ROOT/release/sea/cloudcli-linux-x64"
OUT_DIR="$ROOT/release/deb"
PACKAGE=cloudcli-server
ARCH=amd64

[ -x "$EXECUTABLE" ] || { echo "Missing $EXECUTABLE — run: npm run build:sea" >&2; exit 1; }
VERSION="$(node -p "require('$ROOT/package.json').version")"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
PKG="$STAGE/${PACKAGE}_${VERSION}_${ARCH}"

install -d "$PKG/DEBIAN" "$PKG/usr/lib/cloudcli" "$PKG/usr/bin" "$PKG/lib/systemd/system" "$PKG/etc/default"
install -m 0755 "$EXECUTABLE" "$PKG/usr/lib/cloudcli/cloudcli"
install -m 0755 "$HERE/files/cloudcli-service" "$PKG/usr/lib/cloudcli/cloudcli-service"
ln -s /usr/lib/cloudcli/cloudcli "$PKG/usr/bin/cloudcli"
install -m 0644 "$HERE/files/cloudcli-server.service" "$PKG/lib/systemd/system/cloudcli-server.service"
install -m 0644 "$HERE/files/default" "$PKG/etc/default/cloudcli"

INSTALLED_KB="$(du -sk "$PKG" | cut -f1)"
cat > "$PKG/DEBIAN/control" <<EOF
Package: $PACKAGE
Version: $VERSION
Architecture: $ARCH
Maintainer: CloudCLI <noreply@cloudcli.ai>
Installed-Size: $INSTALLED_KB
Depends: libc6 (>= 2.28)
Recommends: git
Section: devel
Priority: optional
Homepage: https://github.com/siteboon/claudecodeui
Description: CloudCLI web UI for Claude Code, as a system service
 Single self-contained executable (Node.js runtime included) plus a
 systemd service, cloudcli-server, that serves the CloudCLI web UI for
 that user's Claude Code sessions. The claude CLI must be installed for
 that user.
EOF

echo "/etc/default/cloudcli" > "$PKG/DEBIAN/conffiles"

cat > "$PKG/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
[ "$1" = "configure" ] || exit 0
command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0

UNIT=cloudcli-server.service
DROPIN_DIR=/etc/systemd/system/$UNIT.d
DROPIN=$DROPIN_DIR/user.conf

write_user() {
  mkdir -p "$DROPIN_DIR"
  printf '# Written by the cloudcli-server package. Change the user here, then:\n#   sudo systemctl daemon-reload && sudo systemctl restart cloudcli-server\n[Service]\nUser=%s\n' "$1" > "$DROPIN"
}

# Earlier packages ran cloudcli@<user>; carry that user over and retire the
# old instances (their unit file went away with the old package).
old_user=""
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
  echo "Choose the user CloudCLI runs as, then start it:"
  # printf %s: the \\n in the suggested command must reach the terminal as typed.
  printf '%s\n' "  sudo mkdir -p $DROPIN_DIR && printf '[Service]\\nUser=<user>\\n' | sudo tee $DROPIN"
  echo "  sudo systemctl daemon-reload && sudo systemctl enable --now cloudcli-server"
  exit 0
fi

user="$(sed -n 's/^User=//p' "$DROPIN" | tail -n 1)"
if [ -z "$2" ] || [ -n "$old_user" ]; then
  # First install, or moving over from cloudcli@<user>.
  systemctl enable --now "$UNIT" || true
elif systemctl is-enabled --quiet "$UNIT" 2>/dev/null; then
  # Upgrade: pick up the new build.
  systemctl restart "$UNIT" || true
fi
port="$(sed -n 's/^SERVER_PORT=//p' /etc/default/cloudcli | tail -n 1)"
echo "CloudCLI runs as $user on port ${port:-3001}:  systemctl status cloudcli-server"
exit 0
EOF

cat > "$PKG/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
[ "$1" = "remove" ] || [ "$1" = "purge" ] || exit 0
command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0
systemctl disable --now cloudcli-server.service || true
exit 0
EOF

cat > "$PKG/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload || true
fi
if [ "$1" = "purge" ]; then
  rm -rf /etc/systemd/system/cloudcli-server.service.d
  echo "Per-user data (~/.cloudcli) is kept. To remove it and everything else: scripts/uninstall.sh"
fi
exit 0
EOF
chmod 0755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/prerm" "$PKG/DEBIAN/postrm"

mkdir -p "$OUT_DIR"
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$OUT_DIR/${PACKAGE}_${VERSION}_${ARCH}.deb" >/dev/null
echo "$OUT_DIR/${PACKAGE}_${VERSION}_${ARCH}.deb"
