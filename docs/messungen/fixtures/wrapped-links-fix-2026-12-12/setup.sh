#!/bin/bash
# Usage: setup.sh <socket> — starts a server with one 80x24 session running printer.sh,
# prepared like the app's own socket, and prints the pane identity.
set -eu
S=$1
D=/tmp/abtest_20261212_osc8
tmux -L "$S" -f /dev/null new-session -d -s o -x 80 -y 24 "bash $D/printer.sh"
tmux -L "$S" set -g history-limit 5000 \; setw -g remain-on-exit on \; set -ga terminal-overrides ',*:smcup@:rmcup@'
sleep 0.5
tmux -L "$S" list-panes -a -F 'M_PID=#{pid} M_START=#{start_time} M_SESSION=#{session_id} M_WINDOW=#{window_id} M_PANE=#{pane_id} M_PANEPID=#{pane_pid} M_PATH=#{socket_path}'
