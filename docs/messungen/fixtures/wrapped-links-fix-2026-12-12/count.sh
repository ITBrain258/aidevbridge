#!/bin/bash
# Prints, per recording, how many OSC 8 openings it holds.
cd /tmp/abtest_20261212_osc8/out
for f in *.bin; do
  n=$(grep -ao $'\e]8;' "$f" | wc -l)
  printf '%s bytes=%s osc8=%s\n' "$f" "$(wc -c < "$f")" "$n"
done
