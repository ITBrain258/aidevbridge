#!/bin/bash
# Phase 3b facts on the test Mac, own socket abtest_mac_3b only.
# 1. lsof for fd 0 of a client process, with its run time.
# 2. ps comm/command for the pane's children (a shell, sleep, claude).
# 3. lstart twice, with and without LC_ALL/TZ, and its epoch conversion.
# 4. ps tdev/tty and `tty` of a wrapper-like process inside a client.
set -u
export PATH=/opt/local/bin:/usr/local/bin:$HOME/.local/bin:$PATH
export TERM=xterm-256color
S=abtest_mac_3b
T() { tmux -L "$S" -f /dev/null "$@"; }
T kill-server 2>/dev/null
echo "== versions"
tmux -V; sw_vers -productVersion; uname -m
echo "== lstart twice (default env, then LC_ALL=C TZ=UTC)"
ps -o lstart= -p $$
LC_ALL=C TZ=UTC ps -o lstart= -p $$
LC_ALL=C TZ=UTC ps -o lstart= -p $$
s=$(LC_ALL=C TZ=UTC ps -o lstart= -p $$)
echo "epoch: $(LC_ALL=C TZ=UTC date -j -u -f '%a %b %e %T %Y' "$s" +%s 2>&1)"
echo "== a session with a shell, a sleep child and a claude child"
T new-session -d -s w -x 100 -y 30 'sh -c "sleep 300 & exec sh"'
sleep 1
pane=$(T display -p -t '=w:' '#{pane_pid}')
echo "pane_pid=$pane"
T send-keys -t '=w:' 'claude --version; sleep 200' Enter
sleep 3
echo "-- ps -A -o pid=,ppid=,comm= rows under the pane"
ps -A -o pid=,ppid=,comm= | awk -v p="$pane" '$2==p || $1==p'
echo "-- ps -o comm= and -o ucomm= for each child"
for c in $(ps -A -o pid=,ppid= | awk -v p="$pane" '$2==p {print $1}'); do
  echo "child $c comm=[$(ps -o comm= -p "$c")] ucomm=[$(ps -o ucomm= -p "$c")]"
done
echo "== the claude binary as a real child: comm of a running claude"
T new-session -d -s c -x 100 -y 30 -c /tmp "$HOME/.local/bin/claude"
sleep 6
cp=$(T display -p -t '=c:' '#{pane_pid}')
echo "claude pane_pid=$cp comm=[$(ps -o comm= -p "$cp")] ucomm=[$(ps -o ucomm= -p "$cp")]"
ps -A -o pid=,ppid=,comm= | awk -v p="$cp" '$2==p {print "  child", $0}'
echo "-- its title: $(T display -p -t '=c:' '#{pane_title}')"
T send-keys -t '=c:' C-c; sleep 1; T send-keys -t '=c:' C-c; sleep 1
echo "== a client: wrapper-like stamp and lsof of fd 0"
cat > /tmp/ab-3b-wrap.sh <<'EOF'
set -efu
printf 'W|%s|%s|%s|%s|%s\n' "$$" "$(LC_ALL=C TZ=UTC ps -o lstart= -p $$)" "$(id -u)" "$(ps -o tdev= -p $$)" "$(tty)"
exec "$@"
EOF
script -q /tmp/ab-3b-typescript sh /tmp/ab-3b-wrap.sh tmux -L "$S" attach -t '=w' > /dev/null 2>&1 &
sleep 3
row=$(T list-clients -F '#{client_pid}|#{client_tty}|#{client_created}|#{client_uid}|#{client_flags}')
echo "J: $row"
cpid=${row%%|*}
echo "W: $(head -1 /tmp/ab-3b-typescript | tr -d '\r')"
start=$(perl -MTime::HiRes=time -e 'print time')
lsof -a -p "$cpid" -d 0 -Fn 2>&1
end=$(perl -MTime::HiRes=time -e 'print time')
echo "lsof seconds: $(perl -e "printf '%.3f', $end - $start")"
start=$(perl -MTime::HiRes=time -e 'print time')
lsof -a -p "$cpid" -d 0 -Fn -n -P -w 2>&1
end=$(perl -MTime::HiRes=time -e 'print time')
echo "lsof -n -P -w seconds: $(perl -e "printf '%.3f', $end - $start")"
echo "P: $(LC_ALL=C TZ=UTC ps -o lstart=,uid=,ruid=,svuid=,tdev=,tty=,stat= -p "$cpid")"
echo "== cleanup"
T kill-server 2>/dev/null
sleep 1
rm -f /tmp/ab-3b-wrap.sh /tmp/ab-3b-typescript
echo "sockets left: $(ls /private/tmp/tmux-501/ 2>/dev/null | grep -c '^abtest_mac_')"
echo "claude left: $(pgrep -u "$(id -u)" -f "$HOME/.local/bin/claude" | wc -l)"
