# Read-only facts of a macOS host as an SSH command sees them.
# Run as: ssh <user>@<host> 'sh -s' < mac-facts.sh
echo "== sw_vers"; sw_vers
echo "== uname -sr"; uname -sr
echo "== uname -m"; uname -m
echo "== login shell"; dscl . -read "/Users/$(id -un)" UserShell | sed 's/^UserShell: //'
echo "== PATH of an SSH command"; echo "$PATH"
echo "== TMPDIR set"; [ -n "${TMPDIR:-}" ] && echo yes || echo no
echo "== TMUX_TMPDIR set"; [ -n "${TMUX_TMPDIR:-}" ] && echo yes || echo no
echo "== /tmp"; ls -ld /tmp | awk '{print $1, $NF}'
echo "== command -v tmux (SSH PATH)"; command -v tmux || echo "not found"
echo "== command -v tmux (with the app's PATH)"; PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin"; command -v tmux || echo "not found"
echo "== tmux -V"; tmux -V
echo "== base64 -d"; printf %s 'aGVsbG8=' | base64 -d; echo
echo "== /proc"; ls -d /proc 2>&1 | sed 's/^ls: //'
echo "== ps fields of this shell"; ps -o pid=,ppid=,uid=,ruid=,svuid=,stat=,tty=,lstart=,comm= -p $$ | sed 's/^ *[0-9]* *[0-9]*/<pid> <ppid>/'
echo "== lsof txt of this shell"; lsof -a -p $$ -d txt -Fn 2>/dev/null | grep '^n' | head -1
echo "== tty without a terminal"; tty
echo "== claude"; command -v claude || echo "not found"
