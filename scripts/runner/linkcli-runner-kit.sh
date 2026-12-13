#!/bin/sh
# linkcli-runner-kit: run on the LinkCli server to add a runner. It
#   1. creates the server's runner ssh key once (in the service user's
#      ~/.linkcli/remote-run/runner_ed25519),
#   2. adds the runner to /etc/default/linkcli (LINKCLI_RUNNERS, and
#      LINKCLI_RUNNER_SSH_KEY pointing at that key), and
#   3. writes a folder to copy to the runner. There, `sudo sh install.sh` sets
#      up a locked-down runner user (or one per role) that accepts only this
#      server's key.
#
#   sudo linkcli-runner-kit --name homepc --host 100.64.0.156
#   scp -r linkcli-runner-homepc  you@100.64.0.156:
#   (on the runner)  sudo sh linkcli-runner-homepc/install.sh
#   (back here)      sudo systemctl restart linkcli-server
#
# One machine, several roles: each role gets its own runner user, work root
# and runner entry (named NAME-ROLE), so a builder cannot touch the tester's
# files. For example
#
#   sudo linkcli-runner-kit --name homepc --host 100.64.0.156 --role builder --role tester
#
# adds runners homepc-builder (user linkcli-builder, root /srv/linkcli/builder)
# and homepc-tester (user linkcli-tester, root /srv/linkcli/tester).
#
# Options:
#   --name NAME        runner name shown in LinkCli (letters, digits, _ -)
#   --host ADDRESS     how this server reaches the runner (IP or host name)
#   --user USER        runner account to create there (default linkcli)
#   --root DIR         the directory on the runner the server may read and
#                      write, where projects are synced and run (default
#                      /projects; an existing one keeps its owners, see the
#                      setup script)
#   --role ROLE[:USER[:ROOT]]
#                      add a runner user for this role (builder, tester);
#                      repeatable. USER defaults to linkcli-ROLE and ROOT to
#                      /srv/linkcli/ROLE. Replaces --user and --root.
#   --from ADDR|any    only accept the key from this address (default: this
#                      server's Tailscale IPv4 when --host is a Tailscale
#                      address, otherwise any)
#   --out DIR          where to write the folder (default ./linkcli-runner-NAME)
#   --service-user U   the LinkCli service user (default: from the service setup)
#   --no-config        do not edit /etc/default/linkcli
#   -- OPTIONS...      passed on to the runner's install (e.g. -- --block-lan 192.168.0.0/16)
set -eu

PROG=linkcli-runner-kit
# Resolved through the /usr/bin symlink the package installs.
HERE=$(dirname "$(readlink -f "$0")")
SETUP_SCRIPT=$HERE/linkcli-runner-setup.sh
# Overridable for testing.
SETTINGS=${LINKCLI_SETTINGS_FILE:-/etc/default/linkcli}
USER_DROPIN=/etc/systemd/system/linkcli-server.service.d/user.conf

NAME=""
HOST=""
RUNNER_USER=""
RUNNER_ROOT=""
ROLES=""
FROM=""
OUT=""
SERVICE_USER=""
EDIT_CONFIG=1
EXTRA=""

say() { printf '%s\n' "$*"; }
die() { printf '%s: %s\n' "$PROG" "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -eu$/p' "$0" | sed -e '/^set -eu$/d' -e 's/^# \{0,1\}//'; exit "${1:-0}"; }

# Quotes a value for a POSIX shell command line.
shell_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --name) NAME=${2:?}; shift 2 ;;
    --host) HOST=${2:?}; shift 2 ;;
    --user) RUNNER_USER=${2:?}; shift 2 ;;
    --root) RUNNER_ROOT=${2:?}; shift 2 ;;
    --role) ROLES="$ROLES ${2:?}"; shift 2 ;;
    --from) FROM=${2:?}; shift 2 ;;
    --out) OUT=${2:?}; shift 2 ;;
    --service-user) SERVICE_USER=${2:?}; shift 2 ;;
    --no-config) EDIT_CONFIG=0; shift ;;
    --) shift; for arg in "$@"; do EXTRA="$EXTRA $(shell_quote "$arg")"; done; break ;;
    -h|--help) usage 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "run as root (sudo $PROG ...)"
[ -n "$NAME" ] && [ -n "$HOST" ] || usage 1
case "$NAME" in *[!A-Za-z0-9_-]*) die "--name may only use letters, digits, _ and -" ;; esac
case "$HOST" in *[!A-Za-z0-9.:_-]*|-*) die "bad --host: $HOST" ;; esac

# The identities to set up, one "runner-name role user root" line each.
IDENTITIES=""
add_identity() {
  case "$3" in ''|*[!a-z0-9_-]*|-*) die "bad user: $3" ;; esac
  case "$4" in /*) ;; *) die "the root must be an absolute path: $4" ;; esac
  case "$4" in *[!A-Za-z0-9_./-]*) die "the root may only use letters, digits and _ . / -: $4" ;; esac
  IDENTITIES="$IDENTITIES$1 ${2:--} $3 $4
"
}
if [ -n "$ROLES" ]; then
  [ -z "$RUNNER_USER$RUNNER_ROOT" ] || die "with --role, give the user and root as --role ROLE:USER:ROOT"
  seen=""
  for spec in $ROLES; do
    role=${spec%%:*}
    rest=${spec#"$role"}; rest=${rest#:}
    user=${rest%%:*}; root=${rest#"$user"}; root=${root#:}
    case "$role" in ''|*[!a-z0-9_-]*|-*) die "bad role: $role (lower-case letters, digits, _ -)" ;; esac
    case " $seen " in *" $role "*) die "role $role given twice" ;; esac
    seen="$seen $role"
    add_identity "$NAME-$role" "$role" "${user:-linkcli-$role}" "${root:-/srv/linkcli/$role}"
  done
else
  add_identity "$NAME" "" "${RUNNER_USER:-linkcli}" "${RUNNER_ROOT:-/projects}"
fi
[ -r "$SETUP_SCRIPT" ] || die "missing $SETUP_SCRIPT"
command -v ssh-keygen >/dev/null 2>&1 || die "ssh-keygen is missing (install openssh-client)"

# The service user owns the key: LinkCli's ssh runs as that user.
if [ -z "$SERVICE_USER" ]; then
  SERVICE_USER=$(sed -n 's/^User=//p' "$USER_DROPIN" 2>/dev/null | tail -n 1)
  [ -n "$SERVICE_USER" ] || SERVICE_USER=${SUDO_USER:-root}
fi
id "$SERVICE_USER" >/dev/null 2>&1 || die "no such user: $SERVICE_USER"
SERVICE_HOME=$(getent passwd "$SERVICE_USER" | cut -d: -f6)
SERVICE_GROUP=$(id -gn "$SERVICE_USER")
DATA_DIR=$(sed -n 's/^[[:space:]]*LINKCLI_DATA_DIR=//p' "$SETTINGS" 2>/dev/null | tail -n 1 | sed -e 's/^["'\'']//' -e 's/["'\'']$//')
[ -n "$DATA_DIR" ] || DATA_DIR=$SERVICE_HOME/.linkcli
KEY_DIR=$DATA_DIR/remote-run
KEY=$KEY_DIR/runner_ed25519

# 1. The key (made once, reused for every runner).
if [ ! -f "$KEY" ]; then
  install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$KEY_DIR"
  ssh-keygen -q -t ed25519 -N '' -C "linkcli@$(hostname)" -f "$KEY"
  chown "$SERVICE_USER:$SERVICE_GROUP" "$KEY" "$KEY.pub"
  chmod 0600 "$KEY"
  say "Created the runner key $KEY (owned by $SERVICE_USER)."
else
  say "Using the existing runner key $KEY."
fi

# Only accept the key from this server's address when it is clear which one
# the runner will see: a Tailscale address on both ends.
if [ -z "$FROM" ]; then
  case "$HOST" in
    100.*)
      second=$(printf '%s' "$HOST" | cut -d. -f2)
      if [ "$second" -ge 64 ] 2>/dev/null && [ "$second" -le 127 ] && command -v tailscale >/dev/null 2>&1; then
        FROM=$(tailscale ip -4 2>/dev/null | head -n 1 || true)
      fi ;;
  esac
fi
[ "$FROM" = any ] && FROM=""
case "$FROM" in *[!0-9a-fA-F.:/,*?]*) die "bad --from: $FROM" ;; esac

# 2. The folder for the runner.
OUT=${OUT:-./linkcli-runner-$NAME}
install -d -m 0755 "$OUT"
install -m 0644 "$SETUP_SCRIPT" "$OUT/linkcli-runner-setup.sh"
install -m 0644 "$KEY.pub" "$OUT/linkcli-server.pub"
from_option=""
[ -n "$FROM" ] && from_option=" --from $(shell_quote "$FROM")"
{
  cat <<EOF
#!/bin/sh
# Made by $PROG on $(hostname) for runner "$NAME". Run as root on the runner:
#   sudo sh install.sh            (extra options are passed on to every
#                                  runner user's install, see --help)
set -eu
here=\$(cd "\$(dirname "\$0")" && pwd)
EOF
  printf '%s' "$IDENTITIES" | while read -r runner role user root; do
    role_option=""
    [ "$role" = - ] || role_option=" --role $(shell_quote "$role")"
    cat <<EOF
echo "== runner $runner: user $user, work root $root"
sh "\$here/linkcli-runner-setup.sh" install \\
  --user $(shell_quote "$user") --root $(shell_quote "$root")$role_option \\
  --key-file "\$here/linkcli-server.pub"$from_option$EXTRA "\$@"
EOF
  done
} > "$OUT/install.sh"
chmod 0755 "$OUT/install.sh"
{
  say "LinkCli runner kit for \"$NAME\" (from LinkCli server $(hostname))."
  say ""
  say "On the runner, as root:   sudo sh install.sh"
  printf '%s' "$IDENTITIES" | while read -r runner role user root; do
    if [ "$role" = - ]; then label="runner $runner"; else label="runner $runner (role $role)"; fi
    say "  - $label: creates user $user; the server may read and write $root"
  done
  cat <<EOF
    (a folder is created if it does not exist yet; if it does, its files
    keep their owners and the user gets read-write on them through ACLs)
  - every command from LinkCli runs in a sandbox that sees only its user's
    folder; folders of different users may not overlap
  - ssh login only with the key in linkcli-server.pub${FROM:+, only from $FROM}
List runner users:        sudo sh linkcli-runner-setup.sh list
Check them later:         sudo sh linkcli-runner-setup.sh audit [--user USER]
Remove one:               sudo sh linkcli-runner-setup.sh uninstall --user USER
EOF
} > "$OUT/README.txt"

# 3. Register the runner with this server.
set_setting() {
  if grep -qE "^[[:space:]]*$1=" "$SETTINGS"; then
    tmp=$(mktemp); awk -v key="$1" -v value="$2" '
      $0 ~ "^[[:space:]]*" key "=" { if (!done) { print key "=" value; done = 1 }; next }
      { print }' "$SETTINGS" > "$tmp"
    cat "$tmp" > "$SETTINGS"; rm -f "$tmp"
  else
    printf '\n# Added by %s\n%s=%s\n' "$PROG" "$1" "$2" >> "$SETTINGS"
  fi
}
if [ "$EDIT_CONFIG" = 1 ]; then
  [ -f "$SETTINGS" ] || die "$SETTINGS not found; use --no-config and set the runner up by hand"
  cp -p "$SETTINGS" "$SETTINGS.bak-runner-kit"
  current=$(sed -n 's/^[[:space:]]*LINKCLI_RUNNERS=//p' "$SETTINGS" | tail -n 1 | sed -e 's/^["'\'']//' -e 's/["'\'']$//')
  entries=""
  # Entries look like name=... or name:role=...; ours replace any of the same name.
  ours=$(printf '%s' "$IDENTITIES" | while read -r runner role user root; do printf ' %s ' "$runner"; done)
  for entry in $(printf '%s' "$current" | tr ',' ' '); do
    entry_name=${entry%%=*}; entry_name=${entry_name%%:*}
    case "$ours" in *" $entry_name "*) ;; *) entries="${entries:+$entries,}$entry" ;; esac
  done
  added=$(printf '%s' "$IDENTITIES" | while read -r runner role user root; do
    label=$runner; [ "$role" = - ] || label="$runner:$role"
    printf '%s,' "$label=$user@$HOST:$root"
  done)
  entries="${entries:+$entries,}${added%,}"
  set_setting LINKCLI_RUNNERS "$entries"
  set_setting LINKCLI_RUNNER_SSH_KEY "$KEY"
  say "Updated $SETTINGS (backup: $SETTINGS.bak-runner-kit):"
  say "  LINKCLI_RUNNERS=$entries"
  say "  LINKCLI_RUNNER_SSH_KEY=$KEY"
fi

cat <<EOF

Kit written to $OUT. Next:
  1. copy it to the runner:   scp -r $OUT <you>@$HOST:
  2. on the runner:           sudo sh $(basename "$OUT")/install.sh
  3. here:                    sudo systemctl restart linkcli-server
EOF
[ -z "$FROM" ] || say "The runner will accept this key only from $FROM."
