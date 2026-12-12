#!/bin/bash
# A coding agent prints a long URL in a full-width 80x24 pane; record the
# bytes tmux sends to an attached client.
# Usage: agent.sh <own socket> <outdir> <hyperlinks 0|1> <command...>
set -u
S=$1
D=$2
H=$3
shift 3
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$D/work"
url="https://example.com/wrap-test/$(printf 'abcdefghij%.0s' $(seq 1 13))"
env_args=()
if [ "$H" = 1 ]; then env_args=(-e FORCE_HYPERLINK=1); fi
feat=$H; [ "$H" = 2 ] && feat=1
tmux -L "$S" -f /dev/null new-session -d -s c -x 80 -y 24 -c "$D/work" "${env_args[@]}" "$@"
tmux -L "$S" set -g status off \; set -ga terminal-overrides ',*:smcup@:rmcup@' \; set -g history-limit 5000 \; setw -g remain-on-exit on
if [ "$feat" = 1 ]; then tmux -L "$S" set -as terminal-features ',*:hyperlinks'; fi
python3 "$here/cap.py" "$S" c "$D/agent.bin" 75 24 80 &
sleep 8
tmux -L "$S" capture-pane -p -t c > "$D/screen-start.txt"
if grep -q 'Update available' "$D/screen-start.txt"; then
  tmux -L "$S" send-keys -t c Down
  sleep 1
  tmux -L "$S" capture-pane -p -t c > "$D/screen-skip.txt"
  if grep -q '› 2. Skip' "$D/screen-skip.txt"; then tmux -L "$S" send-keys -t c Enter; else echo "skip not selected"; tmux -L "$S" kill-server; exit 1; fi
  sleep 6
fi
if grep -qi 'trust' "$D/screen-start.txt"; then
  tmux -L "$S" send-keys -t c Enter
  sleep 5
fi
tmux -L "$S" capture-pane -p -t c > "$D/screen-ready.txt"
tmux -L "$S" send-keys -t c -l "Reply with only this URL, unchanged, as plain text: $url"
sleep 1
tmux -L "$S" send-keys -t c Enter
wait
tmux -L "$S" capture-pane -p -t c > "$D/screen-end.txt"
tmux -L "$S" capture-pane -p -e -J -S -5000 -E -1 -t c > "$D/history.txt"
tmux -L "$S" send-keys -t c C-c
sleep 1
tmux -L "$S" send-keys -t c C-c
sleep 1
tmux -L "$S" kill-server
ls -la "$D"
