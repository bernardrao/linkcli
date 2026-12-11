#!/usr/bin/env bash
# One-step install: the linkcli-server package next to this script, then
# linkcli-setup with the same options, so the web page works at the end.
#
#   sudo ./linkcli-install.sh                      # asks for each choice
#   sudo ./linkcli-install.sh --user linkcli --port 443 --tools claude \
#        --tls acme-cf --domain host.example.com --cf-env-file /root/cf.env --yes
#
# Options: see `linkcli-setup --help` (also --deb FILE to pick the package).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEB=""
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --deb) [ $# -ge 2 ] || { echo "--deb needs a file" >&2; exit 1; }; DEB="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      if [ -x /usr/sbin/linkcli-setup ]; then /usr/sbin/linkcli-setup --help; fi
      exit 0 ;;
    *) args+=("$1"); shift ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "Run as root: sudo $0 $*" >&2; exit 1; }

if [ -z "$DEB" ]; then
  DEB="$(ls -1 "$HERE"/linkcli-server_*_amd64.deb 2>/dev/null | sort -V | tail -n 1 || true)"
fi
[ -n "$DEB" ] && [ -f "$DEB" ] || { echo "No linkcli-server_*.deb next to $0 (or give --deb FILE)" >&2; exit 1; }

echo "Installing $(basename "$DEB")..."
# The package's own post-install step does not start the service for a user
# chosen here; linkcli-setup does, after the questions.
LINKCLI_SETUP_PENDING=1 apt-get install -y "$(cd "$(dirname "$DEB")" && pwd)/$(basename "$DEB")"

exec /usr/sbin/linkcli-setup "${args[@]}"
