#!/usr/bin/env python3
"""Run a command line through sh in a pty of a fixed size, TERM=xterm-256color,
and record every byte it writes. Usage: capcmd.py <out> <secs> <rows> <cols> <linefile>"""
import fcntl, os, pty, select, signal, struct, sys, termios, time
out, secs, rows, cols, linefile = sys.argv[1], float(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
line = open(linefile).read()
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.environ["TERM"] = "xterm-256color"
    os.execvp("sh", ["sh", "-c", line])
end = time.time() + secs
with open(out, "wb") as f:
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.1)
        if not r:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        f.write(data)
os.kill(pid, signal.SIGTERM)
os.waitpid(pid, 0)
