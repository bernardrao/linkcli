#!/bin/sh
# Sets up the builder role on this machine (as root):
#
#   sudo sh install-builder.sh --key 'ssh-ed25519 AAAA... linkcli@server'
#
# Creates user linkcli-builder with work root /srv/linkcli/builder, installs
# the LinkCli server's key for it, and prints the line to paste in LinkCli
# (Settings > Runners > Add runner). Options: see linkcli-runner-role.sh --help.
# Needs linkcli-runner-role.sh and linkcli-runner-setup.sh in the same folder.
set -eu
exec sh "$(dirname "$(readlink -f "$0")")/linkcli-runner-role.sh" builder "$@"
