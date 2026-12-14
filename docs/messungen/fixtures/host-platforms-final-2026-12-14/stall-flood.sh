#!/usr/bin/env bash
# rawflood.sh <host: l10|l20|mac> <bytes> [endless]
# How many bytes does tmux hand to an attached client that reads at full speed, for a
# flood of <bytes> in the pane? Own socket abtest_raw_<host>, removed afterwards.
set -u
host=$1; bytes=$2; endless=${3:-}
case $host in
  l10|l20) ip=<host>; pre="" ;;
  mac) ip=<host>; pre='PATH=$PATH:/opt/local/bin; ' ;;
esac
S="ssh -o BatchMode=yes <user>@$ip"
sock=abtest_raw_$host
out=./raw-$host.bin
$S "${pre}tmux -L $sock kill-server 2>/dev/null; tmux -L $sock new-session -d -s f -x 80 -y 24 && tmux -L $sock set -g status off && tmux -V"
timeout 14 $S -tt "${pre}TERM=xterm-256color exec tmux -L $sock attach -t f" > "$out" 2>/dev/null &
reader=$!
sleep 2
before=$(wc -c < "$out")
if [ "$endless" = endless ]; then
  cmd="yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
else
  cmd="yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA | head -c $bytes"
fi
start=$(date +%s.%N)
$S "${pre}tmux -L $sock send-keys -t f '$cmd' Enter"
for i in 1 2 3 4 5 6 7 8; do
  sleep 1
  now=$(wc -c < "$out")
  cur=$($S "${pre}tmux -L $sock display-message -p -t f '#{pane_current_command}'")
  echo "t+${i}s: client got $((now - before)) bytes, pane runs: $cur"
done
$S "${pre}tmux -L $sock kill-server"
wait $reader 2>/dev/null
echo "total at the client: $(( $(wc -c < "$out") - before )) bytes for a flood of $bytes ($endless)"
rm -f "$out"
