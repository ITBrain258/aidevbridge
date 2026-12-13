import subprocess, sys, os, time, json, threading
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
NS = h.NS
def q(line):
    code, out, err, _ = h.ssh(line); return code, out.decode("utf-8", "replace").strip(), err.decode("utf-8", "replace").strip()
print(json.dumps({"s2 size before": q(f'psmux -L {NS} display-message -p -t =s2 "#{{window_width}}x#{{window_height}} attached=#{{session_attached}}"')}))
proc = subprocess.Popen(h.SSH + [f"psmux -L {NS} -C attach -t =s2"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
buf = []
threading.Thread(target=lambda: [buf.append(l) for l in iter(proc.stdout.readline, b"")], daemon=True).start()
time.sleep(2)
print(json.dumps({"s2 size with control client": q(f'psmux -L {NS} display-message -p -t =s2 "#{{window_width}}x#{{window_height}} attached=#{{session_attached}}"')}))
print(json.dumps({"clients": q(f'psmux -L {NS} list-clients -F "#{{client_name}}|#{{client_width}}x#{{client_height}}|#{{client_control_mode}}|#{{client_flags}}"')}))
n0 = len(buf)
q(f'psmux -L {NS} send-keys -t =s2 "echo OUTPUT_FLOOD_TEST" Enter')
time.sleep(2)
new = buf[n0:]
print(json.dumps({"lines on control channel after pane output": len(new), "output lines": sum(1 for l in new if l.startswith(b"%output")), "sample": [l[:80].decode("utf-8", "replace") for l in new[:4]]}))
proc.stdin.write(b"refresh-client -f no-output\n"); proc.stdin.flush(); time.sleep(1)
n1 = len(buf)
q(f'psmux -L {NS} send-keys -t =s2 "echo OUTPUT_FLOOD_TEST2" Enter')
time.sleep(2)
new = buf[n1:]
print(json.dumps({"after no-output: refresh answer": [l[:80].decode("utf-8","replace") for l in buf[n0:n1] if not l.startswith(b"%output")][-3:], "output lines": sum(1 for l in new if l.startswith(b"%output"))}))
proc.stdin.write(b"refresh-client -C 120x30\n"); proc.stdin.flush(); time.sleep(1)
print(json.dumps({"s2 size after refresh-client -C 120x30": q(f'psmux -L {NS} display-message -p -t =s2 "#{{window_width}}x#{{window_height}}"')}))
proc.stdin.close(); proc.kill(); proc.wait()
time.sleep(1)
print(json.dumps({"s2 after control client gone": q(f'psmux -L {NS} display-message -p -t =s2 "#{{window_width}}x#{{window_height}} attached=#{{session_attached}}"')}))

# Exit code of the attach line through an OpenSSH pty.
for how, cmd in [("detach-client -s s3", f"psmux -L {NS} detach-client -s s3"), ("kill-session -t =s3", f"psmux -L {NS} kill-session -t =s3")]:
    if how.startswith("kill"):
        pass
    a = subprocess.Popen(["ssh", "-tt"] + h.SSH[1:] + [f"psmux -L {NS} attach -t =s3"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    time.sleep(3)
    started = time.perf_counter()
    print(json.dumps({how: q(cmd)}))
    try:
        out, err = a.communicate(timeout=10)
        print(json.dumps({"attach ended by": how, "exit": a.returncode, "after_s": round(time.perf_counter() - started, 2), "tail": out[-160:].decode("utf-8", "replace"), "stderr": [l for l in err.decode("utf-8","replace").splitlines() if "quantum" not in l and "store now" not in l and "upgraded" not in l]}))
    except subprocess.TimeoutExpired:
        a.kill(); print(json.dumps({"attach ended by": how, "exit": "still running after 10 s"}))
