// mac-details.mjs -- the pane details script for macOS (status/title.rs): the version of
// main (c8c5854) against the working copy, on the same panes of the test Mac.
// Part 1 compares their output byte for byte on panes of different kinds; part 2 runs
// the working copy under other shells and with a temp folder that does not exist, next to
// the version of 780fca2, which picked a pane's lines with here-documents; part 3 times
// main and the working copy with 4, 8, 12 and 16 panes whose shell runs one child with
// three children.
// Own socket abtest_mac_det and own folder /tmp/abtest-det, both removed afterwards.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const repo = '.';
const pick = (src) => {
  const m = src.match(/const DETAILS_SCRIPT_PS: &str = r#"([\s\S]*?)"#;/);
  if (!m) throw new Error('script not found');
  return Buffer.from(m[1]).toString('base64');
};
const oldB64 = pick(execFileSync('git', ['-C', repo, 'show', 'c8c5854:src-tauri/src/status/title.rs'], { encoding: 'utf8', maxBuffer: 1 << 24 }));
const midB64 = pick(execFileSync('git', ['-C', repo, 'show', '780fca2:src-tauri/src/status/title.rs'], { encoding: 'utf8', maxBuffer: 1 << 24 }));
const newB64 = pick(readFileSync(`${repo}/src-tauri/src/status/title.rs`, 'utf8'));
const ssh = (script) => execFileSync('ssh', ['-o', 'BatchMode=yes', '<user>@<host>', '/bin/sh -s'], { input: script, encoding: 'utf8' });
const remote = String.raw`
PATH="$PATH:/opt/local/bin"; export PATH
sock=abtest_mac_det
d=/tmp/abtest-det
now() { perl -MTime::HiRes=time -e 'printf "%d", time * 1000'; }
old=$(printf %s 'OLDB64' | base64 -d)
new=$(printf %s 'NEWB64' | base64 -d)
mid=$(printf %s 'MIDB64' | base64 -d)
tmux -L $sock kill-server 2>/dev/null
rm -rf $d
mkdir -p $d/bin "$d/my dir" $d/größe $d/codexhome
# A copy of /bin/sleep is ended by macOS when it starts outside its place; so an own program.
printf '#include <unistd.h>\nint main(void) { sleep(600); return 0; }\n' > $d/s.c
cc -o $d/bin/codex $d/s.c
cp $d/bin/codex "$d/my dir/sleep two"
cp $d/bin/codex $d/größe/sleep
printf '[tui]\nnotifications = true\n\n[other]\nkey = 1\n' > $d/codexhome/config.toml
CODEX_HOME=$d/codexhome; export CODEX_HOME

echo "== part 1: panes of different kinds"
tmux -L $sock new-session -d -s idle -x 80 -y 24
tmux -L $sock new-session -d -s codex -x 80 -y 24
tmux -L $sock send-keys -t codex "$d/bin/codex 600" Enter
tmux -L $sock new-session -d -s space -x 80 -y 24
tmux -L $sock send-keys -t space "'$d/my dir/sleep two' 600" Enter
tmux -L $sock new-session -d -s longtitle -x 80 -y 24
tmux -L $sock send-keys -t longtitle "printf '\\033]2;%s\\007' \"\$(head -c 1500 /dev/zero | tr '\\0' x)\"; sleep 600" Enter
tmux -L $sock new-session -d -s utf8 -x 80 -y 24
tmux -L $sock send-keys -t utf8 "printf '\\033]2;Grüße ✳ 日本\\007'; $d/größe/sleep 600" Enter
tmux -L $sock new-session -d -s tree -x 80 -y 24
tmux -L $sock send-keys -t tree "sh -c 'sleep 600 & sleep 600 & sleep 600 & wait'" Enter
tmux -L $sock new-session -d -s direct -x 80 -y 24 "sh -c 'sleep 600 & $d/bin/codex 600 & wait'"
sleep 3
args=$(tmux -L $sock list-panes -a -F '#{pane_id} #{pane_pid}' | tr '\n' ' ')
a=$(sh -c "$old" aidevbridge-panes $sock $args; echo "exit $?")
b=$(sh -c "$new" aidevbridge-panes $sock $args; echo "exit $?")
if [ "$a" = "$b" ]; then echo "old and new: identical"; else echo "old and new: DIFFERENT"; fi
printf '%s\n' "$a" > $d/old.txt; printf '%s\n' "$b" > $d/new.txt
diff $d/old.txt $d/new.txt | cut -c1-160 | head -20
tmux -L $sock list-panes -a -F '#{pane_id} #{session_name}' | tr '\n' ' '; echo
# The lines, decoded: kind, pane, bytes, and the text without the folder of this run.
printf '%s\n' "$b" | while read -r kind pane hex; do
  case $kind in exit) echo "exit $pane"; continue ;; esac
  bytes=$(( $(printf %s "$hex" | wc -c) / 2 ))
  text=$(printf %s "$hex" | xxd -r -p | tr '\n' '$' | cut -c1-60)
  case $kind in T) case $bytes in 1025) text="(1025 bytes of x)" ;; esac; case $text in *.local*) text="(the host's name)$" ;; esac ;; esac
  printf '%s %s %s bytes: %s\n' "$kind" "$pane" "$bytes" "$text"
done
echo "-- a pane whose process is gone (a pid that does not exist)"
sh -c "$old" aidevbridge-panes $sock %0 999999 > $d/old.txt; echo "old exit $?"
sh -c "$new" aidevbridge-panes $sock %0 999999 > $d/new.txt; echo "new exit $?"
cmp $d/old.txt $d/new.txt && echo "identical, $(wc -l < $d/new.txt | tr -d ' ') line"

echo "== part 2: other shells, and a temp folder that does not exist"
count() { printf '%s\n' "$1" | wc -l | tr -d ' '; }
for shell in "/bin/bash" "/bin/dash" "/bin/zsh --emulate sh"; do
  c=$($shell -c "$new" aidevbridge-panes $sock $args; echo "exit $?")
  if [ "$c" = "$b" ]; then echo "$shell: identical"; else echo "$shell: DIFFERENT, $(count "$c") lines"; fi
done
for shell in "/bin/sh" "/bin/bash" "/bin/dash" "/bin/zsh --emulate sh"; do
  c=$(TMPDIR=/nonexistent/abtest $shell -c "$new" aidevbridge-panes $sock $args 2>/dev/null; echo "exit $?")
  m=$(TMPDIR=/nonexistent/abtest $shell -c "$mid" aidevbridge-panes $sock $args 2>/dev/null; echo "exit $?")
  if [ "$c" = "$b" ]; then same=identical; else same=DIFFERENT; fi
  echo "$shell, TMPDIR names no folder: $same, $(count "$c") lines; with here-documents $(count "$m") lines, last: $(printf '%s\n' "$m" | tail -1)"
done
# What a here-document is to each shell: lsof names the kind of the loop's input.
for shell in "/bin/sh" "/bin/dash" "/bin/zsh --emulate sh"; do
  kind=$($shell -c 'while read -r line; do /usr/sbin/lsof -a -p $$ -d 0 -Ft 2>/dev/null | grep "^t"; done <<EOF
x
EOF')
  echo "$shell reads a here-document from: $kind"
done

echo "== part 3: time"
unset CODEX_HOME
for n in 4 8 12 16; do
  tmux -L $sock kill-server 2>/dev/null
  i=0
  while [ $i -lt $n ]; do
    tmux -L $sock new-session -d -s s$i -x 80 -y 24
    tmux -L $sock send-keys -t s$i "sh -c 'sleep 600 & sleep 600 & sleep 600 & wait'" Enter
    i=$((i + 1))
  done
  sleep 2
  args=$(tmux -L $sock list-panes -a -F '#{pane_id} #{pane_pid}' | tr '\n' ' ')
  a=$(sh -c "$old" aidevbridge-panes $sock $args)
  b=$(sh -c "$new" aidevbridge-panes $sock $args)
  if [ "$a" = "$b" ]; then same=identical; else same=DIFFERENT; fi
  lines=$(printf '%s\n' "$b" | wc -l | tr -d ' ')
  for which in old new; do
    eval "script=\$$which"
    times=
    for run in 1 2 3 4 5; do
      s=$(now); sh -c "$script" aidevbridge-panes $sock $args >/dev/null; e=$(now)
      times="$times $((e - s))"
    done
    echo "$n panes, $which, ms per run:$times"
  done
  echo "$n panes: $lines lines, output of old and new: $same"
done
tmux -L $sock kill-server
rm -rf $d
ls -d /tmp/abtest-det 2>/dev/null; echo "folder left: $([ -e /tmp/abtest-det ] && echo yes || echo no)"
`;
const out = ssh(remote.replace('OLDB64', oldB64).replace('NEWB64', newB64).replace('MIDB64', midB64));
console.log(out.trim());
