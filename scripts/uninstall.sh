#!/usr/bin/env bash
# Removes LinkCli (and the CloudCLI it is based on) from this machine for the current user (Linux and macOS).
#
# Covers every way it is installed: the npm global package (current and the
# legacy @siteboon/claude-code-ui name), the single executable and its
# unpacked runtime, the desktop app, and source checkouts named with
# --source-dir. Also stops running servers, removes systemd/pm2 services that
# run them, and takes CloudCLI's browser MCP entry out of the Claude, Codex,
# Cursor and OpenCode configs.
#
# It never touches Claude Code / Codex themselves or their data (~/.claude,
# ~/.claude.json apart from that one MCP entry, ~/.codex): those belong to the
# CLIs and hold your conversations.
#
# Usage:
#   bash uninstall.sh [--dry-run] [-y] [--keep-data] [--npm-cache] [--source-dir DIR]...
#
#   --dry-run        Show what would be done, change nothing.
#   -y, --yes        Do not ask for confirmation.
#   --keep-data      Keep ~/.linkcli, ~/.vlink, ~/.cloudcli and ~/.claude-code-ui (accounts, database,
#                    certificates, plugins) so a reinstall picks them up.
#   --npm-cache      Also run `npm cache clean --force`.
#   --source-dir DIR Also delete a git checkout of CloudCLI (repeatable).
#
# Run it as the user that installed CloudCLI (not with sudo): data lives under
# that user's home. For system-wide pieces (the linkcli-server, vlink-server or cloudcli-server .deb and its
# service, a root-owned global npm prefix) it calls sudo itself.

set -u

DRY_RUN=0
ASSUME_YES=0
KEEP_DATA=0
CLEAN_NPM_CACHE=0
SOURCE_DIRS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    -y|--yes) ASSUME_YES=1 ;;
    --keep-data) KEEP_DATA=1 ;;
    --npm-cache) CLEAN_NPM_CACHE=1 ;;
    --source-dir)
      shift
      [ $# -gt 0 ] || { echo "--source-dir needs a directory" >&2; exit 2; }
      SOURCE_DIRS+=("$1")
      ;;
    -h|--help) sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

NPM_PACKAGES=("linkcli" "vlink-cli" "@cloudcli-ai/cloudcli" "@siteboon/claude-code-ui")
MCP_NAMES=("cloudcli-browser" "cloudcli-browser-use")
# Command lines of CloudCLI servers, matched from the start so a shell or
# editor that merely mentions a path is left alone: the executable itself
# (single executable, its unpacked runtime, npm bin shims) or node running
# the package's entry script.
CLOUDCLI_SCRIPT='[^ ]*(linkcli/|vlink-cli/|@cloudcli-ai/cloudcli|@siteboon/claude-code-ui|/\.(linkcli|vlink|cloudcli)/runtime/|/bin/(linkcli|vlink|cloudcli)|/bin/claude-code-ui)[^ ]*'
PROCESS_PATTERN="(^([^ ]*/)?(linkcli|vlink|cloudcli|claude-code-ui|(linkcli|vlink|cloudcli)-(linux|darwin)-(x64|arm64))( |\$)|^[^ ]*/\.(linkcli|vlink|cloudcli)/runtime/[^ ]*( |\$)|^([^ ]*/)?node(js)?( -[^ ]*)* ${CLOUDCLI_SCRIPT}( |\$))"
OS="$(uname -s)"
STAMP="$(date +%Y%m%d%H%M%S)"
WARNINGS=()

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
warn() { WARNINGS+=("$*"); printf '  ! %s\n' "$*"; }
run() {
  # Prints the command, then runs it unless this is a dry run.
  printf '  $ %s\n' "$*"
  [ "$DRY_RUN" -eq 1 ] && return 0
  "$@"
}
# Root-only steps go through sudo, so the script itself runs as the user who
# owns the data (sudo would point $HOME at /root).
if [ "$(id -u)" -eq 0 ]; then
  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
    echo "Run this as $SUDO_USER without sudo; it asks for sudo itself when a step needs it." >&2
    exit 2
  fi
  SUDO=""
elif command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
else
  SUDO="none"
fi
as_root() {
  if [ "$SUDO" = "none" ]; then
    warn "Needs root: $*"
    return 1
  fi
  run $SUDO "$@"
}
remove_path() {
  [ -e "$1" ] || [ -L "$1" ] || return 0
  if [ -w "$(dirname -- "$1")" ]; then
    run rm -rf -- "$1" || warn "Could not remove $1"
  else
    as_root rm -rf -- "$1" || warn "Could not remove $1"
  fi
}
backup() {
  [ "$DRY_RUN" -eq 1 ] && return 0
  cp -p -- "$1" "$1.bak-cloudcli-uninstall-$STAMP" && say "  backup: $1.bak-cloudcli-uninstall-$STAMP"
}

# ---------------------------------------------------------------- inventory --
step "Looking for CloudCLI"

HAS_NPM=0; command -v npm >/dev/null 2>&1 && HAS_NPM=1
NPM_FOUND=()
if [ "$HAS_NPM" -eq 1 ]; then
  for pkg in "${NPM_PACKAGES[@]}"; do
    if npm ls -g --depth=0 "$pkg" >/dev/null 2>&1; then
      NPM_FOUND+=("$pkg"); say "  npm global package: $pkg"
    fi
  done
fi

# `linkcli` / `cloudcli` binaries on PATH that are not npm symlinks (the single
# executable). Ones a .deb package owns go away with the package.
EXECUTABLES=()
PROCESS_BINS=()
for name in linkcli vlink cloudcli claude-code-ui; do
  while IFS= read -r bin; do
    [ -n "$bin" ] || continue
    target="$(readlink -f "$bin" 2>/dev/null || echo "$bin")"
    case "$target" in
      *node_modules*) continue ;;  # removed with its npm package
    esac
    PROCESS_BINS+=("$bin" "$target")
    if command -v dpkg-query >/dev/null 2>&1 && dpkg-query -S "$target" >/dev/null 2>&1; then
      say "  executable: $bin (from a .deb package)"
    else
      EXECUTABLES+=("$bin"); say "  executable: $bin"
    fi
  done < <(type -ap "$name" 2>/dev/null | sort -u)
done

# Servers started from those executables, wherever they live.
for bin in "${PROCESS_BINS[@]}"; do
  escaped="$(printf '%s' "$bin" | sed 's/[][\\.^$*+?(){}|]/\\&/g')"
  PROCESS_PATTERN="${PROCESS_PATTERN%)}|^${escaped}( |\$))"
done
PIDS="$(pgrep -f -- "$PROCESS_PATTERN" 2>/dev/null | grep -vx "$$" || true)"
[ -n "$PIDS" ] && ps -o pid=,args= -p $(echo $PIDS) 2>/dev/null | sed 's/^/  running: /'

DATA_DIRS=("$HOME/.linkcli" "$HOME/.vlink" "$HOME/.cloudcli" "$HOME/.claude-code-ui")
for dir in "${DATA_DIRS[@]}"; do [ -e "$dir" ] && say "  data: $dir ($(du -sh "$dir" 2>/dev/null | cut -f1))"; done

DESKTOP_PATHS=()
if [ "$OS" = "Darwin" ]; then
  DESKTOP_PATHS+=(
    "/Applications/CloudCLI.app" "$HOME/Applications/CloudCLI.app"
    "$HOME/Library/Application Support/CloudCLI" "$HOME/Library/Logs/CloudCLI"
    "$HOME/Library/Caches/ai.cloudcli.desktop" "$HOME/Library/Caches/ai.cloudcli.desktop.ShipIt"
    "$HOME/Library/Preferences/ai.cloudcli.desktop.plist"
    "$HOME/Library/Saved Application State/ai.cloudcli.desktop.savedState"
  )
else
  DESKTOP_PATHS+=("${XDG_CONFIG_HOME:-$HOME/.config}/CloudCLI" "$HOME/.cache/CloudCLI")
fi
for p in "${DESKTOP_PATHS[@]}"; do [ -e "$p" ] && say "  desktop app: $p"; done

DEB_PACKAGES=""
command -v dpkg-query >/dev/null 2>&1 && \
  DEB_PACKAGES="$(dpkg-query -W -f='${Package}\n' 2>/dev/null | grep -iE '^(linkcli-server|vlink-server|cloudcli)' || true)"
[ -n "$DEB_PACKAGES" ] && say "  .deb package: $(echo $DEB_PACKAGES)"

SYSTEMD_USER_UNITS=""; SYSTEMD_SYSTEM_UNITS=""
if command -v systemctl >/dev/null 2>&1; then
  SYSTEMD_USER_UNITS="$(systemctl --user list-unit-files --no-legend 2>/dev/null | awk '{print $1}' | grep -iE 'linkcli-server|vlink-server|cloudcli|claude-code-ui|claudecodeui' || true)"
  # Loaded units (linkcli-server.service, vlink-server.service, cloudcli-server.service, older cloudcli@alice.service) plus non-template unit files.
  SYSTEMD_SYSTEM_UNITS="$( { systemctl list-units --all --type=service --no-legend --plain 2>/dev/null; systemctl list-unit-files --type=service --no-legend 2>/dev/null; } \
    | awk '{print $1}' | grep -iE 'linkcli-server|vlink-server|cloudcli|claude-code-ui|claudecodeui' | grep -v '@\.service$' | sort -u || true)"
  for u in $SYSTEMD_USER_UNITS; do say "  systemd --user service: $u"; done
  for u in $SYSTEMD_SYSTEM_UNITS; do say "  systemd service: $u"; done
fi

PM2_APPS=""
if command -v pm2 >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then
  PM2_APPS="$(pm2 jlist 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        for (const p of JSON.parse(s)) {
          const cmd = [p.name, p.pm2_env?.pm_exec_path, ...(p.pm2_env?.args ?? [])].join(" ");
          if (/linkcli|vlink|cloudcli|claude-code-ui|claudecodeui/i.test(cmd)) console.log(p.name);
        }
      } catch {}
    });' 2>/dev/null || true)"
  for a in $PM2_APPS; do say "  pm2 app: $a"; done
fi

for dir in "${SOURCE_DIRS[@]}"; do
  if [ -f "$dir/package.json" ] && grep -qE '"name": "(linkcli|vlink-cli|@cloudcli-ai/cloudcli|@siteboon/claude-code-ui)"' "$dir/package.json"; then
    say "  source checkout: $dir"
  else
    warn "$dir does not look like a CloudCLI checkout; it will be left alone"
  fi
done

say "  MCP entries named ${MCP_NAMES[*]} in Claude/Codex/Cursor/OpenCode configs (if present)"
[ "$KEEP_DATA" -eq 1 ] && say "  (--keep-data: ~/.linkcli, ~/.vlink, ~/.cloudcli and ~/.claude-code-ui are kept)"

if [ "$DRY_RUN" -eq 0 ] && [ "$ASSUME_YES" -eq 0 ]; then
  printf '\nRemove all of the above? [y/N] '
  read -r answer
  case "$answer" in y|Y|yes|YES) ;; *) say "Nothing changed."; exit 0 ;; esac
fi

# --------------------------------------------------------------- services --
step "Stopping services and servers"
for a in $PM2_APPS; do run pm2 delete "$a" || warn "pm2 delete $a failed"; done
[ -n "$PM2_APPS" ] && run pm2 save --force >/dev/null

for u in $SYSTEMD_USER_UNITS; do
  run systemctl --user disable --now "$u"
  for f in "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$u"; do remove_path "$f"; done
done
[ -n "$SYSTEMD_USER_UNITS" ] && run systemctl --user daemon-reload

if [ -n "$SYSTEMD_SYSTEM_UNITS" ]; then
  for u in $SYSTEMD_SYSTEM_UNITS; do
    as_root systemctl disable --now "$u" || warn "Could not stop $u"
    # Unit files under /etc were written by hand; packaged ones go with the package.
    remove_path "/etc/systemd/system/$u"
  done
  as_root systemctl daemon-reload || true
fi

PIDS="$(pgrep -f -- "$PROCESS_PATTERN" 2>/dev/null | grep -vx "$$" || true)"
if [ -n "$PIDS" ]; then
  run kill -TERM $PIDS
  if [ "$DRY_RUN" -eq 0 ]; then
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      PIDS="$(pgrep -f -- "$PROCESS_PATTERN" 2>/dev/null | grep -vx "$$" || true)"
      [ -z "$PIDS" ] && break
      sleep 1
    done
    [ -n "$PIDS" ] && run kill -KILL $PIDS
  fi
else
  say "  no CloudCLI server running"
fi

# ---------------------------------------------------------------- programs --
step "Removing programs"
for pkg in "${NPM_FOUND[@]}"; do
  if [ -w "$(npm prefix -g 2>/dev/null)/lib" ] || [ -w "$(npm prefix -g 2>/dev/null)" ]; then
    run npm uninstall -g "$pkg" || warn "npm uninstall -g $pkg failed"
  else
    # Global prefix owned by root (Node from apt/NodeSource).
    as_root env "PATH=$PATH" npm uninstall -g "$pkg" || warn "npm uninstall -g $pkg failed"
  fi
done
for bin in "${EXECUTABLES[@]}"; do remove_path "$bin"; done
for p in "${DESKTOP_PATHS[@]}"; do remove_path "$p"; done
for pkg in $DEB_PACKAGES; do
  as_root apt-get remove -y --purge "$pkg" || warn "Could not remove the $pkg package"
done
for dir in "${SOURCE_DIRS[@]}"; do
  [ -f "$dir/package.json" ] && grep -qE '"name": "(linkcli|vlink-cli|@cloudcli-ai/cloudcli|@siteboon/claude-code-ui)"' "$dir/package.json" && remove_path "$dir"
done

# ------------------------------------------------------------ MCP entries --
step "Removing CloudCLI's browser MCP entry from agent configs"

# JSON configs: drop the entries from the given top-level object key.
remove_json_mcp() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 0
  grep -qE "\"($(IFS='|'; echo "${MCP_NAMES[*]}"))\"" "$file" || return 0
  if ! command -v python3 >/dev/null 2>&1; then
    warn "Remove ${MCP_NAMES[*]} from \"$key\" in $file by hand (python3 not found)"
    return 0
  fi
  say "  $file: removing ${MCP_NAMES[*]} from \"$key\""
  [ "$DRY_RUN" -eq 1 ] && return 0
  backup "$file"
  python3 - "$file" "$key" "${MCP_NAMES[@]}" <<'PY' || warn "Could not edit $1 (JSON with comments?); remove the entries by hand"
import json, os, sys, tempfile
path, key, names = sys.argv[1], sys.argv[2], sys.argv[3:]
with open(path) as f:
    data = json.load(f)
servers = data.get(key)
if isinstance(servers, dict):
    for name in names:
        servers.pop(name, None)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
with os.fdopen(fd, "w") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write("\n")
os.chmod(tmp, os.stat(path).st_mode)
os.replace(tmp, path)
PY
}

# Claude: prefer its own CLI, which coordinates with running sessions.
if command -v claude >/dev/null 2>&1 && [ -f "$HOME/.claude.json" ]; then
  for name in "${MCP_NAMES[@]}"; do
    grep -q "\"$name\"" "$HOME/.claude.json" || continue
    run claude mcp remove --scope user "$name" >/dev/null 2>&1 || remove_json_mcp "$HOME/.claude.json" mcpServers
  done
else
  remove_json_mcp "$HOME/.claude.json" mcpServers
fi
remove_json_mcp "$HOME/.cursor/mcp.json" mcpServers
remove_json_mcp "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json" mcp
remove_json_mcp "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.jsonc" mcp

# Codex (TOML): drop [mcp_servers.<name>] and its sub-tables.
CODEX_CONFIG="$HOME/.codex/config.toml"
if [ -f "$CODEX_CONFIG" ] && grep -qE "^\[mcp_servers\.\"?($(IFS='|'; echo "${MCP_NAMES[*]}"))\"?[].]" "$CODEX_CONFIG"; then
  say "  $CODEX_CONFIG: removing ${MCP_NAMES[*]}"
  if [ "$DRY_RUN" -eq 0 ]; then
    backup "$CODEX_CONFIG"
    awk -v names="$(IFS='|'; echo "${MCP_NAMES[*]}")" '
      /^[[:space:]]*\[/ {
        skip = ($0 ~ "^[[:space:]]*\\[mcp_servers\\.\"?(" names ")\"?[].]")
      }
      !skip
    ' "$CODEX_CONFIG" > "$CODEX_CONFIG.tmp-$STAMP" \
      && cat "$CODEX_CONFIG.tmp-$STAMP" > "$CODEX_CONFIG"  # in place: keeps owner and mode
    rm -f "$CODEX_CONFIG.tmp-$STAMP"
  fi
fi

# -------------------------------------------------------------------- data --
step "Removing data"
if [ "$KEEP_DATA" -eq 1 ]; then
  say "  kept: ${DATA_DIRS[*]}"
else
  for dir in "${DATA_DIRS[@]}"; do remove_path "$dir"; done
fi
remove_path "${TMPDIR:-/tmp}/cloudcli-ui.log"
for d in "${TMPDIR:-/tmp}"/cloudcli-opencode-models-*; do remove_path "$d"; done

if [ "$CLEAN_NPM_CACHE" -eq 1 ] && [ "$HAS_NPM" -eq 1 ]; then
  run npm cache clean --force
fi

# ------------------------------------------------------------------ result --
step "Done"
[ "$DRY_RUN" -eq 1 ] && say "  (dry run: nothing was changed)"
LEFT="$(pgrep -f -- "$PROCESS_PATTERN" 2>/dev/null | grep -vx "$$" || true)"
[ "$DRY_RUN" -eq 0 ] && [ -n "$LEFT" ] && warn "Still running (another user's, or needs sudo): $(echo $LEFT)"
if [ ${#WARNINGS[@]} -gt 0 ]; then
  say "  Needs attention:"
  for w in "${WARNINGS[@]}"; do say "   - $w"; done
fi
say "  Not touched: Claude Code / Codex and their data (~/.claude, ~/.codex), Node.js itself,"
say "  and any .env or custom DATABASE_PATH you pointed outside ~/.linkcli, ~/.vlink or ~/.cloudcli."
