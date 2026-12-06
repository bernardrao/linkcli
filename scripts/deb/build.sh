#!/usr/bin/env bash
# Builds release/deb/cloudcli-server_<version>_amd64.deb from the single
# executable (run `npm run build:sea` first).
#
# The package installs:
#   /usr/lib/cloudcli/cloudcli          the single executable
#   /usr/lib/cloudcli/cloudcli-service  systemd start wrapper (finds the user's claude CLI)
#   /usr/bin/cloudcli                   -> /usr/lib/cloudcli/cloudcli
#   /lib/systemd/system/cloudcli@.service
#   /etc/default/cloudcli               settings (port, HTTPS, ...)
#
# The service is a template run as a real user, because CloudCLI works with
# that user's Claude Code login and projects:
#   sudo systemctl enable --now cloudcli@<user>
# `sudo apt install ./cloudcli-server_*.deb` enables it for the sudo user.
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
install -m 0644 "$HERE/files/cloudcli@.service" "$PKG/lib/systemd/system/cloudcli@.service"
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
 systemd service, cloudcli@<user>, that serves the CloudCLI web UI for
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
systemctl daemon-reload || true

# Upgrade: restart the instances that are running so they use the new build.
running="$(systemctl list-units --type=service --state=running --no-legend --plain 'cloudcli@*' 2>/dev/null | awk '{print $1}')"
for unit in $running; do systemctl restart "$unit" || true; done

# First install through sudo: enable the service for the user who ran sudo.
if [ -z "$2" ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] && id "$SUDO_USER" >/dev/null 2>&1; then
  systemctl enable --now "cloudcli@$SUDO_USER" || true
  port="$(sed -n 's/^SERVER_PORT=//p' /etc/default/cloudcli | tail -n 1)"
  echo "CloudCLI is running as $SUDO_USER on port ${port:-3001}:  systemctl status cloudcli@$SUDO_USER"
elif [ -z "$2" ]; then
  echo "Enable CloudCLI for a user with:  sudo systemctl enable --now cloudcli@<user>"
fi
exit 0
EOF

cat > "$PKG/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
[ "$1" = "remove" ] || [ "$1" = "purge" ] || exit 0
command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0
for unit in $(systemctl list-units --all --type=service --no-legend --plain 'cloudcli@*' 2>/dev/null | awk '{print $1}'); do
  systemctl stop "$unit" || true
done
# Enabled instances are symlinks in /etc/systemd/system/multi-user.target.wants.
for link in /etc/systemd/system/multi-user.target.wants/cloudcli@*.service; do
  [ -e "$link" ] || [ -L "$link" ] || continue
  systemctl disable "$(basename "$link")" || true
done
exit 0
EOF

cat > "$PKG/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload || true
fi
if [ "$1" = "purge" ]; then
  echo "Per-user data (~/.cloudcli) is kept. To remove it and everything else: scripts/uninstall.sh"
fi
exit 0
EOF
chmod 0755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/prerm" "$PKG/DEBIAN/postrm"

mkdir -p "$OUT_DIR"
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$OUT_DIR/${PACKAGE}_${VERSION}_${ARCH}.deb" >/dev/null
echo "$OUT_DIR/${PACKAGE}_${VERSION}_${ARCH}.deb"
