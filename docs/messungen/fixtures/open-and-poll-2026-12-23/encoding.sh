b() { printf %s "$1" | base64 -w0; }
fmt='R|#{pid}|#{start_time}|#{session_id}|#{window_id}|#{pane_id}'
line0="exec env LC_ALL=C tmux -V"
pre=; for i in $(seq 1 22); do pre="$pre A$i=\$(printf %s '$(b "$fmt")' | base64 -d);"; done
lit=; for i in $(seq 1 22); do lit="$lit A$i='$fmt';"; done
t() { s=$(date +%s%N); for i in 1 2 3 4 5 6 7 8 9 10; do bash -c "$2" >/dev/null; done; e=$(date +%s%N); echo "$(((e-s)/10000000)) ms  $1"; }
for round in 1 2 3; do t "tmux -V alone" "set -eu; $line0"; t "with 22 arguments, base64 one by one" "set -eu;$pre $line0"; t "with the same 22 as literals" "set -eu;$lit $line0"; done
