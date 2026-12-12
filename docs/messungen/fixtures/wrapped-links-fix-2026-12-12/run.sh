#!/bin/bash
# Usage: run.sh <socket> <name> <linefile> — records the attach line for 3 s,
# and lists the clients while it is attached.
set -u
S=$1; N=$2; L=$3
D=/tmp/abtest_20261212_osc8
python3 "$D/capcmd.py" "$D/out/$N.bin" 3 24 80 "$L" &
sleep 1.5
tmux -L "$S" list-clients -F "$N|#{client_flags}|#{client_termfeatures}|#{client_termname}" >> "$D/out/clients.txt" 2>&1
wait
