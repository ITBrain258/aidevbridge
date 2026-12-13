PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin"; export PATH
LC_ALL=C; export LC_ALL
S=abtest_mac_m2
T=/private/tmp/abtest_mac_m2.typescript
J='J|#{pid}|#{start_time}|#{client_pid}|#{client_created}|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{window_active}|#{pane_active}|#{pane_dead}|#{client_control_mode}|#{client_readonly}|#{client_tty}|#{client_uid}|#{client_flags}'
PSF='pid=,ppid=,uid=,ruid=,svuid=,tdev=,tty=,stat=,lstart=,comm='
rm -f /private/tmp/tmux-501/abtest_mac_m2
tmux -L "$S" -f /dev/null new-session -d -s m2 -x 100 -y 30 "sh -c 'printf \"\\033]2;codex-measure\\007\"; sleep 600'"; echo new_rc=$?
tmux -L "$S" set-option -t m2 status off
tmux -L "$S" set-option -t m2 allow-set-title on; echo ast_rc=$?
sleep 1
tmux -L "$S" list-panes -a -F 'pane: #{session_name} #{pane_id} pane_pid=#{pane_pid} title=#{pane_title} cmd=#{pane_current_command} dead=#{pane_dead}'
for t in '=m2' 'm2' '=m2:' '$0' ; do printf '%s -> ' "$t"; tmux -L "$S" display-message -p -t "$t" 'pane_pid=#{pane_pid}' 2>&1; done
pp=$(tmux -L "$S" list-panes -t '=m2:' -F '#{pane_pid}' | head -1)
echo "pane process:"; ps -o "$PSF" -p "$pp"
echo "children:"; ps -A -o pid=,ppid=,comm= | awk -v p="$pp" '$2==p'
rm -f "$T"
( TERM=xterm-256color; export TERM; sleep 20 | script -q "$T" sh -c 'echo "W|$$|$(id -u)|$(tty)"; ps -o "pid=,uid=,ruid=,svuid=,tdev=,tty=,stat=,lstart=" -p $$; exec tmux -L abtest_mac_m2 attach -t =m2' >/dev/null 2>&1 & )
sleep 3
echo "typescript head:"; head -c 600 "$T" | cat -v; echo
echo "J:"; tmux -L "$S" list-clients -F "$J" 2>&1
cp=$(tmux -L "$S" list-clients -F '#{client_pid}' | head -1)
[ -n "$cp" ] && { echo "client by ps:"; ps -o "$PSF" -p "$cp"; }
tmux -L "$S" list-clients -F 'termname=#{client_termname} name=#{client_name} user=#{client_user}' 2>&1
tmux -L "$S" kill-server; sleep 1; tmux -L "$S" has-session 2>/dev/null || rm -f /private/tmp/tmux-501/abtest_mac_m2
rm -f "$T"; ls /private/tmp/tmux-501/ | grep -c abtest_mac_
