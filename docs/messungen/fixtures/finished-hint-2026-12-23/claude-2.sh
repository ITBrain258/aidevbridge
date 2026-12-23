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
p1='Timing test. Start one subagent with the Agent tool. Its only task: run the Bash command "sleep 6", then "sleep 4", each as its own call, then answer FERTIG. Wait for it. Then run Bash "sleep 3" yourself, read /etc/hostname, and write two sentences about tmux that end with the word ENDE1.'
p2='Third timing test. Make eight tool calls one after the other, each as its own call: Bash "sleep 1", Read /etc/hostname, Bash "sleep 2", Read /etc/hosts, Bash "sleep 1", Read /etc/os-release, Bash "sleep 2", Bash "sleep 1". Before each call write one short sentence. End with the word ENDE2.'
t send-keys -t =gap: "claude --model haiku --permission-mode default --strict-mcp-config --tools Bash,Read,Agent --allowedTools 'Bash(sleep:*)' Read Agent" Enter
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
