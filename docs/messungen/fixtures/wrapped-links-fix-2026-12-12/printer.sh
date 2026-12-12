#!/bin/bash
# Prints two links the way Claude Code breaks them at 80 columns: every piece
# carries the full target as OSC 8, the next row is indented.
u1="https://example.com/wrap-test/$(printf 'abcdefghij%.0s' $(seq 1 11))"
u2="https://example.com/$(printf 'abcdefghij%.0s' $(seq 1 13))kl"
o() { printf '\033]8;;%s\033\\%s\033]8;;\033\\' "$1" "$2"; }
clear
printf 'top\n'
printf '● '; o "$u1" "${u1:0:78}"; printf '\n  '; o "$u1" "${u1:78}"; printf '\n'
printf '  ⎿  '; o "$u2" "${u2:0:75}"; printf '\n     '; o "$u2" "${u2:75:75}"; printf '\n     '; o "$u2" "${u2:150}"; printf '  (tool output)\n'
printf 'end\n'
exec sleep 3600
