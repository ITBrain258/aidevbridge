#!/bin/bash
# Claude Code prints a URL in tool output and one mid-sentence; the client
# asks for hyperlinks with `-T` (CAP_T), the server options stay default.
# Usage: CAP_T=hyperlinks agent2.sh <own socket> <outdir>
set -u
S=$1
D=$2
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$D/work"
u1="https://example.com/tool-output/$(printf 'abcdefghij%.0s' $(seq 1 12))"
u2="https://example.com/some-long-path/with-many-hyphens-in-it/and-more-words-here/final-segment-of-the-link"
tmux -L "$S" -f /dev/null new-session -d -s c -x 80 -y 30 -c "$D/work" "${CLAUDE:-claude}" --model haiku --permission-mode default
tmux -L "$S" set -g status off \; set -ga terminal-overrides ',*:smcup@:rmcup@' \; set -g history-limit 5000 \; setw -g remain-on-exit on
python3 "$here/cap.py" "$S" c "$D/agent.bin" 100 30 80 &
sleep 8
tmux -L "$S" capture-pane -p -t c > "$D/screen-start.txt"
if grep -qi 'trust' "$D/screen-start.txt"; then tmux -L "$S" send-keys -t c Enter; sleep 5; fi
tmux -L "$S" send-keys -t c -l "First run the shell command: echo $u1 . Then reply with one sentence that has this link in the middle of it: $u2"
sleep 1
tmux -L "$S" send-keys -t c Enter
for i in $(seq 1 30); do
  sleep 2
  tmux -L "$S" capture-pane -p -t c > "$D/screen-wait.txt"
  if grep -q 'Do you want to proceed' "$D/screen-wait.txt"; then tmux -L "$S" send-keys -t c Enter; echo "approved echo"; break; fi
done
wait
tmux -L "$S" capture-pane -p -t c > "$D/screen-end.txt"
tmux -L "$S" send-keys -t c C-c; sleep 1; tmux -L "$S" send-keys -t c C-c; sleep 1
tmux -L "$S" kill-server
