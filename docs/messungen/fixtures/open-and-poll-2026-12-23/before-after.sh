PATH=/opt/local/bin:$PATH; export PATH
echo "login shell: $(basename "$SHELL"), $(tmux -V)"
b() { printf %s "$1" | base64 | tr -d '\n'; }
fmt='R|#{pid}|#{start_time}|#{session_id}|#{window_id}|#{pane_id}'
run="exec env LC_ALL=C tmux -V"
old=; new=; i=0; while [ $i -lt 22 ]; do old="$old A$i=\$(printf %s '$(b "$fmt")' | base64 -d);"; i=$((i+1)); done
p=$(for w in env LC_ALL=C tmux -V; do printf '%s\037' "$w"; done | base64 | tr -d '\n')
pad=$(i=0; while [ $i -lt 22 ]; do printf '%s\037' "$fmt"; i=$((i+1)); done | base64 | tr -d '\n')
# The new form: 22 arguments in one payload, then the program.
new="exec sh -c 'set -efu; IFS=\$(printf \"\\037\"); a=\$(printf %s \"\$1\" | base64 -d); set -- \$a; unset IFS; [ \$# = 22 ] || exit 9; exec env LC_ALL=C tmux -V' sh '$pad'"
t() { s=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000'); for i in 1 2 3 4 5 6 7 8 9 10; do "$SHELL" -c "$2" >/dev/null || echo "exit $?"; done; e=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000'); echo "$(((e-s)/10)) ms  $1"; }
for round in 1 2 3; do t "tmux -V alone" "$run"; t "22 arguments, before" "set -eu;$old $run"; t "22 arguments, after" "set -eu; $new"; done
