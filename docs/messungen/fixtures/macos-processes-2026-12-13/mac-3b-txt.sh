#!/bin/bash
# lsof txt as a kernel-held executable path on macOS, own socket only.
set -u
export PATH=/opt/local/bin:/usr/local/bin:$HOME/.local/bin:$PATH
export TERM=xterm-256color
S=abtest_mac_3b
T() { tmux -L "$S" -f /dev/null "$@"; }
T kill-server 2>/dev/null
T new-session -d -s c -x 100 -y 30 -c /tmp "sh"
sleep 1
pane=$(T display -p -t '=c:' '#{pane_pid}')
T send-keys -t '=c:' "$HOME/.local/bin/claude" Enter
T new-window -d -t '=c:' "exec -a fakeclaude sleep 300"
sleep 6
kids=$(ps -A -o pid=,ppid= | awk -v p="$pane" '$2==p {print $1}' | paste -sd, -)
echo "pane=$pane children=$kids"
ps -A -o pid=,ppid=,comm= | awk -v p="$pane" '$2==p'
echo "-- lsof txt for the children in one call"
start=$(perl -MTime::HiRes=time -e 'print time')
lsof -a -d txt -p "$kids" -Fpn -n -P -w 2>&1 | head -8
end=$(perl -MTime::HiRes=time -e 'print time')
echo "seconds: $(perl -e "printf '%.3f', $end - $start")"
echo "-- the renamed sleep (argv0 fakeclaude)"
fake=$(pgrep -f fakeclaude | head -1)
echo "comm=[$(ps -o comm= -p "$fake")]"
lsof -a -d txt -p "$fake" -Fn -n -P -w 2>&1 | sed -n 2,3p
echo "-- how many txt rows a claude process has"
c=$(ps -A -o pid=,ppid= | awk -v p="$pane" '$2==p {print $1}' | head -1)
lsof -a -d txt -p "$c" -Fn -n -P -w 2>/dev/null | grep -c '^n'
echo "-- children list via ps: one call for all panes"
ps -A -o pid=,ppid= | awk -v p="$pane" '$2==p' | wc -l
T send-keys -t '=c:0' C-c; sleep 1; T send-keys -t '=c:0' C-c; sleep 1
T kill-server 2>/dev/null
sleep 2
[ -S /private/tmp/tmux-501/$S ] && rm -f /private/tmp/tmux-501/$S
echo "sockets left: $(ls /private/tmp/tmux-501/ | grep -c '^abtest_mac_')"
echo "claude left: $(pgrep -f "$HOME/.local/bin/claude" | wc -l) fake left: $(pgrep -f fakeclaude | wc -l)"
