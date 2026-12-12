import subprocess, sys, os, time, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
NS = h.NS
def q(line):
    code, out, err, _ = h.ssh(line); return code, out.decode("utf-8", "replace").strip(), err.decode("utf-8", "replace").strip()
def count(n):
    _, out, _, _ = h.obs(h.ps_line(f"@(Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | Where-Object {{ $_.CommandLine -like '*-n {n} *' }}).Count"))
    return out.decode().strip()

# Control mode: the answer carries the pane lines.
proc = subprocess.Popen(h.SSH + [f"psmux -L {NS} -C attach -t =s1"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
def request(cmd):
    started = time.perf_counter()
    proc.stdin.write(cmd.encode() + b"\n"); proc.stdin.flush()
    lines, inside = [], False
    while True:
        line = proc.stdout.readline()
        if not line: break
        if not inside:
            f = line.strip().split(b"%begin")
            if len(f) == 2 and f[1].split()[-1:] == [b"1"]: inside = True
            continue
        if line.startswith(b"%end") or line.startswith(b"%error"): break
        lines.append(line)
    return time.perf_counter() - started, lines
request("display-message -p x")
fmt = h.PANES_FORMAT
results = [request(f'list-panes -s -F "{fmt}"') for _ in range(7)]
times = sorted(r[0] for r in results)
print(json.dumps({"control: median_ms": round(times[3] * 1000, 1), "answer lines": [l.decode("utf-8", "replace").strip()[:60] for l in results[-1][1]], "all answers have a P| line": all(any(l.startswith(b"P|") for l in r[1]) for r in results)}), flush=True)
t2, lines2 = request(f'list-panes -s -t =s2 -F "{fmt}"')
print(json.dumps({"control on s1 asked for s2": [l.decode("utf-8", "replace").strip()[:60] for l in lines2]}), flush=True)
proc.stdin.close(); proc.kill(); proc.wait()

# status off on one session's server.
print(json.dumps({"set status off": q(f"psmux -L {NS} set -t s4 -g status off"),
                  "show -g status": q(f"psmux -L {NS} show -t s4 -g status"),
                  "display": q(f'psmux -L {NS} display-message -p -t =s4 "status=#{{status}} #{{window_width}}x#{{window_height}}"'),
                  "other session s5": q(f'psmux -L {NS} display-message -p -t =s5 "status=#{{status}}"')}), flush=True)

# Leftovers over a longer time: (a) normal end with a background child, (c) client killed.
# PowerShell as the default shell: its own way to leave a child behind.
print(json.dumps({"(a) exec with background child": q("Start-Process ping -ArgumentList '-n 601 127.0.0.1' -NoNewWindow")}), flush=True)
c = subprocess.Popen(h.SSH + ["ping -n 603 127.0.0.1"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(2)
print(json.dumps({"(c) running before kill": count(603)}), flush=True)
c.kill(); c.wait()
started = time.time()
for wait in (5, 30, 90, 150):
    rest = wait - (time.time() - started)
    if rest > 0: time.sleep(rest)
    print(json.dumps({f"+{wait}s": {"(a)": count(601), "(c)": count(603)}}), flush=True)
_, out, _, _ = h.obs(h.ps_line("Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | Where-Object { $_.CommandLine -match '-n 60[13] ' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }"))
print(json.dumps({"stopped": out.decode().split()}), flush=True)
