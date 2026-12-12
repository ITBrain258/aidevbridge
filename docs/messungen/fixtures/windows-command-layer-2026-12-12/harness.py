"""Command layer candidates for Windows hosts: injection, encoding, latency.

Runs on the client and reaches the host only through `ssh`. Every psmux call
uses the namespace `abtest_wcl`, which `cleanup` ends with `kill-server`.

Usage: python harness.py <section> [...]
Sections: inject, encoding, latency, worker, control, cleanup
Environment: WCL_HOST (user@host), WCL_KEY (private key path), WCL_OBS_HOST
and WCL_OBS_KEY (the account that counts processes through WMI; default the
same), WCL_CLAUDE=0 (skip the claude rows).
"""

import base64
import json
import os
import statistics
import subprocess
import sys
import time

HOST = os.environ.get("WCL_HOST", "<user>@<host>")
KEY = os.path.expanduser(os.environ.get("WCL_KEY", "~/.ssh/id_ed25519"))
KNOWN = os.path.expanduser(os.environ.get("WCL_KNOWN", "~/.ssh/known_hosts"))
SSH = ["ssh", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i", KEY,
       "-o", "UserKnownHostsFile=" + KNOWN, HOST]
# The observer counts processes through WMI; an account without admin rights
# gets "Access denied" there over SSH, so an admin account can observe.
OBS = ["ssh", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
       "-i", os.path.expanduser(os.environ.get("WCL_OBS_KEY", KEY)),
       "-o", "UserKnownHostsFile=" + KNOWN, os.environ.get("WCL_OBS_HOST", HOST)]
HERE = os.path.dirname(os.path.abspath(__file__))
ECHO = os.environ.get("WCL_ECHO", os.path.join(HERE, "argv_echo.py")).replace("/", "\\")
PYTHON = os.environ.get("WCL_PYTHON", "python")
NS = "abtest_wcl"
PANES_FORMAT = ("P|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_active}|"
                "#{pane_dead}|#{pane_current_command}|#{pane_title}")
LIST_FORMAT = "L|#{pid}|#{start_time}|#{session_id}|#{session_name}"
NOISE = (b"post-quantum", b"store now", b"upgraded")

# Harmless payloads: an injection that works prints INJECTED or loses the
# argument; nothing is written or started.
CASES = [
    "plain", "with space", "", "a';echo INJECTED;'", "feat|x$(id)",
    'x" & echo INJECTED & "', "100%PATH%", "!PATH!", "a^b", "tail\\",
    'a\\"b', 'quote"inside', "semi;colon", "$env:USERNAME",
    "`$(echo INJECTED)", "#{session_name}", "C:\\Program Files\\x",
    "\u00e4\u2733\u65e5\u672c", "--%", "@args", "> NUL", "a<b",
]


def ssh(line, stdin=None, timeout=120):
    started = time.perf_counter()
    p = subprocess.run(SSH + [line], input=stdin, capture_output=True, timeout=timeout)
    took = time.perf_counter() - started
    err = b"\n".join(l for l in p.stderr.splitlines() if not any(n in l for n in NOISE))
    return p.returncode, p.stdout, err, took


def obs(line, timeout=120):
    p = subprocess.run(OBS + [line], capture_output=True, timeout=timeout)
    return p.returncode, p.stdout, p.stderr, 0.0


def winquote(arg):
    """One argument for CommandLineToArgvW and the MSVC runtime."""
    if arg and not any(c in arg for c in ' \t\n\v"'):
        return arg
    out, slashes = '"', 0
    for c in arg:
        if c == "\\":
            slashes += 1
        elif c == '"':
            out += "\\" * (2 * slashes + 1) + '"'
            slashes = 0
        else:
            out += "\\" * slashes + c
            slashes = 0
    return out + "\\" * (2 * slashes) + '"'


def encoded(script):
    return base64.b64encode(script.encode("utf-16-le")).decode("ascii")


def ps_line(script):
    return "powershell -NoProfile -NonInteractive -EncodedCommand " + encoded(script)


def ps_quote(s):
    return "'" + s.replace("'", "''") + "'"


def ps_start(file, args):
    """PowerShell that starts `file` with a ready command line, no shell, and
    prints its standard output as base64."""
    return (
        "$psi=New-Object Diagnostics.ProcessStartInfo;"
        f"$psi.FileName={ps_quote(file)};$psi.Arguments={ps_quote(args)};"
        "$psi.UseShellExecute=$false;$psi.RedirectStandardOutput=$true;"
        "$p=[Diagnostics.Process]::Start($psi);$m=New-Object IO.MemoryStream;"
        "$p.StandardOutput.BaseStream.CopyTo($m);$p.WaitForExit();"
        "[Console]::Out.Write([Convert]::ToBase64String($m.ToArray()))"
    )


def median(xs):
    return statistics.median(xs) if xs else float("nan")


def decode_echo(stdout):
    try:
        return json.loads(base64.b64decode(stdout.strip()).decode("utf-8"))
    except Exception:
        return None


class Worker:
    """The long-lived PowerShell worker over one SSH exec channel."""

    BOOT = ("$e=$input;[void]$e.MoveNext();"
            "& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString("
            "[Convert]::FromBase64String($e.Current)))) $e")

    def __init__(self):
        with open(os.path.join(HERE, "worker.ps1"), "rb") as f:
            script = f.read()
        self.started = time.perf_counter()
        self.proc = subprocess.Popen(SSH + [ps_line(self.BOOT)], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.proc.stdin.write(base64.b64encode(script) + b"\n")
        self.proc.stdin.flush()
        ready = self.proc.stdout.readline().strip()
        self.cold = time.perf_counter() - self.started
        assert ready == b"READY", (ready, self.proc.stderr.read(2000))
        self.next_id = 0

    def call(self, file, args, ms=5000):
        self.next_id += 1
        req = json.dumps({"id": self.next_id, "file": file, "args": args, "ms": ms})
        started = time.perf_counter()
        self.proc.stdin.write(base64.b64encode(req.encode("utf-8")) + b"\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline().strip()
        took = time.perf_counter() - started
        resp = json.loads(base64.b64decode(line).decode("utf-8"))
        assert resp["id"] == self.next_id, resp
        return resp["code"], base64.b64decode(resp["out"]), base64.b64decode(resp["err"]), took

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=30)


def ensure_sessions(n):
    for i in range(1, n + 1):
        code, _, _, _ = ssh(f"psmux -L {NS} has-session -t =s{i}")
        if code != 0:
            ssh(f"psmux -L {NS} new-session -d -s s{i}")


def section_inject():
    results = {}
    worker = Worker()
    for case in CASES:
        row = {}
        # B: cmd.exe, each argument in plain double quotes.
        _, out, _, _ = ssh(f'{PYTHON} "{ECHO}" "{case}"')
        row["B_cmd_quoted"] = decode_echo(out) == [case]
        # B2: cmd.exe, each argument quoted by the CommandLineToArgvW rules.
        _, out, _, _ = ssh(f"{PYTHON} {winquote(ECHO)} {winquote(case)}")
        row["B2_cmd_winquote"] = decode_echo(out) == [case]
        # A: PowerShell 5.1 calls the program itself (its own native quoting).
        _, out, _, _ = ssh(ps_line(f"& {ps_quote(PYTHON)} {ps_quote(ECHO)} {ps_quote(case)}"))
        row["A_ps51_native"] = decode_echo(out) == [case]
        # A2: PowerShell 5.1 starts the program with a ready command line.
        _, out, _, _ = ssh(ps_line(ps_start(PYTHON, winquote(ECHO) + " " + winquote(case))))
        row["A2_ps51_start"] = decode_echo(base64.b64decode(out.strip() or b"")) == [case] \
            if out.strip() else False
        # D: the worker, same command line.
        _, out, _, _ = worker.call(PYTHON, winquote(ECHO) + " " + winquote(case))
        row["D_worker"] = decode_echo(out) == [case]
        results[case] = row
        print(json.dumps({"case": case, **row}, ensure_ascii=False), flush=True)
    worker.close()
    return results


def section_encoding():
    ensure_sessions(1)
    title = "\u2733 Claude \u00e4\u00df \u65e5\u672c"
    code, _, err, _ = ssh(f'psmux -L {NS} select-pane -t =s1 -T "{title}"')
    print(json.dumps({"set_title_via_cmd": code, "err": err.decode("utf-8", "replace")},
                     ensure_ascii=False))
    fmt = "#{pane_title}"
    readings = {}
    _, out, _, _ = ssh(f'psmux -L {NS} display-message -p -t =s1 "{fmt}"')
    readings["B_cmd"] = out
    _, out, _, _ = ssh(ps_line(ps_start("psmux", f'-L {NS} display-message -p -t =s1 "{fmt}"')))
    readings["A2_ps51_start"] = base64.b64decode(out.strip() or b"")
    worker = Worker()
    _, out, _, _ = worker.call("psmux", f'-L {NS} display-message -p -t =s1 "{fmt}"')
    readings["D_worker"] = out
    worker.close()
    want = title.encode("utf-8")
    for name, raw in readings.items():
        print(json.dumps({"reader": name, "exact": raw.rstrip(b"\r\n") == want,
                          "bytes": raw.rstrip(b"\r\n").hex()}), flush=True)


def section_latency(counts=(1, 4, 8), repeat=7):
    base = [ssh("exit 0")[3] for _ in range(repeat)]
    b = median(base)
    print(json.dumps({"ssh_baseline_s": round(b, 3)}), flush=True)
    ensure_sessions(max(counts))
    panes = f'psmux -L {NS} list-panes -s -t =s1 -F "{PANES_FORMAT}"'
    rows = {}
    rows["B_cmd_one_call"] = median([ssh(panes)[3] for _ in range(repeat)]) - b
    rows["A_ps51_one_call"] = median([ssh(ps_line("& psmux " + panes[6:]))[3]
                                      for _ in range(repeat)]) - b
    worker = Worker()
    rows["D_worker_cold_start"] = worker.cold - b
    for _ in range(2):
        worker.call("psmux", panes[6:])
    rows["D_worker_one_call"] = median([worker.call("psmux", panes[6:])[3] for _ in range(repeat)])
    for n in counts:
        calls = [f'-L {NS} list-sessions -F "{LIST_FORMAT}"'] + [
            f'-L {NS} list-panes -s -t =s{i} -F "{PANES_FORMAT}"' for i in range(1, n + 1)]
        script = ";".join(f"& psmux {c.replace(chr(34), chr(39))}; 'END'" for c in calls)
        rows[f"C_ps51_round_n{n}"] = median([ssh(ps_line(script))[3] for _ in range(3)]) - b
        rows[f"D_worker_round_n{n}"] = median([
            sum(worker.call("psmux", c)[3] for c in calls) for _ in range(3)])
        rows[f"B_cmd_round_n{n}_est"] = rows["B_cmd_one_call"] * (n + 1)
        rows[f"A_ps51_round_n{n}_est"] = rows["A_ps51_one_call"] * (n + 1)
    # Constant parts of a status round.
    if os.environ.get("WCL_CLAUDE", "1") == "1":
        rows["claude_agents_json_cmd"] = median([ssh("claude agents --json")[3] for _ in range(3)]) - b
        rows["D_worker_claude_agents_json"] = median([
            worker.call("claude", "agents --json", ms=8000)[3] for _ in range(3)])
    code, out, _, _ = ssh(ps_line(
        "(Measure-Command { Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId "
        "| Out-Null }).TotalMilliseconds"))
    rows["cim_process_table_ms_inside_ps"] = out.decode().strip()
    worker.close()
    for k, v in rows.items():
        print(json.dumps({k: round(v, 3) if isinstance(v, float) else v}), flush=True)
    return rows


def section_worker():
    worker = Worker()
    # A child that does not end is killed at its deadline; the worker goes on.
    code, _, _, took = worker.call("ping", "-n 30 127.0.0.1", ms=2000)
    print(json.dumps({"hung_child_code": code, "hung_child_s": round(took, 3)}), flush=True)
    code, out, _, took = worker.call("psmux", "-V")
    print(json.dumps({"after_kill_code": code, "after_kill_out": out.decode("utf-8", "replace"),
                      "after_kill_s": round(took, 3)}), flush=True)
    # The SSH connection drops: no worker process may stay behind.
    marker = encoded(Worker.BOOT)[:40]
    worker.proc.kill()
    time.sleep(3)
    probe = ("@(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | "
             f"Where-Object {{ $_.CommandLine -like '*{marker}*' }}).Count")
    _, out, _, _ = obs(ps_line(probe))
    print(json.dumps({"workers_left_after_drop": out.decode().strip()}), flush=True)


def section_control(repeat=7):
    ensure_sessions(1)
    proc = subprocess.Popen(SSH + [f"psmux -L {NS} -CC attach -t =s1"], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    def request(cmd):
        started = time.perf_counter()
        proc.stdin.write(cmd.encode() + b"\n")
        proc.stdin.flush()
        # Only blocks with flag 1 answer a command of this client; the
        # attach's own block has flag 0.
        lines, inside = [], False
        while True:
            line = proc.stdout.readline()
            if not line:
                break
            if not inside:
                fields = line.strip().split(b"%begin")
                if len(fields) == 2 and fields[1].split()[-1:] == [b"1"]:
                    inside = True
                continue
            if line.startswith(b"%end") or line.startswith(b"%error"):
                break
            lines.append(line)
        return time.perf_counter() - started, lines
    request("display-message -p x")
    times = [request(f'list-panes -s -F "{PANES_FORMAT}"')[0] for _ in range(repeat)]
    _, attached = ssh(f'psmux -L {NS} display-message -p -t =s1 "#{{session_attached}}"')[:2]
    print(json.dumps({"E_control_one_call": round(median(times), 3),
                      "session_attached_while_control": attached.decode().strip()}), flush=True)
    proc.stdin.close()
    proc.kill()


def section_cleanup():
    _, out, _, _ = ssh(f'psmux -L {NS} ls -F "#{{session_name}}"')
    names = [n for n in out.decode().split() if n]
    for name in sorted(set(names) | {f"s{i}" for i in range(1, 9)} | {"c1", "att1", "att2"}):
        code, _, _, _ = ssh(f"psmux -L {NS} kill-session -t ={name}")
        if code == 0:
            print(json.dumps({"killed": name}), flush=True)
    code, _, err, _ = ssh(f"psmux -L {NS} kill-server")
    time.sleep(2)
    _, left, _, _ = obs(ps_line(
        "@(Get-CimInstance Win32_Process -Filter \"Name='psmux.exe'\" | "
        f"Where-Object {{ $_.CommandLine -like '*{NS}*' }}).Count"))
    print(json.dumps({"kill_server": code, "psmux_processes_of_namespace_left": left.decode().strip()}))


if __name__ == "__main__":
    for name in sys.argv[1:]:
        print(f"== {name}", flush=True)
        globals()[f"section_{name}"]()
