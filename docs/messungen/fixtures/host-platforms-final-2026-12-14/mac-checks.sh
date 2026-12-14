#!/bin/sh
# Read-only checks on the test Mac for the final review. Runs under /bin/sh on the Mac.
echo "== 1. where the BSD tools are"
for t in date ps lsof id tty awk sed wc head od tr readlink base64; do printf '%s -> %s\n' "$t" "$(command -v $t)"; done
ls -l /bin/date /bin/ps /usr/sbin/lsof 2>&1
echo "PATH of this SSH command: $PATH"
echo "TMPDIR=${TMPDIR:-unset} TMUX_TMPDIR=${TMUX_TMPDIR:-unset}"
echo "== 2. a date that is not the BSD one, first on the PATH"
d=$(mktemp -d /tmp/abtest-fakebin.XXXXXX)
printf '#!/bin/sh\necho "date: invalid option -- j" >&2\nexit 1\n' > "$d/date"
chmod +x "$d/date"
stamp=$(LC_ALL=C TZ=UTC ps -o lstart= -p $$)
( PATH="$d:$PATH"; set -- $stamp; LC_ALL=C TZ=UTC date -j -u -f '%a %b %e %T %Y' "$*" +%s ); echo "date through PATH with a foreign date first: exit $?"
( PATH="$d:$PATH"; set -- $stamp; LC_ALL=C TZ=UTC /bin/date -j -u -f '%a %b %e %T %Y' "$*" +%s ); echo "/bin/date: exit $?"
rm -rf "$d"
echo "== 3. folders macOS guards (privacy) as an SSH command sees them"
for f in "$HOME/Documents" "$HOME/Desktop" "$HOME/Downloads"; do
  n=$(ls -A "$f" 2>/dev/null | wc -l | tr -d ' '); rc=$?
  err=$(ls -A "$f" 2>&1 >/dev/null | head -1)
  printf '%s: %s entries, error: %s\n' "${f#$HOME/}" "$n" "${err:-none}"
done
echo "== 4. base64"
printf 'YWJj' | base64 -d; echo " <- base64 -d (exit $?)"
sw_vers -productVersion
