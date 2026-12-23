#!/bin/bash
# Samples what `claude agents --json` says about one own Claude session, four
# times a second, through two tasks: several tool calls in a row, and a
# command in the background that ends after the turn did.
# Runs on the test host. Own tmux socket, own session; nothing else is read
# but the row of the own process.
export PATH="$HOME/.local/bin:$PATH" DISABLE_AUTOUPDATER=1
sock=$1
out=$2
dir=$3
t() { tmux -L "$sock" "$@"; }
t new-session -d -s gap -x 150 -y 45 -c "$dir"
p1='Timing test. Do these steps one at a time, each as its own tool call, without commentary in between: 1. Bash: sleep 3. 2. Read /etc/hostname. 3. Bash: sleep 4. 4. Read /etc/os-release. 5. Bash: sleep 2. 6. Read /etc/hosts. 7. Bash: sleep 5. Then write three sentences about tmux and end with the word ENDE1.'
p2='Second timing test. Start the Bash command "sleep 12" with run_in_background, then end your turn at once with the word WARTE. When you are told that it has finished, answer with the word ENDE2.'
t send-keys -t =gap: "claude --model haiku --permission-mode default --strict-mcp-config --tools Bash,Read --allowedTools 'Bash(sleep:*)' Read" Enter
: > "$out"
start=$(date +%s%N)
ms() { echo $((($(date +%s%N) - start) / 1000000)); }
pane=$(t display-message -p -t =gap: '#{pane_pid}')
sent=0
last=
while [ "$(ms)" -lt "$4" ]; do
  pid=$(cat /proc/"$pane"/task/*/children 2>/dev/null | cut -d' ' -f1)
  state=none
  if [ -n "$pid" ]; then
    state=$(claude agents --json 2>/dev/null | tr -d '\n' | grep -oE "\"pid\": $pid,[^}]*" | grep -oE '"(status|waitingFor)": "[^"]*"' | tr '\n' ' ')
  fi
  now=$(ms)
  [ "$state" != "$last" ] && echo "$now $state" >> "$out"
  last=$state
  if [ "$sent" = 0 ] && [[ $state == *idle* ]] && [ "$now" -gt 4000 ]; then
    t send-keys -t =gap: -l "$p1"; sleep 0.4; t send-keys -t =gap: Enter; echo "$now -- prompt 1" >> "$out"; sent=1
  elif [ "$sent" = 1 ] && t capture-pane -p -t =gap: | grep -q '^. .*ENDE1\|^ .*ENDE1\.\?$' && [[ $state == *idle* ]]; then
    sleep 1
    t send-keys -t =gap: -l "$p2"; sleep 0.4; t send-keys -t =gap: Enter; echo "$(ms) -- prompt 2" >> "$out"; sent=2
  fi
  sleep 0.1
done
t capture-pane -p -t =gap: > "$out.screen"
t kill-server
rm -f "/tmp/tmux-$(id -u)/$sock"
echo "$(ms) -- end" >> "$out"
