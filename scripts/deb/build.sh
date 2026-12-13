#!/usr/bin/env bash
# Builds release/deb/linkcli-server_<version>_amd64.deb from the single
# executable (run `npm run build:sea` first).
#
# The package installs:
#   /usr/lib/linkcli/linkcli                the single executable
#   /usr/lib/linkcli/linkcli-service        systemd start wrapper (finds the user's claude CLI)
#   /usr/bin/linkcli                      -> /usr/lib/linkcli/linkcli
#   /lib/systemd/system/linkcli-server.service
#   /etc/default/linkcli                  settings (port, HTTPS, ...)
#   /usr/share/linkcli/runner/            runner kit: linkcli-runner-kit (run here) makes
#                                         a folder with linkcli-runner-setup.sh for a runner;
#                                         install-builder.sh / install-tester.sh (with
#                                         linkcli-runner-role.sh) are copied to a runner as is
#   /usr/bin/linkcli-runner-kit           -> /usr/share/linkcli/runner/linkcli-runner-kit.sh
#   /usr/sbin/linkcli-setup               one-step configuration: user, agent CLIs, port,
#                                         HTTPS certificate (incl. acme.sh), first login
#
# Next to the .deb it also writes linkcli-install.sh: `sudo ./linkcli-install.sh`
# installs the package and runs linkcli-setup, so the page works at the end.
#
# The service runs as a real user, because LinkCli works with that user's
# Claude Code login and projects. `sudo apt install ./linkcli-server_*.deb`
# records the sudo user in /etc/systemd/system/linkcli-server.service.d/user.conf
# and starts it; without that file the service does not start.
#
# It replaces the earlier vlink-server and cloudcli-server packages: apt
# removes them, and the first install carries over the user and the
# /etc/default/vlink or /etc/default/cloudcli settings (old files stay put).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$ROOT/scripts/deb"
EXECUTABLE="$ROOT/release/sea/linkcli-linux-x64"
OUT_DIR="$ROOT/release/deb"
PACKAGE=linkcli-server
ARCH=amd64

[ -x "$EXECUTABLE" ] || { echo "Missing $EXECUTABLE — run: npm run build:sea" >&2; exit 1; }
VERSION="$(node -p "require('$ROOT/package.json').version")"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
PKG="$STAGE/${PACKAGE}_${VERSION}_${ARCH}"

install -d "$PKG/DEBIAN" "$PKG/usr/lib/linkcli" "$PKG/usr/bin" "$PKG/usr/sbin" "$PKG/lib/systemd/system" "$PKG/etc/default"
install -m 0755 "$HERE/files/linkcli-setup" "$PKG/usr/sbin/linkcli-setup"
install -m 0755 "$EXECUTABLE" "$PKG/usr/lib/linkcli/linkcli"
install -m 0755 "$HERE/files/linkcli-service" "$PKG/usr/lib/linkcli/linkcli-service"
ln -s /usr/lib/linkcli/linkcli "$PKG/usr/bin/linkcli"
install -m 0644 "$HERE/files/linkcli-server.service" "$PKG/lib/systemd/system/linkcli-server.service"
install -m 0644 "$HERE/files/default" "$PKG/etc/default/linkcli"
install -d "$PKG/usr/share/linkcli/runner"
install -m 0755 "$ROOT/scripts/runner/linkcli-runner-kit.sh" "$PKG/usr/share/linkcli/runner/linkcli-runner-kit.sh"
install -m 0644 "$ROOT/scripts/runner/linkcli-runner-setup.sh" "$PKG/usr/share/linkcli/runner/linkcli-runner-setup.sh"
# Per-role installers for the runner machine (copied there; see Settings > Runners).
for script in linkcli-runner-role.sh install-builder.sh install-tester.sh; do
  install -m 0644 "$ROOT/scripts/runner/$script" "$PKG/usr/share/linkcli/runner/$script"
done
ln -s /usr/share/linkcli/runner/linkcli-runner-kit.sh "$PKG/usr/bin/linkcli-runner-kit"

INSTALLED_KB="$(du -sk "$PKG" | cut -f1)"
cat > "$PKG/DEBIAN/control" <<EOF
Package: $PACKAGE
Version: $VERSION
Architecture: $ARCH
Maintainer: Bernard Rao (vectorlink.cc) <4737019+bernardrao@users.noreply.github.com>
Installed-Size: $INSTALLED_KB
Depends: libc6 (>= 2.28)
Recommends: git
Conflicts: vlink-server, cloudcli-server
Replaces: vlink-server, cloudcli-server
Section: devel
Priority: optional
Homepage: https://github.com/bernardrao/vlink-cli
Description: LinkCli web UI for Claude Code, as a system service
 Single self-contained executable (Node.js runtime included) plus a
 systemd service, linkcli-server, that serves the LinkCli web UI for
 that user's Claude Code sessions. The claude CLI must be installed for
 that user. Based on CloudCLI UI (https://github.com/siteboon/claudecodeui).
EOF

echo "/etc/default/linkcli" > "$PKG/DEBIAN/conffiles"

cat > "$PKG/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
[ "$1" = "configure" ] || exit 0

SETTINGS=/etc/default/linkcli

# Moving over from vlink-server or cloudcli-server: append the settings that
# were in use there (uncommented lines) to ours, once, from the newer of the
# two. The old file stays as it was.
if [ -z "$2" ] && ! grep -qF "# --- carried over from /etc/default/" "$SETTINGS" 2>/dev/null; then
  for OLD_SETTINGS in /etc/default/vlink /etc/default/cloudcli; do
    [ -f "$OLD_SETTINGS" ] || continue
    # Lines vlink-server itself carried over from cloudcli come along too.
    active="$(grep -E '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=' "$OLD_SETTINGS" || true)"
    if [ -n "$active" ]; then
      printf '\n%s\n%s\n' "# --- carried over from $OLD_SETTINGS" "$active" >> "$SETTINGS"
      echo "Carried over settings from $OLD_SETTINGS to $SETTINGS."
    fi
    break
  done
fi

command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0

UNIT=linkcli-server.service
DROPIN_DIR=/etc/systemd/system/$UNIT.d
DROPIN=$DROPIN_DIR/user.conf

write_user() {
  mkdir -p "$DROPIN_DIR"
  printf '# Written by the linkcli-server package. Change the user here, then:\n#   sudo systemctl daemon-reload && sudo systemctl restart linkcli-server\n[Service]\nUser=%s\n' "$1" > "$DROPIN"
}

# The user an earlier package ran as: vlink-server's or cloudcli-server's
# drop-in, or the even older cloudcli@<user> instances (stopped and unlinked
# here; their unit file went away with that package).
old_user=""
for old_dropin in /etc/systemd/system/vlink-server.service.d/user.conf /etc/systemd/system/cloudcli-server.service.d/user.conf; do
  [ -n "$old_user" ] || old_user="$(sed -n 's/^User=//p' "$old_dropin" 2>/dev/null | tail -n 1)"
done
for link in /etc/systemd/system/multi-user.target.wants/cloudcli@*.service; do
  [ -e "$link" ] || [ -L "$link" ] || continue
  name="$(basename "$link" .service)"
  [ -n "$old_user" ] || old_user="${name#cloudcli@}"
  systemctl stop "$name.service" 2>/dev/null || true
  rm -f "$link"
done

# linkcli-install.sh runs linkcli-setup right after this, which asks for the
# user and starts the service itself.
if [ -n "${LINKCLI_SETUP_PENDING:-}" ]; then
  systemctl daemon-reload || true
  exit 0
fi

if [ ! -f "$DROPIN" ]; then
  if [ -n "$old_user" ] && id "$old_user" >/dev/null 2>&1; then
    write_user "$old_user"
  elif [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] && id "$SUDO_USER" >/dev/null 2>&1; then
    write_user "$SUDO_USER"
  fi
fi
systemctl daemon-reload || true

if [ ! -f "$DROPIN" ]; then
  echo "Next: sudo linkcli-setup   (user, agent CLIs, port, HTTPS certificate, first login)"
  exit 0
fi

user="$(sed -n 's/^User=//p' "$DROPIN" | tail -n 1)"
if [ -z "$2" ] || [ -n "$old_user" ]; then
  # First install, or moving over from vlink-server / cloudcli-server / cloudcli@<user>.
  systemctl enable --now "$UNIT" || true
elif systemctl is-enabled --quiet "$UNIT" 2>/dev/null; then
  # Upgrade: pick up the new build.
  systemctl restart "$UNIT" || true
fi
port="$(sed -n 's/^SERVER_PORT=//p' "$SETTINGS" | tail -n 1)"
echo "LinkCli runs as $user on port ${port:-3001}:  systemctl status linkcli-server"
echo "Its data is in ~$user/.linkcli (copied from ~$user/.vlink or ~$user/.cloudcli on first start; the old folder is kept)."
[ -n "$2" ] || echo "To pick the port, certificate and agent CLIs, or create the login: sudo linkcli-setup"
exit 0
EOF

cat > "$PKG/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
[ "$1" = "remove" ] || [ "$1" = "purge" ] || exit 0
command -v systemctl >/dev/null 2>&1 || exit 0
[ -d /run/systemd/system ] || exit 0
systemctl disable --now linkcli-server.service || true
exit 0
EOF

cat > "$PKG/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload || true
fi
if [ "$1" = "purge" ]; then
  rm -rf /etc/systemd/system/linkcli-server.service.d
  echo "Per-user data (~/.linkcli) is kept. To remove it and everything else: scripts/uninstall.sh"
fi
exit 0
EOF
chmod 0755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/prerm" "$PKG/DEBIAN/postrm"

mkdir -p "$OUT_DIR"
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$OUT_DIR/${PACKAGE}_${VERSION}_${ARCH}.deb" >/dev/null
install -m 0755 "$HERE/files/linkcli-install.sh" "$OUT_DIR/linkcli-install.sh"
echo "$OUT_DIR/${PACKAGE}_${VERSION}_${ARCH}.deb"
