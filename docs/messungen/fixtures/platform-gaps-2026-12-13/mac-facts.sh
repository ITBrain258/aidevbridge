#!/bin/sh
# Process facts, the tmux client row and the keychain on the test Mac.
# Own socket abtest_mac_m2 only; one keychain test item, deleted again.
PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin"; export PATH
LC_ALL=C; export LC_ALL
S=abtest_mac_m2
T=/private/tmp/abtest_mac_m2.typescript
J='J|#{pid}|#{start_time}|#{client_pid}|#{client_created}|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{window_active}|#{pane_active}|#{pane_dead}|#{client_control_mode}|#{client_readonly}|#{client_tty}|#{client_uid}|#{client_flags}'
PSF='pid=,ppid=,uid=,ruid=,svuid=,tdev=,tty=,stat=,lstart=,comm='

echo "== system"
sw_vers | tr '\n' ' '; echo; uname -sr; tmux -V; command -v ps; command -v script

echo "== /bin/sh"
ls -l /bin/sh /private/var/select/sh 2>&1
/bin/sh -c 'echo "BASH_VERSION=${BASH_VERSION:-unset} ZSH_VERSION=${ZSH_VERSION:-unset}"'

echo "== ps keywords (ps -L)"
ps -L | tr -s ' \t' '\n' | grep -E '^(pid|ppid|uid|ruid|svuid|tdev|tty|stat|state|lstart|start|etime|comm|command|args|ucomm|tt|tpgid|sess|pgid)$' | sort | tr '\n' ' '; echo

echo "== own process, exec shell without a terminal"
ps -o "$PSF" -p $$
echo "tty: $(tty 2>&1)"

echo "== exec keeps the pid"
sh -c 'echo "before=$$"; exec sh -c "echo after=\$\$"'

echo "== lstart twice, one second apart (resolution)"
sh -c 'ps -o lstart= -p $$; sleep 1; ps -o lstart= -p $$'

echo "== process table: first rows of pid ppid comm"
ps -A -o pid=,ppid=,comm= | head -5
echo "rows: $(ps -A -o pid= | wc -l | tr -d ' ')"

echo "== tmux server and a session with a title"
tmux -L "$S" -f /dev/null new-session -d -s m2 -x 100 -y 30 "sh -c 'printf \"\\033]2;codex-measure\\007\"; sleep 600'"
tmux -L "$S" set-option -t m2 status off
tmux -L "$S" set-option -t m2 allow-set-title on 2>&1
sleep 1
tmux -L "$S" display-message -p -t =m2 'version=#{version} pane_pid=#{pane_pid} pane_title=#{pane_title} pane_current_command=#{pane_current_command}'
pp=$(tmux -L "$S" display-message -p -t =m2 '#{pane_pid}')
echo "pane process and its children:"
ps -o "$PSF" -p "$pp"
ps -A -o pid=,ppid=,comm= | awk -v p="$pp" '$2==p'

echo "== a client attached in a pty through a wrapper"
rm -f "$T"
( sleep 25 | script -q "$T" sh -c 'echo "W|$$|$(id -u)|$(tty)"; ps -o "pid=,uid=,ruid=,svuid=,tdev=,tty=,stat=,lstart=" -p $$; exec tmux -L abtest_mac_m2 attach -t =m2' >/dev/null 2>&1 & )
sleep 3
echo "typescript (W line and ps row, escapes removed):"
tr -d '\033' < "$T" | grep -a -E '^(W\||[ ]*[0-9]+ )' | head -3
echo "list-clients J line:"
tmux -L "$S" list-clients -F "$J"
cp=$(tmux -L "$S" list-clients -F '#{client_pid}' | head -1)
echo "client process by ps:"
ps -o "$PSF" -p "$cp"
echo "client_termname=$(tmux -L "$S" list-clients -F '#{client_termname} #{client_name} #{client_user}')"

echo "== keychain"
echo "console user: $(stat -f %Su /dev/console 2>&1)"
who
security list-keychains -d user
security default-keychain
security show-keychain-info "$HOME/Library/Keychains/login.keychain-db"; echo "show_rc=$?"
security add-generic-password -a abtest -s aidevbridge-measure -w measure-value; echo "add_rc=$?"
security find-generic-password -a abtest -s aidevbridge-measure -w; echo "find_rc=$?"
security delete-generic-password -a abtest -s aidevbridge-measure >/dev/null; echo "delete_rc=$?"
echo "inside a pane of the tmux server started over SSH:"
tmux -L "$S" new-session -d -s kc "sh -c 'security show-keychain-info \"\$HOME/Library/Keychains/login.keychain-db\" > /private/tmp/abtest_mac_m2.kc 2>&1; echo rc=\$? >> /private/tmp/abtest_mac_m2.kc'"
sleep 2
cat /private/tmp/abtest_mac_m2.kc

echo "== cleanup"
tmux -L "$S" kill-server 2>&1
sleep 1
rm -f "$T" /private/tmp/abtest_mac_m2.kc
ls -l "/private/tmp/tmux-$(id -u)/" | grep -c abtest_mac_ || true
