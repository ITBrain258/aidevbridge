#!/bin/bash
# Shift+Enter measurement on the Windows test host as the standard account: a psmux client
# attached through ssh -tt, as the app attaches (`psmux -L <ns> attach -t "=<name>"`).
# Usage: measure-psmux.sh start <session> [command] | type <session> <printf-payload> | cap <session> | kill | run <cmd line>
set -u
H=<std>@<host>
NS=abtest_20261219_se
W=(-i "$HOME/.ssh/<key>" -o IdentitiesOnly=yes -o "UserKnownHostsFile=$HOME/.ssh/<known_hosts>" -o BatchMode=yes -o ConnectTimeout=8 -o LogLevel=ERROR)
r() { ssh "${W[@]}" "$H" "$@" 2>&1 | { grep -v -E "^\*\* (WARNING|This session|The server)" || true; }; }
case "$1" in
  start)
    if [ $# -ge 3 ]; then r "psmux -L $NS new-session -d -s $2 -x 120 -y 32 \"$3\""; else r "psmux -L $NS new-session -d -s $2 -x 120 -y 32"; fi ;;
  type)
    { sleep 3; printf "$3"; sleep 3; } | timeout 12 ssh "${W[@]}" -tt "$H" "psmux -L $NS attach -t \"=$2\"" > /dev/null 2>&1; true ;;
  cap)
    r "psmux -L $NS capture-pane -p -t \"=$2\"" | tr -d '\r' | sed -e 's/[[:space:]]*$//' | awk 'NF || p {print; p=1}' | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' ;;
  kill)
    r "psmux -L $NS kill-server" ;;
  run)
    shift; r "$*" ;;
esac
