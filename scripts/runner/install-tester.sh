#!/bin/sh
# Sets up the tester role on this machine (as root):
#
#   sudo sh install-tester.sh --key 'ssh-ed25519 AAAA... linkcli@server'
#
# Creates user linkcli-tester with work root /srv/linkcli/tester, installs
# the LinkCli server's key for it, and prints the line to paste in LinkCli
# (Settings > Runners > Add runner). Options: see linkcli-runner-role.sh --help.
# Needs linkcli-runner-role.sh and linkcli-runner-setup.sh in the same folder.
set -eu
exec sh "$(dirname "$(readlink -f "$0")")/linkcli-runner-role.sh" tester "$@"
