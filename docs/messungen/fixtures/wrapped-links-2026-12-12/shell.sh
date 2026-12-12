#!/bin/bash
# Soft-wrapped URL printed by a shell in a full-width 80x24 pane, recorded
# live, on reattach and on a client with another width.
# Usage: shell.sh <own socket> <outdir>
set -u
S=$1
D=$2
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$D"
printf 'https://example.com/wrap-test/%s\n' "$(printf 'abcdefghij%.0s' $(seq 1 13))" > "$D/url.txt"
tmux -L "$S" -f /dev/null new-session -d -s t -x 80 -y 24 'bash --norc --noprofile'
tmux -L "$S" set -g status off \; set -ga terminal-overrides ',*:smcup@:rmcup@' \; set -g history-limit 5000
python3 "$here/cap.py" "$S" t "$D/live.bin" 7 24 80 &
sleep 1.5
tmux -L "$S" send-keys -t t "clear; echo top; cat $D/url.txt" Enter
sleep 1.5
tmux -L "$S" send-keys -t t "seq 1 30; cat $D/url.txt" Enter
wait
python3 "$here/cap.py" "$S" t "$D/reattach.bin" 3 24 80
python3 "$here/cap.py" "$S" t "$D/wider.bin" 3 24 100
tmux -L "$S" capture-pane -p -e -J -S -5000 -E -1 -t t > "$D/history.txt"
tmux -L "$S" kill-server
ls -la "$D"
