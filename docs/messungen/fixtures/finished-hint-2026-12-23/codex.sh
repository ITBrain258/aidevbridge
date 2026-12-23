#!/bin/bash
# Samples the pane title of one own Codex session about eight times a second
# through one task with several commands. Own tmux socket and folder.
sock=$1; out=$2; dir=$3; limit=$4
t() { tmux -L "$sock" "$@"; }
t new-session -d -s gap -x 150 -y 45 -c "$dir"
p='Timing test. Run these shell commands one at a time, each as its own command, without commentary in between: sleep 3; then cat /etc/hostname; then sleep 4; then cat /etc/os-release; then sleep 2; then sleep 5. Then write three sentences about tmux and end with the word ENDE1.'
t send-keys -t =gap: "codex -m gpt-6-luna -a never -s read-only -c 'projects.\"$dir\".trust_level=\"trusted\"' -c check_for_update_on_startup=false" Enter
: > "$out"
start=$(date +%s%N)
ms() { echo $((($(date +%s%N) - start) / 1000000)); }
sent=0; last=
while [ "$(ms)" -lt "$limit" ]; do
  title=$(t display-message -p -t =gap: '#{pane_current_command}|#{pane_title}')
  # The spinner turns with every frame; one sign stands for all of them.
  title=$(sed 's/[⠁-⣿]/*/' <<<"$title")
  now=$(ms)
  [ "$title" != "$last" ] && echo "$now $title" >> "$out"
  last=$title
  if [ "$sent" = 0 ] && [ "$now" -gt 9000 ]; then
    t send-keys -t =gap: -l "$p"; sleep 0.5; t send-keys -t =gap: Enter; echo "$(ms) -- prompt" >> "$out"; sent=1
  fi
  sleep 0.1
done
t capture-pane -p -t =gap: > "$out.screen"
t kill-server
rm -f "/tmp/tmux-$(id -u)/$sock"
echo "$(ms) -- end" >> "$out"
