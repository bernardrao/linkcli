#!/bin/sh
# linkcli-runner-setup: prepares a machine to be a LinkCli runner, locked down
# so the LinkCli server that drives it can build and run its projects there
# without being able to look at anything else on the machine.
#
# Usually you do not call this directly: on the LinkCli server run
# `sudo linkcli-runner-kit --name NAME --host ADDRESS`, copy the folder it makes
# to the runner and run `sudo sh install.sh` there. By hand, as root on the runner:
#
#   sudo sh linkcli-runner-setup.sh install --root /projects \
#        --key-file linkcli-server.pub --from 100.64.0.5
#   sudo sh linkcli-runner-setup.sh list
#   sudo sh linkcli-runner-setup.sh audit [--user USER]
#   sudo sh linkcli-runner-setup.sh uninstall [--user USER]
#
# One machine can hold several runner users, one per role (e.g. a builder and
# a tester), each with its own work root, sandbox, sshd rules and firewall:
#
#   sudo sh linkcli-runner-setup.sh install --user linkcli-builder --role builder \
#        --root /srv/linkcli/builder --key-file linkcli-server.pub
#   sudo sh linkcli-runner-setup.sh install --user linkcli-tester --role tester \
#        --root /srv/linkcli/tester --key-file linkcli-server.pub
#
# Each user's settings are remembered (/etc/linkcli-runner/users/USER.conf), so
# re-running a command for a user needs only --user; with a single runner user
# installed, not even that. Work roots of different users may not overlap, so
# one role cannot write another's files.
#
# What `install` sets up (it is safe to run again, e.g. to change options):
#   - The work root (--root, default /projects) is the one directory the
#     server gets, read-write: it syncs projects into it and runs them there.
#     A directory that already exists (with your files in it) keeps its
#     owners; the runner user is granted rwX on it with ACLs (default ACLs too,
#     so new files stay shared). A new one is created for the runner user.
#   - A dedicated user (--user, default `linkcli`) whose home is the work root. No
#     password, no sudo, no groups. Inside the sandbox HOME is
#     <root>/.linkcli-home, so caches (npm, pip...) do not litter the root.
#   - Its login shell is a wrapper that runs every command LinkCli sends (the
#     job scripts and rsync alike) inside a bubblewrap sandbox: the work root is
#     the only writable place; /usr and /etc are read-only; /home, /root, /srv,
#     /mnt, /media, /var, other projects... are simply not there. Interactive
#     logins are refused. If the sandbox cannot start, nothing runs.
#   - sshd rules for that user: key login only, keys read from a root-owned
#     file (a job cannot add or loosen keys), no port/agent/X11 forwarding, no TTY.
#   - On Ubuntu 23.10+ (which restricts user namespaces), a private copy of
#     bwrap that only this user can run, with an AppArmor profile allowing it.
# Optional:
#   --role ROLE         what LinkCli uses this user for (builder, tester...);
#                       recorded and shown by list/audit.
#   --no-network        jobs get no network at all (breaks npm install etc.)
#   --block-lan CIDR    jobs cannot reach these networks (e.g. 192.168.0.0/16);
#                       the internet stays reachable. Repeatable.
#   --hide-processes    other users' processes become invisible to everyone
#                       but root and the `linkcli-procview` group (hidepid);
#                       can upset desktop components, so it is off by default.
#   --expose PATH       also make PATH visible, read-only (toolchains under
#                       /opt, a shared SDK...). Repeatable.
#   --share PATH        also make PATH visible and writable, the same way as
#                       an existing work root (ACLs). Repeatable.
# Re-running install with a different --root / without a --share takes the
# runner's ACLs off what is no longer shared; uninstall takes all of them off.
#
# LinkCli logs in with its key through the normal OpenSSH server. Tailscale SSH
# (key-less tailnet logins) bypasses sshd's rules above; `audit` warns if it is on.
set -eu

PROG=linkcli-runner-setup
LIB_DIR=/usr/local/lib/linkcli-runner
CONF_DIR=/etc/linkcli-runner
USERS_DIR=$CONF_DIR/users
APPARMOR_PROFILE=/etc/apparmor.d/linkcli-runner-bwrap
FSTAB_MARK='# linkcli-runner: hide processes'
PROCVIEW_GROUP=linkcli-procview
CANARY_DIR=/var/lib/linkcli-runner-canary
# The single-user layout of earlier versions; install moves a user off it.
LEGACY_STATE=$CONF_DIR/runner.conf
LEGACY_WRAPPER=$LIB_DIR/runner-shell
LEGACY_BWRAP=$LIB_DIR/bwrap
LEGACY_SSHD_DROPIN=/etc/ssh/sshd_config.d/50-linkcli-runner.conf
LEGACY_FIREWALL_UNIT=/etc/systemd/system/linkcli-runner-firewall.service
LEGACY_FIREWALL_RULES=$CONF_DIR/firewall.nft
LEGACY_NFT_TABLE=linkcli_runner
NL='
'

RUNNER_USER=linkcli
RUNNER_ROOT=/projects
ROLE=""
LEGACY_LAYOUT=0
KEY_LINES=""
KEY_FROM=""
NO_NETWORK=0
BLOCK_LAN=""
HIDE_PROCESSES=0
EXPOSE=""
SHARE=""
PREV_SHARE=""
PREV_TRAVERSE=""

say() { printf '%s\n' "$*"; }

# Files under /etc that the runner user can read and that look like they hold
# secrets (passwords, tokens, private keys). Jobs see /etc read-only, so
# install masks these. Searched as that user: a world-readable file inside a
# directory it cannot enter is not exposed (and could not be masked either).
find_etc_secrets() {
  su -s /bin/sh -c "find /etc -xdev -type f -readable -print0 2>/dev/null \
    | xargs -0 grep -lsIE '(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY)[A-Z_]*[[:space:]]*=[[:space:]]*[^[:space:]#]|BEGIN [A-Z ]*PRIVATE KEY' 2>/dev/null" \
    "$RUNNER_USER" || true
}
warn() { printf '%s: warning: %s\n' "$PROG" "$*" >&2; }
die() { printf '%s: %s\n' "$PROG" "$*" >&2; exit 1; }

usage() {
  sed -n '2,/^set -eu$/p' "$0" | sed -e '/^set -eu$/d' -e 's/^# \{0,1\}//'
  exit "${1:-0}"
}

need_root() { [ "$(id -u)" -eq 0 ] || die "run as root (sudo sh $0 ...)"; }

# Appends one line to a newline-separated list variable.
append() {
  eval "_cur=\$$1"
  if [ -n "$_cur" ]; then _cur="$_cur$NL$2"; else _cur=$2; fi
  eval "$1=\$_cur"
}

check_user_name() {
  case "$1" in ''|*[!a-z0-9_-]*|-*) die "bad user name: $1" ;; esac
}

# Where each piece of a runner user lives; every user has its own.
set_paths() {
  WRAPPER=$LIB_DIR/runner-shell-$RUNNER_USER
  BWRAP_COPY=$LIB_DIR/bwrap-$RUNNER_USER
  SSHD_DROPIN=/etc/ssh/sshd_config.d/50-linkcli-runner-$RUNNER_USER.conf
  FIREWALL_UNIT_NAME=linkcli-runner-firewall-$RUNNER_USER.service
  FIREWALL_UNIT=/etc/systemd/system/$FIREWALL_UNIT_NAME
  FIREWALL_RULES=$CONF_DIR/firewall-$RUNNER_USER.nft
  NFT_TABLE=linkcli_runner_$(printf '%s' "$RUNNER_USER" | tr '-' '_')
  STATE_FILE=$USERS_DIR/$RUNNER_USER.conf
}

# A state file left by the single-user version becomes that user's state file;
# its sandbox, sshd and firewall pieces keep working until install (or
# uninstall) for that user replaces them.
migrate_legacy_state() {
  [ -f "$LEGACY_STATE" ] || return 0
  _user=$(sed -n 's/^RUNNER_USER=//p' "$LEGACY_STATE")
  [ -n "$_user" ] || _user=linkcli
  check_user_name "$_user"
  install -d -m 0755 "$USERS_DIR"
  { cat "$LEGACY_STATE"; echo "LEGACY_LAYOUT=1"; } > "$USERS_DIR/$_user.conf"
  rm -f "$LEGACY_STATE"
}

# The installed runner users, one per line.
installed_users() {
  for _file in "$USERS_DIR"/*.conf; do
    [ -f "$_file" ] && basename "$_file" .conf
  done
  return 0
}

state_value() { sed -n "s/^$2=//p" "$USERS_DIR/$1.conf" 2>/dev/null; }

# Which runner user a command is about: --user if given, else the only one
# installed, else (for install only) the default.
select_user() {
  _want=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --user) _want=${2:-}; break ;;
    esac
    shift
  done
  users=$(installed_users)
  if [ -n "$_want" ]; then
    RUNNER_USER=$_want
  elif [ "$(printf '%s' "$users" | grep -c .)" = 1 ]; then
    RUNNER_USER=$users
  elif [ -n "$users" ] && [ "$COMMAND" != install ]; then
    die "several runner users are installed ($(printf '%s' "$users" | tr '\n' ' ' | sed 's/ $//')); pick one with --user"
  elif [ -n "$users" ]; then
    die "several runner users are installed; say which one to (re)install with --user"
  fi
  check_user_name "$RUNNER_USER"
  set_paths
}

# The remembered settings of this user, so later commands need no options.
load_state() {
  [ -f "$STATE_FILE" ] || return 0
  _root=$(state_value "$RUNNER_USER" RUNNER_ROOT)
  [ -n "$_root" ] && RUNNER_ROOT=$_root
  ROLE=$(state_value "$RUNNER_USER" ROLE)
  PREV_SHARE=$(state_value "$RUNNER_USER" SHARED)
  PREV_TRAVERSE=$(state_value "$RUNNER_USER" TRAVERSED)
  [ "$(state_value "$RUNNER_USER" LEGACY_LAYOUT)" = 1 ] && LEGACY_LAYOUT=1
  return 0
}

# True when one of two directories is the other or lies inside it.
paths_overlap() {
  case "$1/" in "$2/"*) return 0 ;; esac
  case "$2/" in "$1/"*) return 0 ;; esac
  return 1
}

# Runner users are kept apart: no user's work root or shares may overlap
# another user's work root or shares.
check_isolation() {
  for other in $(installed_users); do
    [ "$other" = "$RUNNER_USER" ] && continue
    other_paths="$(state_value "$other" RUNNER_ROOT) $(state_value "$other" SHARED)"
    for mine in "$RUNNER_ROOT" $SHARE; do
      for theirs in $other_paths; do
        if paths_overlap "$mine" "$theirs"; then
          die "$mine overlaps $theirs, which runner user $other uses; give each user its own directory (or uninstall $other first)"
        fi
      done
    done
  done
}

parse_options() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --user) [ "${2:?--user needs a name}" = "$RUNNER_USER" ] || die "--user given twice"; shift 2 ;;
      --role) ROLE=${2:?--role needs a name}; shift 2 ;;
      --root) RUNNER_ROOT=${2:?--root needs a directory}; shift 2 ;;
      --key) append KEY_LINES "${2:?--key needs a public key line}"; shift 2 ;;
      --key-file)
        [ -r "${2:?--key-file needs a file}" ] || die "cannot read $2"
        while IFS= read -r line || [ -n "$line" ]; do
          case "$line" in ''|'#'*) ;; *) append KEY_LINES "$line" ;; esac
        done < "$2"
        shift 2 ;;
      --from) KEY_FROM=${2:?--from needs addresses}; shift 2 ;;
      --no-network) NO_NETWORK=1; shift ;;
      --block-lan) append BLOCK_LAN "${2:?--block-lan needs a CIDR}"; shift 2 ;;
      --hide-processes) HIDE_PROCESSES=1; shift ;;
      --expose) append EXPOSE "${2:?--expose needs a path}"; shift 2 ;;
      --share) append SHARE "$(printf '%s' "${2:?--share needs a directory}" | sed 's:/*$::')"; shift 2 ;;
      -h|--help) usage 0 ;;
      *) die "unknown option: $1 (see --help)" ;;
    esac
  done
  case "$ROLE" in *[!a-z0-9_-]*|-*) die "bad role: $ROLE (lower-case letters, digits, _ -)" ;; esac
  case "$RUNNER_ROOT" in /*) ;; *) die "--root must be an absolute path" ;; esac
  case "$RUNNER_ROOT" in *[!A-Za-z0-9_./-]*) die "--root may only use letters, digits and _ . / -" ;; esac
  RUNNER_ROOT=$(printf '%s' "$RUNNER_ROOT" | sed 's:/*$::')
  case "$RUNNER_ROOT" in ''|/usr|/usr/*|/etc|/etc/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/boot|/boot/*|/run|/run/*|/root|/root/*|/home|/var|/tmp|/bin|/sbin|/lib|/lib64|/lib32) die "--root cannot be ${RUNNER_ROOT:-/}" ;; esac
  for path in $EXPOSE; do
    case "$path" in /*) ;; *) die "--expose needs absolute paths: $path" ;; esac
    case "$path" in *[!A-Za-z0-9_./-]*) die "--expose path may only use letters, digits and _ . / -: $path" ;; esac
  done
  for path in $SHARE; do
    case "$path" in /*) ;; *) die "--share needs absolute paths: $path" ;; esac
    case "$path" in *[!A-Za-z0-9_./-]*|*/../*|*/..) die "--share path may only use letters, digits and _ . / -: $path" ;; esac
    case "$path" in ''|/usr|/usr/*|/etc|/etc/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/boot|/boot/*|/run|/run/*|/root|/root/*|/home|/var|/tmp|/bin|/sbin|/lib|/lib64|/lib32) die "--share cannot be ${path:-/}" ;; esac
    [ -d "$path" ] || die "--share: no such directory: $path"
  done
  for cidr in $BLOCK_LAN; do
    case "$cidr" in *[!0-9a-fA-F.:/]*|'') die "bad --block-lan network: $cidr" ;; esac
  done
  case "$KEY_FROM" in *[!0-9a-fA-F.:/,*?a-zA-Z-]*) die "bad --from value: $KEY_FROM" ;; esac
}

# ---------------------------------------------------------------- packages

install_packages() {
  missing=""
  command -v rsync >/dev/null 2>&1 || missing="$missing rsync"
  command -v bwrap >/dev/null 2>&1 || missing="$missing bubblewrap"
  if [ -n "$BLOCK_LAN" ] && ! command -v nft >/dev/null 2>&1; then missing="$missing nftables"; fi
  if [ -n "$SHARE$PREV_SHARE" ] && ! command -v setfacl >/dev/null 2>&1; then missing="$missing acl"; fi
  [ -n "$missing" ] || return 0
  say "Installing:$missing"
  if command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y $missing
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y $missing
  elif command -v pacman >/dev/null 2>&1; then
    pacman -S --noconfirm $missing
  else
    die "install these packages first:$missing"
  fi
}

# ------------------------------------------------------------------- user

# An existing work root that is not the runner user's own (e.g. /projects with
# your projects in it) is shared through ACLs like --share, never chowned.
prepare_root() {
  ROOT_IS_SHARED=0
  if [ -d "$RUNNER_ROOT" ] && [ "$(stat -c %U "$RUNNER_ROOT")" != "$RUNNER_USER" ]; then
    ROOT_IS_SHARED=1
    in_list "$RUNNER_ROOT" "$SHARE" || SHARE="$RUNNER_ROOT${SHARE:+$NL$SHARE}"
  elif [ -e "$RUNNER_ROOT" ] && [ ! -d "$RUNNER_ROOT" ]; then
    die "--root $RUNNER_ROOT exists and is not a directory"
  fi
}

setup_user() {
  if ! id "$RUNNER_USER" >/dev/null 2>&1; then
    useradd --system --no-create-home --home-dir "$RUNNER_ROOT" --shell /bin/sh \
      --comment "LinkCli runner" "$RUNNER_USER" 2>/dev/null \
      || useradd -r -M -d "$RUNNER_ROOT" -s /bin/sh -c "LinkCli runner" "$RUNNER_USER"
    say "Created user $RUNNER_USER (home $RUNNER_ROOT)"
  fi
  home=$(getent passwd "$RUNNER_USER" | cut -d: -f6)
  if [ "$home" != "$RUNNER_ROOT" ] && ! usermod -d "$RUNNER_ROOT" "$RUNNER_USER" 2>/dev/null; then
    # usermod refuses while the user has processes; often that is only the
    # systemd --user manager a recent session left behind.
    systemctl stop "user@$(id -u "$RUNNER_USER").service" 2>/dev/null || true
    usermod -d "$RUNNER_ROOT" "$RUNNER_USER" \
      || die "$RUNNER_USER still has jobs running (ps -u $RUNNER_USER); stop them, then re-run"
  fi
  group=$(id -gn "$RUNNER_USER")
  [ "$ROOT_IS_SHARED" = 1 ] || install -d -m 0750 -o "$RUNNER_USER" -g "$group" "$RUNNER_ROOT"
  install -d -m 0700 -o "$RUNNER_USER" -g "$group" "$RUNNER_ROOT/.linkcli-home"
  # No password login, no sudo, no supplementary groups.
  passwd -l "$RUNNER_USER" >/dev/null 2>&1 || true
  usermod -G "" "$RUNNER_USER" >/dev/null 2>&1 || true
  if [ -d /etc/sudoers.d ] && grep -rlsE "^[^#]*\b$RUNNER_USER\b" /etc/sudoers /etc/sudoers.d >/dev/null 2>&1; then
    warn "$RUNNER_USER is mentioned in sudoers; remove that, a runner must not have sudo"
  fi
}

# ------------------------------------------------------------------ shares

in_list() { printf '%s\n' "$2" | tr ' ' '\n' | grep -qxF -- "$1"; }

# Takes the runner user's ACL entries off a shared tree (files the runner user
# owns keep their owner rights, of course).
revoke_share() {
  [ -d "$1" ] || return 0
  # Default entries exist only on directories, so they go in a second pass.
  setfacl -R -P -x "u:$RUNNER_USER" "$1" 2>/dev/null || true
  find "$1" -xdev -type d -exec setfacl -x "d:u:$RUNNER_USER" {} + 2>/dev/null || true
  say "Stopped sharing $1 with $RUNNER_USER."
}

setup_shares() {
  TRAVERSE=""
  for path in $PREV_SHARE; do
    in_list "$path" "$SHARE" || revoke_share "$path"
  done
  for dir in $PREV_TRAVERSE; do
    setfacl -x "u:$RUNNER_USER" "$dir" 2>/dev/null || true
  done
  for path in $SHARE; do
    say "Sharing $path with $RUNNER_USER (read-write; setting ACLs, may take a while)..."
    setfacl -R -P -m "u:$RUNNER_USER:rwX,d:u:$RUNNER_USER:rwX" "$path"
    # The sandbox can only mount what the user can reach: let it pass through
    # parent directories it could not otherwise enter (search right only).
    dir=$(dirname "$path")
    while [ "$dir" != / ]; do
      if ! su -s /bin/sh -c "test -x '$dir'" "$RUNNER_USER" 2>/dev/null; then
        setfacl -m "u:$RUNNER_USER:x" "$dir"
        in_list "$dir" "$TRAVERSE" || TRAVERSE="${TRAVERSE:+$TRAVERSE }$dir"
      fi
      dir=$(dirname "$dir")
    done
  done
}

# ---------------------------------------------------------------- sandbox

# Ubuntu 23.10+ blocks user namespaces for unconfined programs; give only our
# private bwrap copy the right, instead of relaxing it system-wide.
userns_restricted() {
  [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]
}

setup_bwrap() {
  install -d -m 0755 "$LIB_DIR" "$CONF_DIR"
  # One copy per runner user, runnable only by that user's group (runner users
  # have no supplementary groups to share one through). Re-copied on every
  # install: a bubblewrap upgrade leaves an old copy behind.
  install -m 0750 -o root -g "$(id -gn "$RUNNER_USER")" "$(command -v bwrap)" "$BWRAP_COPY"
  if userns_restricted; then
    command -v apparmor_parser >/dev/null 2>&1 || die "AppArmor restricts user namespaces but apparmor_parser is missing"
    cat > "$APPARMOR_PROFILE" <<EOF
# Installed by $PROG: lets the LinkCli runner users' private bwrap copies
# create user namespaces, which Ubuntu otherwise restricts. No other program
# is affected. ($LIB_DIR is root's; bwrap is the single-user version's copy.)
abi <abi/4.0>,
include <tunables/global>

profile linkcli-runner-bwrap $LIB_DIR/bwrap{,-*} flags=(unconfined) {
  userns,
  include if exists <local/linkcli-runner-bwrap>
}
EOF
    apparmor_parser -r "$APPARMOR_PROFILE"
  fi
  if [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" = 0 ]; then
    die "user namespaces are disabled (kernel.unprivileged_userns_clone=0); enable them for bwrap"
  fi
  if [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 1)" = 0 ]; then
    die "user namespaces are disabled (user.max_user_namespaces=0); raise it for bwrap"
  fi
}

write_wrapper() {
  # Shares first: the work root may sit inside one and must stay mounted on top.
  shares=""
  for path in $SHARE; do shares="$shares --bind $path $path"; done
  binds=""
  for path in $EXPOSE; do binds="$binds --ro-bind-try $path $path"; done
  # Secret-looking files in /etc are replaced by an empty file in the sandbox.
  # Re-run install after adding such files; audit lists what is masked.
  masked=0
  for path in $(find_etc_secrets | grep -E '^/etc/[A-Za-z0-9_./@+-]+$' || true); do
    binds="$binds --ro-bind /dev/null $path"; masked=$((masked + 1))
  done
  [ "$masked" = 0 ] || say "Hiding $masked secret-looking file(s) under /etc from jobs (see audit)."

  network=""
  [ "$NO_NETWORK" = 1 ] && network="--unshare-net"
  tmp="$WRAPPER.tmp.$$"
  cat > "$tmp" <<EOF
#!/bin/sh
# Login shell of the LinkCli runner user, written by $PROG. Every command
# LinkCli sends over ssh (job scripts, rsync) arrives here as \`-c COMMAND\` and
# runs inside a bubblewrap sandbox. There is deliberately no fallback: if the
# sandbox cannot start, the command does not run.
#
# No --unshare-pid / --die-with-parent: jobs are detached and must outlive the
# ssh session that started them, and a later session must be able to see and
# signal them.
case "\$#:\${1:-}" in
  2:-c) ;;
  *) echo "linkcli-runner: only commands from LinkCli are allowed here (no interactive login)" >&2; exit 126 ;;
esac
exec $BWRAP_COPY \\
  --ro-bind /usr /usr \\
  --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib \\
  --symlink usr/lib64 /lib64 --symlink usr/lib32 /lib32 \\
  --ro-bind /etc /etc \\
  --ro-bind-try /run/systemd/resolve /run/systemd/resolve \\
  --ro-bind /proc /proc \\
  --dev /dev \\
  --tmpfs /tmp --tmpfs /var/tmp --tmpfs /run/user \\
  $(printf '%s' "$shares" | sed 's/^ //')${shares:+ }--bind $RUNNER_ROOT $RUNNER_ROOT$binds \\
  --chdir $RUNNER_ROOT \\
  --unshare-ipc --unshare-uts --unshare-cgroup-try $network \\
  --setenv HOME $RUNNER_ROOT/.linkcli-home --setenv SHELL /bin/bash --setenv USER $RUNNER_USER --setenv LOGNAME $RUNNER_USER \\
  --setenv TMPDIR /tmp \\
  /bin/bash -c "\$2"
EOF
  chmod 0755 "$tmp"
  mv -f "$tmp" "$WRAPPER"
  # On merged-/usr systems /bin etc. are symlinks; on others they are real
  # directories that the wrapper must bind instead.
  for dir in /bin /sbin /lib /lib64 /lib32; do
    if [ -d "$dir" ] && [ ! -L "$dir" ]; then
      sed -i "s#--symlink usr${dir} ${dir}#--ro-bind-try ${dir} ${dir}#" "$WRAPPER"
    fi
  done
  grep -qx "$WRAPPER" /etc/shells 2>/dev/null || echo "$WRAPPER" >> /etc/shells
  [ "$(getent passwd "$RUNNER_USER" | cut -d: -f7)" = "$WRAPPER" ] || usermod -s "$WRAPPER" "$RUNNER_USER"
}

# -------------------------------------------------------------------- sshd

setup_sshd() {
  install -d -m 0755 "$CONF_DIR/authorized_keys"
  keyfile="$CONF_DIR/authorized_keys/$RUNNER_USER"
  if [ -n "$KEY_LINES" ]; then
    options="restrict"
    [ -n "$KEY_FROM" ] && options="$options,from=\"$KEY_FROM\""
    printf '%s\n' "$KEY_LINES" | while IFS= read -r key; do
      case "$key" in
        ssh-*|ecdsa-*|sk-*) printf '%s %s\n' "$options" "$key" ;;
        *) printf '%s\n' "$key" ;;  # already carries its own options
      esac
    done > "$keyfile.tmp"
    mv -f "$keyfile.tmp" "$keyfile"
  fi
  [ -f "$keyfile" ] || : > "$keyfile"
  chown root:root "$keyfile"; chmod 0644 "$keyfile"

  if ! command -v sshd >/dev/null 2>&1 && [ ! -x /usr/sbin/sshd ]; then
    warn "no OpenSSH server here; LinkCli can only reach this runner through Tailscale SSH (see audit)"
    return 0
  fi
  [ -d /etc/ssh/sshd_config.d ] || install -d -m 0755 /etc/ssh/sshd_config.d
  if ! grep -qiE '^[[:space:]]*Include[[:space:]].*sshd_config\.d' /etc/ssh/sshd_config; then
    warn "/etc/ssh/sshd_config does not include sshd_config.d/*.conf; add 'Include /etc/ssh/sshd_config.d/*.conf' at its top, then re-run"
  fi
  cat > "$SSHD_DROPIN" <<EOF
# Written by $PROG. The LinkCli runner user may only run commands, with a key
# listed in a root-owned file, and may not tunnel anywhere.
Match User $RUNNER_USER
    AuthorizedKeysFile $CONF_DIR/authorized_keys/%u
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    DisableForwarding yes
    PermitTunnel no
    PermitTTY no
    PermitUserRC no
# Back to the global settings: files included after this one must not end
# up inside the Match block above.
Match all
EOF
  chmod 0644 "$SSHD_DROPIN"
  sshd_bin=$(command -v sshd || echo /usr/sbin/sshd)
  if ! "$sshd_bin" -t 2>/tmp/$PROG.sshd.$$; then
    cat /tmp/$PROG.sshd.$$ >&2; rm -f /tmp/$PROG.sshd.$$ "$SSHD_DROPIN"
    die "sshd rejected the configuration; nothing was reloaded"
  fi
  rm -f /tmp/$PROG.sshd.$$
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || warn "reload sshd yourself to apply $SSHD_DROPIN"
}

# ---------------------------------------------------------------- optional

setup_firewall() {
  if [ -z "$BLOCK_LAN" ]; then
    if [ -f "$FIREWALL_UNIT" ]; then
      systemctl disable --now "$FIREWALL_UNIT_NAME" >/dev/null 2>&1 || true
      rm -f "$FIREWALL_UNIT" "$FIREWALL_RULES"; systemctl daemon-reload
      nft delete table inet "$NFT_TABLE" 2>/dev/null || true
    fi
    return 0
  fi
  uid=$(id -u "$RUNNER_USER")
  v4=""; v6=""
  for cidr in $BLOCK_LAN; do
    case "$cidr" in *:*) v6="${v6:+$v6, }$cidr" ;; *) v4="${v4:+$v4, }$cidr" ;; esac
  done
  {
    # One table per runner user; a reject in any table holds, whatever the
    # other tables accept.
    echo "table inet $NFT_TABLE"
    echo "delete table inet $NFT_TABLE"
    echo "table inet $NFT_TABLE {"
    echo "  chain output {"
    echo "    type filter hook output priority 0; policy accept;"
    echo "    meta skuid != $uid accept"
    # Replies on connections that came in (the ssh session itself) are fine.
    echo "    ct state established,related accept"
    echo "    meta l4proto { tcp, udp } th dport 53 accept"
    [ -n "$v4" ] && echo "    ip daddr { $v4 } reject"
    [ -n "$v6" ] && echo "    ip6 daddr { $v6 } reject"
    echo "  }"
    echo "}"
  } > "$FIREWALL_RULES"
  nft -f "$FIREWALL_RULES"
  cat > "$FIREWALL_UNIT" <<EOF
[Unit]
Description=LinkCli runner: keep $RUNNER_USER's jobs off the local network
After=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$(command -v nft) -f $FIREWALL_RULES
ExecStop=$(command -v nft) delete table inet $NFT_TABLE

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable "$FIREWALL_UNIT_NAME" >/dev/null 2>&1
}

setup_hide_processes() {
  if [ "$HIDE_PROCESSES" != 1 ]; then
    return 0
  fi
  getent group "$PROCVIEW_GROUP" >/dev/null || groupadd --system "$PROCVIEW_GROUP"
  gid=$(getent group "$PROCVIEW_GROUP" | cut -d: -f3)
  # Desktop/system services that inspect other processes keep working.
  for member in polkitd systemd-logind; do
    id "$member" >/dev/null 2>&1 && usermod -aG "$PROCVIEW_GROUP" "$member" 2>/dev/null || true
  done
  if ! grep -qF "$FSTAB_MARK" /etc/fstab; then
    # Not "defaults": a remount merges these in, and defaults would drop
    # /proc's usual nosuid,nodev,noexec.
    printf '%s\nproc /proc proc rw,nosuid,nodev,noexec,relatime,hidepid=invisible,gid=%s 0 0\n' "$FSTAB_MARK" "$gid" >> /etc/fstab
  fi
  mount -o remount,nosuid,nodev,noexec,hidepid=invisible,gid="$gid" /proc 2>/dev/null \
    || mount -o remount,nosuid,nodev,noexec,hidepid=2,gid="$gid" /proc
  warn "processes of other users are now hidden; add admins who need to see them to the $PROCVIEW_GROUP group"
}

# Takes down what the single-user version installed for this user, once the
# per-user pieces have replaced it (install) or are going away (uninstall).
cleanup_legacy() {
  [ "$LEGACY_LAYOUT" = 1 ] || return 0
  if [ -f "$LEGACY_FIREWALL_UNIT" ]; then
    systemctl disable --now linkcli-runner-firewall.service >/dev/null 2>&1 || true
    rm -f "$LEGACY_FIREWALL_UNIT"; systemctl daemon-reload
  fi
  rm -f "$LEGACY_FIREWALL_RULES"
  if command -v nft >/dev/null 2>&1; then nft delete table inet "$LEGACY_NFT_TABLE" 2>/dev/null || true; fi
  rm -f "$LEGACY_SSHD_DROPIN" "$LEGACY_WRAPPER" "$LEGACY_BWRAP"
  sed -i "\#^$LEGACY_WRAPPER\$#d" /etc/shells
  LEGACY_LAYOUT=0
  say "Moved $RUNNER_USER off the single-user layout of earlier versions."
}

# --------------------------------------------------------------- self-test

run_as_runner() { su -s "$WRAPPER" -c "$1" "$RUNNER_USER"; }

self_test() {
  failed=0
  install -d -m 0755 "$CANARY_DIR"; echo canary > "$CANARY_DIR/visible-outside"; chmod 0644 "$CANARY_DIR/visible-outside"
  check() { if eval "$2"; then say "  ok    $1"; else say "  FAIL  $1"; failed=1; fi; }
  check_soft() { if eval "$2"; then say "  ok    $1"; else say "  warn  $1 (no internet here?)"; fi; }
  say "Self-test (through the sandbox, as $RUNNER_USER):"
  check "commands run" '[ "$(run_as_runner "echo ran" 2>&1)" = ran ]'
  check "the work root is writable" 'run_as_runner "touch .selftest && rm .selftest" >/dev/null 2>&1'
  check "files outside the sandbox are invisible" '! run_as_runner "cat $CANARY_DIR/visible-outside" >/dev/null 2>&1'
  check "/home and /root are invisible" '[ "$(run_as_runner "ls /home /root 2>/dev/null | wc -l")" = 0 ]'
  for path in $SHARE; do
    check "$path is shared read-write" 'run_as_runner "test -w $path && ls $path >/dev/null"'
  done
  check "interactive login is refused" '! su -s "$WRAPPER" "$RUNNER_USER" </dev/null >/dev/null 2>&1'
  if [ "$NO_NETWORK" = 1 ]; then
    check "no network" '! run_as_runner "getent hosts example.com" >/dev/null 2>&1'
  else
    check_soft "DNS works" 'run_as_runner "getent hosts example.com" >/dev/null 2>&1'
  fi
  check "a detached job outlives its session" \
    'run_as_runner "setsid nohup sleep 7 >/dev/null 2>&1 & echo started" >/dev/null 2>&1 && sleep 1 && pgrep -u "$RUNNER_USER" -x sleep >/dev/null'
  pkill -u "$RUNNER_USER" -x sleep 2>/dev/null || true
  rm -rf "$CANARY_DIR"
  [ "$failed" = 0 ] || die "self-test failed; the runner is NOT ready"
}

# ---------------------------------------------------------------- commands

cmd_install() {
  need_root
  migrate_legacy_state
  select_user "$@"
  load_state
  parse_options "$@"
  prepare_root
  check_isolation
  install_packages
  setup_user
  setup_bwrap
  write_wrapper
  setup_sshd
  setup_firewall
  # Only now that the new sshd rules and firewall are in place.
  cleanup_legacy
  setup_hide_processes
  setup_shares
  install -d -m 0755 "$USERS_DIR"
  printf 'RUNNER_USER=%s\nRUNNER_ROOT=%s\nROLE=%s\nSHARED=%s\nTRAVERSED=%s\n' "$RUNNER_USER" "$RUNNER_ROOT" "$ROLE" \
    "$(printf '%s' "$SHARE" | tr '\n' ' ')" "$TRAVERSE" > "$STATE_FILE"
  self_test
  host=$(hostname)
  keycount=$(grep -c . "$CONF_DIR/authorized_keys/$RUNNER_USER" 2>/dev/null) || keycount=0
  cat <<EOF

Runner ready: user $RUNNER_USER${ROLE:+ (role $ROLE)}, work root $RUNNER_ROOT (the server reads and writes only here$(
  [ -n "$(printf '%s' "$SHARE" | grep -vxF "$RUNNER_ROOT")" ] && printf ' and in %s' "$(printf '%s' "$SHARE" | grep -vxF "$RUNNER_ROOT" | tr '\n' ' ' | sed 's/ $//')"
)).
  Keys allowed: $keycount (in $CONF_DIR/authorized_keys/$RUNNER_USER; add more with --key / --key-file).

Next, on the LinkCli server: sudo systemctl restart linkcli-server
(a kit made by linkcli-runner-kit already added this runner to /etc/default/linkcli).
Review what else this machine exposes: sudo sh $0 audit --user $RUNNER_USER
EOF
}

cmd_list() {
  need_root
  migrate_legacy_state
  users=$(installed_users)
  [ -n "$users" ] || { say "No runner users installed."; return 0; }
  for user in $users; do
    shell=$(getent passwd "$user" | cut -d: -f7)
    state=ok
    [ "$shell" = "$LIB_DIR/runner-shell-$user" ] || [ "$shell" = "$LEGACY_WRAPPER" ] || state="NOT SANDBOXED (shell $shell)"
    printf '%-20s role %-10s root %s  %s\n' "$user" "$(state_value "$user" ROLE | sed 's/^$/-/')" \
      "$(state_value "$user" RUNNER_ROOT)" "$state"
  done
}

cmd_audit() {
  need_root
  migrate_legacy_state
  # Without --user, every runner user is audited in turn.
  case " $* " in
    *" --user "*) ;;
    *)
      users=$(installed_users)
      if [ "$(printf '%s' "$users" | grep -c .)" -gt 1 ]; then
        for user in $users; do sh "$0" audit --user "$user" "$@"; say ""; done
        return 0
      fi ;;
  esac
  select_user "$@"
  load_state
  parse_options "$@"
  id "$RUNNER_USER" >/dev/null 2>&1 || die "no user $RUNNER_USER; run install first"
  shell=$(getent passwd "$RUNNER_USER" | cut -d: -f7)
  root=$(getent passwd "$RUNNER_USER" | cut -d: -f6)
  say "Runner user: $RUNNER_USER${ROLE:+  role: $ROLE}  home/work root: $root  shell: $shell"
  if [ "$LEGACY_LAYOUT" = 1 ]; then
    WRAPPER=$LEGACY_WRAPPER; SSHD_DROPIN=$LEGACY_SSHD_DROPIN
    say "  info  installed by an earlier version; re-run install for this user to update it"
  fi
  [ "$shell" = "$WRAPPER" ] && say "  ok    login shell is the sandbox wrapper" || say "  FAIL  login shell is not the sandbox wrapper: commands run unsandboxed"
  [ -f "$SSHD_DROPIN" ] && say "  ok    sshd rules in $SSHD_DROPIN" || say "  WARN  no sshd rules for the runner user"
  if command -v tailscale >/dev/null 2>&1 && tailscale debug prefs 2>/dev/null | grep -q '"RunSSH": true'; then
    say "  WARN  Tailscale SSH is on: tailnet peers allowed by your SSH policy reach $RUNNER_USER without a key"
    say "        and may forward ports; the sandbox still applies to their commands"
  fi
  for path in $PREV_SHARE; do
    say "  info  $path is shared read-write with jobs (--share)"
  done
  passwd -S "$RUNNER_USER" 2>/dev/null | grep -q ' L ' && say "  ok    password login locked" || say "  WARN  password not locked"
  [ -z "$(id -Gn "$RUNNER_USER" | tr ' ' '\n' | grep -vx "$(id -gn "$RUNNER_USER")")" ] && say "  ok    no extra groups" || say "  WARN  extra groups: $(id -Gn "$RUNNER_USER")"
  if grep -q hidepid /proc/mounts; then say "  ok    other users' processes are hidden"; else
    n=$(ps -e --no-headers 2>/dev/null | wc -l)
    say "  info  jobs can list all $n processes and their command lines (see --hide-processes)"; fi
  say ""
  say "Jobs see /etc read-only. World-readable files there that look like secrets:"
  secrets=$(find_etc_secrets)
  if [ -z "$secrets" ]; then say "  (none found)"; else
    printf '%s\n' "$secrets" | while IFS= read -r f; do
      if grep -qF -- "--ro-bind /dev/null $f " "$WRAPPER" 2>/dev/null; then
        say "  hidden   $f"
      else
        say "  VISIBLE  $f  (re-run install to hide it)"
      fi
    done
  fi
  say ""
  say "Outside the sandbox (what an unsandboxed login as $RUNNER_USER could read), world-readable data:"
  found=0
  for top in /home /projects /srv /data /opt /mnt /media /var/www; do
    [ -d "$top" ] || continue
    for entry in "$top"/*; do
      [ -e "$entry" ] || continue
      case "$entry" in "$root"|"$root"/*) continue ;; esac
      for path in $PREV_SHARE; do case "$entry" in "$path"|"$path"/*) continue 2 ;; esac; done
      if su -s /bin/sh -c "test -r '$entry'" "$RUNNER_USER" 2>/dev/null; then
        say "  $entry"; found=1
      fi
    done
  done
  [ "$found" = 0 ] && say "  (none)"
  say "(The sandbox hides all of these; they only matter if the sandbox is bypassed.)"
}

cmd_uninstall() {
  need_root
  migrate_legacy_state
  select_user "$@"
  load_state
  parse_options "$@"
  [ -f "$STATE_FILE" ] || warn "$RUNNER_USER is not a recorded runner user; removing what there is anyway"
  if id "$RUNNER_USER" >/dev/null 2>&1; then
    usermod -s /usr/sbin/nologin "$RUNNER_USER" 2>/dev/null || usermod -s /sbin/nologin "$RUNNER_USER"
    say "Login for $RUNNER_USER disabled (shell set to nologin). Its files in $(getent passwd "$RUNNER_USER" | cut -d: -f6) are kept;"
    say "remove them with: sudo userdel -r $RUNNER_USER"
  fi
  BLOCK_LAN=""; setup_firewall
  cleanup_legacy
  rm -f "$SSHD_DROPIN"
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  if [ -n "$PREV_SHARE$PREV_TRAVERSE" ] && command -v setfacl >/dev/null 2>&1; then
    SHARE=""; setup_shares
  fi
  sed -i "\#^$WRAPPER\$#d" /etc/shells
  rm -f "$WRAPPER" "$BWRAP_COPY" "$FIREWALL_RULES" "$STATE_FILE" "$CONF_DIR/authorized_keys/$RUNNER_USER"
  say "Removed $RUNNER_USER's sandbox, sshd rules and firewall."

  # What all runner users share goes with the last of them.
  remaining=$(installed_users)
  if [ -n "$remaining" ]; then
    say "Other runner users stay installed: $(printf '%s' "$remaining" | tr '\n' ' ')"
    return 0
  fi
  if [ -f "$APPARMOR_PROFILE" ]; then
    apparmor_parser -R "$APPARMOR_PROFILE" 2>/dev/null || true
    rm -f "$APPARMOR_PROFILE"
  fi
  if grep -qF "$FSTAB_MARK" /etc/fstab; then
    sed -i "/$FSTAB_MARK/{N;d;}" /etc/fstab
    mount -o remount,nosuid,nodev,noexec,hidepid=0,gid=0 /proc 2>/dev/null \
      || mount -o remount,nosuid,nodev,noexec,hidepid=off,gid=0 /proc 2>/dev/null || true
  fi
  if getent group "$PROCVIEW_GROUP" >/dev/null; then
    groupdel "$PROCVIEW_GROUP" 2>/dev/null || true
  fi
  rm -rf "$LIB_DIR" "$CONF_DIR"
  say "That was the last runner user: removed the shared AppArmor and hidden-process pieces too."
}

COMMAND=${1:-}
case "$COMMAND" in
  install) shift; cmd_install "$@" ;;
  list) shift; cmd_list "$@" ;;
  audit) shift; cmd_audit "$@" ;;
  uninstall) shift; cmd_uninstall "$@" ;;
  -h|--help|help|'') usage 0 ;;
  *) die "unknown command: $1 (install, list, audit, uninstall)" ;;
esac
