PATH="$PATH:/opt/local/bin"; export PATH
d=$(mktemp -d /tmp/abtest-tmpdir.XXXXXX)
tmux -V
echo "TMPDIR of this SSH command: $([ -n "${TMPDIR:-}" ] && echo set || echo unset); TMUX_TMPDIR: $([ -n "${TMUX_TMPDIR:-}" ] && echo set || echo unset)"
TMPDIR=$d tmux -L abtest_tmpdir new-session -d -s probe
p=$(TMPDIR=$d tmux -L abtest_tmpdir display-message -p -t probe '#{socket_path}')
case $p in "$d"/*) echo "socket under TMPDIR" ;; /tmp/tmux-*|/private/tmp/tmux-*) echo "socket under /tmp: ${p%/tmux-*}/tmux-<uid>/abtest_tmpdir" ;; *) echo "socket elsewhere" ;; esac
ls -A "$d" | wc -l | tr -d ' '
TMPDIR=$d tmux -L abtest_tmpdir kill-server
rm -f /tmp/tmux-$(id -u)/abtest_tmpdir
rmdir "$d" && echo "folder removed"
