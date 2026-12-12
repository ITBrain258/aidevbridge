import subprocess, sys, os, time, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
def count(n):
    _, out, _, _ = h.ssh(h.ps_line(f"@(Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | Where-Object {{ $_.CommandLine -like '*-n {n} *' }}).Count"))
    return out.decode().strip()
print(json.dumps({"left from russh runs (61,62,63) now": [count(61), count(62), count(63)]}), flush=True)
p = subprocess.Popen(h.SSH + ["ping -n 64 127.0.0.1"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(2); print(json.dumps({"openssh 64 running": count(64)}), flush=True)
p.kill(); p.wait()
for wait in (3, 15):
    time.sleep(wait); print(json.dumps({f"openssh client killed, after +{wait}s": count(64)}), flush=True)
