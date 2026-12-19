#!/bin/bash
# Shift+Enter measurement on a POSIX test host: a real tmux client attached
# through a PTY (ssh -tt), as the app does, on an own test socket only.
# Env: H (user@host), TM (tmux binary), SOCK (own socket).
# Usage: measure-tmux.sh start <session> [command] | type <session> <printf-payload> | cap <session> | kill | ls
set -u
: "${H:?}" "${TM:?}" "${SOCK:?}"
K=(-i "$HOME/.ssh/<key>" -o IdentitiesOnly=yes -o "UserKnownHostsFile=$HOME/.ssh/<known_hosts>" -o BatchMode=yes -o ConnectTimeout=8)
r() { ssh "${K[@]}" "$H" "$@"; }
case "$1" in
  start)
    if [ $# -ge 3 ]; then
      r "$TM -L $SOCK new-session -d -s '$2' -x 120 -y 32 \"$3\" && $TM -L $SOCK set -g remain-on-exit on"
    else
      r "$TM -L $SOCK new-session -d -s '$2' -x 120 -y 32 && $TM -L $SOCK set -g remain-on-exit on"
    fi ;;
  type)
    { sleep 2; printf "$3"; sleep 3; } | timeout 9 ssh "${K[@]}" -tt "$H" "TERM=xterm-256color $TM -L $SOCK attach -t '$2'" > /dev/null 2>&1; true
    ;;
  cap)
    r "$TM -L $SOCK capture-pane -p -t '$2'" | sed -e 's/[[:space:]]*$//' | awk 'NF || p {print; p=1}' | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' ;;
  opts)
    r "$TM -V; $TM -L $SOCK show -g escape-time; $TM -L $SOCK show -s extended-keys 2>&1; $TM -L $SOCK show -s extended-keys-format 2>&1" ;;
  kill)
    r "$TM -L $SOCK kill-server" ;;
esac
