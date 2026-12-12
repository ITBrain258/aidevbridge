#!/usr/bin/env python3
"""Attach a tmux client in a pty of a fixed size and record every byte tmux
sends to it. Usage: cap.py <socket> <session> <outfile> <seconds> <rows> <cols>
The client answers no terminal queries; tmux gives up waiting on its own."""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

sock, session, outfile = sys.argv[1], sys.argv[2], sys.argv[3]
secs, rows, cols = float(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])

pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.environ["TERM"] = "xterm-256color"
    extra = ["-T", os.environ["CAP_T"]] if os.environ.get("CAP_T") else []
    os.execvp("tmux", ["tmux", *extra, "-L", sock, "attach", "-t", session])

end = time.time() + secs
with open(outfile, "wb") as out:
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if not ready:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        out.write(data)
os.kill(pid, signal.SIGTERM)
os.waitpid(pid, 0)
