S=abtest_20261213_m2
tmux -V
tmux -L "$S" -f /dev/null new-session -d -s m2 -x 100 -y 30 "sleep 60"
for t in '=m2' 'm2' '=m2:' ; do printf '%s -> ' "$t"; tmux -L "$S" display-message -p -t "$t" 'pane_pid=#{pane_pid}' 2>&1; done
tmux -L "$S" kill-server; sleep 1
tmux -L "$S" has-session 2>/dev/null || rm -f /tmp/tmux-1000/abtest_20261213_m2
ls /tmp/tmux-1000/ | grep -c abtest_20261213_m2
