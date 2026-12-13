#!/bin/sh
# linkcli-runner-role: sets up one pipeline role (builder or tester) on this
# machine and prints the registration to paste into LinkCli. Called by
# install-builder.sh and install-tester.sh, which sit next to it together with
# linkcli-runner-setup.sh; run those as root on the runner:
#
#   sudo sh install-builder.sh --key 'ssh-ed25519 AAAA... linkcli@server'
#   sudo sh install-tester.sh  --key 'ssh-ed25519 AAAA... linkcli@server'
#
# Copy the --key value from LinkCli: Settings > Runners > "Server key" (the
# page shows both commands ready to copy).
#
# What it does, for ROLE:
#   1. creates the runner user linkcli-ROLE (adduser: no password, no sudo,
#      home = the work root; its login shell is the sandbox wrapper),
#   2. creates the work root /srv/linkcli/ROLE, owned by that user,
#   3. installs the server's key as the user's only authorized key
#      (/etc/linkcli-runner/authorized_keys/linkcli-ROLE, root-owned), plus the
#      sshd rules, sandbox and firewall (see linkcli-runner-setup.sh --help),
#   4. writes linkcli-runner-NAME.txt: one line holding the runner's name,
#      role, user, address, work root and this machine's ssh host key. Paste
#      it (or upload the file) in LinkCli: Settings > Runners > "Add runner".
#      Nothing in it is secret.
#
# Options:
#   --key 'LINE'      the LinkCli server's public key (repeatable)
#   --key-file FILE   the same, read from a file
#   --host ADDRESS    how the LinkCli server reaches this machine (default:
#                     this machine's Tailscale IPv4, if Tailscale is up)
#   --name NAME       runner name in LinkCli (default: HOSTNAME-ROLE)
#   --user USER       runner user (default linkcli-ROLE)
#   --root DIR        work root (default /srv/linkcli/ROLE)
#   --out DIR         where to write the registration file (default: the
#                     current directory)
#   -- OPTIONS...     passed on to linkcli-runner-setup.sh install, e.g.
#                     -- --block-lan 192.168.0.0/16 --from 100.64.0.5
# A user that already has its key installed can re-run without --key.
set -eu

PROG=linkcli-runner-role
HERE=$(dirname "$(readlink -f "$0")")
SETUP_SCRIPT=$HERE/linkcli-runner-setup.sh
KEYS_DIR=${LINKCLI_RUNNER_CONF_DIR:-/etc/linkcli-runner}/authorized_keys
HOST_KEY_FILE=${LINKCLI_RUNNER_HOST_KEY_FILE:-/etc/ssh/ssh_host_ed25519_key.pub}

say() { printf '%s\n' "$*"; }
die() { printf '%s: %s\n' "$PROG" "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -eu$/p' "$0" | sed -e '/^set -eu$/d' -e 's/^# \{0,1\}//'; exit "${1:-0}"; }

ROLE=${1:-}
case "$ROLE" in
  builder|tester) shift ;;
  -h|--help) usage 0 ;;
  *) die "first argument must be the role: builder or tester" ;;
esac

KEY_ARGS_FILE=$(mktemp)
trap 'rm -f "$KEY_ARGS_FILE"' EXIT
HOST=""
NAME=""
RUNNER_USER="linkcli-$ROLE"
RUNNER_ROOT="/srv/linkcli/$ROLE"
OUT=""
KEY_COUNT=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --key) printf '%s\n' "${2:?--key needs a public key line}" >> "$KEY_ARGS_FILE"; KEY_COUNT=$((KEY_COUNT + 1)); shift 2 ;;
    --key-file)
      [ -r "${2:?--key-file needs a file}" ] || die "cannot read $2"
      grep -v '^[[:space:]]*\(#\|$\)' "$2" >> "$KEY_ARGS_FILE" || true
      KEY_COUNT=$((KEY_COUNT + 1)); shift 2 ;;
    --host) HOST=${2:?--host needs an address}; shift 2 ;;
    --name) NAME=${2:?--name needs a name}; shift 2 ;;
    --user) RUNNER_USER=${2:?--user needs a name}; shift 2 ;;
    --root) RUNNER_ROOT=${2:?--root needs a directory}; shift 2 ;;
    --out) OUT=${2:?--out needs a directory}; shift 2 ;;
    -h|--help) usage 0 ;;
    --) shift; break ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ "$(id -u)" = 0 ] || die "run as root (sudo sh $0 ...)"
[ -r "$SETUP_SCRIPT" ] || die "linkcli-runner-setup.sh must sit next to this script ($HERE)"

# Every value below ends up in the registration; LinkCli checks them again.
if [ -z "$NAME" ]; then
  base=$(hostname -s 2>/dev/null || hostname)
  base=$(printf '%s' "$base" | tr -c 'A-Za-z0-9._-' '-' | sed -e 's/^[^A-Za-z0-9]*//' -e 's/-*$//')
  NAME="${base:-runner}-$ROLE"
fi
printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' || die "bad --name: $NAME (letters, digits, . _ -)"
printf '%s' "$RUNNER_USER" | grep -Eq '^[a-z_][a-z0-9_-]{0,31}$' || die "bad --user: $RUNNER_USER"
case "$RUNNER_ROOT" in /*) ;; *) die "--root must be an absolute path" ;; esac
RUNNER_ROOT=$(printf '%s' "$RUNNER_ROOT" | sed 's:/*$::')
printf '%s' "$RUNNER_ROOT" | grep -Eq '^(/[A-Za-z0-9_.+-]+)+$' || die "--root may only use letters, digits and _ . + - /"
case "/$RUNNER_ROOT/" in */./*|*/../*) die "--root may not contain . or .. segments" ;; esac

if [ -z "$HOST" ] && command -v tailscale >/dev/null 2>&1; then
  HOST=$(tailscale ip -4 2>/dev/null | head -n 1) || HOST=""
fi
[ -n "$HOST" ] || die "cannot tell how LinkCli reaches this machine; give --host ADDRESS (its IP or DNS name as seen from the LinkCli server)"
printf '%s' "$HOST" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]*$' || die "bad --host: $HOST (an IPv4 address or host name)"

if [ "$KEY_COUNT" -eq 0 ] && [ ! -s "$KEYS_DIR/$RUNNER_USER" ]; then
  die "give the LinkCli server's key: --key 'ssh-ed25519 AAAA...' (Settings > Runners > Server key)"
fi
while IFS= read -r line; do
  case "$line" in
    ssh-ed25519\ *|ssh-rsa\ *|ecdsa-sha2-*\ *) ;;
    *) die "not an ssh public key: $line" ;;
  esac
done < "$KEY_ARGS_FILE"

[ -r "$HOST_KEY_FILE" ] || die "no ed25519 host key at $HOST_KEY_FILE (is openssh-server installed?)"
HOST_KEY=$(awk 'NF >= 2 { print $1 " " $2; exit }' "$HOST_KEY_FILE")
printf '%s' "$HOST_KEY" | grep -Eq '^ssh-ed25519 [A-Za-z0-9+/]+=*$' || die "unexpected host key in $HOST_KEY_FILE"

say "Setting up the $ROLE role on $(hostname):"
say "  runner user   $RUNNER_USER (no password, no sudo, sandboxed login)"
say "  work root     $RUNNER_ROOT"
say "  server key    $([ "$KEY_COUNT" -gt 0 ] && echo "from --key" || echo "keeping $KEYS_DIR/$RUNNER_USER")"
say "  LinkCli name  $NAME, reached at $HOST"
say ""

if [ "$KEY_COUNT" -gt 0 ]; then
  sh "$SETUP_SCRIPT" install --user "$RUNNER_USER" --role "$ROLE" --root "$RUNNER_ROOT" --key-file "$KEY_ARGS_FILE" "$@"
else
  sh "$SETUP_SCRIPT" install --user "$RUNNER_USER" --role "$ROLE" --root "$RUNNER_ROOT" "$@"
fi

# The registration is base64 so that a terminal wrapping or re-flowing the
# long line on copy does no harm: LinkCli ignores whitespace inside it.
JSON=$(printf '{"v":1,"name":"%s","role":"%s","user":"%s","host":"%s","root":"%s","hostKey":"%s"}' \
  "$NAME" "$ROLE" "$RUNNER_USER" "$HOST" "$RUNNER_ROOT" "$HOST_KEY")
REGISTRATION="linkcli-runner:$(printf '%s' "$JSON" | base64 | tr -d '\n')"
OUT=${OUT:-$(pwd)}
OUT_FILE="$OUT/linkcli-runner-$NAME.txt"
printf '%s\n' "$REGISTRATION" > "$OUT_FILE"
if [ -n "${SUDO_USER:-}" ] && id "$SUDO_USER" >/dev/null 2>&1; then
  chown "$SUDO_USER" "$OUT_FILE" 2>/dev/null || true
fi

say ""
say "Done. Register it in LinkCli: Settings > Runners > Add runner, then paste"
say "this line (or upload $OUT_FILE):"
say ""
say "$REGISTRATION"
say ""
